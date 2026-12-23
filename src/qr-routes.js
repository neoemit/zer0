import {
  DEFAULT_QR_FORMAT,
  generateQrPng,
  generateQrSvg,
  normalizeQrFormat,
} from './qr.js';

const SLUG_PATTERN = /^[A-Za-z0-9_-]{3,48}$/;

/**
 * Registers the two QR routes.
 *
 * - `GET /api/admin/qr/:code` is admin-gated through the caller's shared
 *   `authorizeAdmin`, so the constant-time comparison and lockout added in
 *   the admin-auth work apply here without duplicating the check.
 * - `GET /qr/:code` is public on purpose: it encodes the same public short
 *   URL the redirect already serves, and it is what lets the create page show
 *   a QR for a freshly created link when ADMIN_ONLY_MODE is off (the create
 *   page holds no admin token in that mode).
 */
export function registerQrRoutes(app, { adminToken, store, publicBaseUrl, authorizeAdmin, rateLimit }) {
  app.get('/api/admin/qr/:code', async (request, reply) => {
    if (!authorizeAdmin(request, reply, adminToken)) return reply;
    return sendQr(request, reply, {
      store,
      publicBaseUrl,
      cacheControl: 'no-store',
    });
  });

  app.get('/qr/:code', { config: { rateLimit: rateLimit ?? { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    return sendQr(request, reply, {
      store,
      publicBaseUrl,
      cacheControl: 'public, max-age=300',
    });
  });
}

async function sendQr(request, reply, { store, publicBaseUrl, cacheControl }) {
  const code = String(request.params?.code ?? '');

  const format = normalizeQrFormat(request.query?.format);
  if (!format) {
    return reply.code(400).send({ error: "Unsupported format. Use 'png' or 'svg'." });
  }

  // Reject anything that cannot be a slug before touching the store, so a
  // traversal-looking or malformed code is a plain 404 rather than a lookup.
  if (!SLUG_PATTERN.test(code)) {
    return reply.code(404).send({ error: 'Link not found' });
  }

  let targetUrl;
  try {
    targetUrl = await store.get(code);
  } catch (error) {
    request.log.error({ err: error, code }, 'QR store lookup failed');
    return reply.code(500).send({ error: 'Failed to generate QR code' });
  }
  if (!targetUrl) {
    return reply.code(404).send({ error: 'Link not found' });
  }

  const shortUrl = `${publicBaseUrl}/${code}`;
  let payload;
  try {
    payload = format === 'svg' ? await generateQrSvg(shortUrl) : await generateQrPng(shortUrl);
  } catch (error) {
    // request.log keeps the configured level, format and request id, unlike
    // console.error, and stays silent when the app runs with logger: false.
    request.log.error({ err: error, code, format }, 'QR code generation failed');
    return reply.code(500).send({ error: 'Failed to generate QR code' });
  }

  return reply
    .header('content-type', format === 'svg' ? 'image/svg+xml; charset=utf-8' : 'image/png')
    .header('content-length', Buffer.byteLength(payload))
    .header('cache-control', cacheControl)
    .header('x-content-type-options', 'nosniff')
    .send(payload);
}

export { DEFAULT_QR_FORMAT };

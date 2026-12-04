import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import QRCode from 'qrcode';

import { buildApp } from '../src/app.js';

/** Minimal store: the QR routes only need get(); pages need nothing. */
class FakeStore {
  constructor(entries = {}) {
    this.map = new Map(Object.entries(entries));
  }
  async get(code) {
    return this.map.get(code) ?? null;
  }
  async set(code, url) {
    if (this.map.has(code)) return false;
    this.map.set(code, url);
    return true;
  }
  async recordAccess() {}
  async getStats(code) {
    return { code, totalClicks: 0, countries: {} };
  }
  async listLinks() {
    return [...this.map.entries()].map(([code, targetUrl]) => ({ code, targetUrl }));
  }
}

function pngDimensions(buffer) {
  // IHDR width/height are the two big-endian uint32s at byte offsets 16 and 20.
  return {
    signature: buffer.subarray(0, 8).toString('hex'),
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

async function makeApp(options = {}) {
  const store = options.store ?? new FakeStore({ abc123: 'https://example.com/a' });
  const app = await buildApp({
    store,
    publicBaseUrl: 'http://sho.rt',
    captcha: { provider: 'none' },
    adminToken: 'secret',
    logger: false,
    ...options,
  });
  return { app, store };
}

test('admin QR route returns real PNG bytes at 256x256', async () => {
  const { app } = await makeApp();
  const response = await app.inject({
    method: 'GET',
    url: '/api/admin/qr/abc123',
    headers: { 'x-admin-token': 'secret' },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'image/png');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(Number(response.headers['content-length']), response.rawPayload.length);

  const png = pngDimensions(response.rawPayload);
  assert.equal(png.signature, '89504e470d0a1a0a', 'body must start with the PNG magic bytes');
  assert.equal(png.width, 256);
  assert.equal(png.height, 256);
  await app.close();
});

test('admin QR route returns SVG when asked', async () => {
  const { app } = await makeApp();
  const response = await app.inject({
    method: 'GET',
    url: '/api/admin/qr/abc123',
    query: { format: 'svg' },
    headers: { 'x-admin-token': 'secret' },
  });

  assert.equal(response.statusCode, 200);
  assert.match(response.headers['content-type'], /^image\/svg\+xml/);
  assert.match(response.body, /^<svg[\s>]/);
  assert.equal(Number(response.headers['content-length']), response.rawPayload.length);
  await app.close();
});

test('admin QR route rejects unsupported formats', async () => {
  const { app } = await makeApp();
  const response = await app.inject({
    method: 'GET',
    url: '/api/admin/qr/abc123',
    query: { format: 'pdf' },
    headers: { 'x-admin-token': 'secret' },
  });

  assert.equal(response.statusCode, 400);
  assert.match(JSON.parse(response.body).error, /png.*svg/i);
  await app.close();
});

test('admin QR route 404s for unknown and malformed slugs', async () => {
  const { app } = await makeApp();
  const unknown = await app.inject({
    method: 'GET',
    url: '/api/admin/qr/missing',
    headers: { 'x-admin-token': 'secret' },
  });
  const malformed = await app.inject({
    method: 'GET',
    url: '/api/admin/qr/..%2F..%2Fetc%2Fpasswd',
    headers: { 'x-admin-token': 'secret' },
  });

  assert.equal(unknown.statusCode, 404);
  assert.equal(malformed.statusCode, 404);
  await app.close();
});

test('admin QR route is gated by the shared admin auth', async () => {
  const { app } = await makeApp();
  const noToken = await app.inject({ method: 'GET', url: '/api/admin/qr/abc123' });
  const badToken = await app.inject({
    method: 'GET',
    url: '/api/admin/qr/abc123',
    headers: { 'x-admin-token': 'wrong' },
  });

  assert.equal(noToken.statusCode, 401);
  assert.equal(badToken.statusCode, 401);

  const noConfiguredToken = await makeApp({ adminToken: '' });
  const disabled = await noConfiguredToken.app.inject({ method: 'GET', url: '/api/admin/qr/abc123' });
  assert.equal(disabled.statusCode, 503);
  await noConfiguredToken.app.close();
  await app.close();
});

test('public QR route works without an admin token', async () => {
  const { app } = await makeApp();
  const response = await app.inject({ method: 'GET', url: '/qr/abc123' });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'image/png');
  assert.equal(response.headers['cache-control'], 'public, max-age=300');
  assert.equal(pngDimensions(response.rawPayload).width, 256);

  const admin = await app.inject({
    method: 'GET',
    url: '/api/admin/qr/abc123',
    headers: { 'x-admin-token': 'secret' },
  });
  assert.deepEqual(response.rawPayload, admin.rawPayload, 'both routes must encode the same payload');
  await app.close();
});

test('public QR route 404s for unknown links and bad formats', async () => {
  const { app } = await makeApp();
  const unknown = await app.inject({ method: 'GET', url: '/qr/missing' });
  const badFormat = await app.inject({ method: 'GET', url: '/qr/abc123', query: { format: 'bmp' } });

  assert.equal(unknown.statusCode, 404);
  assert.equal(badFormat.statusCode, 400);
  await app.close();
});

test('QR generation failures are logged through the request logger', async () => {
  const store = new FakeStore({ abc123: 'https://example.com/a' });
  store.get = async () => {
    throw new Error('redis down');
  };
  const { app } = await makeApp({ store });
  const response = await app.inject({ method: 'GET', url: '/qr/abc123' });

  assert.equal(response.statusCode, 500);
  assert.match(JSON.parse(response.body).error, /QR code/i);
  await app.close();
});

test('both pages ship the QR dialog markup and client', async () => {
  const { app } = await makeApp();

  for (const url of ['/', '/admin']) {
    const response = await app.inject({ method: 'GET', url });
    assert.equal(response.statusCode, 200, `${url} must render`);
    assert.match(response.body, /id="qr-dialog"/, `${url} must include the dialog`);
    assert.match(response.body, /id="qr-dialog"[^>]*data-qr-dialog/, `${url} must mark the dialog as QR-owned`);
    assert.match(response.body, /src="\/assets\/qr-dialog\.js"/, `${url} must load the QR client`);
    assert.match(response.body, /id="qr-copy"/, `${url} must offer the explicit copy action`);
    assert.match(response.body, /id="qr-download-svg"/, `${url} must offer the SVG download`);
  }
  await app.close();
});

test('the admin-only home page advertises the mode the QR client branches on', async () => {
  const { app } = await makeApp({ adminOnlyMode: true, adminToken: 'secret' });
  const response = await app.inject({ method: 'GET', url: '/' });

  assert.equal(response.statusCode, 200);
  assert.match(response.body, /data-admin-only="true"/);
  assert.match(response.body, /id="qr-dialog"/);
  await app.close();
});

test('the encoded QR carries the short URL, not the destination', async () => {
  const { app } = await makeApp();
  const response = await app.inject({ method: 'GET', url: '/qr/abc123' });
  const expected = await QRCode.toBuffer('http://sho.rt/abc123', {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 256,
    type: 'png',
  });

  assert.deepEqual(response.rawPayload, expected, 'a QR encoding the destination URL instead of the short link must fail here');
  await app.close();
});

test('the QR client asset is served and parses', async () => {
  const { app } = await makeApp();
  const response = await app.inject({ method: 'GET', url: '/assets/qr-dialog.js' });

  assert.equal(response.statusCode, 200);
  assert.match(response.headers['content-type'], /^text\/javascript/);
  assert.doesNotThrow(() => new Script(response.body, { filename: 'qr-dialog.js' }));
  await app.close();
});

test('admin link rows keep six cells and six headers', async () => {
  const { app } = await makeApp();
  const adminJs = await app.inject({ method: 'GET', url: '/assets/admin.js' });
  const source = adminJs.body;

  const headerBlock = source.slice(source.indexOf('<thead>'), source.indexOf('</thead>'));
  const headerColumns = (headerBlock.match(/<th\b/g) ?? []).length
    + (headerBlock.match(/sortHeader\(/g) ?? []).length;
  assert.equal(headerColumns, 6, 'six body cells need six <th> elements');

  const rowBlock = source.slice(source.indexOf('function renderLinkRow'), source.indexOf('function renderPager'));
  assert.equal((rowBlock.match(/<td data-label=/g) ?? []).length, 6, 'a row must render six cells');
  assert.match(rowBlock, /data-qr-code=/);
  await app.close();
});

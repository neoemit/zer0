import QRCode from 'qrcode';

/** QR edge length in pixels, shared by the PNG encoder and the UI markup. */
export const QR_WIDTH = 256;
export const QR_OPTIONS = Object.freeze({
  errorCorrectionLevel: 'M',
  margin: 2,
  width: QR_WIDTH,
});
export const QR_FORMATS = Object.freeze(['png', 'svg']);
export const DEFAULT_QR_FORMAT = 'png';

/**
 * Renders `text` as a PNG buffer (real image bytes, ready for reply.send()).
 * Errors propagate so the route can log them with the request logger.
 */
export async function generateQrPng(text) {
  return QRCode.toBuffer(text, { ...QR_OPTIONS, type: 'png' });
}

/** Renders `text` as an SVG document string. */
export async function generateQrSvg(text) {
  return QRCode.toString(text, { ...QR_OPTIONS, type: 'svg' });
}

export function normalizeQrFormat(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_QR_FORMAT;
  const format = String(value).toLowerCase();
  return QR_FORMATS.includes(format) ? format : null;
}

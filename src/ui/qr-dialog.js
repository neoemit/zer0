/**
 * QR dialog for both surfaces: the admin dashboard and the public create page.
 *
 * Markup lives in renderQrDialog() (src/ui/pages.js); this module only wires
 * behaviour. Every bug fixed here is one a reviewer called out on the original
 * patch, so the reasoning is kept next to the code:
 *
 * - The dialog is opened with showModal() *before* the fetch, so a 401/404/500
 *   or an offline error is visible instead of looking like a dead click.
 * - Only one response may paint the dialog: each open bumps a generation
 *   counter and any response from an older generation is dropped, so a slow
 *   fetch for link A can never overwrite link B (or the clipboard).
 * - Downloads stay disabled until the PNG for the current link has arrived, and
 *   the previous blob URL is revoked on every open/close, so "Download PNG" can
 *   never save the previous link's code under the new link's name.
 * - The clipboard is only written from the explicit Copy PNG button. Opening a
 *   QR never replaces what the user already had on the clipboard.
 */
(() => {
  const tokenKeys = { admin: 'zer0:adminToken', creator: 'zer0:createAdminToken' };
  const dialog = document.querySelector('#qr-dialog');
  if (!dialog) return;

  const elements = {
    title: dialog.querySelector('#qr-title'),
    image: dialog.querySelector('#qr-image'),
    placeholder: dialog.querySelector('#qr-placeholder'),
    link: dialog.querySelector('#qr-link'),
    status: dialog.querySelector('#qr-status'),
    copy: dialog.querySelector('#qr-copy'),
    downloadPng: dialog.querySelector('#qr-download-png'),
    downloadSvg: dialog.querySelector('#qr-download-svg'),
  };

  const bodyForPage = document.body;
  const adminOnlyMode = bodyForPage?.dataset.adminOnly === 'true';
  const onAdminPage = bodyForPage?.classList.contains('admin-page') === true;

  let generation = 0;
  let controller = null;
  let current = null;
  let pngUrl = null;
  let pngBlob = null;
  let svgBlob = null;

  function readStored(key) {
    try {
      return localStorage.getItem(key) || '';
    } catch {
      return '';
    }
  }

  /**
   * The dashboard keeps its token under `zer0:adminToken`; the ADMIN_ONLY_MODE
   * create page keeps the token it validated under `zer0:createAdminToken`
   * (src/ui/public.js). Read the surface's own key first so the QR button works
   * on the create page without visiting /admin, then fall back to the other one
   * for the case where only one has been set.
   */
  function readToken() {
    const own = onAdminPage ? tokenKeys.admin : tokenKeys.creator;
    const other = onAdminPage ? tokenKeys.creator : tokenKeys.admin;
    return readStored(own) || readStored(other);
  }

  function setStatus(message, tone = '') {
    if (!elements.status) return;
    elements.status.textContent = message;
    if (tone) elements.status.dataset.tone = tone;
    else delete elements.status.dataset.tone;
  }

  function releasePngUrl() {
    if (pngUrl) URL.revokeObjectURL(pngUrl);
    pngUrl = null;
  }

  function resetForNewLink(shortUrl) {
    releasePngUrl();
    pngBlob = null;
    svgBlob = null;
    current = null;
    elements.image.hidden = true;
    elements.image.removeAttribute('src');
    elements.image.alt = '';
    elements.placeholder.hidden = false;
    elements.placeholder.textContent = 'Generating QR code…';
    if (elements.link) elements.link.textContent = shortUrl;
    elements.copy.disabled = true;
    elements.copy.textContent = 'Copy PNG';
    elements.downloadPng.disabled = true;
    elements.downloadSvg.disabled = true;
    setStatus('');
  }

  function endpointFor(code) {
    // The admin dashboard always goes through the gated route so the token is
    // validated (constant-time, lockout-protected) and the response is no-store.
    // The create page only needs the token in ADMIN_ONLY_MODE; in the default
    // mode it has none, so it uses the public route that encodes the same
    // already-public short URL.
    if (onAdminPage || adminOnlyMode) return { url: `/api/admin/qr/${encodeURIComponent(code)}`, needsToken: true };
    return { url: `/qr/${encodeURIComponent(code)}`, needsToken: false };
  }

  function requestQr(code, format, token, signal) {
    const { url, needsToken } = endpointFor(code);
    const separator = url.includes('?') ? '&' : '?';
    const headers = {};
    if (needsToken) headers['X-Admin-Token'] = token;
    return fetch(`${url}${separator}format=${format}`, { headers, signal, cache: 'no-store' });
  }

  function describeFailure(response) {
    if (response.status === 401) return 'The admin token was rejected. Sign in again to load QR codes.';
    if (response.status === 503) return 'QR codes are disabled until ADMIN_TOKEN is configured on the server.';
    if (response.status === 404) return 'This link no longer exists, so it has no QR code.';
    if (response.status === 429) return 'Too many QR requests. Wait a moment and try again.';
    return `Could not load the QR code (HTTP ${response.status}).`;
  }

  /**
   * Copies the PNG the dialog is showing. Explicit by design: opening a QR must
   * not replace whatever the user already had on the clipboard, so this only
   * runs from the Copy PNG button, with the blob already in hand.
   */
  async function copyPng() {
    if (!pngBlob || !current) return;
    const runId = generation;
    if (!window.isSecureContext || !navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
      setStatus('This browser cannot put images on the clipboard. Use Download PNG instead.', 'error');
      return;
    }
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      if (runId !== generation) return;
      setStatus('PNG copied to the clipboard.', 'success');
      elements.copy.textContent = 'Copied';
      setTimeout(() => {
        if (elements.copy.textContent === 'Copied') elements.copy.textContent = 'Copy PNG';
      }, 1600);
    } catch {
      if (runId !== generation) return;
      setStatus('Could not copy the image. Use Download PNG instead.', 'error');
    }
  }

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    // Revoking immediately can cancel the download in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function safeFilename(code, extension) {
    const slug = String(code).replace(/[^A-Za-z0-9_-]/g, '') || 'link';
    return `qr-${slug}.${extension}`;
  }

  async function open(trigger) {
    const code = trigger.dataset.qrCode || '';
    if (!code) return;

    const shortUrl = trigger.dataset.qrUrl || `${window.location.origin}/${code}`;
    const token = readToken();

    if ((onAdminPage || adminOnlyMode) && !token) {
      // Tear down any request still in flight, otherwise it keeps its runId and
      // paints this token prompt over with another link's image.
      generation += 1;
      controller?.abort();
      controller = null;
      resetForNewLink(shortUrl);
      if (!dialog.open) dialog.showModal();
      setStatus(
        onAdminPage
          ? 'Enter the admin token to load QR codes.'
          : 'Unlock link creation first — the QR code uses the same admin token.',
        'error',
      );
      return;
    }

    const runId = ++generation;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;

    resetForNewLink(shortUrl);
    current = { code, token, shortUrl };
    if (!dialog.open) dialog.showModal();

    const pngRequest = requestQr(code, 'png', token, signal);
    const pngPromise = pngRequest.then(async (response) => {
      if (response.status === 401 || response.status === 403) window.dispatchEvent(new CustomEvent('zer0:unauthorized'));
      if (!response.ok) throw new Error(describeFailure(response));
      return response.blob();
    });
    // Attach a no-op rejection handler so a failed fetch does not surface as an
    // unhandled rejection when nothing is awaiting it.
    pngPromise.catch(() => {});

    try {
      const blob = await pngPromise;
      if (runId !== generation) return;
      pngBlob = blob;
      pngUrl = URL.createObjectURL(blob);
      elements.image.src = pngUrl;
      elements.image.alt = `QR code for ${shortUrl}`;
      elements.image.hidden = false;
      elements.placeholder.hidden = true;
      elements.copy.disabled = false;
      elements.downloadPng.disabled = false;
      elements.downloadSvg.disabled = false;
    } catch (error) {
      if (runId !== generation || error.name === 'AbortError') return;
      elements.placeholder.textContent = 'QR code unavailable';
      setStatus(error.message, 'error');
      return;
    }

    if (runId !== generation) return;
    setStatus('QR code ready.', 'success');
  }

  async function downloadSvg() {
    if (!current) return;
    const { code, token } = current;
    const runId = generation;
    elements.downloadSvg.disabled = true;
    try {
      let blob = svgBlob;
      if (!blob) {
        const response = await requestQr(code, 'svg', token, controller?.signal);
        if (response.status === 401 || response.status === 403) window.dispatchEvent(new CustomEvent('zer0:unauthorized'));
        if (!response.ok) throw new Error(describeFailure(response));
        blob = await response.blob();
        // Check before caching, not after: a response that arrives once the
        // dialog has moved to another link must not become that link's SVG.
        if (runId !== generation) return;
        svgBlob = blob;
      }
      download(blob, safeFilename(code, 'svg'));
      setStatus('SVG downloaded.', 'success');
    } catch (error) {
      if (error.name === 'AbortError' || runId !== generation) return;
      setStatus(error.message, 'error');
    } finally {
      if (runId === generation) elements.downloadSvg.disabled = false;
    }
  }

  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const trigger = event.target.closest('[data-qr-code]');
    if (trigger) {
      event.preventDefault();
      open(trigger);
      return;
    }
    const closer = event.target.closest('[data-close-dialog]');
    if (closer && closer.getAttribute('data-close-dialog') === 'qr-dialog' && dialog.open) {
      dialog.close();
    }
  });

  elements.copy.addEventListener('click', copyPng);

  elements.downloadPng.addEventListener('click', () => {
    if (!pngBlob || !current) return;
    download(pngBlob, safeFilename(current.code, 'png'));
    setStatus('PNG downloaded.', 'success');
  });

  elements.downloadSvg.addEventListener('click', downloadSvg);

  let pointerDownOnBackdrop = false;

  dialog.addEventListener('pointerdown', (event) => {
    pointerDownOnBackdrop = event.target === dialog;
  });

  dialog.addEventListener('click', (event) => {
    // Both ends of the click must land on the backdrop. A click's target is the
    // common ancestor of mousedown and mouseup, so selecting the short URL and
    // releasing outside the panel otherwise reports the dialog and closes it.
    if (event.target === dialog && pointerDownOnBackdrop) dialog.close();
    pointerDownOnBackdrop = false;
  });

  dialog.addEventListener('close', () => {
    // Reopening in the same task queues this event after the new open(), so
    // skip teardown while the dialog is open again.
    if (dialog.open) return;
    generation += 1;
    controller?.abort();
    controller = null;
    current = null;
    pngBlob = null;
    svgBlob = null;
    releasePngUrl();
    elements.image.hidden = true;
    elements.image.removeAttribute('src');
    elements.copy.disabled = true;
    elements.downloadPng.disabled = true;
    elements.downloadSvg.disabled = true;
  });
})();

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/**
 * Behavioural coverage for the QR client (src/ui/qr-dialog.js) with no DOM
 * dependency: a small shim supplies the handful of nodes the module touches and
 * a controllable fetch, so the dialog's state machine can be driven directly.
 * The source-text assertions in qr.test.js only prove wiring exists; these tests
 * prove the sequences the review called out (stale responses, token keys,
 * backdrop dismissal, close/reopen) actually behave.
 */
const SOURCE = readFileSync(new URL('../src/ui/qr-dialog.js', import.meta.url), 'utf8');

const flush = async (ticks = 4) => {
  for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.attributes = new Map();
    this.listeners = new Map();
    this.childrenBySelector = new Map();
    this.dataset = {};
    this.children = [];
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.src = '';
    this.alt = '';
    this.className = '';
    this.parent = null;
  }

  get classList() {
    const names = this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (name) => names.includes(name),
    };
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name.startsWith('data-')) {
      this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
    }
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  async fire(type, event = {}) {
    for (const fn of this.listeners.get(type) ?? []) await fn({ target: this, ...event });
  }

  closest(selector) {
    const match = /^\[data-([a-z-]+)\]$/.exec(selector);
    if (!match) return null;
    const key = match[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    return this.dataset[key] === undefined ? null : this;
  }

  append(child) {
    this.children.push(child);
    child.parent = this;
  }

  remove() {
    this.removed = true;
  }

  click() {
    this.clicked = true;
  }

  showModal() {
    this.open = true;
  }

  close() {
    if (!this.open) return;
    this.open = false;
    queueMicrotask(() => this.fire('close', { target: this }));
  }

  querySelector(selector) {
    return this.childrenBySelector.get(selector) ?? null;
  }
}

function buildDialog() {
  const dialog = new FakeElement('dialog');
  for (const selector of ['#qr-title', '#qr-image', '#qr-placeholder', '#qr-link', '#qr-status', '#qr-copy', '#qr-download-png', '#qr-download-svg']) {
    dialog.childrenBySelector.set(selector, new FakeElement('div'));
  }
  dialog.setAttribute('data-qr-dialog', '');
  return dialog;
}

function makeTrigger({ code, url }) {
  const trigger = new FakeElement('button');
  trigger.setAttribute('data-qr-code', code);
  if (url) trigger.setAttribute('data-qr-url', url);
  return trigger;
}

/**
 * Boots the client against a shim. `responses` lets a test hold a request open
 * and answer it later, which is how the stale-response cases are driven.
 */
function boot({ adminOnly = false, onAdminPage = false, tokens = {}, secureContext = false, clipboard = true } = {}) {
  const dialog = buildDialog();
  const store = new Map(Object.entries(tokens));

  const created = [];
  const documentListeners = new Map();
  const body = new FakeElement('body');
  body.className = onAdminPage ? 'admin-page' : 'public-page';
  if (adminOnly) body.setAttribute('data-admin-only', 'true');

  const document = {
    body,
    addEventListener(type, fn) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(fn);
    },
    async fire(type, event) {
      for (const fn of documentListeners.get(type) ?? []) await fn(event);
    },
    createElement(tag) {
      const element = new FakeElement(tag);
      created.push(element);
      return element;
    },
    querySelector(selector) {
      return selector === '#qr-dialog' ? dialog : null;
    },
  };

  const objectUrls = new Map();
  let urlCounter = 0;
  const URLShim = {
    createObjectURL(blob) {
      urlCounter += 1;
      const url = `blob:test/${urlCounter}`;
      objectUrls.set(url, blob);
      return url;
    },
    revokeObjectURL(url) {
      objectUrls.delete(url);
    },
  };

  const requests = [];
  function fetchShim(url, init = {}) {
    const record = { url, headers: init.headers ?? {}, signal: init.signal, ignoreAbort: false };
    requests.push(record);
    record.promise = new Promise((resolve, reject) => {
      record.respond = (status, marker) => resolve({
        ok: status >= 200 && status < 300,
        status,
        blob: async () => ({ marker }),
      });
      init.signal?.addEventListener?.('abort', () => {
        if (!record.ignoreAbort) reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
    return record.promise;
  }

  const dispatched = [];
  const window = {
    location: { origin: 'http://sho.rt' },
    isSecureContext: secureContext,
    dispatchEvent(event) {
      dispatched.push(event.type);
      return true;
    },
    addEventListener() {},
  };

  const copies = [];
  const navigatorShim = clipboard
    ? {
      clipboard: {
        write: async (items) => {
          const [item] = items;
          const blob = await item.getType('image/png');
          copies.push({ types: item.types, marker: blob?.marker });
        },
      },
    }
    : {};

  class ClipboardItemShim {
    constructor(values) {
      this.types = Object.keys(values);
      this.getType = (type) => values[type];
    }
  }

  const localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };

  const context = vm.createContext({
    window,
    document,
    navigator: navigatorShim,
    localStorage,
    Element: FakeElement,
    URL: URLShim,
    fetch: fetchShim,
    AbortController,
    ClipboardItem: clipboard ? ClipboardItemShim : undefined,
    CustomEvent: class CustomEvent {
      constructor(type) {
        this.type = type;
      }
    },
    setTimeout,
    clearTimeout,
    queueMicrotask,
    console,
  });

  new vm.Script(SOURCE, { filename: 'qr-dialog.js' }).runInContext(context);

  const elements = {
    dialog,
    image: dialog.childrenBySelector.get('#qr-image'),
    placeholder: dialog.childrenBySelector.get('#qr-placeholder'),
    link: dialog.childrenBySelector.get('#qr-link'),
    status: dialog.childrenBySelector.get('#qr-status'),
    copy: dialog.childrenBySelector.get('#qr-copy'),
    downloadPng: dialog.childrenBySelector.get('#qr-download-png'),
    downloadSvg: dialog.childrenBySelector.get('#qr-download-svg'),
  };

  return {
    dialog,
    elements,
    requests,
    dispatched,
    copies,
    downloads: created,
    objectUrls,
    click: (trigger) => document.fire('click', { target: trigger, preventDefault() {} }),
    pointer: (type, target) => dialog.fire(type, { target }),
  };
}

test('default public page fetches the public route without a token', async () => {
  const app = boot();
  const trigger = makeTrigger({ code: 'abc123', url: 'http://sho.rt/abc123' });

  const clicked = app.click(trigger);
  await clicked;

  assert.equal(app.requests.length, 1);
  assert.equal(app.requests[0].url, '/qr/abc123?format=png');
  assert.equal(Object.keys(app.requests[0].headers).length, 0, 'the public route must not send a token');

  app.requests[0].respond(200, 'PNG-abc123');
  await flush();

  assert.equal(app.dialog.open, true);
  assert.equal(app.objectUrls.get(app.elements.image.src).marker, 'PNG-abc123');
  assert.equal(app.elements.image.alt, 'QR code for http://sho.rt/abc123');
  assert.equal(app.elements.image.hidden, false);
  assert.equal(app.elements.placeholder.hidden, true);
  assert.equal(app.elements.copy.disabled, false);
  assert.equal(app.elements.downloadPng.disabled, false);
  assert.equal(app.elements.downloadSvg.disabled, false);
  assert.equal(app.elements.status.textContent, 'QR code ready.');
  assert.equal(app.elements.status.dataset.tone, 'success');
  assert.equal(app.copies.length, 0, 'opening the dialog must not touch the clipboard');
});

test('the admin-only create page uses the token public.js actually stored', async () => {
  const app = boot({ adminOnly: true, onAdminPage: false, tokens: { 'zer0:createAdminToken': 'creator-secret' } });
  const trigger = makeTrigger({ code: 'abc123', url: 'http://sho.rt/abc123' });

  await app.click(trigger);

  assert.equal(app.requests.length, 1, 'the create page must not be blocked by the missing dashboard key');
  assert.equal(app.requests[0].url, '/api/admin/qr/abc123?format=png');
  assert.equal(app.requests[0].headers['X-Admin-Token'], 'creator-secret');

  app.requests[0].respond(200, 'PNG-abc123');
  await flush();
  assert.equal(app.elements.downloadPng.disabled, false);
});

test('the dashboard keeps preferring its own token key', async () => {
  const app = boot({
    onAdminPage: true,
    tokens: { 'zer0:adminToken': 'dashboard-secret', 'zer0:createAdminToken': 'stale-creator' },
  });

  await app.click(makeTrigger({ code: 'abc123' }));

  assert.equal(app.requests[0].headers['X-Admin-Token'], 'dashboard-secret');
});

test('a missing token opens the dialog and explains why, without fetching', async () => {
  const app = boot({ onAdminPage: true });

  await app.click(makeTrigger({ code: 'abc123' }));
  await flush();

  assert.equal(app.requests.length, 0);
  assert.equal(app.dialog.open, true);
  assert.match(app.elements.status.textContent, /Enter the admin token/);
  assert.equal(app.elements.status.dataset.tone, 'error');
  assert.equal(app.elements.downloadPng.disabled, true);
  assert.equal(app.elements.downloadSvg.disabled, true);
});

test('a stale response cannot repaint the dialog or the download for a newer link', async () => {
  const app = boot({ onAdminPage: true, tokens: { 'zer0:adminToken': 'secret' } });

  await app.click(makeTrigger({ code: 'aaa' }));
  await app.click(makeTrigger({ code: 'bbb' }));

  assert.equal(app.requests.length, 2);
  app.requests[1].respond(200, 'PNG-bbb');
  await flush();

  app.requests[0].respond(200, 'PNG-aaa');
  await flush();

  assert.equal(app.objectUrls.get(app.elements.image.src).marker, 'PNG-bbb');
  assert.equal(app.elements.image.alt, 'QR code for http://sho.rt/bbb');

  await app.elements.downloadPng.fire('click');
  const anchor = app.downloads.at(-1);
  assert.equal(anchor.download, 'qr-bbb.png');
  assert.equal(app.objectUrls.get(anchor.href).marker, 'PNG-bbb');
});

test('Copy PNG writes the shown image, and only when asked', async () => {
  const app = boot({ secureContext: true });
  await app.click(makeTrigger({ code: 'abc123', url: 'http://sho.rt/abc123' }));
  app.requests[0].respond(200, 'PNG-abc123');
  await flush();

  assert.equal(app.copies.length, 0, 'a successful load must not copy anything by itself');

  await app.elements.copy.fire('click');
  await flush();

  assert.equal(app.copies.length, 1);
  assert.deepEqual([...app.copies[0].types], ['image/png']);
  assert.equal(app.copies[0].marker, 'PNG-abc123', 'the copied bytes must be the QR the user is looking at');
  assert.equal(app.elements.status.textContent, 'PNG copied to the clipboard.');
  assert.equal(app.elements.status.dataset.tone, 'success');
  assert.equal(app.elements.copy.textContent, 'Copied');
});

test('Copy PNG explains itself when the browser cannot write images', async () => {
  const app = boot({ secureContext: false });
  await app.click(makeTrigger({ code: 'abc123', url: 'http://sho.rt/abc123' }));
  app.requests[0].respond(200, 'PNG-abc123');
  await flush();

  await app.elements.copy.fire('click');
  await flush();

  assert.equal(app.copies.length, 0);
  assert.match(app.elements.status.textContent, /cannot put images on the clipboard/i);
  assert.equal(app.elements.status.dataset.tone, 'error');
});

test('closing and reopening in the same task keeps the new run alive', async () => {
  const app = boot({ onAdminPage: true, tokens: { 'zer0:adminToken': 'secret' } });

  await app.click(makeTrigger({ code: 'aaa' }));
  app.dialog.close();
  await app.click(makeTrigger({ code: 'bbb' }));

  app.requests[1].respond(200, 'PNG-bbb');
  await flush(6);

  assert.equal(app.dialog.open, true);
  assert.equal(app.elements.image.hidden, false, 'the queued close event must not tear down the reopened dialog');
  assert.equal(app.objectUrls.get(app.elements.image.src).marker, 'PNG-bbb');
  assert.equal(app.elements.downloadPng.disabled, false);
});

test('a superseded SVG response is never cached for the next link', async () => {
  const app = boot({ onAdminPage: true, tokens: { 'zer0:adminToken': 'secret' } });

  await app.click(makeTrigger({ code: 'aaa' }));
  app.requests[0].respond(200, 'PNG-aaa');
  await flush();

  // Not awaited: the handler stays pending until the SVG response arrives.
  app.elements.downloadSvg.fire('click');
  await flush(2);
  const svgRequestA = app.requests.at(-1);
  assert.match(svgRequestA.url, /format=svg/);
  // Simulate a body read that completed before the abort could reach it.
  svgRequestA.ignoreAbort = true;

  app.dialog.close();
  await app.click(makeTrigger({ code: 'bbb' }));
  const pngRequestB = app.requests.at(-1);
  pngRequestB.respond(200, 'PNG-bbb');
  await flush();

  svgRequestA.respond(200, 'SVG-aaa');
  await flush(6);

  app.elements.downloadSvg.fire('click');
  await flush(2);
  const svgRequests = app.requests.filter((r) => r.url.includes('format=svg'));
  assert.equal(svgRequests.at(-1), svgRequests[1], 'link B must fetch its own SVG instead of reusing link A bytes');
  assert.match(svgRequests[1].url, /bbb/);

  svgRequests[1].respond(200, 'SVG-bbb');
  await flush();

  const anchor = app.downloads.at(-1);
  assert.equal(anchor.download, 'qr-bbb.svg');
  assert.equal(app.objectUrls.get(anchor.href).marker, 'SVG-bbb');
});

test('backdrop dismissal requires the press to start on the backdrop', async () => {
  const app = boot({ onAdminPage: true, tokens: { 'zer0:adminToken': 'secret' } });
  await app.click(makeTrigger({ code: 'abc123' }));
  app.requests[0].respond(200, 'PNG-abc123');
  await flush();

  // Selecting the short URL and releasing outside the panel.
  await app.pointer('pointerdown', app.elements.image);
  await app.pointer('click', app.dialog);
  assert.equal(app.dialog.open, true, 'a drag that ends on the backdrop must not close the dialog');

  await app.pointer('pointerdown', app.dialog);
  await app.pointer('click', app.dialog);
  await flush();
  assert.equal(app.dialog.open, false);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { createObserver } from '@agentvisa.net/sdk/observe';
import { startObserve } from '../observe-browser.mjs';
import { schemas } from '../observe-signals.mjs';

const ACTIONS = ['basket.add', 'basket.remove', 'order.place'];
const VIEWS = ['catalog', 'basket'];
const HINTS = ['mouseTeleport', 'untrusted', 'programmaticFill', 'uaDataMismatch', 'latency', 'webdriver'];
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const BRANDS = [{ brand: 'Not_A Brand', version: '99' }, { brand: 'Chromium', version: '143' }, { brand: 'Google Chrome', version: '143' }];

class Target {
  listeners = new Map();
  addEventListener(type, fn, { signal } = {}) {
    if (signal?.aborted) return;
    const list = this.listeners.get(type) ?? new Set();
    list.add(fn);
    this.listeners.set(type, list);
    signal?.addEventListener('abort', () => list.delete(fn), { once: true });
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  fire(type, props = {}) {
    for (const fn of [...this.listeners.get(type) ?? []]) fn({ type, isTrusted: true, ...props });
  }
  get count() { return [...this.listeners.values()].reduce((n, list) => n + list.size, 0); }
}
function element(tagName, action, parent = null) {
  return {
    tagName, parentElement: parent, dataset: action ? { avAction: action } : {}, disabled: false, autofill: false, form: null,
    validity: { valueMissing: false }, selectors: [':autofill', ':-webkit-autofill'],
    closest(selector) {
      assert.equal(selector, '[data-av-action]');
      for (let n = this; n; n = n.parentElement) if (n.dataset.avAction) return n;
      return null;
    },
    // Like a browser, an unsupported pseudo-class throws instead of returning false.
    matches(selector) {
      if (this.selectors.includes(selector)) return this.autofill;
      throw new SyntaxError(selector);
    },
    getBoundingClientRect() { throw new Error('no synchronous layout'); }
  };
}

const saved = {};
for (const name of ['document', 'window', 'location', 'navigator', 'MutationObserver', 'fetch']) {
  saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
}
function restore() {
  for (const [name, descriptor] of Object.entries(saved)) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
  delete performance.now;
}

// A permitted shop with the real ingestion endpoint and a minimal DOM driven by explicit event properties.
// `page` opts in to every hint: literal true, hint version 1 and a fresh abort signal.
async function page(t, settings = {}) {
  const controller = new AbortController();
  const p = await open(t, { hints: true, version: 1, signal: controller.signal, ...settings });
  return Object.assign(p, { controller });
}
async function open(t, { hints, version, signal, consent = true, gpc = false, ua = CHROME, uaData = { brands: BRANDS, mobile: false, platform: 'Windows' },
  webdriver = false, observer: mutations = true, present = ['basket.add', 'basket.remove'], start = 0 } = {}) {
  const server = createServer((req, res) => { if (!observer.handle(req, res)) res.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const observer = createObserver({
    site: 'market', database: ':memory:', origin, browser: true, consent: () => true, session: () => 'visit', actions: ACTIONS, views: VIEWS
  });
  const body = element('BODY');
  const form = element('FORM', 'order.place', body);
  const email = element('INPUT', null, form);
  const terms = element('INPUT', null, form);
  const place = element('BUTTON', 'order.place', form);
  const search = element('FORM', null, body);
  const query = element('INPUT', null, search);
  email.form = terms.form = place.form = form;
  query.form = search;
  const nodes = { body, form, email, terms, place, search, query,
    add: element('BUTTON', 'basket.add', body), remove: element('BUTTON', 'basket.remove', body), other: element('BUTTON', 'basket.add', body) };
  const shown = new Set(present);
  const document = Object.assign(new Target(), {
    hidden: false, body, documentElement: body,
    querySelectorAll(selector) {
      assert.equal(selector, '[data-av-action]');
      return Object.values(nodes).filter(n => shown.has(n.dataset.avAction));
    }
  });
  const window = new Target();
  const location = { origin, hash: '' };
  const navigator = { userAgent: ua, webdriver, globalPrivacyControl: gpc, ...(uaData ? { userAgentData: uaData } : {}) };
  const observers = new Set();
  class MutationObserver {
    constructor(callback) { this.callback = callback; }
    observe(target, options) { assert.equal(target, body); assert.deepEqual(options, { childList: true, subtree: true }); observers.add(this); }
    disconnect() { observers.delete(this); }
  }
  const batches = [];
  const statuses = [];
  const realFetch = saved.fetch.value;
  const globals = { document, window, location, navigator, fetch: async (url, init) => {
    const batch = JSON.parse(init.body);
    batches.push(batch);
    const response = await realFetch(url, { method: 'POST', body: init.body, headers: { 'content-type': 'application/json', origin } });
    statuses.push(response.status);
    return response;
  } };
  if (mutations) globals.MutationObserver = MutationObserver;
  else delete globalThis.MutationObserver;
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const clock = { t: start };
  performance.now = () => clock.t;
  const state = { consent };
  const options = { permitted: () => state.consent, actions: ACTIONS, views: VIEWS, view: () => location.hash === '#basket' ? 'basket' : 'catalog' };
  if (hints !== undefined) options.automationHints = hints;
  if (version !== undefined) options.hintVersion = version;
  if (signal !== undefined) options.signal = signal;
  const tel = startObserve(options);
  t.after(() => { tel.stop(); server.close(); observer.close(); restore(); });
  const click = (node, props = {}) => document.fire('click', { target: node, pointerType: 'mouse', detail: 1, ...props });
  return {
    tel, observer, nodes, document, window, location, navigator, state, clock, batches, statuses, observers, shown,
    // A pointermove ending over `target`; `samples` > 1 models a busy page coalescing a path into one event.
    // `start` reports a movement whose starting point is over that element in the current layout.
    click, move: (target = body, samples, start) => {
      document.elementFromPoint = (x, y) => { assert.deepEqual([x, y], [37, 50]); return start; };
      document.fire('pointermove', { target, pointerType: 'mouse', ...(samples ? { getCoalescedEvents: () => Array(samples).fill({}) } : {}),
        ...(start ? { clientX: 40, clientY: 46, movementX: 3, movementY: -4 } : {}) });
    },
    key: target => document.fire('keydown', { target }),
    input: (target, props = {}) => document.fire('input', { target, inputType: 'insertText', isComposing: false, ...props }),
    submit: (props = {}) => document.fire('submit', { target: form, ...props }),
    reveal: node => { shown.add(node.dataset.avAction); for (const o of [...observers]) o.callback([{ type: 'childList', target: body, addedNodes: [node] }], o); },
    // Mount a new element for an action, directly or inside a fresh unmapped container.
    replace(action, { nested = false } = {}) {
      const node = element('BUTTON', action, body);
      const container = nested ? element('DIV', null, body) : node;
      if (nested) { node.parentElement = container; container.querySelectorAll = () => [node]; }
      for (const o of [...observers]) o.callback([{ type: 'childList', target: body, addedNodes: [container] }], o);
      return node;
    },
    navigate: hash => { location.hash = hash; window.fire('hashchange'); },
    async sent() {
      await tel.flush();
      assert.ok(statuses.every(s => s === 204), `ingestion refused: ${statuses}`);
      return batches.flat();
    }
  };
}
// Every test here exercises the shipped, generated module. This one pins it to the readable source.
test('the shipped browser module is the fresh build of its readable source, standalone, served as is and within 6,731 bytes', async t => {
  const { buildObserveBrowser, OUTPUT } = await import('../scripts/build-observe-browser.mjs');
  const shipped = readFileSync(OUTPUT, 'utf8');
  assert.equal(shipped, await buildObserveBrowser(), 'stale observe-browser.mjs: run `npm run build:browser` in packages/sdk');
  assert.ok(Buffer.byteLength(shipped) <= 6731, `${Buffer.byteLength(shipped)} bytes`);
  assert.doesNotMatch(shipped, /\bimport\b|\brequire\(/);
  assert.match(shipped, /export\s*\{\s*\w+ as startObserve\s*\}/);
  assert.equal((await import('@agentvisa.net/sdk/observe/browser')).startObserve, startObserve);
  const p = await open(t, { consent: false });
  const response = await saved.fetch.value(new URL('/_observe/browser.js', p.location.origin));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/javascript/);
  assert.equal(await response.text(), shipped);
});

const hintsOf = event => Object.fromEntries(HINTS.filter(k => k in event).map(k => [k, event[k]]));
const activations = events => events.filter(e => e.kind === 'activate').map(hintsOf);

test('hints need literal automationHints true; disabled hints keep the plain permitted telemetry', async t => {
  for (const hints of [undefined, false, 'true', 1, {}]) {
    await t.test(String(hints), async t => {
      const p = await page(t, { hints, webdriver: true, ua: CHROME.replace('Windows NT 10.0; Win64; x64', 'Macintosh; Intel Mac OS X 10_15_7') });
      p.click(p.nodes.add, { isTrusted: false });
      p.click(p.nodes.remove);
      p.input(p.nodes.email);
      p.clock.t = 100;
      p.submit({ isTrusted: false });
      const events = await p.sent();
      assert.deepEqual(events.map(e => e.kind), ['view', 'activate', 'activate', 'submit']);
      assert.deepEqual(events.map(hintsOf), [{}, {}, {}, {}]);
      assert.equal(p.document.listeners.has('pointermove') || p.document.listeners.has('keydown') || p.document.listeners.has('input'), false);
      assert.equal(p.observers.size, 0);
    });
  }
});

test('automationHints true without both hintVersion 1 and an AbortSignal keeps the legacy WebDriver-only meaning', async t => {
  const duck = { aborted: false, addEventListener() {} };
  const cases = { 'legacy option alone': {}, 'version without signal': { version: 1 }, 'signal without version': { signal: new AbortController().signal },
    'string version': { version: '1', signal: new AbortController().signal }, 'other version': { version: 2, signal: new AbortController().signal },
    'signal-like object': { version: 1, signal: duck } };
  for (const [name, settings] of Object.entries(cases)) {
    await t.test(name, async t => {
      const p = await open(t, { hints: true, webdriver: true, ua: CHROME.replace('Windows NT 10.0; Win64; x64', 'Macintosh; Intel Mac OS X 10_15_7'), ...settings });
      p.click(p.nodes.add, { isTrusted: false });
      p.click(p.nodes.remove);
      p.input(p.nodes.email);
      p.clock.t = 100;
      p.submit({ isTrusted: false });
      const events = await p.sent();
      assert.deepEqual(events.map(e => e.kind), ['view', 'activate', 'activate', 'submit']);
      assert.deepEqual(events.map(hintsOf), [{ webdriver: true }, {}, {}, {}]);
      assert.equal(['pointermove', 'keydown', 'keyup', 'input'].some(type => p.document.listeners.has(type)), false);
      assert.equal(p.observers.size, 0);
    });
  }
  const p = await open(t, { hints: false, version: 1, signal: new AbortController().signal, webdriver: true });
  assert.deepEqual((await p.sent()).map(hintsOf), [{}]);
});

// Runs `steps` on a fresh page and returns the mouseTeleport flag of every activation in order.
async function teleports(t, steps) {
  const p = await page(t);
  steps(p, p.nodes);
  const events = await p.sent();
  assert.doesNotMatch(JSON.stringify(p.batches), /pointer|detail|clientX|screenX|movement|coalesced/i);
  return events.filter(e => e.kind === 'activate').map(e => e.mouseTeleport ?? false);
}

test('mouseTeleport marks a trusted mouse click whose pointer arrived on the control in one jump', async t => {
  // Playwright, Puppeteer and WebDriver send exactly one pointermove to the target, then click.
  assert.deepEqual(await teleports(t, (p, { add }) => { p.move(add); p.click(add); }), [true]);
  assert.deepEqual(await teleports(t, (p, { add, remove }) => {
    p.move(add); p.click(add);
    p.move(remove); p.click(remove); // the next scripted action jumps again
    p.move(add); p.click(add);
  }), [true, true, true]);
  // A distinct control with the same action name, and a landing on a child inside the control.
  assert.deepEqual(await teleports(t, (p, { add, other }) => {
    p.click(add);
    p.move(other); p.click(other);
    p.move(element('SPAN', null, add)); p.click(add);
  }), [false, true, true]);
  // Pointer state is physical, so a route change between the jump and the click does not clear it.
  assert.deepEqual(await teleports(t, (p, { add }) => { p.move(add); p.navigate('#basket'); p.click(add); }), [true]);
  // With a reported movement, the start is whatever is under the previous position now.
  assert.deepEqual(await teleports(t, (p, { add, remove, body }) => {
    p.click(add);
    p.move(remove, undefined, add); p.click(remove);
    p.move(add, undefined, body); p.click(add);
  }), [false, true, true]);
});

test('mouseTeleport never marks a human path, a stationary pointer or a non-mouse activation', async t => {
  const cases = {
    'first click with a resting pointer': (p, { add }) => p.click(add),
    'repeated clicks on the same control, stationary pointer': (p, { add }) => { p.click(add); p.click(add); p.click(add); },
    'repeated clicks with a one-event jiggle inside the control': (p, { add }) => { p.click(add); p.move(add); p.click(add); },
    'multi-step human path': (p, { add, remove }) => { p.click(add); p.move(); p.move(); p.move(add); p.move(remove); p.move(remove); p.click(remove); },
    'fast expert path, two events': (p, { add, remove }) => { p.click(add); p.move(); p.move(remove); p.click(remove); },
    'path coalesced into one event by a busy page': (p, { add, remove }) => { p.click(add); p.move(remove, 6); p.click(remove); },
    'trackpad glide then tap-to-click': (p, { add, remove }) => { p.click(add); for (let i = 0; i < 4; i++) p.move(remove); p.click(remove); },
    'trackpad tap-to-click without movement': (p, { remove }) => p.click(remove),
    'layout shift moves a different control under a still pointer': (p, { add, remove }) => { p.click(add); p.click(remove); },
    'layout shift after the jump puts another control under the pointer': (p, { add, remove }) => { p.move(add); p.click(remove); },
    'element appearing under a still pointer': p => { p.click(p.nodes.add); p.click(p.replace('basket.remove')); },
    'one-event nudge after a layout shift put another control under the pointer': (p, { add, remove }) => {
      p.click(add); p.move(remove, undefined, remove); p.click(remove);
    },
    'one-event nudge after a control appeared under the pointer': p => {
      p.click(p.nodes.add);
      const fresh = p.replace('basket.remove');
      p.move(fresh, undefined, fresh); p.click(fresh);
    },
    'new view under a still pointer': (p, { add, remove }) => { p.click(add); p.navigate('#basket'); p.click(remove); },
    'single move that lands elsewhere': (p, { add }) => { p.move(); p.click(add); },
    'keyboard activation, unspecified pointer': (p, { add }) => { p.move(add); p.click(add, { detail: 0, pointerType: '' }); },
    'keyboard or screen reader activation reported as mouse': (p, { add }) => { p.move(add); p.click(add, { detail: 0 }); },
    touch: (p, { add }) => { p.move(add); p.click(add, { pointerType: 'touch' }); },
    pen: (p, { add }) => { p.move(add); p.click(add, { pointerType: 'pen' }); },
    'missing pointerType': (p, { add }) => { p.move(add); p.click(add, { pointerType: undefined }); },
    untrusted: (p, { add }) => { p.move(add); p.click(add, { isTrusted: false }); },
    'begin()': (p, { add }) => { p.move(add); p.tel.begin('basket.add'); }
  };
  for (const [name, steps] of Object.entries(cases)) {
    await t.test(name, async t => {
      const flags = await teleports(t, steps);
      assert.ok(flags.length > 0);
      assert.deepEqual(flags, flags.map(() => false));
    });
  }
  // A non-mouse or unmapped click is still a new starting point: the next one-move arrival counts from it.
  assert.deepEqual(await teleports(t, (p, { add, remove, body }) => {
    p.move(add); p.click(add, { pointerType: 'touch' }); p.click(remove);
    p.move(body); p.click(body); p.move(remove); p.click(remove);
  }), [false, false, true]);
});

test('untrusted only on an explicitly untrusted delegated activation or submit, never on begin', async t => {
  const p = await page(t);
  p.clock.t = 20000;
  p.click(p.nodes.add, { isTrusted: false, pointerType: '', detail: 0 });
  p.click(p.nodes.add, { isTrusted: true });
  p.click(p.nodes.add, { isTrusted: undefined });
  p.tel.begin('basket.remove');
  p.click(p.nodes.body, { isTrusted: false });
  p.submit({ isTrusted: false });
  p.submit({ isTrusted: true });
  const events = await p.sent();
  assert.deepEqual(events.filter(e => e.kind !== 'view').map(e => [e.kind, e.untrusted ?? false]),
    [['activate', true], ['activate', false], ['activate', false], ['activate', false], ['submit', true], ['submit', false]]);
});

test('programmaticFill marks a mapped submit after text input without a keydown and suppresses known benign paths', async t => {
  const fill = async (t, steps) => {
    const p = await page(t);
    steps(p);
    p.clock.t = 20000;
    p.submit();
    return (await p.sent()).find(e => e.kind === 'submit').programmaticFill ?? false;
  };
  assert.equal(await fill(t, p => p.input(p.nodes.email)), true);
  assert.equal(await fill(t, p => p.input(p.nodes.email, { inputType: 'deleteContentBackward' })), true);
  assert.equal(await fill(t, p => { p.key(p.nodes.email); p.input(p.nodes.email); }), false);
  assert.equal(await fill(t, p => { p.key(p.nodes.email); p.input(p.nodes.email); p.input(p.nodes.email); }), true);
  assert.equal(await fill(t, p => { p.key(p.nodes.terms); p.input(p.nodes.email); }), true);
  for (const inputType of ['insertFromPaste', 'insertFromDrop', 'insertReplacementText', 'insertCompositionText', 'deleteByCut', 'historyUndo', undefined]) {
    assert.equal(await fill(t, p => p.input(p.nodes.email, { inputType })), false, inputType);
  }
  assert.equal(await fill(t, p => p.input(p.nodes.email, { isComposing: true })), false);
  assert.equal(await fill(t, p => { p.nodes.email.autofill = true; p.input(p.nodes.email); }), false);
  // Autofill is detected whichever pseudo-class the browser supports; an unsupported one never throws.
  for (const selectors of [[':autofill'], [':-webkit-autofill']]) {
    assert.equal(await fill(t, p => Object.assign(p.nodes.email, { autofill: true, selectors }) && p.input(p.nodes.email)), false, selectors[0]);
    assert.equal(await fill(t, p => Object.assign(p.nodes.email, { selectors }) && p.input(p.nodes.email)), true, selectors[0]);
  }
  assert.equal(await fill(t, p => Object.assign(p.nodes.email, { autofill: true, selectors: [] }) && p.input(p.nodes.email)), true);
  assert.equal(await fill(t, p => p.input(p.nodes.query)), false);
  assert.equal(await fill(t, p => p.input(p.nodes.body)), false);
  assert.equal(await fill(t, () => {}), false);

  const p = await page(t);
  p.input(p.nodes.email);
  p.submit();
  p.submit();
  const submits = (await p.sent()).filter(e => e.kind === 'submit');
  assert.deepEqual(submits.map(e => e.programmaticFill ?? false), [true, false]);
  assert.doesNotMatch(JSON.stringify(p.batches), /insertText|keydown|INPUT/);
});

test('uaDataMismatch is one bit on mapped views for clear local contradictions only', async t => {
  const mac = CHROME.replace('Windows NT 10.0; Win64; x64', 'Macintosh; Intel Mac OS X 10_15_7');
  const linux = CHROME.replace('Windows NT 10.0; Win64; x64', 'X11; Linux x86_64');
  const android = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';
  const firefox = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0';
  const safari = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  const data = (platform, brands = BRANDS) => ({ brands, mobile: false, platform });
  const cases = [
    [CHROME, data('Windows'), false],
    [mac, data('macOS'), false],
    [android, { ...data('Android'), mobile: true }, false],
    [linux, data('Android'), false], // Android desktop-site mode
    [CHROME.replace('Windows NT 10.0; Win64; x64', 'X11; CrOS x86_64 14541.0.0'), data('Chrome OS'), false],
    [CHROME, data(''), false], // reduced platform
    [CHROME, data('Windows', []), false],
    [CHROME, null, false],
    [firefox, null, false],
    [CHROME.replace('Chrome/', 'HeadlessChrome/'), data('Windows'), false],
    ['MyApp/1.0', data('Windows'), false], // custom compatibility string
    [mac, data('Windows'), true],
    [CHROME, data('macOS'), true],
    [firefox, data('Windows'), true],
    [safari, data('macOS'), true],
    [CHROME, data('Windows', [{ brand: 'Chromium', version: '' }]), false],
    [CHROME.replace('Chrome/143', 'Chrome/120'), data('Windows'), true],
    // Product tokens only match at real word boundaries: "Machine" is not "Mac".
    [`${android} Machine/1.0`, { ...data('Android'), mobile: true }, false],
    [`${CHROME} Machine/1.0`, data('Windows'), false],
    [`${android} Machine/1.0`, data('Windows'), true]
  ];
  for (const [ua, uaData, expected] of cases) {
    await t.test(`${ua} ${JSON.stringify(uaData)}`, async t => {
      const p = await page(t, { ua, uaData });
      p.navigate('#basket');
      p.click(p.nodes.add);
      const events = await p.sent();
      assert.deepEqual(events.map(e => e.uaDataMismatch ?? false), [expected, expected, false]);
      assert.doesNotMatch(JSON.stringify(events), /Chromium|Chrome|Windows|mac|brand|platform/);
    });
  }
  const p = await page(t, { ua: 42, uaData: { get brands() { throw new Error('blocked'); } } });
  assert.deepEqual((await p.sent()).map(e => [e.kind, e.uaDataMismatch ?? false]), [['view', false]]);
});

test('latency is a coarse bucket from mount or a mapped reveal to an actual mapped activation or submit', async t => {
  const p = await page(t, { present: ['basket.add'] });
  const at = [249, 250, 999, 1000, 2999, 3000, 10000, 10001];
  for (const t of at) { p.clock.t = t; p.click(p.nodes.add, { pointerType: 'touch' }); }
  p.clock.t = 10001;
  p.click(p.nodes.remove, { pointerType: 'touch' }); // never seen appearing
  p.tel.begin('basket.add');
  p.clock.t = 11000;
  p.reveal(p.nodes.remove);
  p.reveal(p.nodes.form);
  p.clock.t = 11300;
  p.click(p.nodes.remove, { pointerType: 'touch' });
  p.reveal(p.nodes.remove); // a later re-render keeps the first reveal
  p.clock.t = 12100;
  p.submit();
  p.clock.t = 20000;
  p.navigate('#basket');
  p.clock.t = 20100;
  p.click(p.nodes.add, { pointerType: 'touch' }); // present after navigation
  p.shown.delete('order.place');
  p.navigate('');
  p.clock.t = 40000;
  p.submit(); // not present after navigation, no reveal yet
  const events = (await p.sent()).filter(e => e.kind !== 'view');
  assert.deepEqual(events.map(e => [e.kind, e.latency]), [
    ...['lt250ms', '250ms_1s', '250ms_1s', '1s_3s', '1s_3s', '3s_10s', '3s_10s', 'gt10s'].map(l => ['activate', l]),
    ['activate', undefined], ['activate', undefined], ['activate', '250ms_1s'], ['submit', '1s_3s'], ['activate', 'lt250ms'], ['submit', undefined]
  ]);
});

test('latency lt250ms is reachable for a control revealed after startup', async t => {
  const p = await page(t, { present: [] });
  p.clock.t = 30000;
  p.reveal(p.nodes.add);
  p.clock.t = 30249;
  p.click(p.nodes.add);
  p.clock.t = 31000;
  p.reveal(p.nodes.form);
  p.clock.t = 31100;
  p.submit();
  const events = (await p.sent()).filter(e => e.kind !== 'view');
  assert.deepEqual(events.map(e => [e.kind, e.latency]), [['activate', 'lt250ms'], ['submit', 'lt250ms']]);
});

test('latency counts from the observed start, never from time before permission', async t => {
  const p = await page(t, { start: 30000 });
  p.clock.t = 30050;
  p.click(p.nodes.add);
  assert.deepEqual((await p.sent()).filter(e => e.kind === 'activate').map(e => e.latency), ['lt250ms']);
});

test('reveal times belong to the element, so a direct or nested replacement never inherits an earlier clock', async t => {
  const p = await page(t, { present: ['basket.add'] });
  p.clock.t = 15000;
  const direct = p.replace('basket.add');
  const nested = p.replace('basket.add', { nested: true });
  p.reveal(p.nodes.add); // re-rendering the original element keeps its first reveal
  p.clock.t = 15050;
  p.click(direct, { pointerType: 'touch' });
  p.click(nested, { pointerType: 'touch' });
  p.click(p.nodes.add, { pointerType: 'touch' });
  const events = (await p.sent()).filter(e => e.kind === 'activate');
  assert.deepEqual(events.map(e => e.latency), ['lt250ms', undefined, 'gt10s']);
});

test('a view change clears pending fill and keydown state', async t => {
  const p = await page(t);
  p.input(p.nodes.email);
  p.navigate('#basket');
  p.submit();
  p.key(p.nodes.email);
  p.navigate('');
  p.input(p.nodes.email);
  p.submit();
  assert.deepEqual((await p.sent()).filter(e => e.kind === 'submit').map(e => e.programmaticFill ?? false), [false, true]);
});

test('every route change clears fill, keydown, click and timing state, even when the view name repeats', async t => {
  const routes = {
    'explicit navigate()': p => p.tel.navigate(),
    'hash change to the same view': p => p.navigate('#details'),
    popstate: p => p.window.fire('popstate')
  };
  for (const [name, route] of Object.entries(routes)) {
    await t.test(name, async t => {
      const p = await page(t);
      p.input(p.nodes.email);
      route(p);
      p.submit(); // the earlier change was on another route
      p.key(p.nodes.email);
      route(p);
      p.input(p.nodes.email); // the keydown was on another route
      p.submit();
      p.click(p.nodes.add);
      route(p);
      p.click(p.nodes.remove); // the earlier click was on another route
      p.clock.t = 20000;
      route(p);
      p.clock.t = 20050;
      p.click(p.nodes.add, { pointerType: 'touch' }); // present elements count from this route
      const events = await p.sent();
      assert.deepEqual(events.filter(e => e.kind === 'view').map(e => e.action), ['catalog']);
      assert.deepEqual(events.filter(e => e.kind === 'submit').map(e => e.programmaticFill ?? false), [false, true]);
      assert.deepEqual(events.filter(e => e.kind === 'activate').map(e => [e.mouseTeleport ?? false, e.latency]),
        [[false, 'lt250ms'], [false, 'lt250ms'], [false, 'lt250ms']]);
    });
  }
});

test('keydown pairs only with an input on the same mapped field before keyup', async t => {
  const p = await page(t);
  p.key(p.nodes.email);
  p.document.fire('keyup', { target: p.nodes.email });
  p.input(p.nodes.email);
  p.submit();
  p.key(p.nodes.query); // unmapped field clears, never retained
  p.input(p.nodes.email);
  p.submit();
  assert.deepEqual((await p.sent()).filter(e => e.kind === 'submit').map(e => e.programmaticFill ?? false), [true, true]);
});

test('every hint listener polls permission and privacy, and refusal discards the queue before permission returns', async t => {
  // [name, step while permitted, step during refusal]; the queue already holds a view and a click.
  const probes = [
    ['keydown', () => {}, p => p.key(p.nodes.email)],
    ['keydown on an unmapped field', () => {}, p => p.key(p.nodes.query)],
    ['keyup', () => {}, p => p.document.fire('keyup', { target: p.nodes.email })],
    ['first pointermove', () => {}, p => p.move()],
    ['repeated pointermove', p => p.move(), p => p.move()],
    ['input', () => {}, p => p.input(p.nodes.email)],
    ['input after a permitted keydown', p => p.key(p.nodes.email), p => p.input(p.nodes.email)],
    ['input on an unmapped field', () => {}, p => p.input(p.nodes.query)],
    ['click on an unmapped element', () => {}, p => p.click(p.nodes.body)],
    ['reveal', () => {}, p => p.reveal(p.nodes.place)],
    ['unmapped mutation', () => {}, p => p.reveal(p.nodes.body)],
    ['flush', () => {}, p => p.tel.flush()]
  ];
  for (const [name, before, during] of probes) {
    for (const end of ['withdraw', 'gpc']) {
      await t.test(`${name} ${end}`, async t => {
        const p = await page(t);
        p.click(p.nodes.add);
        before(p);
        if (end === 'withdraw') p.state.consent = false;
        else p.navigator.globalPrivacyControl = true;
        await during(p);
        assert.equal(p.document.count + p.window.count + p.observers.size, 0);
        p.state.consent = true;
        p.navigator.globalPrivacyControl = false;
        p.click(p.nodes.add);
        await p.tel.flush();
        assert.equal(p.batches.length, 0);
      });
    }
  }
  let calls = 0;
  const p = await page(t);
  const permitted = Object.getOwnPropertyDescriptor(p.state, 'consent');
  Object.defineProperty(p.state, 'consent', { configurable: true, get() { calls++; return permitted.value; } });
  for (let i = 0; i < 50; i++) p.move();
  p.document.fire('keydown', { target: p.nodes.body });
  p.document.fire('keyup', { target: p.nodes.body });
  assert.equal(calls, 52);
});

test('an abort signal stops the instance synchronously without stop() or any further input', async t => {
  for (const mode of ['hints', 'plain']) {
    await t.test(mode, async t => {
      const controller = new AbortController();
      const p = mode === 'hints' ? await page(t, { signal: controller.signal }) : await open(t, { signal: controller.signal });
      p.click(p.nodes.add);
      p.input(p.nodes.email);
      assert.ok(p.document.count > 0);
      controller.abort();
      assert.equal(p.document.count + p.window.count + p.observers.size, 0);
      assert.equal(p.tel.attempt('basket.add'), undefined);
      p.click(p.nodes.add);
      p.submit();
      p.tel.navigate();
      assert.equal(p.tel.begin('basket.remove'), undefined);
      await p.tel.flush();
      assert.equal(p.batches.length, 0);
      assert.deepEqual(p.tel.stats, { dropped: 0, delivered: 0 });
    });
  }
  for (const mode of ['hints', 'plain']) {
    await t.test(`already aborted, ${mode}`, async t => {
      const signal = AbortSignal.abort();
      const p = mode === 'hints' ? await page(t, { signal }) : await open(t, { signal });
      assert.equal(p.document.count + p.window.count + p.observers.size, 0);
      p.click(p.nodes.add);
      assert.equal(p.tel.begin('basket.add'), undefined);
      await p.tel.flush();
      assert.equal(p.batches.length, 0);
    });
  }
});

test('latency abstains without a clock or MutationObserver and never breaks plain events', async t => {
  const p = await page(t, { observer: false, present: [] });
  p.reveal(p.nodes.add);
  p.click(p.nodes.add);
  performance.now = undefined;
  p.navigate('#basket');
  p.click(p.nodes.add);
  const events = await p.sent();
  assert.deepEqual(events.map(e => [e.kind, e.latency]), [['view', undefined], ['activate', undefined], ['view', undefined], ['activate', undefined]]);
});

test('withdrawal, GPC and stop discard pending hints, clear transient state and disconnect observers and listeners', async t => {
  for (const end of ['withdraw', 'gpc', 'stop', 'throw', 'abort']) {
    await t.test(end, async t => {
      const p = await page(t);
      assert.equal(p.observers.size, 1);
      p.click(p.nodes.add);
      p.click(p.nodes.remove, { isTrusted: false });
      p.input(p.nodes.email);
      if (end === 'withdraw') p.state.consent = false;
      if (end === 'gpc') p.navigator.globalPrivacyControl = true;
      if (end === 'throw') Object.defineProperty(p.state, 'consent', { configurable: true, get() { throw new Error('withdrawn'); } });
      if (end === 'stop') p.tel.stop();
      if (end === 'abort') p.controller.abort();
      await p.tel.flush();
      assert.equal(p.batches.length, 0);
      assert.equal(p.observers.size, 0);
      assert.equal(p.document.count + p.window.count, 0);
      Object.defineProperty(p.state, 'consent', { value: true, writable: true });
      p.navigator.globalPrivacyControl = false;
      p.click(p.nodes.add);
      p.submit();
      p.tel.navigate();
      await p.tel.flush();
      assert.equal(p.batches.length, 0);
    });
  }
  const p = await page(t, { gpc: true });
  assert.equal(p.observers.size, 0);
  assert.equal(p.document.count, 0);
  const refused = await page(t, { consent: false });
  assert.equal(refused.observers.size + refused.document.count, 0);
});

test('stored browser events keep only valid hints; the strict v1 schema enforces kinds and values', async t => {
  const p = await page(t, { ua: CHROME.replace('Windows NT 10.0; Win64; x64', 'Macintosh; Intel Mac OS X 10_15_7'), webdriver: true });
  p.clock.t = 200;
  p.click(p.nodes.add, { isTrusted: false });
  p.move(p.nodes.remove);
  p.click(p.nodes.remove);
  p.input(p.nodes.email);
  p.reveal(p.nodes.form);
  p.clock.t = 500;
  p.submit({ isTrusted: false });
  await p.sent();
  const stored = p.observer.read().events.filter(e => e.source === 'browser').map(e => [e.kind, hintsOf(e)]);
  assert.deepEqual(stored, [
    ['view', { uaDataMismatch: true, webdriver: true }],
    ['activate', { untrusted: true, latency: 'lt250ms' }],
    ['activate', { mouseTeleport: true, latency: 'lt250ms' }],
    ['submit', { untrusted: true, programmaticFill: true, latency: '250ms_1s' }]
  ]);
  assert.equal(p.observer.read().events.filter(e => e.source === 'browser').length, 4);

  const { browser } = schemas(ACTIONS, VIEWS, []);
  const base = { v: 1, id: randomUUID(), page: randomUUID(), at: 1 };
  const view = { ...base, kind: 'view', action: 'catalog' };
  const activate = { ...base, kind: 'activate', action: 'basket.add', attempt: randomUUID() };
  const submit = { ...activate, kind: 'submit', action: 'order.place' };
  const success = { ...activate, kind: 'ui_success' };
  const ok = e => browser.safeParse([e]).success;
  for (const e of [view, activate, submit, success, { ...view, webdriver: true, uaDataMismatch: true },
    { ...activate, mouseTeleport: true, untrusted: true, latency: 'gt10s' }, { ...submit, untrusted: true, programmaticFill: true, latency: '250ms_1s' },
    ...['lt250ms', '250ms_1s', '1s_3s', '3s_10s', 'gt10s'].map(latency => ({ ...activate, latency }))]) {
    assert.equal(ok(e), true, JSON.stringify(e));
  }
  for (const e of [
    { ...activate, mouseTeleport: false }, { ...activate, untrusted: 1 }, { ...submit, programmaticFill: 'true' }, { ...view, uaDataMismatch: false },
    { ...activate, latency: '10s' }, { ...activate, latency: 120 }, { ...activate, latency: 'LT250MS' },
    { ...submit, mouseTeleport: true }, { ...view, mouseTeleport: true }, { ...success, untrusted: true }, { ...view, untrusted: true },
    { ...activate, programmaticFill: true }, { ...view, programmaticFill: true }, { ...activate, uaDataMismatch: true },
    { ...view, latency: 'lt250ms' }, { ...success, latency: 'lt250ms' }, { ...activate, webdriver: true },
    { ...activate, keys: 3 }, { ...activate, x: 10, y: 20 }, { ...view, brands: 'Chromium' }, { ...activate, v: 2, latency: 'lt250ms' }
  ]) {
    assert.equal(ok(e), false, JSON.stringify(e));
  }
});

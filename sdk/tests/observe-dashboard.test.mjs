import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { register } from 'node:module';
import test from 'node:test';
import { createObserver } from '@agentvisa.net/sdk/observe';

// The dashboard imports the report module by its served path.
// Use register() rather than registerHooks() so Node 22.13+ runs this test too.
const reportUrl = new URL('../observe-report.mjs', import.meta.url).href;
register(`data:text/javascript,${encodeURIComponent(
  `export async function resolve(specifier, context, next) {
    if (specifier === './report.js' && context.parentURL?.endsWith('/observe-dashboard.mjs')) {
      return next(${JSON.stringify(reportUrl)}, context);
    }
    return next(specifier, context);
  }`
)}`);

// Just enough of a document for present() and the view switch.
const elements = new Map();
let click;
function element() {
  const node = {
    textContent: '', innerHTML: '', hidden: false, value: '', disabled: false, open: false, dataset: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {}, removeAttribute() {}, hasAttribute: () => true, addEventListener() {}, focus() {},
    close() {}, showModal() {}, replaceChildren() {}, insertAdjacentHTML() {}, contains: () => false,
    querySelectorAll: () => [], querySelector: selector => find(selector)
  };
  node.options = [{}, {}, {}, {}];
  node.elements = new Proxy({}, { get: (_, name) => find('field:' + String(name)) });
  node.parentElement = node;
  return node;
}
function find(selector) {
  if (!elements.has(selector)) elements.set(selector, element());
  return elements.get(selector);
}
globalThis.document = {
  body: { hasAttribute: name => name === 'data-offline' },
  querySelector: find, querySelectorAll: () => [], getElementById: () => null,
  addEventListener(type, handler) { if (type === 'click') click = handler; }
};
globalThis.FormData = class {
  *[Symbol.iterator]() {
    yield ['from', find('field:from').value];
    yield ['until', find('field:until').value];
    if (find('field:source').value) yield ['source', find('field:source').value];
  }
};
find('#period').value = '7';
const { present } = await import('../observe-dashboard.mjs');

const origin = 'https://shop.example';
const start = 1_800_000_000_000;
const jwk = { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' };

function snapshot(t, options) {
  const observe = createObserver({ site: 'dashboard', origin, database: ':memory:', now: () => start,
    actions: ['order.place'], ...options });
  t.after(() => observe.close());
  const req = { method: 'GET', url: '/', headers: { host: 'shop.example' }, httpVersionMajor: 1, socket: {} };
  const res = Object.assign(new EventEmitter(), { statusCode: 200, headersSent: true, writableFinished: true });
  observe.handle(req, res);
  observe.outcome(req, { action: 'order.place', outcome: 'started' });
  res.emit('finish');
  return observe.read();
}

function views(data) {
  present(data);
  const traffic = find('#report').innerHTML;
  click({ target: { closest: () => ({ dataset: { view: 'journeys' }, isConnected: true }) } });
  const journeys = find('#report').innerHTML;
  click({ target: { closest: () => ({ dataset: { view: 'traffic' }, isConnected: true }) } });
  return { traffic, journeys };
}

test('a signature-only setup is named, not reported as checks off or unusable', t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected fetch'); });
  const signed = views(snapshot(t, { webBotAuth: { directories: [{ url: 'https://signer.example/keys', keys: [jwk] }] } }));
  for (const [name, html] of Object.entries(signed)) {
    assert.match(html, /Web Bot Auth configured/, name);
    assert.doesNotMatch(html, /Checks off|No usable checks|keys? (are )?available|verified agent/i, name);
  }
  const off = views(snapshot(t, {}));
  assert.match(off.traffic, /Checks off/);
  assert.match(off.journeys, /No usable checks/);
  for (const html of Object.values(off)) assert.doesNotMatch(html, /Web Bot Auth configured/);
});

test('Journeys keeps neutral activity patterns, and an ordinary count keeps related events under a filter', t => {
  const data = snapshot(t, {});
  const at = start - 600000;
  const shared = { v: 1, at, received: at, source: 'server', session: 's', attempt: 'a1', actor: 'unknown', confidence: 'unknown' };
  data.events.push(...['home', 'collection', 'product'].map((destination, i) => ({ ...shared, id: destination, at: at - 3000 + i * 1000,
    received: at - 3000 + i * 1000, kind: 'request', method: 'GET', route: '/' + destination, destination, attempt: undefined })),
  { ...shared, id: 'post', kind: 'request', method: 'POST', route: '/cart', destination: 'cart' },
  { ...shared, id: 'business', source: 'business', kind: 'business', action: 'order.place', outcome: 'started' });
  find('field:source').value = 'server';
  t.after(() => { find('field:source').value = ''; });
  present(data);
  click({ target: { closest: () => ({ dataset: { view: 'journeys' }, isConnected: true }) } });
  const html = find('#report').innerHTML;
  assert.match(html, /Activity patterns[^]*?Requests across routes[^]*?<b>3<\/b>/);
  assert.doesNotMatch(html, /Visit shapes|exploratory|Out of \d+ eligible/i);
  click({ target: { closest: () => ({ dataset: { show: html.match(/data-show="(\d+)">Page &amp; API requests/)[1] } }) } });
  assert.match(find('#evidence').textContent, /and \d+ related events?$/);
  click({ target: { closest: () => ({ dataset: { view: 'traffic' }, isConnected: true }) } });
});

test('a signed crawler does not make Journeys claim no request has a signed role', t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected fetch'); });
  const data = snapshot(t, { webBotAuth: { directories: [{ url: 'https://signer.example/keys', keys: [jwk] }] } });
  data.events.push({ v: 1, id: 'crawler', at: start - 600000, received: start - 600000, source: 'server', kind: 'request',
    method: 'GET', route: '/', destination: 'home', actor: 'crawler', confidence: 'verified', reason: 'web_bot_auth',
    evidence: 'signature', purpose: 'training', signerVerified: true, signer: 'Example', provider: 'Example' });
  // Every count's explanation on the current view, as the evidence dialog shows it.
  const explanations = () => [...find('#report').innerHTML.matchAll(/data-show="(\d+)"/g)].map(([, show]) => {
    click({ target: { closest: () => ({ dataset: { show } }) } });
    return find('#explanation').textContent;
  }).join('\n');
  present(data);
  const traffic = find('#report').innerHTML + explanations();
  click({ target: { closest: () => ({ dataset: { view: 'journeys' }, isConnected: true }) } });
  const journeys = find('#report').innerHTML + explanations();
  click({ target: { closest: () => ({ dataset: { view: 'traffic' }, isConnected: true }) } });
  for (const html of [traffic, journeys]) {
    assert.doesNotMatch(html, /no request here has a verified signature/);
    assert.doesNotMatch(html, /Web Bot Auth configured/);
  }
  assert.match(journeys, /1 request here has a verified signature from a directory with an assigned role/);
  assert.match(journeys, /no assistant request here has a verified signature/);
  assert.match(journeys, /Web Bot Auth usable, no assistants/);
});

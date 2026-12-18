import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createObserver } from '@agentvisa.net/sdk/observe';
import { buildReport, suspected } from '../observe-report.mjs';

async function shop(t, options = {}, handler = (req, res) => res.end('unchanged')) {
  const server = createServer((req, res) => {
    if (!observer.handle(req, res)) handler(req, res, observer);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const observer = createObserver({ site: 'market', database: ':memory:', origin, ...options });
  t.after(() => { server.close(); observer.close(); });
  return { observer, origin, get: (path, init) => fetch(origin + path, init) };
}

test('server only: public documents and API requests, no invented visit or render', async t => {
  const { get, observer } = await shop(t, { routes: ['/items/:id'] });
  assert.equal(await (await get('/items/alice?secret=123', { headers: { 'user-agent': 'Mozilla/5.0' } })).text(), 'unchanged');
  await get('/api/feed', { headers: { 'user-agent': 'GPTBot/1.0' } });
  await get('/icons.png');
  await get('/api/health');
  await get('/', { headers: { 'sec-purpose': 'prefetch' } });
  assert.equal((await get('/_observe')).status, 403);
  const { events } = observer.read();
  assert.deepEqual(events.map(e => [e.kind, e.route, e.actor, e.session]), [
    ['request', '/items/:id', 'unknown', undefined],
    ['request', 'unmapped', 'crawler', undefined],
    ['resource', 'unmapped', 'automation', undefined],
    ['resource', '/', 'automation', undefined]
  ]);
  const report = buildReport(observer.read());
  assert.equal(report.requests.length, 2);
  assert.equal(report.traffic.length, 4);
  assert.equal(report.visits.length, 0);
  assert.doesNotMatch(JSON.stringify(events), /alice|secret|GPTBot|user-agent/);
});

test('distinguishes agent browsers, fetches and crawlers without accepting their claims as proof', async t => {
  const { get, observer } = await shop(t, { consent: () => true, session: () => 'permitted' });
  for (const ua of ['Mozilla/5.0 (compatible; Claude-Agent/1.0) Chrome/154.0.0.0',
    'Perplexity-User/1.0; +https://perplexity.ai/perplexity-user', 'PerplexityBot/1.0',
    'Not-ChatGPT-User/1.0', 'ChatGPT-User-Preview', 'Claude-Agent/1.0 Claude-User/1.0']) {
    await get('/', { headers: { 'user-agent': ua } });
  }
  await get('/', { headers: { 'signature-agent': '"https://chatgpt.com"' } });
  const { requests, visits, crawlers } = buildReport(observer.read());
  assert.deepEqual(requests.map(e => [e.actor, e.claim]), [
    ['agent', 'Anthropic'], ['fetch', 'Perplexity'], ['crawler', 'Perplexity'],
    ['unknown', undefined], ['unknown', undefined], ['unknown', undefined], ['agent', 'OpenAI']
  ]);
  assert.equal(requests[5].conflict, true);
  assert.equal(requests.some(e => e.provider || e.confidence === 'verified'), false);
  assert.equal(crawlers.length, 1);
  assert.equal(visits[0].known, false);
  assert.equal(buildReport({ ...observer.read(), events: [requests[0]] }).visits[0].possible, true);
});

const sail = `schema = "draft-kelley-webbotauth-sail-00"
modified = 2026-11-14T02:20:00Z
expires_after = 3600
[[prefix_sets]]
name = "agentic-browser-use"
exclusive = true
ipv4_prefixes = [
  "203.0.113.2",
  "203.0.113.4/32",
]
ipv6_prefixes = []
[[services]]
name = "Claude-Agent"
exhaustive = true
prefix_sets = ["agentic-browser-use"]`;

function mockNetworks(t) {
  const request = globalThis.fetch;
  const feeds = new Map([
    ['https://openai.com/chatgpt-user.json', '192.0.2.0/25'],
    ['https://www.perplexity.ai/perplexity-user.json', '198.51.100.9/32'],
    ['https://claude.com/crawling/bots.json', '203.0.113.64/26'],
    ['https://claude.com/.well-known/sail', sail]
  ]);
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return request(url, options);
    const range = feeds.get(String(url));
    if (!range) return new Response('', { status: 503 });
    if (String(url).endsWith('/sail')) return new Response(range);
    return Response.json({ creationTime: '2026-01-02T11:00:00', prefixes: [{ ipv4Prefix: range }] });
  });
  return feeds;
}

test('a matching dedicated provider network verifies a fetch, never a purchase, person or interactive agent', async t => {
  mockNetworks(t);
  let address;
  const { get, observer } = await shop(t, { assistantChecks: { clientAddress: () => address } });
  await observer.refreshAssistantChecks();
  const visit = async (ip, ua) => {
    address = ip;
    assert.equal(await (await get('/', { headers: { 'user-agent': ua } })).text(), 'unchanged');
  };
  await visit('::ffff:192.0.2.127', 'Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)');
  await visit('198.51.100.9', 'Perplexity-User/1.0');
  await visit('203.0.113.70', 'Claude-User/1.0');
  await visit('192.0.2.128', 'ChatGPT-User/1.0');
  await visit('198.51.100.9', 'ChatGPT-User/1.0');
  await visit('192.0.2.42', 'Mozilla/5.0');
  await visit('192.0.2.42', 'GPTBot/1.0 ChatGPT-User/1.0');
  await visit('192.0.2.42', 'GPTBot/1.0');
  const data = observer.read();
  const r = buildReport(data);
  assert.deepEqual(r.requests.filter(e => e.confidence === 'verified').map(e => [e.provider, e.actor, e.reason]), [
    ['OpenAI', 'fetch', 'provider_network'], ['Perplexity', 'fetch', 'provider_network']
  ]);
  assert.deepEqual(r.requests.slice(2).map(e => e.reason),
    ['shared_network', 'network_mismatch', 'network_mismatch', 'no_identity', 'conflicting_claims', 'name_only']);
  assert.equal(r.requests[2].confidence, 'declared');
  assert.equal(r.requests[2].provider, undefined);
  assert.equal(r.visits.length + r.completions.length, 0);
  assert.doesNotMatch(JSON.stringify(data), /192\.0\.2|198\.51\.100|203\.0\.113|Mozilla|::ffff/i);
});

test('interactive identification is specific to the hosted browser and stops when its network list expires', async t => {
  const feeds = mockNetworks(t);
  let now = Date.now();
  const { get, observer } = await shop(t, {
    now: () => now, assistantChecks: { clientAddress: () => '203.0.113.2' },
    consent: () => true, session: () => 'permitted'
  });
  const visit = (ua = 'Claude-Agent/1.0') => get('/', { headers: { 'user-agent': ua } });
  const health = () => observer.read().health.assistantChecks['Claude-Agent'];
  await observer.refreshAssistantChecks();
  assert.equal(health().state, 'ready');
  await visit();
  await visit('Claude-User/1.0');
  await visit('Mozilla/5.0');
  const first = buildReport(observer.read());
  assert.equal(first.visits[0].known, true);
  assert.deepEqual(first.requests.map(e => [e.actor, e.provider]), [
    ['agent', 'Anthropic'], ['unknown', undefined], ['unknown', undefined]
  ]);
  feeds.set('https://claude.com/.well-known/sail', sail.replace('exclusive = true', 'exclusive = false'));
  await observer.refreshAssistantChecks();
  assert.equal(health().state, 'ready');
  await visit();
  assert.deepEqual([observer.read().events.at(-1).confidence, observer.read().events.at(-1).reason],
    ['declared', 'shared_network']);
  feeds.set('https://claude.com/.well-known/sail', sail.replace('expires_after = 3600', ''));
  await observer.refreshAssistantChecks();
  assert.equal(health().state, 'degraded');
  now += 3600_000;
  await visit();
  assert.equal(health().state, 'stale');
  assert.equal(observer.read().events.at(-1).reason, 'network_stale');
  assert.equal(buildReport(observer.read()).visits.at(-1).known, false);
  feeds.set('https://claude.com/.well-known/sail', sail.replace('203.0.113.2', '203.0.113.3'));
  await observer.refreshAssistantChecks();
  await visit();
  assert.equal(observer.read().events.at(-1).reason, 'network_mismatch');
});

test('direct checks ignore forwarded addresses and do not accept conflicting claims or unsigned names', async t => {
  mockNetworks(t);
  const { get, observer } = await shop(t, { assistantChecks: true });
  await observer.refreshAssistantChecks();
  const headers = {
    'user-agent': 'ChatGPT-User/1.0', 'x-forwarded-for': '192.0.2.1',
    'cf-connecting-ip': '192.0.2.1', 'x-real-ip': '192.0.2.1'
  };
  await get('/', { headers });
  await get('/', { headers: { ...headers, 'signature-agent': '"https://chatgpt.com"' } });
  await get('/', { headers: { 'signature-agent': '"https://chatgpt.com"', 'user-agent': 'Mozilla/5.0' } });
  const r = buildReport(observer.read());
  assert.deepEqual(r.requests.map(e => e.reason), ['network_mismatch', 'conflicting_claims', 'name_only']);
  assert.deepEqual([r.requests[0].actor, r.requests[0].claim], ['unknown', 'OpenAI']);
  assert.equal(r.requests.some(e => e.provider), false);
  assert.equal(r.requests.filter(suspected).length, 1);
});

test('missing feeds and invalid addresses leave requests intact, and independent proof takes precedence', async t => {
  const feeds = mockNetworks(t);
  feeds.set('https://openai.com/chatgpt-user.json', '0.0.0.0/0');
  feeds.delete('https://claude.com/.well-known/sail');
  let address = '192.0.2.42';
  let identity;
  const { get, observer } = await shop(t, {
    assistantChecks: { clientAddress: () => address },
    identify: () => identity
  });
  await observer.refreshAssistantChecks();
  const visit = ua => get('/', { headers: { 'user-agent': ua } });
  await visit('ChatGPT-User/1.0');
  await visit('Claude-Agent/1.0');
  address = '198.51.100.9, 192.0.2.42';
  await visit('Perplexity-User/1.0');
  address = '198.51.100.9';
  identity = { actor: 'human', via: 'signature' };
  await visit('Perplexity-User/1.0');
  const data = observer.read();
  assert.deepEqual(data.events.map(e => e.reason), ['network_unavailable', 'network_unavailable', 'network_no_address', 'signature']);
  assert.equal(data.events.at(-1).actor, 'human');
  assert.equal(data.events.at(-1).conflict, true);
  assert.equal(data.events.every(e => e.status === 200 && !e.provider), true);
  assert.equal(data.health.dropped, 0);
});

test('checks require opt-in, never send visitor data, and never block shop responses on a provider', async t => {
  const request = globalThis.fetch;
  const loads = new Set();
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return request(url, options);
    loads.add(String(url));
    assert.equal(options.body, undefined);
    assert.equal(options.headers, undefined);
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
  });
  const headers = { 'user-agent': 'ChatGPT-User/1.0', cookie: 'private=123' };
  for (const options of [{}, { enabled: false, assistantChecks: true }]) {
    const { get, observer } = await shop(t, options);
    await observer.refreshAssistantChecks();
    await get('/', { headers });
    assert.deepEqual(observer.read().health.assistantChecks, {});
    assert.equal(loads.size, 0);
  }
  const { get, observer } = await shop(t, { assistantChecks: true });
  assert.equal(await (await get('/blog/private?ref=alice', { headers })).text(), 'unchanged');
  assert.equal(observer.read().events[0].reason, 'network_unavailable');
  assert.equal(observer.read().health.assistantChecks['ChatGPT-User'].state, 'loading');
  assert.deepEqual(loads, new Set(['https://openai.com/chatgpt-user.json', 'https://www.perplexity.ai/perplexity-user.json',
    'https://claude.com/crawling/bots.json', 'https://claude.com/.well-known/sail']));
});

test('read-back test, site binding, retention, deletion and restart with a bounded store', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'observe-'));
  const database = join(dir, 'events.sqlite');
  let time = Date.now();
  const config = { database, site: 'market', now: () => time, retentionDays: 1, maxEvents: 2,
    authorize: req => req.headers.authorization === 'staff', consent: () => true, session: () => 'permitted' };
  const { observer, get, origin } = await shop(t, config);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const headers = { authorization: 'staff', origin };
  const diagnostic = await (await get('/_observe/test', { method: 'POST', headers })).json();
  assert.equal(diagnostic.stored, true);
  assert.equal((await (await get('/_observe/data', { headers })).json()).events[0].id, diagnostic.id);
  await get('/first');
  await get('/second');
  assert.equal(observer.read().health.evicted, 1);
  const full = observer.read().events;
  const atCapacity = await (await get('/_observe/test', { method: 'POST', headers })).json();
  assert.equal(atCapacity.full, true);
  assert.deepEqual(observer.read().events, full);
  observer.close();
  const reopen = changes => createObserver({ ...config, origin, ...changes });
  const other = reopen({ site: 'elsewhere' });
  assert.equal(other.read().health.storage, 'unavailable');
  assert.equal(other.read().events.length, 0);
  const fresh = reopen();
  assert.equal(fresh.read().events.length, 2);
  assert.equal(fresh.forget('permitted'), true);
  assert.equal(fresh.read().events.length, 0);
  fresh.record({ id: randomUUID(), at: time, source: 'edge', outcome: 'blocked' });
  assert.equal(fresh.read().events.length, 1);
  time += 86400001;
  assert.equal(fresh.read().events.length, 0);
  fresh.close();
});

test('forget covers the full accepted clock skew at an eight-hour boundary', async t => {
  const now = Date.UTC(2026, 0, 1, 7, 59, 59);
  const { observer } = await shop(t, { now: () => now });
  for (const session of ['withdrawn', 'other']) {
    assert.ok(observer.record({ source: 'edge', session, id: session, at: now + 60000, outcome: 'blocked' }));
  }
  assert.equal(observer.read().events.length, 2);
  assert.ok(observer.forget('withdrawn'));
  assert.equal(observer.read().events.length, 1);
  assert.ok(observer.forget('other'));
  assert.equal(observer.read().events.length, 0);
});

test('a burst of pending retries leaves room for a real request', async t => {
  const { observer, get } = await shop(t, {}, (req, res, o) => {
    const event = { source: 'edge', id: 'same', at: Date.now(), outcome: 'blocked' };
    for (let i = 0; i < 512; i++) o.record(event);
    res.end('ok');
  });
  await get('/');
  const data = observer.read();
  assert.equal(data.health.dropped, 0);
  assert.equal(data.health.duplicates, 511);
  assert.deepEqual(data.events.map(e => e.source).sort(), ['edge', 'server']);
});

test('imports leave room for a live request and receipt in causal order', async t => {
  const at = Date.now();
  for (const count of [510, 511]) {
    const { observer, get } = await shop(t, { now: () => at, actions: ['buy'] }, (req, res, o) => {
      for (let i = 0; i < count; i++) o.record({ source: 'edge', id: String(i), at, outcome: 'blocked' });
      o.outcome(req, { action: 'buy', outcome: 'completed', receipt: 'receipt' });
      res.end('ok');
    });
    await get('/');
    const { events, health } = observer.read();
    assert.equal(health.dropped, count - 510);
    assert.deepEqual(events.slice(510).map(e => e.kind), ['request', 'business']);
  }
});

test('conflicting business import IDs never hide an independent live or unique-ID receipt across flush and restart', async t => {
  const at = Date.UTC(2026, 11, 16, 12, 0, 0);
  const cases = [
    { seed: { action: 'buy', outcome: 'completed', receipt: 'R1' }, next: 'R2', expected: 2, live: true },
    { seed: { action: 'buy', outcome: 'pending', attempt: 'order-1' }, next: 'order-1', expected: 1, live: true },
    { seed: { action: 'buy', outcome: 'pending', attempt: 'order-1' }, next: 'order-1', expected: 1, live: false }
  ];
  for (const scenario of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'observe-conflict-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const database = join(dir, 'events.sqlite');
    const sale = receipt => ({ action: 'buy', outcome: 'completed', receipt, attempt: receipt });
    const config = { database, site: 'market', actions: ['buy'], goal: 'buy', now: () => at };
    let observer;
    const server = createServer((req, res) => {
      if (!observer.handle(req, res)) {
        assert.ok(observer.record({ id: 'order-1', source: 'business', at, result: sale(scenario.next) }));
        assert.ok(observer.outcome(req, sale(scenario.next)));
        res.end('ok');
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${server.address().port}`;
    observer = createObserver({ ...config, origin });
    assert.ok(observer.record({ id: 'order-1', source: 'business', at, result: scenario.seed }));
    observer.read();
    observer.close();
    observer = createObserver({ ...config, origin });
    if (scenario.live) {
      assert.equal((await fetch(origin + '/checkout', { method: 'POST' })).status, 200);
    } else {
      assert.ok(observer.record({ id: 'order-1', source: 'business', at, result: sale(scenario.next) }));
      assert.ok(observer.record({ id: 'order-1-unique', source: 'business', at, result: sale(scenario.next) }));
    }
    const snap = observer.read();
    assert.equal(buildReport(snap).completions.length, scenario.expected);
    assert.equal(snap.health.dropped, 0);
    observer.close();
    const reopened = createObserver({ ...config, origin });
    assert.equal(buildReport(reopened.read()).completions.length, scenario.expected);
    reopened.close();
  }
});

test('import bursts and stored replays preserve live checkouts alongside concurrent traffic, dual receipts and business hooks', async t => {
  const at = Date.UTC(2026, 11, 16, 12, 0, 0);
  {
    const held = [];
    const { observer, get } = await shop(t, { now: () => at, actions: ['buy'], goal: 'buy' }, (req, res) => {
      held.push({ req, res, path: req.url });
    });
    const pGet = get('/product');
    const pCheckout = get('/checkout', { method: 'POST' });
    while (held.length < 2) await new Promise(resolve => setTimeout(resolve, 5));
    for (let i = 0; i < 510; i++) assert.ok(observer.record({ source: 'edge', id: `f-${i}`, at, outcome: 'issued' }));
    const getPair = held.find(h => h.path === '/product');
    const checkoutPair = held.find(h => h.path === '/checkout');
    assert.ok(observer.outcome(checkoutPair.req, { action: 'buy', attempt: 'a1', outcome: 'completed', receipt: 'R1' }));
    getPair.res.end('product');
    checkoutPair.res.end('committed');
    await Promise.all([pGet, pCheckout]);
    const snap = observer.read();
    assert.equal(buildReport(snap).completions.length, 1);
    assert.equal(buildReport(snap).requests.length, 2);
    assert.equal(snap.health.dropped, 0);
  }
  {
    const held = [];
    const { observer, get } = await shop(t, { now: () => at, actions: ['buy'], goal: 'buy' }, (req, res) => {
      held.push({ req, res, path: req.url });
    });
    for (let i = 0; i < 510; i++) assert.ok(observer.record({ source: 'edge', id: `r-${i}`, at, outcome: 'issued' }));
    assert.equal(observer.read().events.length, 510);
    const pending = [get('/product'), ...Array.from({ length: 24 }, (_, i) => get(`/checkout?i=${i}`, { method: 'POST' }))];
    while (held.length < 25) await new Promise(resolve => setTimeout(resolve, 5));
    for (let i = 0; i < 510; i++) assert.ok(observer.record({ source: 'edge', id: `r-${i}`, at, outcome: 'issued' }));
    const getPair = held.find(h => h.path === '/product');
    getPair.res.end('product');
    held.filter(h => h.path !== '/product').forEach(({ req, res }, i) => {
      assert.ok(observer.outcome(req, { action: 'buy', attempt: `a-${i}`, outcome: 'completed', receipt: `R-${i}` }));
      res.end('ok');
    });
    await Promise.all(pending);
    const snap = observer.read();
    assert.equal(buildReport(snap).completions.length, 24);
    assert.equal(snap.health.dropped, 0);
    assert.equal(snap.health.duplicates, 510);
  }
  {
    const { observer, get } = await shop(t, { now: () => at, actions: ['buy'], goal: 'buy' }, (req, res, o) => {
      for (let i = 0; i < 510; i++) assert.ok(o.record({ source: 'edge', id: `d-${i}`, at, outcome: 'issued' }));
      assert.ok(o.record({ source: 'business', id: 'biz-R0', at, result: { action: 'buy', outcome: 'completed', receipt: 'R0' } }));
      assert.ok(o.outcome(req, { action: 'buy', attempt: 'a1', outcome: 'completed', receipt: 'R1' }));
      assert.ok(o.outcome(req, { action: 'buy', attempt: 'a2', outcome: 'completed', receipt: 'R2' }));
      res.end('ok');
    });
    await get('/checkout', { method: 'POST' });
    const snap = observer.read();
    assert.equal(buildReport(snap).completions.length, 3);
    assert.equal(snap.health.dropped, 0);
  }
});

test('rejected batches never fabricate or double-count ignored duplicates', async t => {
  const at = Date.UTC(2026, 11, 16, 12, 0, 0);
  let fillOnce = true;
  const { observer, origin, get } = await shop(t, {
    now: () => at, browser: true, views: ['shop'], consent: () => true, session: () => 's1',
    include: req => {
      if (fillOnce && req.url === '/_observe/events') {
        fillOnce = false;
        for (let i = 0; i < 509; i++) observer.record({ source: 'edge', id: `b-${i}`, at, outcome: 'issued' });
      }
      return true;
    }
  });
  const dupId = randomUUID();
  const pageId = randomUUID();
  const batch = [
    { v: 1, id: dupId, page: pageId, at, kind: 'view', action: 'shop' },
    { v: 1, id: dupId, page: pageId, at, kind: 'view', action: 'shop' },
    { v: 1, id: randomUUID(), page: pageId, at, kind: 'view', action: 'shop' }
  ];
  const send = () => get('/_observe/events', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(batch)
  });
  assert.equal((await send()).status, 503);
  assert.equal(observer.read().health.duplicates, 0);
  assert.equal((await send()).status, 204);
  const after = observer.read();
  assert.equal(after.health.duplicates, 1);
  assert.equal(after.events.filter(e => e.source === 'browser').length, 2);
});

test('an expiring boundary import never suppresses a fresh receipt sharing the same receipt or event ID', async t => {
  const dayMs = 86_400_000;
  let now = Date.UTC(2026, 11, 16, 12, 0, 0);
  const boundaryAt = now - 14 * dayMs;
  const { observer, get } = await shop(t, { retentionDays: 14, actions: ['buy'], goal: 'buy', now: () => now }, (req, res, o) => {
    assert.ok(o.record({
      id: 'boundary-import', source: 'business', at: boundaryAt,
      result: { action: 'buy', attempt: 'old', outcome: 'completed', receipt: 'R-edge' }
    }));
    now += 1;
    assert.ok(o.record({
      id: 'boundary-import', source: 'business', at: now,
      result: { action: 'buy', attempt: 'same-id-fresh', outcome: 'completed', receipt: 'R-same-id' }
    }));
    assert.ok(o.outcome(req, { action: 'buy', attempt: 'fresh', outcome: 'completed', receipt: 'R-edge' }));
    res.end('ok');
  });
  await get('/checkout', { method: 'POST' });
  const snap = observer.read();
  assert.equal(buildReport(snap).completions.length, 2);
  assert.equal(snap.health.dropped, 0);
});

test('disabled observer reports zero duplicates alongside the other health counters', () => {
  const disabled = createObserver({ site: 'market', origin: 'http://shop.test', database: ':memory:', enabled: false });
  try {
    assert.equal(disabled.read().health.duplicates, 0);
  } finally {
    disabled.close();
  }
});

test('disabled or unavailable storage never consumes a shop body or changes the response', async t => {
  for (const enabled of [false, true]) {
    const { observer, get } = await shop(t, { database: '/dev/null/observe', enabled }, async (req, res) => {
      const bytes = [];
      for await (const chunk of req) bytes.push(chunk);
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.end(Buffer.concat(bytes));
    });
    const response = await get('/order', { method: 'POST', body: '  {"b": 1, "a":2}\n' });
    assert.equal(await response.text(), '  {"b": 1, "a":2}\n');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=60');
    assert.equal(observer.read().health.dropped, Number(enabled));
    if (!enabled) assert.equal((await get('/_observe')).status, 200);
  }
});

test('client evidence needs consent, exact origin, a valid session, a bounded schema and cannot declare outcomes', async t => {
  const { get, observer, origin } = await shop(t, {
    browser: true, consent: req => req.headers.consent === 'yes', session: () => 'permitted', actions: ['basket.add']
  });
  const post = (events, headers) => get('/_observe/events', { method: 'POST', headers: {
    origin, 'content-type': 'application/json', consent: 'yes', ...headers
  }, body: JSON.stringify(events) });
  const event = { v: 1, kind: 'activate', page: randomUUID(), id: randomUUID(), attempt: randomUUID(), at: Date.now(), action: 'basket.add' };
  assert.equal((await post([event], { consent: 'no' })).status, 403);
  assert.equal((await post([event], { 'sec-gpc': '1' })).status, 403);
  assert.equal((await post([event], { origin: 'https://other.test' })).status, 403);
  for (const changes of [{ actor: 'agent' }, { source: 'server' }, { action: 'free.text' }, { outcome: 'completed' }, { kind: 'blocked' }]) {
    assert.equal((await post([{ ...event, ...changes }])).status, 400);
  }
  assert.equal((await post(Array(17).fill(event))).status, 400);
  assert.equal((await post(['x'.repeat(17000)])).status, 413);
  assert.equal((await post([event, event])).status, 204);
  await post([event]);
  const { events } = observer.read();
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, 'unknown');
  assert.doesNotMatch(JSON.stringify(events), new RegExp(`${event.page}|${event.attempt}|permitted`));
  await get('/catalog', { headers: { consent: 'yes', 'sec-gpc': '1' } });
  const request = observer.read().events.at(-1);
  assert.equal(request.kind, 'request');
  assert.equal(request.session, undefined);
});

test('a consented browser control hint belongs to the view, never to a request or a provider', async t => {
  const { get, observer, origin } = await shop(t, {
    browser: true, consent: () => true, session: () => 'visit', views: ['catalog']
  });
  await get('/', { headers: { 'user-agent': 'Mozilla/5.0' } });
  const view = { v: 1, id: randomUUID(), page: randomUUID(), action: 'catalog', at: Date.now(), kind: 'view' };
  const post = webdriver => get('/_observe/events', {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify([{ ...view, webdriver }])
  });
  assert.equal((await post('agent')).status, 400);
  assert.equal((await post(true)).status, 204);
  const r = buildReport(observer.read());
  assert.deepEqual(r.traffic.map(e => [e.actor, e.provider]), [['unknown', undefined]]);
  assert.equal(r.visits.length, 1);
  assert.equal(r.visits[0].known || r.visits[0].possible, false);
  assert.equal(r.visits[0].events.find(e => e.kind === 'view').webdriver, true);
  assert.equal(r.completions.length, 0);
});

const proof = { via: 'infrastructure', actor: 'agent', provider: 'OpenAI' };
test('100 linked visits: recalculate both sides; never mix in crawler requests', async t => {
  let i = 0;
  const { observer, get } = await shop(t, {
    consent: () => true, session: () => String(i), identify: () => i < 10 ? proof : undefined,
    actions: ['book'], goal: 'book'
  }, (req, res, observe) => {
    if (i < 2 || i >= 10 && i < 18) observe.outcome(req, { action: 'book', receipt: `r-${i}`, outcome: 'completed' });
    res.end();
  });
  for (; i < 100; i++) await get('/');
  for (; i < 140; i++) await get('/', { headers: { 'user-agent': 'GPTBot/1.0' } });
  const data = observer.read();
  const { scenarios, visits, requests } = buildReport(data);
  assert.equal(visits.length, 100);
  assert.equal(requests.length, 140);
  assert.deepEqual(scenarios.map(row => [row.total, row.converted, row.rate, row.delta]),
    [[100, 10, 10, 0], [90, 8, 8.89, -1.11], [90, 8, 8.89, -1.11]]);
  const without = predicate => buildReport({ ...data, events: data.events.filter(predicate) }).scenarios[1];
  assert.equal(without(e => !(e.actor === 'agent' && e.receipt)).delta, 0.89);
  assert.equal(without(e => !e.receipt).delta, 0);
  assert.equal(without(e => e.actor === 'agent').delta, null);
  assert.equal(without(() => false).rate, null);
});

test('linking after a committed outcome keeps the attempt, conversion and deletion together', async t => {
  const at = Date.UTC(2026, 1, 2, 12);
  const { get, observer } = await shop(t, {
    now: () => at, consent: () => true, actions: ['buy'], goal: 'buy'
  }, async (req, res, observe) => {
    observe.outcome(req, { action: 'buy', outcome: 'completed', attempt: 'checkout', receipt: 'order-123' });
    await new Promise(resolve => setImmediate(resolve));
    observe.link(req, 'late-session');
    res.end('done');
  });
  assert.ok(observer.record({ id: 'tool', source: 'mcp', at, session: 'late-session',
    action: 'buy', outcome: 'invoked', attempt: 'checkout' }));
  await get('/buy');
  const report = buildReport(observer.read());
  assert.equal(report.completions.length, 1);
  assert.equal(report.scenarios[0].converted, 1);
  assert.equal(report.attempts.length, 1);
  assert.equal(report.attempts[0].events.length, 3);
  assert.ok(observer.forget('late-session'));
  assert.deepEqual(observer.read().events, []);
});

test('trusted fixture: later completion revises friction; retries, tool calls and edge-only blocks stay distinct', async t => {
  let time = Date.now();
  const { observer } = await shop(t, { now: () => time, actions: ['book'], goal: 'book', sources: { captcha: 'connected', edge: 'connected' } });
  const at = time;
  const event = { at, action: 'book', attempt: 'first', session: 'one', identity: proof };
  const add = e => assert.ok(observer.record({ id: randomUUID(), ...e }));
  add({ ...event, source: 'webmcp', outcome: 'invoked' });
  add({ ...event, source: 'captcha', outcome: 'issued' });
  add({ ...event, source: 'captcha', outcome: 'passed', at: at + 100 });
  add({ source: 'edge', at, outcome: 'blocked' });
  assert.equal(buildReport(observer.read()).attempts[0].state, 'pending');
  time += 31 * 60000;
  assert.equal(buildReport(observer.read()).attempts[0].state, 'unfinished');
  const result = { action: 'book', attempt: 'first', outcome: 'completed', receipt: 'redact-this' };
  for (let j = 0; j < 2; j++) add({ source: 'business', at: at + 500, session: 'one', result });
  const report = buildReport(observer.read());
  assert.equal(report.requests.length, 0);
  assert.equal(report.edge.length, 1);
  assert.equal(report.attempts.length, 1);
  assert.equal(report.attempts[0].state, 'completed');
  assert.equal(report.attempts[0].recovered, true);
  assert.equal(report.completions.length, 1);
  assert.equal(report.visits.length, 1);
  assert.doesNotMatch(JSON.stringify(report), /redact-this/);
});

test('marketing fixture: export overlap requires one send and one reported event per join', async t => {
  const { observer, get } = await shop(t, { consent: () => true, session: () => 'a', sources: { analytics: 'connected' } });
  await get('/');
  for (const [join, outcomes] of [['1', ['sent', 'reported']], ['2', ['sent']], ['3', ['reported']], ['4', ['sent', 'reported', 'reported']]]) {
    for (const outcome of outcomes) assert.ok(observer.record({ source: 'analytics', join, id: randomUUID(), at: Date.now(), outcome,
      ...(outcome === 'sent' ? { session: 'a' } : {}) }));
  }
  const { overlap } = buildReport(observer.read());
  assert.deepEqual([overlap.matched.length, overlap.unmatched.length, overlap.ambiguous.length], [1, 2, 1]);
});

test('abstains on a normal browser and a referral; a claim is not a verified vendor; records handoffs', async t => {
  let identity;
  const { observer, get } = await shop(t, {
    consent: () => true, session: () => 'short', identify: () => identity
  });
  for (const ua of ['Mozilla/5.0', 'HeadlessChrome/102', 'ChatGPT-User/1.0', 'ClaudeBot/1.0', 'GPTBot Claude-User']) {
    await get('/', { headers: { 'user-agent': ua, referer: 'https://chatgpt.com/from-somewhere' } });
  }
  const before = buildReport(observer.read());
  assert.deepEqual(before.requests.map(e => e.actor), ['unknown', 'automation', 'fetch', 'crawler', 'unknown']);
  assert.equal(before.requests.some(e => e.provider), false);
  assert.equal(before.requests.at(-1).conflict, true);
  assert.equal(before.visits[0].possible, true);
  identity = proof;
  await get('/', { headers: { 'user-agent': 'ClaudeBot' } });
  identity = { via: 'signature', actor: 'human' };
  await get('/');
  const after = buildReport(observer.read());
  assert.equal(after.requests[5].provider, 'OpenAI');
  assert.equal(after.requests[5].conflict, true);
  assert.equal(after.visits[0].mixed, true);
  assert.equal(after.visits.length, 1);
});

test('separates application notices, refusals, server failures and authoritative edge decisions', async t => {
  const actions = ['order'];
  let outcome, attempt;
  const { get, observer } = await shop(t, { actions, goal: 'order', consent: () => true, session: () => 'permitted' },
    (req, res, observe) => {
      res.statusCode = outcome === 'error' ? 503 : outcome === 'completed' ? 200 : 403;
      observe.outcome(req, { action: 'order', outcome, attempt, receipt: outcome === 'completed' ? 'one' : undefined });
      res.end();
    });
  for (outcome of ['route_required', 'eligibility_required', 'denied', 'refused', 'error']) {
    attempt = randomUUID();
    await get('/order');
  }
  const before = buildReport(observer.read());
  assert.equal(before.edge.length, 0);
  assert.deepEqual(before.attempts.map(a => a.state), ['pending', 'pending', 'denied', 'refused', 'technical failure']);
  outcome = 'completed';
  await get('/order');
  await get('/order');
  const at = Date.now();
  assert.ok(observer.record({ at, id: 'mcp', source: 'mcp', action: 'order', attempt: 'id', session: 'permitted', outcome: 'invoked' }));
  observer.record({ at, id: 'deny', source: 'edge', outcome: 'blocked' });
  const after = buildReport(observer.read());
  assert.equal(after.edge.length, 1);
  assert.equal(after.requests.length, 7);
  assert.equal(after.attempts.filter(a => a.recovered).length, 1);
  assert.equal(after.completions.length, 1);
  assert.equal(after.events.find(e => e.channel === 'mcp').actor, 'unknown');
  assert.equal(after.events.filter(e => e.status === 403).length, 4);
});

test('a late browser success cannot turn a denied checkout into a recovery; one event per ID, even on replay', async t => {
  const attempt = randomUUID();
  const { get, origin, observer } = await shop(t, {
    browser: true, actions: ['sale'], goal: 'sale', consent: () => true, session: () => 'anon'
  }, (req, res, observe) => {
    observe.outcome(req, { attempt, action: 'sale', outcome: 'denied' });
    res.writeHead(403).end();
  });
  await get('/checkout');
  const page = randomUUID();
  const event = kind => ({ v: 1, id: randomUUID(), page, action: 'sale', at: Date.now(), attempt, kind });
  const body = JSON.stringify([event('activate'), event('submit'), event('ui_success')]);
  for (let i = 0; i <= 60; i++) {
    const response = await get('/_observe/events', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body });
    assert.equal(response.status, i === 60 ? 429 : 204);
  }
  const report = buildReport(observer.read());
  assert.equal(report.attempts.length, 1);
  assert.equal(report.attempts[0].state, 'denied');
  assert.equal(report.attempts[0].recovered, false);
  assert.equal(report.events.length, 4);
  assert.equal(report.scenarios[0].converted, 0);
});

test('inactivity separates linked visits; scope filters retain context, not unrelated visits', async t => {
  let time = Date.UTC(2026, 0, 1, 12);
  const { get, observer } = await shop(t, { consent: () => true, session: () => 'x', now: () => time, idleMinutes: 5 });
  await get('/', { headers: { 'user-agent': 'ChatGPT-User/1.0' } });
  time += 299999;
  await get('/shop');
  time += 300000;
  await get('/help');
  const data = observer.read();
  const report = buildReport(data);
  assert.deepEqual(report.visits.map(v => v.open), [false, true]);
  assert.equal(report.scenarios[2].total, 1);
  const selected = buildReport(data, { confidence: 'declared' });
  assert.equal(selected.requests.length, 1);
  assert.equal(selected.visits[0].events.length, 2);
  assert.equal(buildReport(data, { from: time }).requests.length, 1);
});

test('rows are written in batches: one transaction per window, visible to other readers within one second', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(join(tmpdir(), 'observe-batch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, 'observe.sqlite');
  const { get, observer } = await shop(t, { database });
  const reader = new DatabaseSync(database, { readOnly: true });
  t.after(() => reader.close());
  const count = () => reader.prepare('SELECT count(*) AS n FROM observations').get().n;
  const writes = () => reader.prepare('PRAGMA data_version').get().data_version;
  const before = writes();
  for (let i = 0; i < 5; i++) await get('/item-' + i);
  assert.equal(count(), 0, 'no per-request commits');
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(count(), 5);
  assert.equal(writes() - before, 1, 'one transaction for the window');
  for (let i = 0; i < 260; i++) observer.record({ source: 'edge', id: `burst-${i}`, at: Date.now(), outcome: 'issued' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(count(), 265, 'a full batch is written without waiting for the window');
  await get('/late');
  assert.equal(observer.read().events.length, 266, 'read() writes queued rows first');
});

test('a browser batch writes the queue once its response is sent, so shop requests rarely pay for a commit', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(join(tmpdir(), 'observe-settle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, 'observe.sqlite');
  const { get, origin } = await shop(t, { database, browser: true, views: ['shop'], consent: () => true, session: () => 's1' });
  const reader = new DatabaseSync(database, { readOnly: true });
  t.after(() => reader.close());
  const count = () => reader.prepare('SELECT count(*) AS n FROM observations').get().n;
  const beacon = () => get('/_observe/events', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify([{ v: 1, id: randomUUID(), page: randomUUID(), at: Date.now(), kind: 'view', action: 'shop' }]) });
  for (let i = 0; i < 10; i++) await get('/page-' + i);
  assert.equal((await beacon()).status, 204);
  assert.equal(count(), 0, 'a small queue waits for its window');
  for (let i = 0; i < 60; i++) await get('/more-' + i);
  assert.equal((await beacon()).status, 204);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count(), 72);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createObserver } from '@agentvisa.net/sdk/observe';
import { buildReport } from '../observe-report.mjs';

async function shop(t, options, serve = (req, res) => res.end('shop')) {
  const server = createServer((req, res) => {
    observer.middleware(req, res, () => serve(req, res, observer));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const observer = createObserver({ site: 'shop', origin, database: ':memory:', ...options });
  t.after(() => { server.close(); observer.close(); });
  return { observer, origin, get: (path, init) => fetch(origin + path, init) };
}

function collect(origin, events = [{ v: 1, kind: 'view', action: 'shop', id: randomUUID(), page: randomUUID(), at: Date.now() }]) {
  return { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(events) };
}

test('a throwing consent check leaves the shop intact and captures an unlinked request', async t => {
  const { get, observer } = await shop(t, {
    consent() { throw Error('private-error'); }, session: () => 'private-session'
  });
  assert.equal(await (await get('/')).text(), 'shop');
  assert.deepEqual(observer.read().events.map(e => [e.kind, e.session]), [['request', undefined]]);
  assert.doesNotMatch(JSON.stringify(observer.read()), /private-/);
});

test('failed and non-synchronous linking hooks never open visits or admit browser events', async t => {
  let consent = () => true;
  let session;
  const { get, origin, observer } = await shop(t, {
    browser: true, views: ['shop'], consent: () => consent(), session: () => session()
  });
  const fail = () => { throw Error('private-error'); };
  const failures = [fail, async () => fail(), async () => 'private-session', () => ({ id: 'private-session' }),
    () => '', () => ' ', () => 'x'.repeat(257), () => 42];
  const check = async () => {
    assert.equal(await (await get('/cart')).text(), 'shop');
    assert.equal((await get('/_observe/events', collect(origin))).status, 403);
  };
  for (session of failures) await check();
  session = () => 'private-session';
  for (consent of [fail, async () => fail(), async () => true, () => 'yes']) await check();
  const data = observer.read();
  assert.equal(data.config.session, true);
  assert.equal(data.config.linking, true);
  assert.equal(data.config.authorized, false);
  assert.equal(data.events.length, failures.length + 4);
  assert.ok(data.events.every(e => e.kind === 'request' && e.session === undefined));
  assert.equal(data.health.capture.callbackErrors, 2 * data.events.length);
  assert.equal(data.health.capture.requests, data.events.length);
  assert.equal(data.health.dropped, 0);
  assert.doesNotMatch(JSON.stringify(data), /private-/);
});

test('staff authorization may be asynchronous but must succeed with literal true', async t => {
  let authorize;
  const { get, observer } = await shop(t, { authorize: (req, res) => authorize(res) });
  for (authorize of [
    () => { throw Error('private-error'); }, async () => { throw Error('private-error'); }, () => 'true'
  ]) {
    const response = await get('/_observe/data');
    assert.equal(response.status, 403);
    assert.equal(await response.text(), '');
  }
  authorize = res => { res.setHeader('WWW-Authenticate', 'Basic'); return false; };
  assert.equal((await get('/_observe')).status, 401);
  authorize = res => { res.writeHead(401); throw Error('private-error'); };
  const denied = await get('/_observe/data', { signal: AbortSignal.timeout(5000) });
  assert.equal(denied.status, 401);
  assert.equal(await denied.text(), '');
  authorize = async () => true;
  const data = await (await get('/_observe/data')).json();
  assert.equal(data.health.capture.callbackErrors, 4);
  assert.deepEqual(data.events, []);
  assert.equal(observer.read().health.capture.requests, 0);
  assert.doesNotMatch(JSON.stringify(data), /private-/);
});

test('bad verifier and address results fall back to header evidence without dropping the request', async t => {
  const fetchLocal = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, init) => String(url).startsWith('http://127.0.0.1:')
    ? fetchLocal(url, init) : new Response('', { status: 503 }));
  let hook;
  const { get, observer } = await shop(t, {
    identify: () => hook(), assistantChecks: { clientAddress: () => hook() }
  });
  for (hook of [() => { throw Error('private-error'); }, async () => { throw Error('private-error'); },
    () => ({ actor: 'private-actor' })]) {
    await get('/', { headers: { 'user-agent': 'ChatGPT-User/1.0' } });
  }
  const data = observer.read();
  assert.equal(data.health.capture.callbackErrors, 6);
  assert.equal(data.health.dropped, 0);
  assert.equal(data.events.length, 3);
  assert.ok(data.events.every(e => e.confidence === 'declared' && e.reason === 'network_no_address'));
  assert.doesNotMatch(JSON.stringify(data), /private-/);
});

test('an invalid or asynchronous test clock cannot enter a snapshot', async t => {
  let clock = () => 'private-time';
  const { observer, get } = await shop(t, { now: () => clock() });
  await get('/');
  clock = async () => { throw Error('private-error'); };
  await get('/shop');
  const data = observer.read();
  assert.ok(Number.isSafeInteger(data.now));
  assert.equal(data.events.length, 2);
  assert.ok(data.health.capture.callbackErrors > 0);
  assert.doesNotMatch(JSON.stringify(data), /private-/);
});

test('missing built-in SQLite is diagnosable without exposing data or interrupting the shop', async t => {
  const getBuiltinModule = process.getBuiltinModule;
  t.mock.method(process, 'getBuiltinModule', name => name === 'node:sqlite' ? undefined : getBuiltinModule(name));
  const { get, observer, origin } = await shop(t, {
    database: join(tmpdir(), randomUUID(), 'private-store.db'), browser: true, views: ['shop'],
    consent: () => true, session: () => 'private-session'
  });
  assert.equal(await (await get('/private-product')).text(), 'shop');
  assert.equal((await get('/_observe/data')).status, 403);
  assert.equal((await get('/_observe/events', collect(origin))).status, 403);
  const data = observer.read();
  assert.equal(data.health.storage, 'unavailable');
  assert.equal(data.health.sqliteUnavailable, true);
  assert.equal(data.health.dropped, 1);
  assert.deepEqual(data.events, []);
  assert.doesNotMatch(JSON.stringify(data), /private-/);
});

test('a mismatched database reports only the binding failure, and capture counters do not persist', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'observe-setup-'));
  const database = join(dir, 'events.db');
  const { get, origin, observer } = await shop(t, { database, site: 'private-shop' });
  t.after(() => rm(dir, { recursive: true, force: true }));
  await get('/product');
  observer.close();
  const wrong = createObserver({ database, origin, site: 'other' });
  const data = wrong.read();
  wrong.close();
  assert.equal(data.health.storage, 'unavailable');
  assert.equal(data.health.bindingMismatch, true);
  assert.equal(data.health.sqliteUnavailable, undefined);
  assert.deepEqual(data.events, []);
  assert.doesNotMatch(JSON.stringify(data), /private-shop|events\.db/);
  const correct = createObserver({ database, origin, site: 'private-shop' });
  const reopened = correct.read();
  correct.close();
  assert.equal(reopened.events.length, 1);
  assert.equal(reopened.health.capture.requests, 0);
  assert.equal(reopened.health.capture.lastRequestAt, undefined);
});

test('forget cancels active requests and queued completions, including late links across a rotation', async t => {
  let time = Date.UTC(2026, 0, 1, 7, 59, 59);
  const { get, observer } = await shop(t, {
    actions: ['buy'], now: () => time, consent: () => true,
    session: req => req.url === '/late' ? undefined : req.url === '/other' ? 'other-session' : 'private-session'
  }, (req, res, observe) => {
    if (req.url === '/late' || req.url === '/connected') {
      observe.outcome(req, { action: 'buy', outcome: 'completed', receipt: 'private-order' });
      if (req.url === '/late') observe.link(req, 'private-session');
      time += 2000;
      const forgotten = observe.forget('private-session');
      observe.link(req, 'private-session');
      res.end(String(forgotten));
    } else res.end('shop');
  });
  await get('/other');
  await get('/before');
  for (const path of ['/connected', '/late']) {
    assert.equal(await (await get(path)).text(), 'true');
    assert.equal(observer.read().events.length, 1);
  }
  const data = observer.read();
  assert.ok(data.events[0].session);
  assert.equal(data.health.capture.requests, 4);
  assert.doesNotMatch(JSON.stringify(data), /private-|other-session/);
  await get('/after');
  assert.equal(observer.read().events.length, 2);
});

test('a delayed activation stays on its completed attempt in a batch spanning a session rotation', async t => {
  let time = Date.UTC(2026, 0, 1, 7, 59, 59);
  const attempt = randomUUID();
  const { origin, observer, get } = await shop(t, {
    now: () => time, browser: true, actions: ['buy'], views: ['shop'], goal: 'buy',
    consent: () => true, session: () => 'private-session'
  }, (req, res, observe) => {
    observe.outcome(req, { action: 'buy', attempt, outcome: 'completed', receipt: 'private-order' });
    res.end();
  });
  const activation = { v: 1, kind: 'activate', action: 'buy', attempt, id: randomUUID(), page: randomUUID(), at: time - 1 };
  await get('/buy', { method: 'POST' });
  time += 2000;
  const view = { v: 1, kind: 'view', action: 'shop', id: randomUUID(), page: activation.page, at: time };
  assert.equal((await get('/_observe/events', collect(origin, [activation, view]))).status, 204);
  const report = buildReport(observer.read());
  assert.deepEqual(report.attempts.map(a => a.state), ['completed']);
  assert.deepEqual(report.visits[0].events.map(e => e.kind), ['activate', 'request', 'business']);
  const [before, after] = report.events.filter(e => e.source === 'browser');
  assert.equal(before.received, time);
  assert.notEqual(before.session, after.session);
  assert.notEqual(before.page, after.page);
  assert.equal(observer.forget('private-session'), true);
  assert.deepEqual(observer.read().events, []);
});

test('forward browser clock skew across a session rotation stays on the server attempt and preserves recovery', async t => {
  const serverAt = Date.UTC(2026, 0, 1, 7, 59, 45);
  const skewedBrowserAt = Date.UTC(2026, 0, 1, 8, 0, 15);
  const attempt = randomUUID();
  const page = randomUUID();
  const { origin, observer, get } = await shop(t, {
    now: () => serverAt, browser: true, actions: ['buy'], views: ['shop'], goal: 'buy',
    consent: () => true, session: () => 'private-session'
  }, (req, res, observe) => {
    observe.outcome(req, { action: 'buy', attempt, outcome: 'completed', receipt: 'R-skew' });
    res.end();
  });
  await get('/buy', { method: 'POST' });
  const batch = [
    { v: 1, kind: 'activate', action: 'buy', attempt, id: randomUUID(), page, at: skewedBrowserAt },
    { v: 1, kind: 'validation', action: 'buy', attempt, id: randomUUID(), page, at: skewedBrowserAt, code: 'required' }
  ];
  assert.equal((await get('/_observe/events', collect(origin, batch))).status, 204);
  const snap = observer.read();
  const report = buildReport(snap);
  assert.equal(new Set(snap.events.map(e => e.session).filter(Boolean)).size, 1);
  assert.equal(report.attempts.length, 1);
  assert.equal(report.attempts[0].state, 'completed');
  assert.equal(report.attempts[0].recovered, true);
});

test('browser replay across a rotation deduplicates only within the permitted merchant session', async t => {
  let time = Date.UTC(2026, 0, 1, 7, 59, 59);
  let session = 'private-first';
  let consent = true;
  const { origin, observer, get } = await shop(t, {
    now: () => time, browser: true, actions: ['buy'], consent: () => consent, session: () => session
  });
  const event = { v: 1, kind: 'activate', action: 'buy', attempt: randomUUID(), id: randomUUID(), page: randomUUID(), at: time };
  const send = async () => (await get('/_observe/events', collect(origin, [event]))).status;
  assert.equal(await send(), 204);
  time += 2000;
  assert.equal(await send(), 204);
  assert.equal(observer.read().events.length, 1);
  session = 'private-second';
  consent = false;
  assert.equal(await send(), 403);
  consent = true;
  assert.equal(await send(), 204);
  const { events } = observer.read();
  assert.equal(events.length, 2);
  for (const key of ['session', 'id', 'page', 'attempt']) assert.notEqual(events[0][key], events[1][key]);
  assert.doesNotMatch(JSON.stringify(events), /private-/);
  assert.equal(observer.forget('private-first'), true);
  assert.deepEqual(observer.read().events, [events[1]]);
  time = event.at + 3600001;
  assert.equal(await send(), 400);
});

test('forget while a browser batch is streaming cancels that batch, not a later permitted request', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers();
  const { origin, observer, get } = await shop(t, {
    browser: true, views: ['shop'], consent: () => true,
    session() { started.resolve(); return 'private-session'; }
  });
  const { body, method, headers } = collect(origin);
  const response = Promise.withResolvers();
  const writer = request(origin + '/_observe/events', { method, headers }, res => {
    res.resume();
    response.resolve(res.statusCode);
  });
  t.after(() => writer.destroy());
  writer.on('error', response.reject);
  writer.write(body.slice(0, 1));
  await Promise.race([started.promise, response.promise]);
  await get('/cart');
  assert.equal(observer.forget('private-session'), true);
  writer.end(body.slice(1));
  assert.equal(await response.promise, 403);
  assert.deepEqual(observer.read().events, []);
  assert.equal((await get('/_observe/events', collect(origin))).status, 204);
  assert.deepEqual(observer.read().events.map(e => e.kind), ['view']);
});

test('only eligible origin traffic updates capture; policy failures exclude without consuming the shop body', async t => {
  let time = Date.now();
  const { get, origin, observer } = await shop(t, {
    now: () => time, maxEvents: 1, authorize: async () => true,
    include(req) {
      if (req.url === '/broken') throw Error('private-error');
      if (req.url === '/async') return Promise.reject(Error('private-error'));
      if (req.url === '/invalid') return 'true';
      return req.url !== '/staff';
    }
  }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.writeHead(202, { 'x-shop': 'unchanged' }).end(Buffer.concat(chunks));
  });
  const initial = observer.read();
  assert.deepEqual(initial.health.capture, { hostMismatch: 0, excluded: 0, callbackErrors: 0, requests: 0 });
  assert.equal(initial.config.authorized, true);
  assert.equal(initial.config.linking, false);
  assert.equal(initial.config.session, false);
  await new Promise((resolve, reject) => {
    request(origin, { headers: { host: 'private-other.test' } }, res => {
      res.resume();
      res.once('end', resolve);
    }).on('error', reject).end();
  });
  for (const path of ['/staff', '/broken', '/async', '/invalid', '/checkout']) {
    const response = await get(path, { method: 'POST', body: 'private-body' });
    assert.equal(response.status, 202);
    assert.equal(response.headers.get('x-shop'), 'unchanged');
    assert.equal(await response.text(), 'private-body');
  }
  time += 100;
  await get('/style.css');
  await get('/health');
  const data = await (await get('/_observe/data')).json();
  assert.deepEqual(data.health.capture, {
    hostMismatch: 1, excluded: 4, callbackErrors: 3, requests: 2, lastRequestAt: time
  });
  assert.equal(data.health.dropped, 0);
  assert.equal(data.events.length, 1);
  assert.doesNotMatch(JSON.stringify(data), /private-/);
  assert.equal(initial.health.capture.requests, 0);
});

test('route templates retry a single trailing slash only after exact matches and retain their case', async t => {
  const { get, observer } = await shop(t, {
    routes: ['/Products/:sku/', '/Products/:id', '/Blog/:slug', '/Cart/']
  });
  for (const path of ['/Products/private', '/Products/private/', '/Blog/private/?q=private', '/Cart',
    '/products/private', '/Blog/', '/']) await get(path);
  const { events } = observer.read();
  assert.deepEqual(events.map(e => [e.route, e.destination]), [
    ['/Products/:id', 'product'], ['/Products/:sku/', 'product'], ['/Blog/:slug', 'article'],
    ['/Cart/', 'cart'], ['unmapped', 'product'], ['unmapped', 'article'], ['/', 'home']
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

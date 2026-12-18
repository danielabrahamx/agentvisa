import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createObserver } from '@agentvisa.net/sdk/observe';
import { buildReport, originCoverage, trafficDestination, trafficEvidence, trafficPurpose, trafficService } from '../observe-report.mjs';

const request = (at, fields = {}) => ({
  v: 1, at, source: 'server', kind: 'request', method: 'GET', route: '/items/:id',
  actor: 'unknown', confidence: 'unknown', ...fields
});
const report = (events, filters) => buildReport({
  now: 200000, config: { idleMinutes: 1, basket: 'add', goal: 'order', mapped: true }, events
}, filters);

test('origin health separates setup and browser events from retained requests and process health', () => {
  const now = 200000000;
  const data = { now, config: {}, health: { storage: 'ready' }, events: [
    { at: now, received: now, kind: 'test' }, { at: now, received: now, source: 'browser', kind: 'view' }
  ] };
  assert.deepEqual(originCoverage(data), { state: 'empty', total: 0, lastRequestAt: undefined, missing: [] });
  data.health.capture = { requests: 2, lastRequestAt: now, excluded: 4, hostMismatch: 1, callbackErrors: 1 };
  assert.equal(originCoverage(data).state, 'missing');
  data.events.unshift(request(now - 86400000));
  assert.equal(originCoverage(data).state, 'stale');
  data.events.push(request(now - 20, { received: now - 10, kind: 'resource', resource: 'image' }));
  assert.deepEqual(originCoverage(data), { state: 'working', total: 2, lastRequestAt: now - 10, missing: [] });
  data.health.capture = { requests: 0 };
  assert.equal(originCoverage(data).state, 'retained');
  delete data.health.capture;
  assert.equal(originCoverage(data).state, 'working');
  data.health.storage = 'read failed';
  assert.equal(originCoverage(data).state, 'unavailable');
});

test('origin setup checks only flag explicitly missing callbacks required by the configuration', () => {
  const coverage = config => originCoverage({ now: 0, events: [], health: { storage: 'ready' }, config });
  assert.deepEqual(coverage({ browser: true }).missing, []);
  const config = { authorized: true, linking: false, session: false };
  assert.deepEqual(coverage(config).missing, []);
  assert.deepEqual(coverage({ ...config, browser: true }).missing, ['consent', 'session']);
  assert.deepEqual(coverage({ ...config, authorized: false }).missing, ['authorize']);
});

test('traffic counts each request or resource once, including unnamed machines and historical rows', () => {
  const events = [
    request(1, { actor: 'automation', confidence: 'verified', reason: 'infrastructure' }),
    request(2, { actor: 'crawler', confidence: 'declared', claim: 'OpenAI', rule: '2.0' }),
    request(3, { actor: 'automation', confidence: 'suspected', reason: 'automation_marker', rule: '2.0' }),
    request(4, { actor: 'human', confidence: 'verified' }),
    request(5, { actor: 'human', confidence: 'declared' }),
    request(6, { actor: 'crawler', confidence: 'verified', kind: 'resource', resource: 'robots' }),
    request(7, { source: 'log', kind: 'resource', resource: 'image' }),
    { at: 8, source: 'server', kind: 'test' },
    { at: 9, source: 'browser', kind: 'view' },
    { at: 10, source: 'edge', kind: 'edge', outcome: 'blocked' }
  ];
  const r = report(events);
  assert.deepEqual(r.traffic.map(e => e.at), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(r.traffic.map(trafficEvidence),
    ['verified', 'declared', 'suspected', 'human', 'unknown', 'verified', 'unknown']);
  assert.deepEqual(r.requests.map(e => e.at), [1, 2, 3, 4, 5]);
  assert.deepEqual(r.crawlers.map(e => e.at), [2]);
  assert.deepEqual(r.unlinked, r.requests);
  assert.equal(r.visits.length + r.attempts.length + r.completions.length, 0);
  assert.deepEqual(report(events, { machine: 'signals' }).traffic.map(e => e.at), [1, 2, 3, 6]);
  assert.deepEqual(report(events, { machine: 'unknown' }).events.map(e => e.at), [5, 7]);
  assert.deepEqual(report(events, { resource: 'request' }).events, r.requests);
  assert.deepEqual(report(events, { service: 'Unknown', purpose: 'unknown' }).traffic, r.traffic);
});

test('a service claim can describe a role but cannot supply proof or resolve a contradiction', () => {
  const claim = { service: 'openai_search', purpose: 'search', claim: 'OpenAI' };
  const events = [
    request(1, { ...claim, actor: 'crawler', confidence: 'declared' }),
    request(2, { ...claim, reason: 'network_mismatch' }),
    request(3, { ...claim, conflict: true, reason: 'conflicting_claims' }),
    request(4, { ...claim, conflict: true, actor: 'human', confidence: 'verified', evidence: 'merchant' }),
    request(5, { actor: 'fetch', confidence: 'verified', provider: 'OpenAI', feed: 'ChatGPT-User', rule: '2.0' }),
    request(6, { service: 'unrecognized', purpose: 'unrecognized' }),
    request(7, { actor: 'agent', confidence: 'verified', evidence: 'merchant', conflict: true, purpose: 'interactive' }),
    request(8, { ...claim, actor: 'agent', confidence: 'verified', evidence: 'merchant', conflict: true })
  ];
  assert.deepEqual(report(events).traffic.map(e => [trafficEvidence(e), trafficService(e), trafficPurpose(e)]), [
    ['declared', 'OAI-SearchBot', 'search'],
    ['unknown', 'Unknown', 'unknown'],
    ['unknown', 'Unknown', 'unknown'],
    ['human', 'Unknown', 'unknown'],
    ['verified', 'ChatGPT-User', 'unknown'],
    ['unknown', 'Unknown', 'unknown'],
    ['verified', 'Unknown', 'interactive'],
    ['verified', 'Unknown', 'unknown']
  ]);
});

test('traffic filters intersect on a single event, with inclusive start and exclusive end', () => {
  const row = { actor: 'crawler', confidence: 'declared', service: 'openai_training', purpose: 'training',
    kind: 'resource', resource: 'document', source: 'log' };
  const events = [
    request(1, row), request(2, row),
    request(3, { ...row, service: 'anthropic_training' }),
    request(4, { ...row, resource: 'image' }),
    request(5, { ...row, route: 'unmapped' }),
    request(6, { ...row, source: 'server' }),
    request(7, { ...row, confidence: 'verified' }),
    request(8, row)
  ];
  const filters = { from: 2, until: 8, source: 'log', machine: 'declared', purpose: 'training', service: 'GPTBot',
    resource: 'document', actor: 'crawler', route: '/items/:id' };
  const r = report(events, filters);
  assert.deepEqual(r.traffic.map(e => e.at), [2]);
  assert.deepEqual(r.events, r.traffic);
  assert.equal(r.requests.length + r.visits.length + r.attempts.length, 0);
  assert.deepEqual(report(events, { ...filters, purpose: 'search' }).traffic, []);
  assert.deepEqual(report(events, { ...filters, confidence: 'verified' }).traffic, []);
});

test('inferred destinations preserve templates and resources without inventing actions or exposing unexpected values', () => {
  const events = [
    request(1, { destination: 'product', actor: 'crawler', confidence: 'declared', purpose: 'search' }),
    request(2, { destination: 'product', source: 'log', route: 'unmapped' }),
    request(3, { destination: 'resource', kind: 'resource', resource: 'image' }),
    request(4, { destination: 'checkout' }),
    request(5, { destination: 'other' }),
    request(6, { destination: '/private/123' }),
    request(7),
    { at: 8, source: 'browser', kind: 'view', destination: 'product' }
  ];
  const selected = filters => report(events, filters).events.map(e => e.at);
  assert.deepEqual(selected({ destination: 'product' }), [1, 2]);
  assert.deepEqual(selected({ destination: 'product', route: '/items/:id', purpose: 'search', machine: 'signals' }), [1]);
  assert.deepEqual(selected({ destination: 'product', resource: 'image' }), []);
  assert.deepEqual(selected({ destination: 'resource', resource: 'image' }), [3]);
  assert.deepEqual(selected({ destination: 'unknown' }), [6, 7]);
  assert.deepEqual(selected({ destination: 'other' }), [5]);
  assert.deepEqual(selected({ destination: '/private/123' }), []);
  assert.equal(trafficDestination(events[5]), 'unknown');
  const checkout = report(events, { destination: 'checkout' });
  assert.equal(checkout.requests.length, 1);
  assert.equal(checkout.attempts.length + checkout.completions.length, 0);
});

test('a matching request retains in-range attempt and visit context without attributing a sale to a client', () => {
  const attempt = { action: 'order', attempt: 'attempt', session: 'visit' };
  const events = [
    request(1, { ...attempt, actor: 'automation', confidence: 'suspected', service: 'cli_curl', outcome: 'started' }),
    { ...attempt, at: 2, source: 'business', kind: 'business', outcome: 'completed', receipt: 'receipt' },
    request(3, { session: 'other', actor: 'fetch', confidence: 'declared', service: 'openai_user' })
  ];
  const filters = { action: 'order', service: 'curl', machine: 'suspected', resource: 'request' };
  const r = report(events, filters);
  assert.deepEqual(r.traffic.map(e => e.at), [1]);
  assert.deepEqual(r.visits[0].events.map(e => e.at), [1, 2]);
  assert.deepEqual(r.attempts.map(a => [a.state, a.platform, a.known, a.possible]), [['completed', 'Unknown', false, false]]);
  assert.deepEqual(r.completions.map(e => e.receipt), ['receipt']);
  assert.deepEqual(report(events, { source: 'server' }).completions, r.completions);
  assert.deepEqual(report(events, { source: 'server', resource: 'request' }).completions, r.completions);
  assert.equal(report(events, { ...filters, until: 2 }).completions.length, 0);
  assert.deepEqual(r.scenarios.map(s => s.converted), [1, 1, 1]);
  assert.equal(report(events, { ...filters, until: 2 }).scenarios[0].converted, 0);
  assert.equal(report(events, { ...filters, service: 'ChatGPT-User' }).visits.length, 0);
});

test('multi-outcome requests keep receipts under server and route filters, honor action filters and never bleed quantity', async t => {
  const at = Date.UTC(2026, 11, 16, 12, 0, 0);
  async function runOutcomes(linked, outcomes) {
    let observer;
    const server = createServer((req, res) => {
      if (!observer.handle(req, res)) {
        for (const item of outcomes) assert.ok(observer.outcome(req, item));
        res.end('ok');
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    observer = createObserver({
      site: 'shop', origin, database: ':memory:', routes: ['/checkout'],
      actions: ['buy', 'upsell', 'cart'], goal: 'buy', now: () => at,
      ...(linked ? { consent: () => true, session: () => 'shopper-1' } : {})
    });
    t.after(() => { server.close(); observer.close(); });
    assert.equal((await fetch(origin + '/checkout', { method: 'POST' })).status, 200);
    return observer.read();
  }
  const linkedTwo = await runOutcomes(true, [
    { action: 'buy', attempt: 'a1', outcome: 'completed', receipt: 'R1', quantity: 5 },
    { action: 'upsell', attempt: 'a2', outcome: 'completed', receipt: 'R2' }
  ]);
  assert.equal(buildReport(linkedTwo, { source: 'server' }).completions.length, 2);
  assert.equal(buildReport(linkedTwo, { route: '/checkout' }).completions.length, 2);
  assert.equal(buildReport(linkedTwo).completions.find(e => e.action === 'upsell').quantity, undefined);

  const linkedThenUpdated = await runOutcomes(true, [
    { action: 'buy', attempt: 'a1', outcome: 'completed', receipt: 'R1' },
    { action: 'cart', outcome: 'updated', quantity: 0 }
  ]);
  assert.equal(buildReport(linkedThenUpdated, { source: 'server' }).completions.length, 1);
  assert.equal(buildReport(linkedThenUpdated, { route: '/checkout' }).completions.length, 1);

  const unlinkedTwo = await runOutcomes(false, [
    { action: 'buy', outcome: 'completed', receipt: 'R1', quantity: 5 },
    { action: 'upsell', outcome: 'completed', receipt: 'R2' }
  ]);
  assert.deepEqual(buildReport(unlinkedTwo, { action: 'upsell' }).completions.map(e => e.action), ['upsell']);
  assert.equal(buildReport(unlinkedTwo).completions.find(e => e.action === 'upsell').quantity, undefined);
});

test('generic machine evidence resolves visits and detects human overlap independently of assistant cohorts', () => {
  const machine = { actor: 'automation', confidence: 'suspected' };
  const human = { actor: 'human', confidence: 'verified' };
  const events = [
    request(1, { ...machine, session: 'a' }),
    request(2, { ...machine, session: 'b' }),
    request(3, { ...human, session: 'b' }),
    request(4, { ...human, session: 'c' }),
    request(5, { session: 'd' }),
    request(6, { actor: 'automation', confidence: 'verified', session: 'e' }),
    request(7, { actor: 'agent', confidence: 'verified', session: 'f' }),
    request(8, { actor: 'fetch', confidence: 'declared', session: 'g' }),
    request(9, { actor: 'crawler', confidence: 'declared', session: 'c' })
  ];
  const r = report(events);
  assert.deepEqual(r.visits.map(v => [v.events[0].session, v.unknown, v.mixed, v.known, v.possible]), [
    ['a', false, false, false, false],
    ['b', false, true, false, false],
    ['c', false, false, false, false],
    ['d', true, false, false, false],
    ['e', false, false, false, false],
    ['f', false, false, true, false],
    ['g', false, false, false, true]
  ]);
  assert.deepEqual(r.scenarios.map(s => s.total), [7, 6, 5]);
  const selected = report(events, { machine: 'suspected' });
  assert.deepEqual(selected.requests.map(e => e.at), [1, 2]);
  assert.equal(selected.visits[1].mixed, true);
  assert.deepEqual(selected.visits[1].events.map(e => e.at), [2, 3]);
});

test('a machine filter does not turn valid analytics pairs outside the selection into misses', () => {
  const events = [
    request(1, { session: 'a', actor: 'automation', confidence: 'suspected' }),
    request(2, { session: 'b' }),
    ...['a', 'b'].flatMap(join => [
      { at: 3, source: 'analytics', join, outcome: 'sent', session: join },
      { at: 4, source: 'analytics', join, outcome: 'reported' }
    ]),
    { at: 5, source: 'analytics', join: 'absent', outcome: 'reported' }
  ];
  assert.equal(report(events).overlap.matched.length, 2);
  const { overlap } = report(events, { machine: 'signals' });
  assert.deepEqual(overlap.matched.map(rows => rows[0].join), ['a']);
  assert.deepEqual(overlap.unmatched.map(rows => rows[0].join), ['absent']);
  assert.equal(overlap.scenarios[0].total, 1);
  assert.equal(report(events, { machine: 'verified' }).overlap.unmatched.length, 1);
});

test('an unfiltered report matches a filter that selects every event', () => {
  const agent = (at, fields) => request(at, { actor: 'agent', confidence: 'verified', provider: 'OpenAI', ...fields });
  const events = [
    agent(1000, { session: 'a', route: '/', destination: 'home' }),
    agent(2000, { session: 'a', method: 'POST', route: '/cart', attempt: 'a1', request: 'r1' }),
    agent(2001, { session: 'a', kind: 'business', action: 'add', outcome: 'updated', attempt: 'a1', request: 'r1' }),
    agent(3000, { session: 'a', method: 'POST', route: '/order', attempt: 'a2', status: 500 }),
    agent(4000, { session: 'a', method: 'POST', route: '/order', attempt: 'a2', request: 'r2' }),
    agent(4001, { session: 'a', kind: 'business', action: 'order', outcome: 'completed', receipt: 'o1', attempt: 'a2', request: 'r2' }),
    agent(5000, { session: 'b', confidence: 'declared', provider: undefined, attempt: 'b1' }),
    agent(5001, { session: 'b', confidence: 'declared', kind: 'ui_success', action: 'add', attempt: 'b1' }),
    agent(6000, { session: 'b', confidence: 'declared', kind: 'business', action: 'order', outcome: 'refused', attempt: 'b2' }),
    agent(7000, { confidence: 'declared', kind: 'resource', resource: 'favicon' }),
    agent(8000, { source: 'browser', kind: 'view', session: 'c' }),
    agent(9000, { session: 'a', source: 'analytics', kind: 'analytics', join: 'j', outcome: 'sent', campaign: 'spring' }),
    agent(9001, { source: 'analytics', kind: 'analytics', join: 'j', outcome: 'reported', campaign: 'spring' })
  ];
  const build = filters => buildReport({ now: 9500, events: structuredClone(events),
    config: { idleMinutes: 1, basket: 'add', goal: 'order', checkout: 'order', mapped: true } }, filters);
  const whole = build();
  assert.deepEqual(whole.attempts.map(a => a.state), ['completed', 'updated', 'UI success only', 'refused']);
  assert.deepEqual(whole.scenarios.map(s => [s.total, s.converted, s.basket, s.checkout]), [[2, 1, 2, 2], [1, 0, 1, 1], [0, 0, 0, 0]]);
  assert.equal(whole.overlap.matched.length, 1);
  assert.deepEqual(build({ actor: 'agent' }), whole);
});

test('patterns describe selected linked activity without assigning identity or inferring an order', () => {
  const linked = { session: 'a' };
  const events = [
    request(1, linked), request(2, linked), request(3, { ...linked, method: 'HEAD' }),
    request(4, { ...linked, route: '/journal/:slug' }),
    request(5, { ...linked, route: '/stock/:sku' }),
    request(6, { ...linked, method: 'POST', action: 'add', attempt: 'a1', outcome: 'updated' }),
    { ...linked, at: 7, source: 'browser', kind: 'ui_success', action: 'order', attempt: 'a2' }
  ];
  const r = report(events);
  assert.deepEqual(r.patterns.map(p => [p.label, p.events.map(e => e.at)]), [
    ['Repeated route requests', [1, 2, 3]],
    ['Requests across routes', [1, 2, 3, 4, 5]],
    ['Basket updates', [6]]
  ]);
  assert.match(r.patterns[0].description, /3.*same route template/);
  assert.match(r.patterns[1].description, /3 distinct route templates/);
  assert.equal(r.visits[0].unknown, true);
  assert.equal(r.scenarios[0].converted, 0);
  assert.equal(r.completions.length, 0);
  assert.deepEqual(report(events, { machine: 'signals' }).patterns, []);
  assert.deepEqual(report(events, { route: '/items/:id', until: 6 }).patterns.map(p => p.label), ['Repeated route requests']);
  assert.deepEqual(report(events, { route: '/stock/:sku' }).patterns, []);
  assert.deepEqual(report(events, { until: 3 }).patterns, []);
});

test('patterns never pool unlinked, unmapped, background or separate visits', () => {
  const events = [
    request(1), request(2), request(3),
    request(4, { session: 'a' }), request(5, { session: 'a' }),
    request(6, { session: 'b' }), request(7, { session: 'b' }),
    request(8, { session: 'b', actor: 'crawler', confidence: 'declared' }),
    request(9, { kind: 'resource', resource: 'prefetch' }),
    ...[10, 11, 12].map(at => request(at, { session: 'a', route: 'unmapped' })),
    request(60012, { session: 'a' }),
    request(60013, { action: 'add', attempt: 'a1', outcome: 'updated' })
  ];
  const r = report(events);
  assert.equal(r.visits.length, 3);
  assert.deepEqual(r.patterns, []);
});

test('the full 50,000-event window reconciles across resource, visit and pattern counts', () => {
  const events = Array.from({ length: 50000 }, (_, at) => request(at, {
    actor: 'automation', confidence: 'suspected',
    ...(at % 5 === 4 ? { kind: 'resource', resource: 'image' } : { session: String(Math.floor(at / 5)) })
  }));
  const r = report(events, { machine: 'signals' });
  assert.equal(r.traffic.length, 50000);
  assert.equal(r.requests.length, 40000);
  assert.equal(r.visits.length, 10000);
  assert.deepEqual(r.patterns.map(p => p.events.length), [40000]);
  assert.deepEqual(r.scenarios.map(s => s.total), [10000, 10000, 10000]);
});

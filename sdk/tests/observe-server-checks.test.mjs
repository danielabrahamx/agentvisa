import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createPrivateKey, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, get } from 'node:http';
import { connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createObserver } from '@agentvisa.net/sdk/observe';
import { parseLog } from '../observe-logs.mjs';
import { buildReport, suspected, trafficEvidence, verified } from '../observe-report.mjs';

const origin = 'https://shop.example';
const start = 1_800_000_000_000;
const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const firefox = 'Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0';
const safari = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15';
const navigation = [['Sec-Fetch-Site', 'none'], ['Sec-Fetch-Mode', 'navigate'], ['Sec-Fetch-User', '?1'], ['Sec-Fetch-Dest', 'document']];
const browserHeaders = (ua, extra = []) => [['Host', 'shop.example'], ['User-Agent', ua],
  ['Accept', 'text/html,*/*;q=0.8'], ['Accept-Language', 'en-GB,en;q=0.9'], ...navigation, ...extra];

function observer(t, options = {}) {
  const observe = createObserver({ site: 'checks', origin, database: ':memory:', now: () => start, ...options });
  t.after(() => observe.close());
  return observe;
}

// A request with an exact header order, as Node exposes it after parsing.
function request(observe, pairs, { method = 'GET', url = '/', version = 1 } = {}) {
  const headers = {};
  for (const [name, value] of pairs) headers[name.toLowerCase()] = value;
  const req = { method, url, headers, rawHeaders: pairs.flat(), httpVersionMajor: version, socket: {} };
  const res = Object.assign(new EventEmitter(), { statusCode: 200, headersSent: true, writableFinished: true });
  observe.handle(req, res);
  return { req, res, finish: () => res.emit('finish') };
}

function sent(observe, pairs, options) {
  request(observe, pairs, options).finish();
  return observe.read().events.at(-1);
}

test('HTTP/2 accepts only an exact :authority when Host is absent', async t => {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const authority = `127.0.0.1:${server.address().port}`;
  const observe = createObserver({ site: 'h2', origin: 'http://' + authority, database: ':memory:' });
  server.on('request', (req, res) => { if (!observe.handle(req, res)) res.end('ok'); });
  const client = connect('http://' + authority);
  t.after(() => { client.close(); server.close(); observe.close(); });
  const send = headers => new Promise((resolve, reject) => {
    const stream = client.request({ ':path': '/items?secret=1', ...headers });
    stream.on('error', reject).resume().on('end', resolve).end();
  });
  await send({});
  await send({ ':authority': 'other.example' });
  await send({ host: authority });
  await send({ host: 'other.example' });
  const http1 = createHttpServer((req, res) => { if (!observe.handle(req, res)) res.end('ok'); });
  await new Promise(resolve => http1.listen(0, '127.0.0.1', resolve));
  t.after(() => http1.close());
  const http1Get = headers => new Promise((resolve, reject) => {
    get({ port: http1.address().port, host: '127.0.0.1', path: '/', headers }, res => res.resume().on('end', resolve)).on('error', reject);
  });
  await http1Get({ host: authority });
  await http1Get({});
  const { events, health } = observe.read();
  assert.equal(events.length, 3);
  assert.deepEqual(events.map(e => [e.kind, e.status, e.interrupted]), [['request', 200, undefined], ['request', 200, undefined], ['request', 200, undefined]]);
  assert.equal(health.capture.hostMismatch, 3);
  assert.doesNotMatch(JSON.stringify(events), /secret|127\.0\.0\.1/);
  // A Host that conflicts with :authority never passes, whichever one matches.
  for (const headers of [{ host: 'shop.example', ':authority': 'other.example' }, { host: 'other.example', ':authority': 'shop.example' }]) {
    const local = observer(t);
    const req = { method: 'GET', url: '/', headers, httpVersionMajor: 2, socket: {} };
    assert.equal(local.handle(req, new EventEmitter()), false);
    assert.equal(local.read().health.capture.hostMismatch, 1);
  }
  const http1Authority = observer(t);
  http1Authority.handle({ method: 'GET', url: '/', headers: { ':authority': 'shop.example' }, httpVersionMajor: 1, socket: {} }, new EventEmitter());
  assert.equal(http1Authority.read().health.capture.hostMismatch, 1);
});

test('header checks keep ordinary, privacy-reduced and proxied browsers unresolved', t => {
  const observe = observer(t, { headerChecks: true });
  const ordinary = [
    browserHeaders(chrome, [['Sec-CH-UA', '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"']]),
    browserHeaders(chrome, [['Pragma', 'no-cache'], ['Cache-Control', 'no-cache']]),
    browserHeaders(firefox),
    browserHeaders(safari),
    browserHeaders('', [['Sec-CH-UA', '"Chromium";v="120"']]),
    browserHeaders(chrome + 'x'.repeat(4096), [['Sec-CH-UA', '"Chromium";v="119"']]),
    // A proxy rewrote the order and said so.
    [['User-Agent', chrome], ['Host', 'shop.example'], ['Accept', '*/*'], ['Accept-Language', 'en'], ['X-Forwarded-For', '192.0.2.1'], ...navigation],
    // Releases before Fetch Metadata.
    [['Host', 'shop.example'], ['User-Agent', chrome.replace('Chrome/120', 'Chrome/70')], ['Accept', '*/*'], ['Accept-Language', 'en']],
    [['Host', 'shop.example'], ['User-Agent', ''], ['Accept', '*/*']],
    [['Host', 'shop.example']]
  ];
  for (const pairs of ordinary) {
    const e = sent(observe, pairs);
    assert.deepEqual([e.actor, e.confidence, e.reason, e.anomalies], ['unknown', 'unknown', 'no_identity', undefined], JSON.stringify(pairs));
  }
  // HTTP/2 order is not compared.
  const h2 = sent(observe, [['User-Agent', chrome], ['Host', 'shop.example'], ['Accept', '*/*'], ['Accept-Language', 'en'], ...navigation], { version: 2 });
  assert.equal(h2.reason, 'no_identity');
});

test('header anomalies add only suspected automation to otherwise unknown requests', t => {
  const observe = observer(t, { headerChecks: true });
  const cases = [
    [browserHeaders(firefox, [['Sec-CH-UA', '"Chromium";v="120"']]), ['ua_ch_mismatch']],
    [browserHeaders(chrome, [['Sec-CH-UA', '"Chromium";v="119", "Google Chrome";v="119"']]), ['ua_ch_mismatch']],
    [browserHeaders(chrome).filter(([name]) => !name.startsWith('Sec-Fetch')), ['sec_fetch_inconsistent']],
    [browserHeaders(chrome).map(([name, value]) => [name, name === 'Sec-Fetch-Mode' ? 'cors' : value]), ['sec_fetch_inconsistent']],
    [browserHeaders(chrome).filter(([name]) => name !== 'Accept-Language'), ['header_profile_anomalous']],
    [browserHeaders(chrome, [['Pragma', 'no-cache']]), ['header_profile_anomalous']],
    [[['User-Agent', chrome], ...browserHeaders(chrome).filter(([name]) => name !== 'User-Agent')], ['header_profile_anomalous']]
  ];
  for (const [pairs, anomalies] of cases) {
    const e = sent(observe, pairs);
    assert.deepEqual([e.actor, e.confidence, e.reason, e.evidence, e.anomalies], ['automation', 'suspected', 'header_anomaly', 'header', anomalies]);
    assert.equal(e.provider ?? e.service ?? e.claim, undefined);
  }
  const report = buildReport(observe.read());
  assert.equal(report.traffic.every(e => trafficEvidence(e) === 'suspected' && !verified(e) && !suspected(e)), true);
  assert.doesNotMatch(JSON.stringify(observe.read().events), /Mozilla|Chromium|no-cache|en-GB/);

  // Named services, tool markers and the default configuration are unchanged.
  const anomalous = browserHeaders(firefox, [['Sec-CH-UA', '"Chromium";v="120"']]);
  const crawler = sent(observe, anomalous.map(([name, value]) => [name, name === 'User-Agent' ? 'GPTBot/1.0' : value]));
  assert.deepEqual([crawler.actor, crawler.reason, crawler.anomalies], ['crawler', 'name_only', undefined]);
  const off = sent(observer(t), anomalous);
  assert.deepEqual([off.actor, off.reason, off.anomalies], ['unknown', 'no_identity', undefined]);
  assert.throws(() => observer(t, { headerChecks: 'yes' }), TypeError);
});

test('favicons are an opt-in aggregate with an explicit page denominator', t => {
  const options = { consent: () => true, session: () => 'visit-1' };
  const off = observer(t, options);
  request(off, [['Host', 'shop.example']], { url: '/favicon.ico' }).finish();
  assert.equal(off.read().events.length, 0);

  const identify = t.mock.fn(() => ({ actor: 'agent', via: 'infrastructure' }));
  const observe = observer(t, { ...options, favicon: true, identify });
  for (const url of ['/favicon.ico', '/favicon-32x32.png']) request(observe, [['Host', 'shop.example']], { url }).finish();
  request(observe, [['Host', 'shop.example']], { url: '/favicon.ico', method: 'POST' }).finish();
  const empty = buildReport(observe.read());
  assert.deepEqual(empty.favicon, { favicons: 2, pages: 0, ratio: null });
  assert.equal(identify.mock.callCount(), 0);
  assert.ok(empty.traffic.every(e => !e.actor && !e.provider && !e.confidence));
  assert.deepEqual(observe.read().events.map(e => [e.kind, e.resource, e.destination, e.session]),
    [['resource', 'favicon', 'resource', undefined], ['resource', 'favicon', 'resource', undefined]]);
  for (const url of ['/', '/products/1', '/api/cart', '/products/2']) request(observe, [['Host', 'shop.example']], { url }).finish();
  const report = buildReport(observe.read());
  assert.deepEqual(report.favicon, { favicons: 2, pages: 3, ratio: 0.67 });
  assert.equal(report.visits.length, 1);
  assert.equal(report.visits[0].events.some(e => e.kind === 'resource'), false);
  assert.equal(observe.read().config.favicon, true);
});

const cloudflare = fields => JSON.stringify({ EdgeStartTimestamp: '2026-11-01T10:00:00Z', ClientRequestMethod: 'GET',
  ClientRequestPath: '/products/1', EdgeResponseStatus: 200, ClientRequestUserAgent: chrome, ClientIP: '192.0.2.7', ...fields });

test('trusted edge imports keep fixed coarse codes without identity effects', async t => {
  const decisions = ['allow', 'block', 'challenge', 'private-rule', 42].map(BotManagementDecision => cloudflare({ BotManagementDecision }));
  assert.deepEqual((await parseLog(decisions, { trustedEdge: true })).events.map(e => e.edgeEvidence),
    [['edge_allow'], ['edge_block'], ['edge_challenge'], undefined, undefined]);
  const disabled = await parseLog([cloudflare({ BotScore: 1, BotManagementDecision: 'challenge' })], { trustedEdge: 'false' });
  assert.equal(disabled.events[0].edgeEvidence, undefined);
  assert.equal(disabled.imported.trustedEdge, undefined);
  const ja4 = 't13d1516h2_8daaf6152771_b186095e22b6';
  const lines = [
    cloudflare({ BotScore: 5, VerifiedBotCategory: 'AI Crawler', JA4: ja4 }),
    cloudflare({ BotScore: 1, VerifiedBotCategory: 'Monitoring & Analytics', JA4: 'q12i0000h3_000000000000_000000000000' }),
    cloudflare({ BotScore: 80, VerifiedBotCategory: 'Private Label' }),
    cloudflare({ BotScore: '5', VerifiedBotCategory: 42, JA4: 'not-a-fingerprint' }),
    cloudflare({})
  ];
  const plain = await parseLog(lines);
  const trusted = await parseLog(lines, { trustedEdge: true });
  assert.equal(plain.events.some(e => e.edgeEvidence), false);
  assert.equal(plain.imported.trustedEdge, undefined);
  assert.equal(trusted.imported.trustedEdge, true);
  assert.deepEqual(trusted.events.map(e => e.edgeEvidence), [
    ['bot_score_likely_automated', 'verified_bot_ai_crawler', 'ja4_tcp_tls13_h2'],
    ['bot_score_automated', 'verified_bot_monitoring_analytics', 'ja4_quic_tls12_h3'],
    ['bot_score_likely_human', 'verified_bot_other'], undefined, undefined
  ]);
  const identity = ({ actor, provider, confidence, reason, evidence, service }) => ({ actor, provider, confidence, reason, evidence, service });
  assert.deepEqual(trusted.events.map(identity), plain.events.map(identity));
  assert.doesNotMatch(JSON.stringify(trusted), /8daaf6152771|192\.0\.2\.7|AI Crawler|Private Label|"80"|Mozilla/);

  const dir = mkdtempSync(join(tmpdir(), 'observe-edge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'edge.jsonl');
  writeFileSync(path, lines.join('\n'));
  const cli = fileURLToPath(new URL('../observe-cli.mjs', import.meta.url));
  const child = spawn(process.execPath, [cli, path, '--trusted-edge', '--port', '0'], { timeout: 15000 });
  t.after(() => child.kill());
  let out = '';
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    out += chunk;
    if (out.includes('Password:')) break;
  }
  assert.match(out, /Trusted edge codes on 3 entries/);
  const url = out.match(/Dashboard: (\S+)/)[1];
  const authorization = 'Basic ' + Buffer.from('observe:' + out.match(/Password: (\S+)/)[1]).toString('base64');
  const data = await (await fetch(url + '/data', { headers: { authorization } })).json();
  assert.equal(data.config.imported.trustedEdge, true);
  assert.deepEqual(data.events[0].edgeEvidence, ['bot_score_likely_automated', 'verified_bot_ai_crawler', 'ja4_tcp_tls13_h2']);
});

// RFC 8037 appendix A.1 key and its RFC 7638 thumbprint.
const jwk = { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' };
const privateKey = createPrivateKey({ format: 'jwk', key: { ...jwk, d: 'nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A' } });
const kid = 'kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k';
const directory = 'https://signer.example/keys';

function signedHeaders(extra = [], { created = Math.floor(start / 1000) - 10, target = ['"@authority"', 'shop.example'], nonce, also = [] } = {}) {
  const components = [target, ...also];
  const inner = `(${components.map(c => c[0]).join(' ')} "signature-agent";key="sig1");created=${created};expires=${created + 300};keyid="${kid}"` +
    `${nonce ? `;nonce="${nonce}"` : ''};tag="web-bot-auth"`;
  const base = `${components.map(([name, value]) => `${name}: ${value}`).join('\n')}\n"signature-agent";key="sig1": "${directory}"\n"@signature-params": ${inner}`;
  const signature = sign(null, Buffer.from(base), privateKey).toString('base64');
  return [['Host', 'shop.example'], ['Signature-Agent', `sig1="${directory}"`], ['Signature-Input', `sig1=${inner}`],
    ['Signature', `sig1=:${signature}:`], ...extra];
}

function signing(t, entry, options = {}) {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected fetch'); });
  return observer(t, { webBotAuth: { directories: [{ url: directory, keys: [jwk], ...entry }] }, ...options });
}

test('a signed role replaces unverified evidence after the response; a signer alone adds no role', async t => {
  const role = signing(t, { provider: 'Amazon', actor: 'agent' }, { headerChecks: true });
  await role.refreshAssistantChecks();
  request(role, signedHeaders([['User-Agent', 'GPTBot/1.0']])).finish();
  assert.equal(role.read().events.length, 0);
  await role.drainSignatures();
  const [e] = role.read().events;
  assert.deepEqual([e.actor, e.provider, e.confidence, e.reason, e.evidence, e.purpose, e.signerVerified, e.signer, e.conflict],
    ['agent', 'Amazon', 'verified', 'web_bot_auth', 'signature', 'interactive', true, 'Amazon', true]);
  assert.equal(e.service ?? e.claim ?? e.reference ?? e.feed, undefined);
  assert.doesNotMatch(JSON.stringify(e), /signer\.example|kPrK/);
  assert.equal(role.read().config.webBotAuth, true);
  request(role, [['Host', 'shop.example'], ['User-Agent', 'curl/8.0']]).finish();
  assert.equal(role.read().events.at(-1).reason, 'automation_marker');

  const clean = signing(t, { provider: 'Amazon', actor: 'agent' });
  request(clean, signedHeaders()).finish();
  await clean.drainSignatures();
  assert.equal(verified(clean.read().events[0]), true);
  assert.equal(clean.read().events[0].conflict, false);

  const signer = signing(t, { provider: 'OpenAI' });
  request(signer, signedHeaders()).finish();
  await signer.drainSignatures();
  const [only] = signer.read().events;
  assert.deepEqual([only.actor, only.confidence, only.reason, only.signerVerified, only.signer], ['unknown', 'unknown', 'no_identity', true, 'OpenAI']);

  const merchant = signing(t, { provider: 'Amazon', actor: 'crawler' }, { identify: () => ({ actor: 'human', via: 'infrastructure' }) });
  request(merchant, signedHeaders()).finish();
  await merchant.drainSignatures();
  const [proof] = merchant.read().events;
  assert.deepEqual([proof.actor, proof.evidence, proof.reason, proof.signerVerified], ['human', 'merchant', 'infrastructure', true]);
});

test('signature evidence is fixed when the request arrives, not when middleware or the response ends', async t => {
  let clock;
  async function verifiedRows(requests, { advance = 0, favicon = false, identify } = {}) {
    clock = start;
    const observe = signing(t, { actor: 'fetch' }, { now: () => clock, favicon, identify });
    const sent = requests.map(({ pairs, url, mutate }) => {
      const item = request(observe, pairs, { url });
      mutate?.(item.req);
      return item;
    });
    clock += advance;
    for (const item of sent) item.finish();
    await observe.drainSignatures();
    return observe.read().events.map(e => e.signerVerified === true).sort();
  }
  const names = ['signature', 'signature-input', 'signature-agent'];
  const late = signedHeaders([], { nonce: 'late' });
  assert.deepEqual(await verifiedRows([{ pairs: [['Host', 'shop.example']], mutate: req => {
    for (const [name, value] of late.slice(1)) req.headers[name.toLowerCase()] = value;
  } }]), [false], 'added after arrival');
  assert.deepEqual(await verifiedRows([{ pairs: signedHeaders([], { nonce: 'stripped' }),
    mutate: req => { for (const name of names) delete req.headers[name]; } }]), [true], 'removed before the response');
  assert.deepEqual(await verifiedRows([{ pairs: signedHeaders([], { target: ['"@target-uri"', 'https://shop.example/products?id=7'] }),
    url: '/products?id=7', mutate: req => { req.url = '/?id=7'; req.method = 'POST'; } }]), [true], 'target rewritten by a mount');
  assert.deepEqual(await verifiedRows([{ pairs: signedHeaders([], { target: ['"@target-uri"', origin + '/before'] }),
    url: '/before' }], { identify(req) { req.url = '/after'; } }), [true], 'target rewritten during identification');
  assert.deepEqual(await verifiedRows([{ pairs: signedHeaders([], { nonce: 'slow' }) }], { advance: 400_000 }), [true], 'slow response');
  assert.deepEqual(await verifiedRows([{ pairs: signedHeaders([], { created: Math.floor(start / 1000) + 120 }) }],
    { advance: 130_000 }), [false], 'future at arrival');
  const duplicate = signedHeaders([], { nonce: 'duplicate' });
  assert.deepEqual(await verifiedRows([{ pairs: duplicate }, { pairs: duplicate }], { advance: 400_000 }), [false, true], 'slow duplicates');
  assert.deepEqual(await verifiedRows([{ pairs: signedHeaders([], { nonce: 'favicon' }), url: '/favicon.ico' }], { favicon: true }),
    [false], 'favicons stay aggregate');
});

test('the stored method is the one at the observation boundary, not one rewritten by a callback', async t => {
  const include = req => { req.method = 'POST'; return true; };
  const observe = signing(t, { actor: 'fetch' }, { include, consent: () => true, session: () => 'visit-1' });
  request(observe, signedHeaders([], { also: [['"@method"', 'GET']] }), { url: '/cart' }).finish();
  await observe.drainSignatures();
  const [e] = observe.read().events;
  assert.deepEqual([e.kind, e.method, e.signerVerified, e.confidence], ['request', 'GET', true, 'verified']);
  assert.equal(buildReport(observe.read()).favicon.pages, 1, 'the report counts it as a page read');
});

test('a pending signed request keeps its link until commit and honours withdrawal and shutdown', async t => {
  const linked = { consent: () => true, session: () => 'visit-1', actions: ['order.place'] };
  const observe = signing(t, { actor: 'fetch' }, linked);
  const kept = request(observe, signedHeaders());
  observe.outcome(kept.req, { action: 'order.place', outcome: 'completed', receipt: 'r-1' });
  kept.finish();
  await observe.drainSignatures();
  const rows = observe.read().events;
  assert.deepEqual(rows.map(e => [e.kind, e.actor, e.confidence, Boolean(e.session)]),
    [['request', 'fetch', 'verified', true], ['business', 'fetch', 'verified', true]]);

  const withdrawn = request(observe, signedHeaders());
  withdrawn.finish();
  assert.equal(observe.forget('visit-1'), true);
  await observe.drainSignatures();
  assert.equal(observe.read().events.length, 0);

  const dir = mkdtempSync(join(tmpdir(), 'observe-signed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'observe.sqlite');
  const closing = createObserver({ site: 'checks', origin, database, now: () => start,
    webBotAuth: { directories: [{ url: directory, keys: [jwk], actor: 'fetch' }] } });
  request(closing, signedHeaders()).finish();
  closing.close();
  const reopened = createObserver({ site: 'checks', origin, database, now: () => start });
  t.after(() => reopened.close());
  const [unsigned] = reopened.read().events;
  assert.deepEqual([unsigned.kind, unsigned.actor, unsigned.signerVerified], ['request', 'unknown', undefined]);
});

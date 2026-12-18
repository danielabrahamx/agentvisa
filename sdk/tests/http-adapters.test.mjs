import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createWebHandler, createExpressMiddleware, createNodeHandler, preserveAgentVisaBody, resolveAgentVisaSession } from '@agentvisa.net/sdk/http';
import { generateKeyPairSync } from 'node:crypto';
import { json } from '../wire.mjs';

const origin = 'https://vendor.example';
const options = { origin, companionOrigin: 'https://companion.example' };
const gate = { jwk: generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }), keyDocument: () => 'public-keys', membershipStatus: () => ({ available: true }), completeAction: async () => ({ status: 'ok', outcome: false }) };
const envelope = { input: { requestId: '00000000-0000-4000-8000-000000000001', grantToken: 'domain-fixture', requestPublicKey: generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) }, proof: 'domain-fixture' };

test('Web handler scopes headers and serves discovery and metadata aliases', async () => {
  const handler = createWebHandler(gate, options);
  assert.equal(await handler(new Request(origin + '/host-page')), null);
  for (const path of ['/api/shop-info', '/api/agentvisa/info', '/api/cache-status', '/api/agentvisa/cache-status', '/.well-known/agentvisa-keys']) {
    const result = await handler(new Request(origin + path));
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.get('content-security-policy'), null);
  }
  assert.deepEqual(await (await handler(new Request(origin + '/.well-known/agentvisa-keys'))).json(), { token: 'public-keys' });
});

test('Web proxy validation rejects forged, duplicated and untrusted routing headers', async () => {
  const handler = createWebHandler(gate, options);
  for (const trustedProxy of [false, true]) {
    for (const headers of [{ host: 'evil.example' }, { 'x-forwarded-host': 'evil.example' }, { 'x-forwarded-proto': 'http' }, { 'x-forwarded-host': 'vendor.example, vendor.example' }, { 'x-forwarded-proto': 'https, https' }]) {
      assert.equal((await handler(new Request(origin + '/api/agentvisa/info', { headers }), { trustedProxy })).status, 403);
    }
  }
  const request = () => new Request(origin + '/api/agentvisa/info', { headers: { 'x-forwarded-host': 'vendor.example', 'x-forwarded-proto': 'https' } });
  assert.equal((await handler(request())).status, 403);
  assert.equal((await handler(request(), { trustedProxy: true })).status, 200);
  assert.equal((await handler(new Request('https://evil.example/api/agentvisa/info'))).status, 403);
});

test('Web transport enforces browser Origin and canonical raw bytes', async () => {
  const handler = createWebHandler(gate, options);
  const request = (body, headers = {}) => new Request(origin + '/api/agentvisa/complete', { method: 'POST', body, headers });
  assert.equal((await handler(request(json(envelope)))).status, 200);
  assert.equal((await handler(request(' ' + json(envelope)))).status, 400);
  assert.equal((await handler(request(json({ ...envelope, connectUrl: origin })))).status, 400);
  assert.equal((await handler(request(json(envelope), { cookie: 'session=abc' }))).status, 403);
  assert.equal((await handler(request(json(envelope)), { sessionToken: 'a'.repeat(43) })).status, 403);
  assert.equal((await handler(request(json(envelope), { origin }), { sessionToken: 'a'.repeat(43) })).status, 200);
});

test('Connect middleware leaves host routes alone and rejects parsed bodies without raw bytes', async t => {
  let handler;
  const server = http.createServer(async (req, res) => {
    if (req.url.includes('parsed')) {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      req.body = JSON.parse(bytes);
      if (req.headers['x-preserve'] === 'yes') preserveAgentVisaBody(req, res, bytes);
      req.url = '/api/agentvisa/complete';
    }
    await handler(req, res, error => { res.writeHead(error ? 500 : 418); res.end('host'); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const local = 'http://127.0.0.1:' + server.address().port;
  handler = createExpressMiddleware(gate, { ...options, origin: local });
  const host = await fetch(local + '/host');
  assert.equal(host.status, 418);
  assert.equal(host.headers.get('cache-control'), null);
  for (const [path, headers, body, status] of [
    ['/parsed', {}, json(envelope), 400],
    ['/parsed', { 'x-preserve': 'yes' }, json(envelope), 200],
    ['/parsed', { 'x-preserve': 'yes' }, ' ' + json(envelope), 400],
    ['/api/agentvisa/complete', {}, json(envelope), 200]
  ]) assert.equal((await fetch(local + path, { method: 'POST', headers, body })).status, status);
});

test('Node adapter rejects repeated raw forwarding headers even when values agree', async () => {
  const handler = createNodeHandler(gate, options);
  let status;
  const res = { setHeader() {}, writeHead(value) { status = value; }, end() {} };
  await handler({ url: '/api/agentvisa/info', method: 'GET', headers: { host: 'vendor.example', 'x-forwarded-host': 'vendor.example' }, rawHeaders: ['Host', 'vendor.example', 'X-Forwarded-Host', 'vendor.example', 'X-Forwarded-Host', 'vendor.example'] }, res, { trustedProxy: true });
  assert.equal(status, 403);
});

test('session helper bypasses browser lookup only for public metadata or cookie-free headless SDK requests', async () => {
  let calls = 0;
  const resolve = () => { calls++; return { sessionToken: 'token' }; };
  await resolveAgentVisaSession({ url: '/api/cart', headers: {} }, resolve);
  assert.equal(calls, 1);
  await resolveAgentVisaSession({ url: '/api/agentvisa/eligibility', headers: {} }, resolve);
  assert.equal(calls, 1);
  await resolveAgentVisaSession({ url: '/api/agentvisa/eligibility', headers: { cookie: 'session=token' } }, resolve);
  assert.equal(calls, 2);
});

test('HTTP adapter emits Retry-After on pending operation-status and truthful code/message on 409 completion', async () => {
  const now = Date.now();
  let statusBody = { status: 'pending', approvalDeadline: now + 5_395_000 };
  let completeBody = { status: 'expired', reason: 'execution_window_expired', approval: 'not-granted' };
  const handler = createWebHandler({
    ...gate,
    operationStatus: async () => statusBody,
    completeAction: async () => completeBody
  }, options);

  const pendingRes = await handler(new Request(origin + '/api/agentvisa/operation-status', { method: 'POST', body: json(envelope) }));
  assert.equal(pendingRes.status, 200);
  assert.equal(pendingRes.headers.get('retry-after'), '2');

  statusBody = { status: 'pending', approvalDeadline: now + 5_300_000 };
  assert.equal((await handler(new Request(origin + '/api/agentvisa/operation-status', { method: 'POST', body: json(envelope) }))).headers.get('retry-after'), '5');

  statusBody = { status: 'approved', approvalDeadline: now + 5_300_000 };
  assert.equal((await handler(new Request(origin + '/api/agentvisa/operation-status', { method: 'POST', body: json(envelope) }))).headers.get('retry-after'), null);

  const expiredRes = await handler(new Request(origin + '/api/agentvisa/complete', { method: 'POST', body: json(envelope) }));
  assert.equal(expiredRes.status, 409);
  const expiredJson = await expiredRes.json();
  assert.equal(expiredJson.code, 'execution_window_expired');
  assert.match(expiredJson.message, /completion window ended/i);
});

import assert from 'node:assert/strict';
import { constants, createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { createSignatures } from '../observe-signatures.mjs';

const origin = 'https://shop.example:8443';
const signer = 'https://signer.example/keys';
const known = 'https://signer.example/.well-known/http-message-signatures-directory';
const start = 1_800_000_000_000;
let clock = start;
const now = () => clock;

// RFC 8037 appendix A.1 key and its appendix A.3 RFC 7638 thumbprint.
const rfc = {
  public: { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' },
  private: createPrivateKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo',
    d: 'nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A' } }),
  kid: 'kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k'
};
const rsaPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsaJwk = rsaPair.publicKey.export({ format: 'jwk' });
const rsa = { public: rsaJwk, private: rsaPair.privateKey,
  kid: createHash('sha256').update(`{"e":"${rsaJwk.e}","kty":"RSA","n":"${rsaJwk.n}"}`).digest('base64url') };
const otherPair = generateKeyPairSync('ed25519');
const otherJwk = otherPair.publicKey.export({ format: 'jwk' });
const other = { public: otherJwk, private: otherPair.privateKey,
  kid: createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${otherJwk.x}"}`).digest('base64url') };

const authority = ['"@authority"', 'shop.example:8443'];
const bound = (label = 'sig1', url = signer) => [`"signature-agent";key="${label}"`, `"${url}"`];
function params(kid, { created = Math.floor(clock / 1000) - 10, lifetime = 300, extra = '' } = {}) {
  return `;created=${created};expires=${created + lifetime};keyid="${kid}"${extra};tag="web-bot-auth"`;
}

// Each test writes the expected RFC 9421 signature base by hand.
function signed({ key = rfc, label = 'sig1', components = [authority, bound(label)], parameters = params(key.kid),
  agent = `${label}="${signer}"`, url = '/products?id=7', method = 'GET' } = {}) {
  const inner = `(${components.map(([id]) => id).join(' ')})${parameters}`;
  const base = Buffer.from([...components.map(([id, value]) => `${id}: ${value}`), `"@signature-params": ${inner}`].join('\n'));
  const signature = key === rsa
    ? sign('sha512', base, { key: rsa.private, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 })
    : sign(null, base, key.private);
  return { method, url, headers: { 'signature-input': `${label}=${inner}`, signature: `${label}=:${signature.toString('base64')}:`,
    'signature-agent': agent } };
}

function verifier(t, directories) {
  const signatures = createSignatures({ directories }, origin, now);
  t.after(() => signatures.close());
  return signatures;
}

const submit = (signatures, req, done) => signatures.submit(signatures.capture(req), done);
const outcome = (signatures, req) => new Promise((resolve, reject) => {
  if (!submit(signatures, req, resolve)) reject(new Error('Signature was not queued'));
});

function noFetch(t) {
  return t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected fetch'); });
}

test('a pinned Ed25519 key over @authority proves only the signer', async t => {
  clock = start;
  const fetches = noFetch(t);
  const signatures = verifier(t, [{ url: signer, keys: [rfc.public], provider: 'OpenAI' }]);
  const result = await outcome(signatures, signed());
  assert.deepEqual(result, { signerVerified: true, signer: 'OpenAI' });
  const anonymous = verifier(t, [{ url: signer, keys: [rfc.public] }]);
  assert.deepEqual(await outcome(anonymous, signed()), { signerVerified: true });
  assert.equal(fetches.mock.callCount(), 0);
});

test('RSA-PSS over @target-uri adds only the explicitly configured role', async t => {
  clock = start;
  noFetch(t);
  const signatures = verifier(t, [{ url: signer, keys: [rsa.public], provider: 'Amazon', actor: 'crawler' }]);
  const req = signed({ key: rsa, parameters: params(rsa.kid, { extra: ';alg="rsa-pss-sha512"' }), components: [
    ['"@target-uri"', 'https://shop.example:8443/products?id=7'], ['"@method"', 'GET'], ['"@path"', '/products'],
    ['"@query"', '?id=7'], ['"@scheme"', 'https'], bound()] });
  const result = await outcome(signatures, req);
  assert.deepEqual(result, { signerVerified: true, signer: 'Amazon', actor: 'crawler', provider: 'Amazon',
    confidence: 'verified', reason: 'web_bot_auth', evidence: 'signature', purpose: 'collection' });
  assert.doesNotMatch(JSON.stringify(result), /signer\.example|products|shop\.example/);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(rsa.kid));

  const agent = verifier(t, [{ url: signer, keys: [rfc.public], actor: 'fetch' }]);
  const target = signed({ components: [['"@target-uri"', 'https://shop.example:8443/products?id=7'], bound()] });
  assert.deepEqual(await outcome(agent, target), { signerVerified: true, actor: 'fetch', confidence: 'verified',
    reason: 'web_bot_auth', evidence: 'signature', purpose: 'retrieval' });
});

test('refuses signatures that do not bind this request, label, key or time', async t => {
  clock = start;
  const fetches = noFetch(t);
  const signatures = verifier(t, [{ url: signer, keys: [rfc.public, other.public], provider: 'OpenAI', actor: 'agent' }]);
  const at = Math.floor(start / 1000);
  const duplicate = signed();
  duplicate.headers['signature-input'] += ', ' + duplicate.headers['signature-input'].replace('sig1=', 'sig2=').replaceAll('key="sig1"', 'key="sig2"');
  duplicate.headers['signature-agent'] += `, sig2="${signer}"`;
  duplicate.headers.signature += ', ' + duplicate.headers.signature.replace('sig1=', 'sig2=');
  const repeatedLabel = signed();
  repeatedLabel.headers.signature += ', ' + repeatedLabel.headers.signature;
  const unmatched = signed();
  unmatched.headers.signature += ', extra=:YQ==:';
  const padded = signed();
  padded.headers.signature = padded.headers.signature.replace(/=*:$/, ':');
  const cases = {
    'wrong authority': signed({ components: [['"@authority"', 'shop.example'], bound()] }),
    'other query': signed({ components: [['"@target-uri"', 'https://shop.example:8443/products?id=8'], bound()] }),
    'other method': { ...signed({ components: [authority, ['"@method"', 'GET'], bound()] }), method: 'POST' },
    'member of another label': signed({ components: [authority, bound('other')], agent: `sig1="${signer}", other="${signer}"` }),
    'member with parameters': signed({ components: [authority, ['"signature-agent";key="sig1"', `"${signer}";v=1`]],
      agent: `sig1="${signer}";v=1` }),
    'unconfigured directory': signed({ components: [authority, bound('sig1', 'https://other.example/keys')],
      agent: 'sig1="https://other.example/keys"' }),
    'bare legacy claim': signed({ agent: `"${signer}"` }),
    'no target component': signed({ components: [['"@method"', 'GET'], bound()] }),
    'no signature-agent component': signed({ components: [authority] }),
    'unsupported component': signed({ components: [authority, ['"content-type"', 'text/plain'], bound()] }),
    'duplicate component': signed({ components: [authority, authority, bound()] }),
    'component parameter': signed({ components: [['"@authority";req', 'shop.example:8443'], bound()] }),
    'other tag': signed({ parameters: params(rfc.kid).replace('web-bot-auth', 'other') }),
    'two web-bot-auth labels': duplicate,
    'repeated label': repeatedLabel,
    'signature without matching input': unmatched,
    'non-canonical bytes': padded,
    'algorithm mismatch': signed({ parameters: params(rfc.kid, { extra: ';alg="rsa-pss-sha512"' }) }),
    'unknown parameter': signed({ parameters: params(rfc.kid, { extra: ';context="x"' }) }),
    'keyid is not the thumbprint': signed({ parameters: params('operator-label') }),
    'signed by another key': signed({ key: { ...other, kid: rfc.kid } }),
    expired: signed({ parameters: params(rfc.kid, { created: at - 400 }) }),
    'created in the future': signed({ parameters: params(rfc.kid, { created: at + 120 }) }),
    'lifetime over a day': signed({ parameters: params(rfc.kid, { created: at - 10, lifetime: 86_401 }) }),
    'decimal parameter': signed({ parameters: `;created=${at}.5;expires=${at + 300};keyid="${rfc.kid}";tag="web-bot-auth"` })
  };
  for (const [name, req] of Object.entries(cases)) assert.equal(await outcome(signatures, req), undefined, name);
  assert.equal((await outcome(signatures, signed({ key: other }))).actor, 'agent');
  assert.equal(fetches.mock.callCount(), 0);
});

test('a replayed signature verifies once', async t => {
  clock = start;
  noFetch(t);
  const signatures = verifier(t, [{ url: signer, keys: [rfc.public] }]);
  const req = signed({ parameters: params(rfc.kid, { extra: ';nonce="n-1"' }) });
  const results = await Promise.all([outcome(signatures, req), outcome(signatures, req)]);
  assert.deepEqual(results.filter(Boolean), [{ signerVerified: true }]);
  assert.equal(await outcome(signatures, req), undefined);
  const rsaSignatures = verifier(t, [{ url: signer, keys: [rsa.public] }]);
  const rsaReq = signed({ key: rsa });
  assert.deepEqual([await outcome(rsaSignatures, rsaReq), await outcome(rsaSignatures, rsaReq)], [{ signerVerified: true }, undefined]);
});

test('the queue is bounded, drains and settles every callback once on close', async t => {
  clock = start;
  noFetch(t);
  const signatures = verifier(t, [{ url: signer, keys: [rfc.public] }]);
  const ignored = () => assert.fail('An unqueued request must not settle');
  const req = signed();
  assert.equal(submit(signatures, { method: 'GET', url: '/', headers: {} }, ignored), false);
  assert.equal(submit(signatures, { ...req, url: 'https://shop.example:8443/' }, ignored), false);
  assert.equal(submit(signatures, { ...req, url: '/products#frag' }, ignored), false);
  assert.equal(submit(signatures, { ...req, headers: { ...req.headers, signature: 'x'.repeat(4097) } }, ignored), false);
  const captured = signatures.capture(req);
  assert.ok(Object.isFrozen(captured));
  req.headers.signature = req.url = 'changed';
  assert.doesNotMatch(JSON.stringify(captured), /changed/);

  const settled = [];
  let sync = true;
  assert.equal(submit(signatures, signed(), result => { assert.equal(sync, false); settled.push(result); }), true);
  sync = false;
  await signatures.drain();
  assert.deepEqual(settled, [{ signerVerified: true }]);

  const calls = new Map();
  let accepted = 0;
  for (let i = 0; i < 300; i++) {
    const done = result => calls.set(i, [...calls.get(i) ?? [], result]);
    if (submit(signatures, signed({ parameters: params(rfc.kid, { extra: `;nonce="${i}"` }) }), done)) accepted++;
  }
  assert.equal(accepted, 256);
  const drained = signatures.drain();
  signatures.close();
  await drained;
  assert.equal(calls.size, 256);
  assert.ok(Array.from(calls.values()).every(results => results.length === 1 && results[0] === undefined));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(Array.from(calls.values()).every(results => results.length === 1));
  assert.equal(submit(signatures, signed(), ignored), false);
});

function directory(keys, headers = {}) {
  return new Response(JSON.stringify({ keys }), { status: 200, headers: { 'content-type':
    'application/http-message-signatures-directory+json', 'cache-control': 'max-age=600', age: '100', ...headers } });
}

test('a fetched directory honors freshness, keeps keys on failure and withdraws on replacement', async t => {
  clock = start;
  let release;
  let reply = () => new Promise(resolve => { release = () => resolve(directory([{ ...rfc.public, kid: rfc.kid }])); });
  const fetches = t.mock.method(globalThis, 'fetch', async (...args) => reply(...args));
  const signatures = verifier(t, [{ url: known, provider: 'Anthropic', actor: 'agent' }]);
  const agent = `sig1="${known}"`;
  const request = () => signed({ components: [authority, bound('sig1', known)], agent,
    parameters: params(rfc.kid, { extra: `;nonce="${Math.random()}"` }) });

  const first = signatures.refresh();
  assert.equal(await outcome(signatures, request()), undefined);
  assert.equal(fetches.mock.callCount(), 1);
  const [url, init] = fetches.mock.calls[0].arguments;
  assert.equal(url, known);
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.accept, 'application/http-message-signatures-directory+json');
  release();
  await first;
  const verified = { signerVerified: true, signer: 'Anthropic', actor: 'agent', provider: 'Anthropic',
    confidence: 'verified', reason: 'web_bot_auth', evidence: 'signature', purpose: 'interactive' };
  assert.deepEqual(await outcome(signatures, request()), verified);

  reply = async () => new Response('', { status: 503 });
  await signatures.refresh();
  assert.deepEqual(await outcome(signatures, request()), verified);

  reply = async () => directory([other.public]);
  await signatures.refresh();
  assert.equal(await outcome(signatures, request()), undefined);

  reply = async () => directory([rfc.public]);
  await signatures.refresh();
  assert.deepEqual(await outcome(signatures, request()), verified);
  reply = async () => { throw new TypeError('fetch failed'); };
  await signatures.refresh();
  clock = start + 501_000;
  assert.equal(await outcome(signatures, request()), undefined);
  assert.equal(fetches.mock.callCount(), 5);
});

test('refreshes are coalesced and requests never trigger discovery', async t => {
  clock = start;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const fetches = t.mock.method(globalThis, 'fetch', async () => { await gate; return directory([rfc.public]); });
  const signatures = verifier(t, [{ url: signer }, { url: known }]);
  const refreshes = [signatures.refresh(), signatures.refresh()];
  assert.equal(fetches.mock.callCount(), 2);
  assert.deepEqual(fetches.mock.calls.map(call => call.arguments[0]).sort(), [signer, known].sort());
  for (const url of [signer, 'https://visitor.example/keys']) {
    assert.equal(await outcome(signatures, signed({ components: [authority, bound('sig1', url)], agent: `sig1="${url}"` })), undefined);
  }
  release();
  await Promise.all(refreshes);
  assert.equal(fetches.mock.callCount(), 2);
  assert.deepEqual(await outcome(signatures, signed()), { signerVerified: true });
  const pinned = verifier(t, [{ url: signer, keys: [rfc.public] }]);
  await pinned.refresh();
  assert.equal(fetches.mock.callCount(), 2);
});

test('unsafe or malformed directory responses supply no keys', async t => {
  clock = start;
  const replies = {
    redirect: async () => { throw new TypeError('fetch failed'); },
    'non-200 success': async () => new Response(JSON.stringify({ keys: [rfc.public] }), { status: 203,
      headers: { 'content-type': 'application/http-message-signatures-directory+json' } }),
    'wrong media type': async () => directory([rfc.public], { 'content-type': 'text/html' }),
    'generic JSON at well-known URI': async () => directory([rfc.public], { 'content-type': 'application/json' }),
    'stale Date despite low Age': async () => directory([rfc.public], { date: new Date(start - 700_000).toUTCString() }),
    oversized: async () => new Response(JSON.stringify({ keys: [rfc.public], pad: 'x'.repeat(70_000) }),
      { headers: { 'content-type': 'application/http-message-signatures-directory+json' } }),
    'private key': async () => directory([{ ...rfc.public, d: 'nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A' }]),
    'well-known kid mismatch': async () => directory([{ ...rfc.public, kid: 'operator-label' }]),
    'malformed JSON': async () => new Response('{"keys":', { headers: { 'content-type': 'application/http-message-signatures-directory+json' } }),
    'ambiguous max-age': async () => directory([rfc.public], { 'cache-control': 'max-age=60, max-age=600' }),
    'no-store': async () => directory([rfc.public], { 'cache-control': 'no-store' }),
    'too many keys': async () => directory(Array(33).fill(rfc.public))
  };
  for (const [name, reply] of Object.entries(replies)) {
    t.mock.method(globalThis, 'fetch', reply);
    const signatures = createSignatures({ directories: [{ url: known }] }, origin, now);
    await signatures.refresh();
    const req = signed({ components: [authority, bound('sig1', known)], agent: `sig1="${known}"` });
    assert.equal(await outcome(signatures, req), undefined, name);
    signatures.close();
    t.mock.restoreAll();
  }
  t.mock.method(globalThis, 'fetch', async () => directory([{ ...rfc.public, kid: 'operator-label' }, { kty: 'EC', crv: 'P-256' }]));
  const labelled = verifier(t, [{ url: signer }]);
  await labelled.refresh();
  assert.deepEqual(await outcome(labelled, signed()), { signerVerified: true });
});

test('rejects unsafe configuration', () => {
  const bad = [
    { directories: [] },
    { directories: Array.from({ length: 17 }, (_, i) => ({ url: `${signer}/${i}`, keys: [rfc.public] })) },
    { directories: [{ url: 'http://signer.example/keys' }] },
    { directories: [{ url: 'https://user:pass@signer.example/keys' }] },
    { directories: [{ url: signer + '#keys' }] },
    { directories: [{ url: signer }, { url: signer }] },
    { directories: [{ url: signer, role: 'agent' }] },
    { directories: [{ url: signer, provider: 'Google' }] },
    { directories: [{ url: signer, actor: 'automation' }] },
    { directories: [{ url: signer, keys: [] }] },
    { directories: [{ url: signer, keys: [{ ...rfc.public, d: 'nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A' }] }] },
    { directories: [{ url: signer, keys: [{ kty: 'EC', crv: 'P-256', x: 'AA', y: 'AA' }] }] },
    { directories: [{ url: known, keys: [{ ...rfc.public, kid: 'operator-label' }] }] },
    { directories: [{ url: signer }], extra: true }
  ];
  for (const config of bad) assert.throws(() => createSignatures(config, origin, now), TypeError, JSON.stringify(config).slice(0, 80));
  assert.throws(() => createSignatures({ directories: [{ url: signer, keys: [rfc.public] }] }, origin + '/', now), TypeError);
});

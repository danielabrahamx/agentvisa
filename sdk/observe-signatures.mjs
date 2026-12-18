import { constants, createHash, createPublicKey, verify } from 'node:crypto';
import { feedExpiry } from './observe-networks.mjs';

// A bounded subset of draft-ietf-webbotauth-httpsig-protocol-01 over RFC 9421.
// One signature tagged web-bot-auth covers @authority or @target-uri and the
// Signature-Agent member named by its own label. Keys come only from operator
// pinned JWKs or a background fetch of a configured directory URL, never from
// a URL the visitor chose. A verified signer is not a role: only an explicit
// directory actor adds one.
const providers = new Set(['OpenAI', 'Amazon', 'Anthropic', 'Perplexity']);
const purposes = { agent: 'interactive', fetch: 'retrieval', crawler: 'collection' };
const wellKnown = '/.well-known/http-message-signatures-directory';
const mediaType = 'application/http-message-signatures-directory+json';
const mediaTypes = new Set([mediaType, 'application/jwk-set+json', 'application/json']);
const maxDirectories = 16;
const maxKeys = 32;
const maxBytes = 64 * 1024;
const maxHeader = 4096;
const maxTarget = 8192;
const maxQueue = 256;
const maxActive = 4;
const maxReplay = 4096;
const maxLifetime = 24 * 60 * 60;
const skew = 60;
const minRefresh = 60 * 1000;
const maxRefresh = 30 * 60 * 1000;
const retryDelay = 5 * 60 * 1000;
const parameterTypes = { created: 'integer', expires: 'integer', keyid: 'string', tag: 'string', alg: 'string', nonce: 'string' };

const fail = () => { throw new Error('Invalid Web Bot Auth input'); };

// RFC 8941 dictionaries without decimals. Duplicate keys are ambiguous here.
const patterns = {
  key: /[a-z*][a-z0-9_.*-]*/y,
  integer: /-?\d{1,15}(?![\d.])/y,
  string: /"((?:[\x20\x21\x23-\x5b\x5d-\x7e]|\\["\\])*)"/y,
  bytes: /:([A-Za-z0-9+/]*={0,2}):/y,
  boolean: /\?([01])/y,
  token: /[A-Za-z*][!#$%&'*+\-.^_`|~0-9A-Za-z:/]*/y
};

function match(state, name) {
  const pattern = patterns[name];
  pattern.lastIndex = state.i;
  const found = pattern.exec(state.text);
  if (found) state.i = pattern.lastIndex;
  return found;
}

function bareItem(state) {
  let found;
  if ((found = match(state, 'integer'))) return { t: 'integer', v: Number(found[0]) };
  if ((found = match(state, 'string'))) return { t: 'string', v: found[1].replace(/\\(["\\])/g, '$1') };
  if ((found = match(state, 'bytes'))) {
    const v = Buffer.from(found[1], 'base64');
    if (v.toString('base64') !== found[1]) fail();
    return { t: 'bytes', v };
  }
  if ((found = match(state, 'boolean'))) return { t: 'boolean', v: found[1] === '1' };
  if ((found = match(state, 'token'))) return { t: 'token', v: found[0] };
  fail();
}

function parameters(state) {
  const out = new Map();
  while (state.text[state.i] === ';') {
    state.i++;
    while (state.text[state.i] === ' ') state.i++;
    const key = match(state, 'key')?.[0] ?? fail();
    if (out.has(key)) fail();
    if (state.text[state.i] === '=') {
      state.i++;
      out.set(key, bareItem(state));
    } else out.set(key, { t: 'boolean', v: true });
  }
  return out;
}

function member(state) {
  if (state.text[state.i] !== '(') return { item: bareItem(state), params: parameters(state) };
  state.i++;
  const list = [];
  for (;;) {
    while (state.text[state.i] === ' ') state.i++;
    if (state.text[state.i] === ')') {
      state.i++;
      return { list, params: parameters(state) };
    }
    list.push({ item: bareItem(state), params: parameters(state) });
    if (state.text[state.i] !== ' ' && state.text[state.i] !== ')') fail();
  }
}

function dictionary(text) {
  const state = { text: text.replace(/^ +| +$/g, ''), i: 0 };
  const out = new Map();
  if (!state.text) fail();
  for (;;) {
    const key = match(state, 'key')?.[0] ?? fail();
    if (out.has(key)) fail();
    if (state.text[state.i] === '=') {
      state.i++;
      out.set(key, member(state));
    } else out.set(key, { item: { t: 'boolean', v: true }, params: parameters(state) });
    while (state.text[state.i] === ' ' || state.text[state.i] === '\t') state.i++;
    if (state.i === state.text.length) return out;
    if (state.text[state.i++] !== ',') fail();
    while (state.text[state.i] === ' ' || state.text[state.i] === '\t') state.i++;
    if (state.i === state.text.length) fail();
  }
}

function serializeItem({ t, v }) {
  if (t === 'string') return '"' + v.replace(/[\\"]/g, '\\$&') + '"';
  if (t === 'bytes') return ':' + v.toString('base64') + ':';
  if (t === 'boolean') return v ? '?1' : '?0';
  return String(v);
}

function serialize(entry) {
  let out = entry.list ? '(' + entry.list.map(serialize).join(' ') + ')' : serializeItem(entry.item);
  for (const [key, value] of entry.params) out += ';' + key + (value.t === 'boolean' && value.v ? '' : '=' + serializeItem(value));
  return out;
}

function decode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) fail();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) fail();
  return bytes;
}

// Returns undefined for key types outside this profile. Private material,
// malformed supported keys and a well-known kid that is not the RFC 7638
// thumbprint reject the whole key set.
function importKey(jwk, known) {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) fail();
  if (['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].some(field => Object.hasOwn(jwk, field))) fail();
  let canonical, algorithm, size;
  if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519') {
    if (decode(jwk.x).length !== 32 || jwk.alg !== undefined && jwk.alg !== 'EdDSA' && jwk.alg !== 'Ed25519') fail();
    canonical = { crv: 'Ed25519', kty: 'OKP', x: jwk.x };
    algorithm = 'ed25519';
    size = 64;
  } else if (jwk.kty === 'RSA') {
    const n = decode(jwk.n);
    const e = decode(jwk.e);
    if (n[0] === 0 || n.length < 256 || n.length > 1024 || e[0] === 0 || e.length > 8 ||
        jwk.alg !== undefined && jwk.alg !== 'PS512') fail();
    canonical = { e: jwk.e, kty: 'RSA', n: jwk.n };
    algorithm = 'rsa-pss-sha512';
    size = n.length;
  } else return undefined;
  if (jwk.use !== undefined && jwk.use !== 'sig' ||
      jwk.key_ops !== undefined && !(Array.isArray(jwk.key_ops) && jwk.key_ops.includes('verify'))) fail();
  const thumbprint = createHash('sha256').update(JSON.stringify(canonical)).digest('base64url');
  if (known && jwk.kid !== undefined && jwk.kid !== thumbprint) fail();
  return { thumbprint, algorithm, size, key: createPublicKey({ key: canonical, format: 'jwk' }) };
}

function keySet(jwks, href, pinned) {
  const known = new URL(href).pathname === wellKnown;
  const keys = new Map();
  for (const jwk of jwks) {
    const key = importKey(jwk, known);
    if (key) keys.set(key.thumbprint, key);
    else if (pinned) fail();
  }
  return keys;
}

function parseUrl(value) {
  try {
    return typeof value === 'string' ? new URL(value) : undefined;
  } catch {
    return undefined;
  }
}

function directoryUrl(value) {
  const url = !value?.includes?.('#') && parseUrl(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return undefined;
  return url.href;
}

function configure(webBotAuth) {
  const entries = webBotAuth?.directories;
  if (!webBotAuth || typeof webBotAuth !== 'object' || Object.keys(webBotAuth).some(key => key !== 'directories') ||
      !Array.isArray(entries) || !entries.length || entries.length > maxDirectories) {
    throw new TypeError('Set webBotAuth.directories to between 1 and 16 directories');
  }
  const directories = new Map();
  for (const entry of entries) {
    const { url, keys, provider, actor, ...rest } = entry && typeof entry === 'object' ? entry : {};
    const href = directoryUrl(url);
    if (!href || Object.keys(rest).length || directories.has(href) ||
        provider !== undefined && !providers.has(provider) || actor !== undefined && !Object.hasOwn(purposes, actor) ||
        keys !== undefined && (!Array.isArray(keys) || !keys.length || keys.length > maxKeys)) {
      throw new TypeError('Invalid Web Bot Auth directory');
    }
    const outcome = { signerVerified: true };
    if (provider) outcome.signer = provider;
    if (actor) {
      Object.assign(outcome, { actor, ...provider && { provider }, confidence: 'verified', reason: 'web_bot_auth',
        evidence: 'signature', purpose: purposes[actor] });
    }
    const directory = { href, outcome, pinned: Boolean(keys) };
    if (keys) {
      try {
        directory.snapshot = { keys: keySet(keys, href, true), expiresAt: Infinity };
      } catch {
        throw new TypeError('Pin only public Ed25519 or RSA JWKs');
      }
    }
    directories.set(href, directory);
  }
  return directories;
}

async function readBody(body) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error('Key directory exceeds byte limit');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
}

function verifySignature({ key, base, signature }) {
  return new Promise(resolve => {
    const ed25519 = key.algorithm === 'ed25519';
    const options = ed25519 ? key.key : { key: key.key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 };
    try {
      verify(ed25519 ? null : 'sha512', Buffer.from(base, 'latin1'), options, signature, (error, valid) => resolve(!error && valid));
    } catch {
      resolve(false);
    }
  });
}

export function createSignatures(webBotAuth, origin, now = Date.now) {
  const site = parseUrl(origin);
  if (!site || site.origin !== origin) throw new TypeError('Set an exact origin');
  const directories = configure(webBotAuth);
  const remote = Array.from(directories.values()).filter(directory => !directory.pinned);
  const derived = {
    '@authority': () => site.host,
    '@scheme': () => site.protocol.slice(0, -1),
    '@target-uri': job => site.origin + job.target,
    '@method': job => job.method,
    '@path': job => job.target.split('?', 1)[0],
    '@query': job => job.target.includes('?') ? job.target.slice(job.target.indexOf('?')) : '?'
  };
  const lifecycle = new AbortController();
  const jobs = new Set();
  const queue = [];
  const waiters = [];
  const replay = new Map();
  let active = 0;
  let pruned = -Infinity;
  let scheduled = false;
  let pending;
  let timer;

  // A failed fetch keeps the last key set until it expires. Only a valid
  // replacement can withdraw a key.
  async function load(directory) {
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(5000)]);
    try {
      const response = await fetch(directory.href, { redirect: 'error', signal, headers: { accept: mediaType } });
      const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
      const length = response.headers.get('content-length');
      const accepted = new URL(directory.href).pathname === wellKnown ? type === mediaType : mediaTypes.has(type);
      if (response.status !== 200 || !accepted || length !== null && !(Number(length) <= maxBytes)) {
        response.body?.cancel().catch(() => {});
        fail();
      }
      const expiresAt = feedExpiry(response.headers, now());
      const document = JSON.parse(await readBody(response.body));
      if (!document || typeof document !== 'object' || Array.isArray(document) ||
          !Array.isArray(document.keys) || document.keys.length > maxKeys) fail();
      const keys = keySet(document.keys, directory.href, false);
      signal.throwIfAborted();
      directory.snapshot = { keys: expiresAt <= now() ? new Map() : keys, expiresAt };
      directory.failed = false;
    } catch {
      if (!lifecycle.signal.aborted) directory.failed = true;
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (lifecycle.signal.aborted || !remote.length) return;
    const time = now();
    let delay = maxRefresh;
    for (const directory of remote) {
      delay = Math.min(delay, directory.failed || !directory.snapshot ? retryDelay : directory.snapshot.expiresAt - time - minRefresh);
    }
    timer = setTimeout(refresh, Math.max(minRefresh, delay)).unref();
  }

  function refresh() {
    if (!pending && !lifecycle.signal.aborted && remote.length) {
      pending = Promise.all(remote.map(load)).finally(() => {
        pending = undefined;
        schedule();
      });
    }
    return pending ?? Promise.resolve();
  }

  function current(directory, keyid) {
    const snapshot = directory.snapshot;
    return snapshot && now() < snapshot.expiresAt ? snapshot.keys.get(keyid) : undefined;
  }

  function check(job) {
    let inputs, signatures, agents;
    try {
      inputs = dictionary(job.input);
      signatures = dictionary(job.signature);
      agents = dictionary(job.agent);
    } catch {
      return;
    }
    if (inputs.size !== signatures.size || Array.from(inputs.keys()).some(label => !signatures.has(label))) return;
    const tagged = Array.from(inputs).filter(([, entry]) => entry.params.get('tag')?.v === 'web-bot-auth');
    if (tagged.length !== 1) return;
    const [label, entry] = tagged[0];
    const signed = signatures.get(label);
    if (!entry.list || !signed || signed.list || signed.item.t !== 'bytes' || signed.params.size) return;
    for (const [name, value] of entry.params) if (parameterTypes[name] !== value.t) return;
    const value = name => entry.params.get(name)?.v;
    const [created, expires, keyid, alg] = ['created', 'expires', 'keyid', 'alg'].map(value);
    const at = Math.floor(job.at / 1000);
    if (created === undefined || expires === undefined || keyid === undefined || created < 0 || expires <= created ||
        expires - created > maxLifetime || created > at + skew || expires <= at - skew) return;

    const seen = new Set();
    const lines = [];
    let target = false;
    let agent;
    for (const component of entry.list) {
      if (component.item.t !== 'string') return;
      const name = component.item.v;
      const id = serialize(component);
      if (seen.has(id)) return;
      seen.add(id);
      let line;
      if (name === 'signature-agent') {
        const key = component.params.get('key');
        const signer = agents.get(label);
        if (agent !== undefined || component.params.size !== 1 || key?.t !== 'string' || key.v !== label ||
            !signer || signer.list || signer.item.t !== 'string' || signer.params.size) return;
        agent = signer.item.v;
        line = serialize(signer);
      } else {
        if (component.params.size || !Object.hasOwn(derived, name)) return;
        target ||= name === '@authority' || name === '@target-uri';
        line = derived[name](job);
      }
      lines.push(id + ': ' + line);
    }
    if (!target || agent === undefined) return;
    const href = directoryUrl(agent);
    const directory = href && directories.get(href);
    const key = directory && current(directory, keyid);
    if (!key || alg !== undefined && alg !== key.algorithm || signed.item.v.length !== key.size) return;
    const replayKey = createHash('sha256').update(directory.href).update('\n').update(signed.item.v).digest('base64url');
    if (replayed(replayKey, at)) return;
    lines.push('"@signature-params": ' + serialize(entry));
    return { directory, key, keyid, replayKey, at, until: expires + skew, base: lines.join('\n'), signature: signed.item.v };
  }

  // Replay is judged at arrival, so a slow duplicate still meets the first
  // use. A duplicate arrives before its entry's end, so after pruning an
  // entry, any unrecorded request that arrived before that end fails closed.
  function replayed(key, at) {
    return replay.has(key) ? replay.get(key) > at : at < pruned;
  }

  async function run(job) {
    const checked = check(job);
    if (!checked || !await verifySignature(checked) || !current(checked.directory, checked.keyid)) return;
    if (replayed(checked.replayKey, checked.at)) return;
    const time = now() / 1000;
    if (replay.size >= maxReplay) {
      for (const [key, until] of replay) {
        if (until > time) continue;
        replay.delete(key);
        pruned = Math.max(pruned, until);
      }
    }
    if (replay.size >= maxReplay) return;
    replay.delete(checked.replayKey);
    replay.set(checked.replayKey, checked.until);
    return { ...checked.directory.outcome };
  }

  function settle(job, result) {
    if (!jobs.delete(job)) return;
    const { done } = job;
    job.done = job.data = undefined;
    try {
      done(result);
    } catch {}
    if (!jobs.size) for (const resolve of waiters.splice(0)) resolve();
  }

  function pump() {
    scheduled = false;
    while (active < maxActive && queue.length) {
      const job = queue.shift();
      active++;
      run(job.data).then(result => settle(job, result), () => settle(job)).finally(() => {
        active--;
        pump();
      });
    }
  }

  schedule();
  refresh();
  return {
    refresh,
    drain() {
      return jobs.size ? new Promise(resolve => waiters.push(resolve)) : Promise.resolve();
    },
    capture(req, at = now()) {
      const headers = req?.headers ?? {};
      const fields = [headers.signature, headers['signature-input'], headers['signature-agent']];
      const { method, url } = req ?? {};
      if (!fields.every(field => typeof field === 'string' && field.length && field.length <= maxHeader) ||
          typeof method !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,32}$/.test(method) ||
          typeof url !== 'string' || url.length > maxTarget || !/^\/[\x21\x22\x24-\x7e]*$/.test(url) ||
          !Number.isSafeInteger(at)) return;
      return Object.freeze({ signature: fields[0], input: fields[1], agent: fields[2], method, target: url, at });
    },
    submit(data, done) {
      if (lifecycle.signal.aborted || typeof done !== 'function' || jobs.size >= maxQueue || !data) return false;
      const job = { data, done };
      jobs.add(job);
      queue.push(job);
      if (!scheduled) {
        scheduled = true;
        setImmediate(pump);
      }
      return true;
    },
    close() {
      if (lifecycle.signal.aborted) return;
      clearTimeout(timer);
      lifecycle.abort();
      queue.length = 0;
      for (const job of Array.from(jobs)) settle(job);
      replay.clear();
    }
  };
}

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { headerAnomalies } from './observe-headers.mjs';
import { createNetworks } from './observe-networks.mjs';
import { compileRoutes, destination, internal, pathname, prefix, resourceKind } from './observe-resources.mjs';
import { classify, feeds, schemas } from './observe-signals.mjs';
import { createSignatures } from './observe-signatures.mjs';
import { openStore, validSession } from './observe-store.mjs';

const assets = new Map([
  [prefix, ['observe.html', 'text/html']],
  [prefix + '/observe.woff2', ['observe.woff2', 'font/woff2']],
  [prefix + '/dashboard.css', ['observe.css', 'text/css']],
  [prefix + '/dashboard.js', ['observe-dashboard.mjs', 'text/javascript']],
  [prefix + '/report.js', ['observe-report.mjs', 'text/javascript']]
]);
const bounded = (n, low, high, fallback) => Number.isInteger(n) && n >= low && n <= high ? n : fallback;
const boolean = value => typeof value === 'boolean';
function send(res, status, value, type = 'application/json') {
  res.statusCode = status;
  res.setHeader('Content-Type', type === 'font/woff2' ? type : type + '; charset=utf-8');
  res.end(value === undefined ? undefined : type === 'application/json' ? JSON.stringify(value) : value);
}

export function createObserver(options) {
  const {
    site, origin, database, enabled = true, now: clock, authorize, routes = [],
    actions = [], views = [], campaigns = [], journey = [], sources = {},
    consent, session, include, identify, assistantChecks = false, browser = false, goal, basket, checkout,
    headerChecks = false, favicon = false, webBotAuth
  } = options;
  if (!site || !database || !origin || new URL(origin).origin !== origin) throw new TypeError('Set site, database and exact origin');
  if (typeof assistantChecks !== 'boolean' && typeof assistantChecks?.clientAddress !== 'function') {
    throw new TypeError('Set assistantChecks to a boolean or supply a trusted clientAddress function');
  }
  if (!boolean(headerChecks) || !boolean(favicon)) throw new TypeError('Set headerChecks and favicon to booleans');
  const { host, protocol } = new URL(origin);
  const retentionDays = bounded(options.retentionDays, 1, 90, 14);
  const maxEvents = bounded(options.maxEvents, 1, 50000, 10000);
  const idleMinutes = bounded(options.idleMinutes, 1, 480, 30);
  const capture = { hostMismatch: 0, excluded: 0, callbackErrors: 0, requests: 0 };
  const now = clock === undefined ? Date.now : () => sync(clock, n => Number.isSafeInteger(n) && n >= 0) ?? Date.now();
  // Invalid directory configuration throws before storage or list refreshes start.
  const signatures = enabled && webBotAuth !== undefined ? createSignatures(webBotAuth, origin, now) : undefined;
  const store = enabled && openStore({ site, origin, database, retentionDays, maxEvents, now });
  const networks = store && assistantChecks ? createNetworks(feeds, now) : undefined;
  const schema = schemas(actions, views, campaigns);
  const route = compileRoutes(routes);
  const requests = new WeakMap();
  const limits = new Map();
  let minute, batches;
  const health = store ? store.health : { storage: 'disabled', dropped: 0, rejected: 0, evicted: 0, duplicates: 0 };
  function sync(callback, valid) {
    try {
      const value = callback();
      // Shop hooks must not delay the response or leave a rejected promise unhandled.
      if (typeof value?.then === 'function') Promise.resolve(value).catch(() => {});
      else if (!valid || valid(value)) return value;
    } catch { /* Do not expose shop errors or callback results. */ }
    capture.callbackErrors++;
  }
  const canLink = req => req.headers['sec-gpc'] !== '1' && consent !== undefined &&
    sync(() => consent(req), boolean) === true;
  const allowed = req => include === undefined || sync(() => include(req), boolean) === true;
  const sessionId = req => sync(() => session?.(req), id => id === undefined || validSession(id));
  const reject = () => { health.rejected++; return false; };
  const scoped = (event, attempt) => {
    if (event.session && attempt) return store.digest('attempt', event.session, event.action, attempt);
    return event.request ?? event.id;
  };
  function applyResult(event, result) {
    const { action, outcome, attempt, receipt, quantity } = result;
    event.action = action;
    event.outcome = outcome;
    event.attempt = scoped(event, attempt);
    if (quantity !== undefined) event.quantity = quantity;
    else delete event.quantity;
    if (receipt) event.receipt = store.digest('receipt', action, receipt);
  }
  function read() {
    const events = store ? store.read() : [];
    return {
      site, now: now(), events, health: { ...health, capture: { ...capture }, assistantChecks: networks?.status() ?? {} },
      config: { browser, goal, basket, checkout, journey, mapped: actions.length > 0, retentionDays, maxEvents, idleMinutes,
        authorized: typeof authorize === 'function', linking: typeof consent === 'function', session: typeof session === 'function',
        merchantChecks: typeof identify === 'function', headerChecks, favicon, webBotAuth: Boolean(signatures),
        sources: Object.fromEntries(['edge', 'captcha', 'mcp', 'webmcp', 'analytics'].map(source => [
          source, ['connected', 'sampled', 'stale', 'unsupported'].includes(sources[source]) ? sources[source] : 'disconnected'
        ])) }
    };
  }
  function record(input) {
    if (!store) return false;
    try {
      const parsed = schema.adapter.safeParse(input);
      if (!parsed.success) return reject();
      const e = parsed.data;
      const received = now();
      if (e.at < received - retentionDays * 86400000 || e.at > received + 60000) return reject();
      const event = {
        v: 1, id: store.digest(e.source, e.id), at: e.at, received, source: e.source,
        channel: ['mcp', 'webmcp'].includes(e.source) ? e.source : 'unknown',
        session: store.session(e.session, e.at), kind: e.source, ...classify(e.identity)
      };
      if (e.source === 'business') applyResult(event, e.result);
      else if (e.source === 'analytics') {
        event.join = store.digest('analytics', e.join);
        event.outcome = e.outcome;
        event.campaign = e.campaign;
      } else {
        if (Boolean(e.action) !== Boolean(e.attempt)) return reject();
        event.action = e.action;
        if (e.attempt) event.attempt = scoped(event, e.attempt);
        event.outcome = e.outcome;
      }
      return store.append(event);
    } catch { health.dropped++; return false; }
  }
  function requestIdentity(req) {
    const check = networks && (feed => {
      const address = assistantChecks === true ? req.socket.remoteAddress : sync(() => assistantChecks.clientAddress(req));
      const result = networks.check(feed, address);
      if (assistantChecks !== true && address !== undefined && result === 'no_address') capture.callbackErrors++;
      return result;
    });
    const identity = identify === undefined ? undefined : sync(() => identify(req));
    if (identity !== undefined) {
      try {
        const result = classify(identity, req.headers, check);
        if (result.evidence !== 'merchant') capture.callbackErrors++;
        return result;
      } catch { capture.callbackErrors++; }
    }
    return classify(undefined, req.headers, check);
  }
  // Header codes can only add suspected automation to an otherwise unknown request.
  function headerIdentity(req) {
    const result = requestIdentity(req);
    if (!headerChecks || result.reason !== 'no_identity') return result;
    const anomalies = headerAnomalies(req, protocol === 'https:');
    return anomalies.length ? { ...result, actor: 'automation', confidence: 'suspected', reason: 'header_anomaly',
      evidence: 'header', anomalies } : result;
  }
  function commit(event, pending) {
    if (pending?.completions.length) {
      store.appendBatch([event, ...pending.completions.map(row => row.completion)]);
    } else store.append(event);
  }
  // A signed role replaces header, name and network evidence, never merchant proof.
  function applySignature(row, result) {
    if (result?.signerVerified !== true) return;
    row.signerVerified = true;
    if (result.signer) row.signer = result.signer;
    if (!result.actor || row.evidence === 'merchant') return;
    const conflict = Boolean(row.conflict || result.provider && row.claim && row.claim !== result.provider);
    for (const key of ['service', 'feed', 'claim', 'reference', 'anomalies', 'provider']) delete row[key];
    Object.assign(row, { actor: result.actor, confidence: 'verified', reason: 'web_bot_auth', evidence: 'signature',
      purpose: result.purpose, conflict }, result.provider && { provider: result.provider });
  }
  // Built outside observe() so the callback cannot keep the request or response alive.
  function signed(event, pending) {
    return result => {
      try {
        if (pending?.link?.forgotten) return;
        for (const row of [event, ...pending?.completions.map(item => item.completion) ?? []]) applySignature(row, result);
        commit(event, pending);
      } catch { health.dropped++; }
      finally { store.release(pending?.link); }
    };
  }
  function observe(req, res, path) {
    const method = req.method;
    const resource = resourceKind(method, path, req.headers, favicon);
    if (resource === null || requests.has(req)) return;
    // Snapshot signed inputs before merchant callbacks can rewrite the request.
    const aggregate = resource === 'favicon';
    const signature = signatures && !aggregate && req.headers['signature-input'] !== undefined ?
      signatures.capture(req) : undefined;
    if (!allowed(req)) { capture.excluded++; return; }
    const at = signature?.at ?? now();
    const started = performance.now();
    const area = destination(path, resource);
    const event = {
      v: 1, id: randomUUID(), source: 'server', channel: 'http',
      ...(resource ? { kind: 'resource', resource } : { kind: 'request', request: randomUUID() }),
      at, method, route: aggregate ? undefined : route(path),
      ...!aggregate && headerIdentity(req)
    };
    // Mark resources as observed without exposing an event to link() or outcome().
    const pending = resource ? null : { event, completions: [] };
    requests.set(req, pending);
    if (pending && canLink(req)) pending.link = store.hold(store.session(sessionId(req), at));
    function finish() {
      res.off('close', finish);
      res.off('finish', finish);
      requests.delete(req);
      let deferred = false;
      try {
        event.received = now();
        capture.requests++;
        capture.lastRequestAt = event.received;
        event.destination = area;
        // Favicons contribute only to the resource count, not identity or latency.
        if (aggregate) { store.append(event); return; }
        // A shop can establish its session after committing, up to response finish.
        if (pending) {
          if (pending.link?.forgotten) return;
          event.session = pending.link?.session;
          if (pending.attempt) event.attempt = scoped(event, pending.attempt);
          for (const { completion, attempt } of pending.completions) {
            completion.session = event.session;
            completion.attempt = scoped(completion, attempt);
          }
        }
        event.ms = Math.round(performance.now() - started);
        event.status = res.headersSent ? res.statusCode : undefined;
        if (!res.writableFinished) event.interrupted = true;
        // Verification runs after the response. The link stays held until the row commits.
        deferred = Boolean(signature && signatures.submit(signature, signed(event, pending)));
        if (!deferred) commit(event, pending);
      } catch { health.dropped++; }
      finally { if (!deferred) store.release(pending?.link); }
    }
    res.once('finish', finish);
    res.once('close', finish);
  }
  async function collect(req, res) {
    function refuse(status) {
      reject();
      req.resume();
      send(res, status);
    }
    if (req.method !== 'POST' || !allowed(req) || !canLink(req)) return refuse(403);
    if (req.headers['content-type']?.split(';')[0] !== 'application/json' || req.headers['content-encoding']) return refuse(415);
    if (Number(req.headers['content-length']) > 16384) return refuse(413);
    const received = now();
    if (Math.floor(received / 60000) !== minute) {
      minute = Math.floor(received / 60000);
      limits.clear();
      batches = 0;
    }
    if (++batches > 600) return refuse(429);
    const merchantSession = sessionId(req);
    const link = store.session(merchantSession, received);
    if (!link) return refuse(403);
    const count = limits.get(link) ?? 0;
    if (count >= 60) return refuse(429);
    limits.set(link, count + 1);
    let bytes = 0;
    const chunks = [];
    const pending = store.hold(link);
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > 16384) return refuse(413);
        chunks.push(chunk);
      }
    } finally { store.release(pending); }
    if (pending.forgotten) return refuse(403);
    let parsed;
    try { parsed = schema.browser.safeParse(JSON.parse(Buffer.concat(chunks).toString())); }
    catch { return refuse(400); }
    if (!parsed.success || parsed.data.some(e => e.at < received - 3600000 || e.at > received + 60000)) return refuse(400);
    const events = parsed.data.map(e => {
      const at = Math.min(e.at, received);
      const session = store.session(merchantSession, at);
      const event = {
        ...e, at, ...classify(), source: 'browser', channel: e.kind === 'view' ? 'browser' : 'dom', received,
        session, id: store.digest('client', session, e.id), page: store.digest('page', session, e.page)
      };
      if (e.attempt) event.attempt = scoped(event, e.attempt);
      return event;
    });
    // Beacon responses are off the shopper's path, so queued rows are written once this one is sent.
    res.once('finish', store.settle);
    send(res, store.appendBatch(events) ? 204 : 503);
  }
  async function serve(req, res, path) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    if ((req.headers.origin || req.method !== 'GET') && req.headers.origin !== origin ||
      ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) return send(res, 403);
    if (browser && path === prefix + '/events') return collect(req, res);
    if (browser && path === prefix + '/browser.js' && req.method === 'GET') {
      return send(res, 200, await readFile(new URL('observe-browser.mjs', import.meta.url)), 'text/javascript');
    }
    let granted = false;
    if (authorize !== undefined) {
      try {
        const result = await authorize(req, res);
        if (!boolean(result)) capture.callbackErrors++;
        granted = result === true;
      } catch { capture.callbackErrors++; }
    }
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!granted) return send(res, res.hasHeader('WWW-Authenticate') ? 401 : 403);
    if (path === prefix + '/test' && req.method === 'POST') {
      // A staff diagnostic must not evict a real observation from a full store.
      if (store.read().length >= maxEvents) return send(res, 200, { reached: true, stored: false, full: true });
      const id = randomUUID();
      const at = now();
      store.append({ v: 1, id, at, received: at, source: 'server', kind: 'test', method: 'POST' });
      return send(res, 200, { id, reached: true, stored: read().events.some(e => e.id === id) });
    }
    if (req.method !== 'GET') return send(res, 405);
    if (path === prefix + '/data') return send(res, 200, read());
    const asset = assets.get(path);
    if (!asset) return send(res, 404);
    send(res, 200, await readFile(new URL(asset[0], import.meta.url)), asset[1]);
  }
  function handle(req, res) {
    if (!store) return false;
    try {
      // HTTP/2 can omit Host. Then only an exact :authority counts, and both must agree.
      const authority = req.headers[':authority'];
      const name = req.headers.host ?? (req.httpVersionMajor === 2 ? authority : undefined);
      if (name !== host || authority !== undefined && authority !== name) { capture.hostMismatch++; return false; }
      const path = pathname(req.url, origin);
      if (internal(path)) {
        serve(req, res, path).catch(() => { if (!res.headersSent) send(res, 503); });
        return true;
      }
      observe(req, res, path);
    } catch { health.dropped++; }
    return false;
  }
  return {
    handle, read, record,
    async refreshAssistantChecks() { await Promise.all([networks?.refresh(), signatures?.refresh()]); },
    async drainSignatures() { await signatures?.drain(); },
    middleware(req, res, next) { if (!handle(req, res)) next(); },
    link(req, id) {
      try {
        const pending = requests.get(req);
        if (!pending) return;
        const hash = canLink(req) ? store.session(id, pending.event.at) : undefined;
        if (pending.link?.forgotten) return;
        store.release(pending.link);
        pending.link = store.hold(hash);
      } catch { health.dropped++; }
    },
    outcome(req, input) {
      try {
        const pending = requests.get(req);
        if (!pending || pending.link?.forgotten) return false;
        const { event, completions } = pending;
        const parsed = schema.business.safeParse(input);
        if (!parsed.success) return reject();
        const result = parsed.data;
        if (result.receipt && completions.length >= 511) return reject();
        pending.attempt = result.attempt;
        if (result.receipt) {
          // Each transport retry remains visible; only the committed receipt is unique.
          applyResult(event, { ...result, outcome: 'started', receipt: undefined });
          const completion = { ...event, id: randomUUID(), source: 'business', kind: 'business', at: now(), received: now() };
          applyResult(completion, result);
          completions.push({ completion, attempt: result.attempt });
        } else applyResult(event, result);
        return true;
      } catch { health.dropped++; return false; }
    },
    forget(id) { return store && store.forget(id); },
    // Pending verifications commit unsigned before the store closes.
    close() { signatures?.close(); networks?.close(); if (store) store.close(); }
  };
}

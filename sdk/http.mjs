import { Readable } from 'node:stream';
import { z } from 'zod';
import { Failure, APPROVAL_PROTOCOL, runtimeJwkSchema, parseApprovalWire } from './wire.mjs';
export { toHttpResponse } from './boundary.mjs';

export function send(res, status, value, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(value));
}

const APPROVAL_WINDOW_MS = 5_400_000;
function statusRetryAfterHeaders(result, nowMs = Date.now()) {
  if (!result || typeof result !== 'object') return {};
  if (result.status === 'pending' && Number.isFinite(result.approvalDeadline)) {
    const elapsedMs = Math.max(0, nowMs - (result.approvalDeadline - APPROVAL_WINDOW_MS));
    const seconds = elapsedMs < 30_000 ? 2 : elapsedMs < 300_000 ? 5 : 10;
    return { 'Retry-After': String(seconds) };
  }
  if (result.status === 'unknown') return { 'Retry-After': '2' };
  return {};
}

function enrichCompletionResult(result) {
  if (!result || typeof result !== 'object' || result.message) return result;
  if (result.status === 'expired') {
    const afterApproval = result.reason === 'execution_window_expired';
    return {
      ...result,
      code: result.code || (afterApproval ? 'execution_window_expired' : 'request_expired'),
      message: afterApproval
        ? 'Approved, but the completion window ended before the agent finished. This approval cannot be reused; ask the Human before starting a new request.'
        : 'The approval request expired before a Human decision was recorded. Ask the Human before starting a new request.'
    };
  }
  if (result.status === 'declined') {
    return {
      ...result,
      code: result.code || 'operation_declined',
      message: 'The Human declined this request in AgentVisa. Do not retry or create a new request without asking the Human.'
    };
  }
  if (result.status === 'invalidated') {
    return {
      ...result,
      code: result.code || result.reason || 'operation_invalidated',
      message: 'This request was invalidated because account, agent, or resource authority changed.'
    };
  }
  return result;
}
export async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const chunk of bodyStream(req)) {
    size += chunk.length;
    if (size > 24000) throw new Failure('request_too_large', 'Request body is too large.', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new Failure('invalid_json', 'A valid UTF-8 JSON body is required.'); }
}
function bodyStream(req) {
  if (req.rawBody !== undefined) {
    if (!(req.rawBody instanceof Uint8Array)) throw new Failure('raw_body_required', 'Preserve the original request bytes.', 400);
    return [Buffer.from(req.rawBody)];
  }
  if (req.body !== undefined || req.readableEnded) throw new Failure('raw_body_required', 'Mount AgentVisa before the JSON parser or preserve rawBody.', 400);
  return req;
}

export function preserveAgentVisaBody(req, _res, buffer) { req.rawBody = Buffer.from(buffer); }

function validateTarget(req, origin, trustedProxy) {
  const configured = new URL(origin);
  for (const name of ['host', 'x-forwarded-host', 'x-forwarded-proto', 'origin']) {
    const count = req.rawHeaders?.filter((_, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === name).length;
    const value = req.headers[name];
    if (count > 1 || Array.isArray(value) || typeof value === 'string' && value.includes(',')) throw new Failure('invalid_target', 'Duplicate routing headers are forbidden.', 403);
  }
  const host = req.headers['x-forwarded-host'];
  const proto = req.headers['x-forwarded-proto'];
  if ((host !== undefined || proto !== undefined) && trustedProxy !== true) throw new Failure('invalid_target', 'Forwarding requires a verified proxy peer.', 403);
  if (req.headers.host !== configured.host || host !== undefined && host !== configured.host || proto !== undefined && proto !== configured.protocol.slice(0, -1)) throw new Failure('invalid_target', 'Use the configured public Vendor origin.', 403);
}

export function isAgentVisaRoute(path) {
  return ['/api/shop-info', '/api/cache-status', '/api/agentvisa/info', '/api/agentvisa/cache-status', '/.well-known/agentvisa-keys', '/api/agentvisa/routes', '/api/agentvisa/complete', '/api/agentvisa/operation-status', '/api/agentvisa/eligibility-challenges', '/api/agentvisa/eligibility', '/api/agentvisa/eligibility-result', '/api/agentvisa/deliver', '/api/agentvisa/permits'].includes(path) || /^\/api\/approval-status\/[0-9a-f-]{36}$/.test(path);
}

export async function resolveAgentVisaSession(req, context) {
  const path = new URL(req.url, 'http://adapter.invalid').pathname;
  if (!isAgentVisaRoute(path)) return context();
  const publicRoute = ['/api/shop-info', '/api/cache-status', '/api/agentvisa/info', '/api/agentvisa/cache-status', '/.well-known/agentvisa-keys'].includes(path);
  if (publicRoute || (!req.headers.cookie && !req.headers.origin)) return {};
  return context();
}

export function createNodeHandler(gate, options) { return autonomousHandler(gate, options); }

export function createExpressMiddleware(gate, options, context = () => ({})) {
  const handler = createNodeHandler(gate, options);
  return async (req, res, next) => {
    try {
      if (!isAgentVisaRoute(new URL(req.url, options.origin).pathname)) return next();
      if (!await handler(req, res, await context(req))) next();
    } catch (error) { next(error); }
  };
}

export function createWebHandler(gate, options) {
  const handler = createNodeHandler(gate, options);
  return async (request, context = {}) => {
    const url = new URL(request.url);
    if (!isAgentVisaRoute(url.pathname)) return null;
    const headers = Object.fromEntries(request.headers);
    headers.host ??= url.host;
    if (url.origin !== options.origin) return Response.json({ code: 'invalid_target', message: 'Use the configured Vendor endpoint.' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    const req = request.body ? Readable.fromWeb(request.body) : Readable.from([]);
    Object.assign(req, { url: url.pathname + url.search, method: request.method, headers });
    const responseHeaders = new Headers();
    let status = 200;
    let body = null;
    const res = {
      setHeader(name, value) { responseHeaders.set(name, value); },
      writeHead(code, values = {}) { status = code; for (const [name, value] of Object.entries(values)) responseHeaders.set(name, value); },
      end(value) { body = value ?? null; }
    };
    await handler(req, res, context);
    return new Response(body, { status, headers: responseHeaders });
  };
}

const empty = z.object({}).strict();
const attachmentEnvelope = z.object({ input: z.object({ requestId: z.string().uuid(), grantToken: z.string().min(1).max(16384), requestPublicKey: runtimeJwkSchema }).strict(), proof: z.string().min(1).max(16384) }).strict();
const eligibilityIssueInput = z.object({ attemptId: z.string().uuid(), tool: z.string().min(1).max(160).default('check_eligibility'), claim: z.literal('age-gte-18').default('age-gte-18') }).strict();
const headlessEligibilityEnvelope = z.object({ input: attachmentEnvelope.shape.input.extend({ attemptId: z.string().uuid(), tool: z.string().min(1).max(160).optional(), claim: z.literal('age-gte-18').optional() }).strict(), proof: z.string().min(1).max(16384) }).strict();
const eligibilityPresentEnvelope = z.object({ input: z.object({ requestId: z.string().uuid(), eligibilityToken: z.string().min(1).max(16384), requestPublicKey: runtimeJwkSchema }).strict(), proof: z.string().min(1).max(16384) }).strict();
const eligibilityResultEnvelope = z.object({ input: z.object({ requestId: z.string().uuid() }).strict(), proof: z.string().min(1).max(16384) }).strict();
const permitRequestInput = z.object({ requestId: z.string().uuid(), minimumRemainingMs: z.number().int().min(0).max(60000).default(2000) }).strict();
async function readStrictEnvelope(req, schema, message = 'Use the strict canonical envelope.') {
  const chunks = []; let size = 0;
  for await (const chunk of bodyStream(req)) {
    size += chunk.length;
    if (size > 24000) throw new Failure('request_too_large', 'Request body is too large.', 413);
    chunks.push(chunk);
  }
  try { return parseApprovalWire(Buffer.concat(chunks), schema, 24000); }
  catch { throw new Failure('invalid_input', message, 400); }
}
export function autonomousHandler(gate, { origin, companionOrigin, trust }) {
  return async (req, res, { sessionToken, hostUserId, trustedProxy = false } = {}) => {
    const url = new URL(req.url, origin);
    const status = url.pathname.match(/^\/api\/approval-status\/([0-9a-f-]{36})$/);
    const metadata = ['/api/shop-info', '/api/cache-status', '/api/agentvisa/info', '/api/agentvisa/cache-status'].includes(url.pathname);
    const keys = url.pathname === '/.well-known/agentvisa-keys';
    const eligibilityRoute = ['/api/agentvisa/eligibility-challenges', '/api/agentvisa/eligibility', '/api/agentvisa/eligibility-result'].includes(url.pathname);
    const decisionRoute = ['/api/agentvisa/deliver', '/api/agentvisa/permits'].includes(url.pathname);
    const operationStatus = url.pathname === '/api/agentvisa/operation-status';
    if (!keys && !metadata && !status && url.pathname !== '/api/agentvisa/routes' && url.pathname !== '/api/agentvisa/complete' && !operationStatus && !eligibilityRoute && !decisionRoute) return false;
    try {
      res.setHeader('Cache-Control', 'no-store');
      validateTarget(req, origin, trustedProxy);
      if (url.origin !== origin || url.search) throw new Failure('invalid_target', 'Use the exact configured Vendor endpoint.', 403);
      const requestOrigin = req.headers.origin;
      if (requestOrigin && requestOrigin !== origin && !(metadata && requestOrigin === companionOrigin)) throw new Failure('wrong_origin', 'Use the original Vendor browser session.', 403);
      if (metadata && [origin, companionOrigin].includes(requestOrigin)) { res.setHeader('Access-Control-Allow-Origin', requestOrigin); res.setHeader('Vary', 'Origin'); }
      if (req.method === 'OPTIONS') {
        if (requestOrigin !== origin) throw new Failure('wrong_origin', 'Use the configured Vendor origin.', 403);
        res.writeHead(204); res.end(); return true;
      }
      const isPost = url.pathname === '/api/agentvisa/routes' || url.pathname === '/api/agentvisa/complete' || operationStatus || eligibilityRoute || decisionRoute;
      if (req.method !== (isPost ? 'POST' : 'GET')) throw new Failure('method_not_allowed', 'Unsupported request method.', 405);
      const browser = sessionToken !== undefined || req.headers.cookie !== undefined || requestOrigin !== undefined;
      if (req.method === 'POST' && browser && requestOrigin !== origin) throw new Failure('missing_origin', 'Browser requests require the original Vendor origin.', 403);
      if (browser && !metadata && !keys && !sessionToken) throw new Failure('session_required', 'Use the original Platform Session.', 403);
      if (sessionToken && typeof gate.onAuthorizeSession === 'function') await gate.onAuthorizeSession({ sessionToken, ...(hostUserId === undefined ? {} : { hostUserId }) });
      if ((metadata || keys) && typeof gate.refreshMetadata === 'function') await gate.refreshMetadata();
      if (keys) { send(res, 200, { token: gate.keyDocument() }); return true; }
      if (metadata) {
        send(res, 200, url.pathname.endsWith('/cache-status') ? gate.membershipStatus() : { protocol: APPROVAL_PROTOCOL, jwk: gate.jwk, origin, companionOrigin, issuerTrust: trust ?? gate.issuerTrust, approvalFlow: 'autonomous' });
      } else if (url.pathname === '/api/agentvisa/routes') {
        if (sessionToken !== undefined && (typeof sessionToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(sessionToken))) throw new Failure('session_required', 'Use the original authenticated Platform Session.', 403);
        const envelope = await readStrictEnvelope(req, attachmentEnvelope, 'Use the strict canonical attachment envelope.');
        const attached = await gate.attachRoute(sessionToken ? { sessionToken, envelope } : { envelope });
        if (!sessionToken && typeof gate.deliverPending === 'function') {
          try { await gate.deliverPending(); } catch {}
        }
        send(res, 200, attached);
      } else if (operationStatus) {
        const envelope = await readStrictEnvelope(req, attachmentEnvelope, 'Use the strict canonical operation status envelope.');
        const statusResult = await gate.operationStatus(sessionToken ? { sessionToken, envelope } : { envelope });
        send(res, 200, statusResult, statusRetryAfterHeaders(statusResult));
      } else if (url.pathname === '/api/agentvisa/complete') {
        if (typeof gate.completeAction !== 'function') throw new Failure('action_execution_unavailable', 'Direct action completion is unavailable on this Vendor.', 503);
        const envelope = await readStrictEnvelope(req, attachmentEnvelope, 'Use the strict canonical completion envelope.');
        const result = enrichCompletionResult(await gate.completeAction(sessionToken ? { sessionToken, envelope } : { envelope }));
        const statusCode = result.status === 'ok' ? 200 : (['approval_pending', 'route_required'].includes(result.status) ? 202 : 409);
        send(res, statusCode, result);
      } else if (eligibilityRoute && !browser) {
        const envelope = await readStrictEnvelope(req, url.pathname.endsWith('/eligibility-challenges') ? headlessEligibilityEnvelope : url.pathname.endsWith('/eligibility-result') ? eligibilityResultEnvelope : eligibilityPresentEnvelope);
        const method = url.pathname.endsWith('/eligibility-challenges') ? 'checkEligibility' : url.pathname.endsWith('/eligibility-result') ? 'getEligibilityResult' : 'presentEligibility';
        if (typeof gate[method] !== 'function') throw new Failure('eligibility_unavailable', 'Delegated eligibility is unavailable on this Vendor.', 503);
        send(res, 200, await gate[method]({ envelope }));
      } else {
        if (typeof sessionToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(sessionToken)) throw new Failure('session_required', 'Use the original authenticated Platform Session.', 403);
        if (status) send(res, 200, await gate.approvalStatus(sessionToken, status[1]));
        else if (url.pathname === '/api/agentvisa/deliver') {
          if (typeof gate.deliverPending !== 'function') throw new Failure('decision_provider_unavailable', 'Decision delivery is unavailable on this Vendor.', 503);
          await readStrictEnvelope(req, empty);
          send(res, 200, { delivered: await gate.deliverPending() });
        } else if (url.pathname === '/api/agentvisa/permits') {
          if (typeof gate.requestPermit !== 'function') throw new Failure('decision_provider_unavailable', 'Execution permit requests are unavailable on this Vendor.', 503);
          const input = await readStrictEnvelope(req, permitRequestInput);
          send(res, 200, await gate.requestPermit({ sessionToken, ...input }));
        } else if (url.pathname === '/api/agentvisa/eligibility-challenges') {
          if (typeof gate.checkEligibility !== 'function') throw new Failure('eligibility_unavailable', 'Delegated eligibility is unavailable on this Vendor.', 503);
          const input = await readStrictEnvelope(req, eligibilityIssueInput);
          send(res, 200, await gate.checkEligibility({ sessionToken, ...input }));
        } else if (url.pathname === '/api/agentvisa/eligibility') {
          if (typeof gate.presentEligibility !== 'function') throw new Failure('eligibility_unavailable', 'Delegated eligibility is unavailable on this Vendor.', 503);
          send(res, 200, await gate.presentEligibility({ sessionToken, envelope: await readStrictEnvelope(req, eligibilityPresentEnvelope) }));
        } else if (url.pathname === '/api/agentvisa/eligibility-result') {
          if (typeof gate.getEligibilityResult !== 'function') throw new Failure('eligibility_unavailable', 'Delegated eligibility is unavailable on this Vendor.', 503);
          send(res, 200, await gate.getEligibilityResult({ sessionToken, envelope: await readStrictEnvelope(req, eligibilityResultEnvelope) }));
        }
      }
    } catch (error) {
      if (error instanceof z.ZodError) send(res, 400, { code: 'invalid_input', message: 'The request does not match the schema.' });
      else if (error instanceof Failure || error.status >= 400 && error.status <= 599 && typeof error.code === 'string') send(res, error.status, { code: error.code, message: error.message });
      else throw error;
    }
    return true;
  };
}

import { APPROVAL_PROTOCOL, CONNECT_URL } from './wire.mjs';
import { cloneJson } from './json.mjs';

const AGENTVISA_BRAND = 'agentvisa.net';

const TOOL_HINTS = Object.freeze({
  'human-approval': `Requires AgentVisa human approval (${AGENTVISA_BRAND}, ${APPROVAL_PROTOCOL}). An enrolled AgentVisa connector is required before this action can take effect.`,
  'age-gte-18': `Requires AgentVisa age-gte-18 eligibility (${AGENTVISA_BRAND}, ${APPROVAL_PROTOCOL}). An enrolled AgentVisa connector is required to present eligibility.`
});

const BOUNDARY_TABLE = Object.freeze(Object.assign(Object.create(null), {
  ok: Object.freeze({
    validate: result => Object.hasOwn(result, 'outcome'),
    resolve: () => ({ httpStatus: 200, isError: false, requirement: null })
  }),
  allowed: Object.freeze({
    resolve: () => ({ httpStatus: 200, isError: false, requirement: null })
  }),
  consumed: Object.freeze({
    validate: result => Object.hasOwn(result, 'outcome'),
    resolve: () => ({ httpStatus: 200, isError: false, requirement: null })
  }),
  eligibility_satisfied: Object.freeze({
    validate: result => result.humanApproved === false,
    resolve: result => (result.historicalOnly === true || result.currentlyValid === false
      ? { httpStatus: 410, isError: true, requirement: null }
      : { httpStatus: 200, isError: false, requirement: null })
  }),
  approval_pending: Object.freeze({
    resolve: result => (result.blockedReason === 'decision_provider_unavailable'
      ? { httpStatus: 503, isError: true, requirement: null }
      : { httpStatus: 202, isError: true, requirement: null })
  }),
  approved: Object.freeze({
    resolve: result => (result.blockedReason === 'decision_provider_unavailable'
      ? { httpStatus: 503, isError: true, requirement: null }
      : { httpStatus: 202, isError: true, requirement: null })
  }),
  execution_in_progress: Object.freeze({
    resolve: () => ({ httpStatus: 409, isError: true, requirement: null })
  }),
  route_required: Object.freeze({
    validate: result => typeof result.intentToken === 'string' && result.intentToken.length > 0,
    resolve: () => ({ httpStatus: 403, isError: true, requirement: 'human-approval' })
  }),
  eligibility_required: Object.freeze({
    validate: result => typeof result.challengeToken === 'string' && result.challengeToken.length > 0,
    resolve: () => ({ httpStatus: 403, isError: true, requirement: 'age-gte-18' })
  }),
  declined: Object.freeze({
    resolve: () => ({ httpStatus: 403, isError: true, requirement: null })
  }),
  reconciliation_required: Object.freeze({
    resolve: () => ({ httpStatus: 409, isError: true, requirement: null })
  }),
  expired: Object.freeze({
    resolve: () => ({ httpStatus: 410, isError: true, requirement: null })
  }),
  invalidated: Object.freeze({
    resolve: () => ({ httpStatus: 409, isError: true, requirement: null })
  })
}));

function noticeBody(result, requirement) {
  if (!requirement) return result;
  const fields = ['protocol', 'requirement', 'connectUrl', 'message'];
  if (fields.every(field => !Object.hasOwn(result, field))) {
    return { ...result, protocol: APPROVAL_PROTOCOL, requirement, connectUrl: CONNECT_URL,
      message: `This action requires ${requirement}. Visit ${CONNECT_URL} to connect.` };
  }
  if (fields.some(field => typeof result[field] !== 'string' || !result[field])) {
    throw new TypeError('Expected a complete AgentVisa notice.');
  }
  return result;
}

function challengeParameter(value) {
  if (!/^[\x20-\x7e]+$/.test(value)) throw new TypeError('Invalid AgentVisa challenge header parameter.');
  return '"' + value.replace(/["\\]/g, '\\$&') + '"';
}

function resolveBoundary(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new TypeError('Expected an AgentVisa action or eligibility result object.');
  }
  let copy;
  try {
    copy = cloneJson(result);
  } catch {
    throw new TypeError('AgentVisa result must be valid JSON data.');
  }
  if (typeof copy.status !== 'string' || !Object.hasOwn(BOUNDARY_TABLE, copy.status)) {
    throw new TypeError('Unsupported AgentVisa result status.');
  }
  const entry = BOUNDARY_TABLE[copy.status];
  if (entry.validate && !entry.validate(copy)) {
    throw new TypeError(`Malformed AgentVisa '${copy.status}' result.`);
  }
  const mapped = entry.resolve(copy);
  return { mapped, body: noticeBody(copy, mapped.requirement) };
}

export function toHttpResponse(result) {
  const { mapped, body } = resolveBoundary(result);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (mapped.requirement) {
    headers['WWW-Authenticate'] = `AgentVisa realm="${AGENTVISA_BRAND}", protocol=${challengeParameter(body.protocol)}, requirement=${challengeParameter(body.requirement)}, connect=${challengeParameter(body.connectUrl)}`;
  }
  return { status: mapped.httpStatus, headers, body };
}

export function toMcpToolResult(result) {
  const { mapped, body } = resolveBoundary(result);
  return {
    isError: mapped.isError,
    content: [{ type: 'text', text: JSON.stringify(body) }],
    structuredContent: body
  };
}

export function agentVisaToolHint(requirement) {
  if (typeof requirement !== 'string' || !Object.hasOwn(TOOL_HINTS, requirement)) {
    throw new TypeError("Requirement must be 'human-approval' or 'age-gte-18'.");
  }
  return TOOL_HINTS[requirement];
}

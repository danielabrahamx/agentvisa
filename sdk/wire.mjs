import canonicalize from 'canonicalize';
import { z } from 'zod';
import { cloneJson } from './json.mjs';
export class Failure extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}
export const APPROVAL_PROTOCOL = 'agentvisa-approval/3';
export const HOSTED_BODY_BYTES = 64000;
export const safeTime = z.number().int().nonnegative().safe();
export const uuid = z.string().uuid();
export const hashSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const token = z.string().min(1).max(16384);
export const toolSchema = z.string().min(1).max(160);
export const environmentSchema = z.enum(['local-demo', 'public-demo', 'isolated-test', 'private-staging', 'production']);
export const originSchema = z.string().max(512).refine(value => { try { const u = new URL(value); return u.origin === value && (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))); } catch { return false; } });
const publicJwkSchema = z.object({ kty: z.literal('EC'), crv: z.literal('P-256'), x: hashSchema, y: hashSchema }).strict();
export const runtimeJwkSchema = z.object({ kty: z.literal('OKP'), crv: z.literal('Ed25519'), x: hashSchema }).strict();
export const jsonSchema = z.unknown().transform((value, ctx) => { try { return cloneJson(value); } catch (error) { ctx.addIssue({ code: 'custom', message: error.message }); return z.NEVER; } });
export const outcomeSchema = z.unknown().transform((value, ctx) => {
  try {
    const outcome = cloneJson(value, 16);
    if (Buffer.byteLength(canonicalize(outcome)) > 16000) throw new Error('Business receipts must fit 16000 canonical UTF-8 bytes. Store larger data in your application and return a receipt reference.');
    return outcome;
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: error.message });
    return z.NEVER;
  }
});
export const json = value => canonicalize(cloneJson(value));
export function parseApprovalWire(bytes, schema, maximum = HOSTED_BODY_BYTES) {
  const text = typeof bytes === 'string' ? bytes : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (Buffer.byteLength(text) > maximum) throw new Failure('request_too_large', 'Request body is too large.', 413);
  const value = JSON.parse(text);
  cloneJson(value, 24);
  if (json(value) !== text) throw new Failure('invalid_input', 'Use canonical JSON.', 400);
  return schema.parse(value);
}
export const resourceRevisionsSchema = z.record(toolSchema, safeTime.nullable());
export const revisionsSchema = z.object({ policyVersion: safeTime, resourceRevisions: resourceRevisionsSchema }).strict();
export const scopeSchema = z.object({ requestId: uuid.nullable(), sessionBinding: hashSchema.nullable(), resourceKeys: z.array(toolSchema), tool: toolSchema.nullable() }).strict();
const display = z.object({ title: z.string().min(1).max(160).optional(), summary: z.string().max(2000).optional(), lines: z.array(z.string().max(500)).max(30).optional(), fields: z.array(z.object({ label: z.string().max(160), value: z.string().max(1000) }).strict()).max(30).optional() }).strict();
export const actionSchema = revisionsSchema.extend({ sessionToken: hashSchema, hostUserId: z.string().min(1).max(256).optional(), attemptId: uuid, tool: toolSchema, args: jsonSchema, requiresApproval: z.boolean(), display: display.optional(), authorityMode: z.enum(['eligible-owner', 'platform-account']).optional(), accountLinkRef: hashSchema.nullable().optional() }).strict();
const requestInput = z.object({ requestId: uuid, grantToken: token, requestPublicKey: runtimeJwkSchema }).strict();
const envelope = input => z.object({ input, proof: token }).strict();
const routed = input => z.object({ sessionToken: hashSchema.optional(), envelope: envelope(input) }).strict();
export const identitySchema = z.object({ requestId: uuid, attemptId: uuid, permitId: uuid, executionGeneration: safeTime, policyVersion: safeTime, resourceRevisions: resourceRevisionsSchema, args: jsonSchema, tool: toolSchema, sessionBinding: hashSchema }).strict();
export const claimSchema = identitySchema.extend({ cid: uuid, authorization: z.enum(['agentvisa-permit', 'merchant-policy']), at: safeTime, claimExpiresAt: safeTime, executionStoreId: uuid }).strict();
export const evidenceSchema = z.discriminatedUnion('state', [z.object({ state: z.literal('unknown') }).strict(), z.object({ state: z.literal('closed') }).strict(), z.object({ state: z.literal('committed'), outcome: outcomeSchema }).strict()]);
export const operations = {
  metadata: z.object({}).strict(),
  'sessions/create': z.object({ expiresAt: safeTime, hostUserId: z.string().min(1).max(256).optional() }).strict(),
  'sessions/authenticate': z.object({ sessionToken: hashSchema }).strict(),
  'sessions/authorize': z.object({ sessionToken: hashSchema, hostUserId: z.string().min(1).max(256).optional() }).strict(),
  'sessions/revoke': z.object({ sessionToken: hashSchema.optional(), sessionBinding: hashSchema.optional(), hostUserId: z.string().min(1).max(256).optional(), reason: z.string().min(1).max(160).optional() }).strict(),
  'actions/authorize': actionSchema.extend({ executionStoreId: uuid.optional() }).strict(),
  'actions/complete': routed(requestInput).extend({ executionStoreId: uuid }).strict(),
  'actions/attach': routed(requestInput),
  'actions/status': z.object({ sessionToken: hashSchema, requestId: uuid }).strict(),
  'operations/status': routed(requestInput),
  'eligibility/check': z.union([z.object({ sessionToken: hashSchema, attemptId: uuid, tool: toolSchema.optional(), claim: z.literal('age-gte-18').optional() }).strict(), routed(requestInput.extend({ attemptId: uuid, tool: toolSchema.optional(), claim: z.literal('age-gte-18').optional() }).strict())]),
  'eligibility/present': routed(z.object({ requestId: uuid, eligibilityToken: token, requestPublicKey: runtimeJwkSchema }).strict()),
  'eligibility/result': routed(z.object({ requestId: uuid }).strict()),
  'execution/status': z.object({ requestId: uuid }).strict(),
  'execution/context': z.object({ requestId: uuid, expectedGeneration: safeTime, executionStoreId: uuid }).strict(),
  'execution/validate': z.object({ context: claimSchema }).strict(),
  'execution/report': z.object({ context: claimSchema, evidence: evidenceSchema }).strict(),
  'decisions/deliver': z.object({}).strict()
};
export const requestSchema = operation => z.object({ vendorOrigin: originSchema, environment: environmentSchema, input: operations[operation], revisions: revisionsSchema.optional() }).strict();
export const CONNECT_URL = 'https://agentvisa.net/connect';

function gateResponses(object, connectUrl) {
  const jwk = object(publicJwkSchema.shape);
  const notice = requirement => ({
    protocol: z.literal(APPROVAL_PROTOCOL),
    requirement: z.literal(requirement),
    connectUrl,
    message: z.string().min(1)
  });
  const acknowledgement = object({
    requestId: uuid, grantId: uuid, challengeHash: hashSchema, state: z.literal('delivered'), version: safeTime
  });
  const delivery = object({
    state: z.enum(['pending', 'leased', 'acknowledged', 'cancelled', 'unattached']),
    acknowledgement: acknowledgement.nullable()
  });
  const context = object(claimSchema.shape);
  const action = {
    requestId: uuid.optional(), cid: uuid.optional(), approval: z.enum(['granted','not-granted','not-required']).optional(),
    outcome: jsonSchema.optional(), recovered: z.boolean().optional(), reason: z.string().nullable().optional(),
    code: z.string().max(160).optional(), message: z.string().max(1000).optional(),
    generation: safeTime.optional(), expiresAt: safeTime.optional(), approvalDeadline: safeTime.optional(),
    approvedAt: safeTime.nullable().optional(), executionDeadline: safeTime.nullable().optional(),
    delivery: delivery.optional(), execution: z.literal('blocked').optional(), blockedReason: z.string().optional(),
    intentToken: token.optional(), vendorOrigin: originSchema.optional(),
    retry: object({ tool: toolSchema, attemptId: uuid }).optional(), routeAttachmentId: uuid.optional()
  };
  const actionResult = z.discriminatedUnion('status', [
    object({ ...action, status: z.literal('route_required'), intentToken: token, ...notice('human-approval') }),
    object({ ...action, status: z.literal('execution_claim'), context }),
    object({ ...action, status: z.enum(['ok','allowed','approval_pending','approved','consumed','execution_in_progress','reconciliation_required','declined','expired','invalidated','pending','delivery_pending']) })
  ]);
  const member = object({
    available: z.boolean(), version: safeTime.nullable(), epoch: uuid, root: z.string().nullable(), members: safeTime,
    expiresAt: safeTime.nullable(), lastAttempt: safeTime.nullable().optional(), lastSuccess: safeTime.nullable().optional(),
    lastError: z.string().nullable().optional(), refreshes: safeTime.optional(), intervalMs: safeTime.optional(), timeoutMs: safeTime.optional()
  });
  const trust = object({
    protocol: z.literal('agentvisa-semaphore/1'), issuer: z.string(), epoch: uuid, issuerOrigin: originSchema,
    snapshotUrl: z.string(), jwk,
    authority: object({ version: z.literal('agentvisa-authority/1'), providerId: z.string(), attestationJwk: jwk }).optional()
  });
  const session = object({ sessionBinding: hashSchema, expiresAt: safeTime, hostUserId: z.string().optional() });
  const eligible = object({
    status: z.literal('eligibility_satisfied'), resultId: uuid, requestId: uuid, claim: z.literal('age-gte-18'),
    humanApproved: z.literal(false), checkedAt: safeTime, expiresAt: safeTime
  });
  const operationStatus = object({
    protocol: z.literal(APPROVAL_PROTOCOL), version: z.literal('agentvisa-operation-status/1'),
    operationId: uuid, requestId: uuid, grantId: uuid,
    status: z.enum(['pending', 'approved', 'declined', 'expired', 'invalidated', 'completed', 'reconciliation_required', 'unknown']),
    retryable: z.boolean(), reason: z.string().max(160).nullable(),
    approvalDeadline: safeTime, executionDeadline: safeTime.nullable(),
    delivery: object({ authority: z.literal('vendor'), state: z.enum(['unattached', 'pending', 'leased', 'acknowledged', 'cancelled', 'unknown']) }),
    decision: object({ authority: z.literal('companion'), state: z.enum(['pending', 'approved', 'declined', 'unknown']) }),
    execution: z.discriminatedUnion('state', [
      object({ authority: z.literal('vendor'), state: z.literal('completed'), outcome: jsonSchema }),
      object({ authority: z.literal('vendor'), state: z.enum(['not_started', 'executing', 'reconciliation_required', 'unknown']), outcome: z.null() })
    ])
  }).refine(value => (value.status === 'completed') === (value.execution.state === 'completed'));
  return {
    scope: object(scopeSchema.shape),
    error: object({ code: z.string().max(160), message: z.string().max(1000) }),
    actions: actionResult,
    operations: {
      metadata: object({ jwk, issuerTrust: trust, companionOrigin: originSchema, membership: member, keyDocument: token }),
      'sessions/create': session.extend({ sessionToken: hashSchema }),
      'sessions/authenticate': session,
      'sessions/authorize': session,
      'sessions/revoke': object({ revoked: safeTime, sessionBindings: z.array(hashSchema) }),
      'operations/status': operationStatus,
      'eligibility/check': object({
        status: z.literal('eligibility_required'), mode: z.literal('eligibility-only'), requestId: uuid, attemptId: uuid,
        challengeToken: token, vendorOrigin: originSchema, expiresAt: safeTime, ...notice('age-gte-18')
      }),
      'eligibility/present': eligible,
      'eligibility/result': eligible.extend({ currentlyValid: z.boolean(), historicalOnly: z.boolean() }),
      'execution/context': context,
      'execution/status': object({
        requestId: uuid, state: z.enum(['pending','approved','executing','consumed','reconciliation_required','declined','expired','invalidated']),
        executionGeneration: safeTime, executionStoreId: uuid.nullable(), permitExpiresAt: safeTime.nullable(), outcome: jsonSchema, reason: z.string().nullable()
      }),
      'execution/validate': object({ active: z.literal(true) }),
      'decisions/deliver': object({ delivered: safeTime })
    }
  };
}

export const { operations: responses, actions: actionResultSchema } = gateResponses(shape => z.object(shape).strict(), z.literal(CONNECT_URL));
export const trustedGateResponses = gateResponses(shape => z.object(shape).passthrough(), z.url({ protocol: /^https$/ }));

export function validateEndpoint(endpoint, environment, loopbackTest) {
  originSchema.parse(endpoint);
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' && !(loopbackTest === true && ['local-demo','public-demo','isolated-test'].includes(environment) && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))) throw new Failure('https_required', 'Use HTTPS for the Hosted Gate.', 400);
}

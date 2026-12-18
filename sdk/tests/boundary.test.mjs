import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createAgentVisaClient, createExecutionStore, toMcpToolResult, agentVisaToolHint } from '@agentvisa.net/sdk';
import { toHttpResponse } from '@agentvisa.net/sdk/http';
import sdkPackage from '../package.json' with { type: 'json' };
import { actionResultSchema, json, responses, trustedGateResponses } from '../wire.mjs';

const vendorOrigin = 'https://vendor.example';
const companionOrigin = 'https://companion.example';
const sessionToken = 's'.repeat(43);
const sessionBinding = 'b'.repeat(43);
const validJwk = { kty: 'EC', crv: 'P-256', x: 'a'.repeat(43), y: 'b'.repeat(43) };

function rawRouteRequired(attemptId = randomUUID(), requestId = randomUUID()) {
  return {
    requestId,
    cid: requestId,
    expiresAt: 1_800_000_000_000,
    approvalDeadline: 1_800_000_000_000,
    approvedAt: null,
    executionDeadline: null,
    approval: 'not-granted',
    delivery: { state: 'unattached', acknowledgement: null },
    status: 'route_required',
    intentToken: 'header.payload.signature',
    vendorOrigin,
    retry: { tool: 'reserve', attemptId }
  };
}

function rawEligibilityRequired(attemptId = randomUUID(), requestId = randomUUID()) {
  return {
    status: 'eligibility_required',
    mode: 'eligibility-only',
    requestId,
    attemptId,
    challengeToken: 'header.payload.signature',
    vendorOrigin,
    expiresAt: 1_800_000_000_000
  };
}

function baseStatus(requestId = randomUUID()) {
  return {
    requestId,
    cid: requestId,
    expiresAt: 1_800_000_000_000,
    approvalDeadline: 1_800_000_000_000,
    approvedAt: null,
    executionDeadline: null,
    delivery: { state: 'acknowledged', acknowledgement: null }
  };
}

async function stubHostedGate(t, handlers) {
  const metadata = {
    jwk: validJwk,
    issuerTrust: {
      protocol: 'agentvisa-semaphore/1',
      issuer: 'agentvisa-local-test-provider',
      epoch: randomUUID(),
      issuerOrigin: 'https://issuer.example',
      snapshotUrl: 'https://issuer.example/v1/group',
      jwk: validJwk
    },
    companionOrigin,
    membership: {
      available: true,
      version: 1,
      epoch: randomUUID(),
      root: '1',
      members: 1,
      expiresAt: 1_800_000_000_000
    },
    keyDocument: 'keys.doc.jwt'
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks).toString('utf8');
    const body = JSON.parse(bytes);
    if (req.headers['x-agentvisa-sdk'] !== `@agentvisa.net/sdk/${sdkPackage.version}` || bytes !== json(body)) {
      res.writeHead(400);
      res.end(json({ code: 'invalid_request', message: 'Expected canonical JSON and the SDK version.' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    if (req.url === '/v1/metadata') { res.end(json({ ...metadata, futureMetadata: true })); return; }
    if (req.url.endsWith('/scope')) {
      res.end(json({ futureScope: true, requestId: null, sessionBinding, resourceKeys: [], tool: body.input?.tool ?? 'reserve' }));
      return;
    }
    const op = req.url.slice('/v1/'.length);
    res.end(json(handlers[op](body.input)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return 'http://127.0.0.1:' + server.address().port;
}

test('SDK sends its version on every request and preserves additive Hosted Gate response fields', async t => {
  const attemptId = randomUUID();
  const requestId = randomUUID();
  const notice = {
    protocol: 'agentvisa-approval/3', connectUrl: 'https://agentvisa.net/connect',
    message: 'Updated instructions from Hosted Gate.', futureField: { versions: [1, 2] }
  };
  const wireRoute = { ...rawRouteRequired(attemptId, requestId), ...notice, requirement: 'human-approval' };
  wireRoute.retry.futureRetry = true;
  const wireEligibility = { ...rawEligibilityRequired(), ...notice, requirement: 'age-gte-18' };

  let authorizeMode = 'route';
  const wireCompleteOk = { status: 'ok', recovered: false, requestId, cid: requestId, approval: 'granted', outcome: { id: 'res-1' }, futureField: 3 };
  let completionResponse = wireCompleteOk;
  const eligibilityReceipt = {
    status: 'eligibility_satisfied',
    resultId: randomUUID(),
    requestId,
    claim: 'age-gte-18',
    humanApproved: false,
    checkedAt: 1_700_000_000_000,
    expiresAt: 1_800_000_000_000
  };
  const endpoint = await stubHostedGate(t, {
    'actions/authorize': () => (authorizeMode === 'route' ? wireRoute : { status: 'allowed', approval: 'not-required' }),
    'actions/status': () => wireRoute,
    'actions/complete': () => completionResponse,
    'eligibility/check': () => wireEligibility,
    'eligibility/present': () => eligibilityReceipt
  });

  const client = await createAgentVisaClient({
    endpoint,
    credential: 'c'.repeat(43),
    vendorOrigin,
    environment: 'local-demo',
    loopbackTest: true,
    resolveRevisions: () => ({ policyVersion: 1, resourceRevisions: {} })
  });
  t.after(() => client.close());
  const state = { policyVersion: 1, resourceRevisions: {} };
  const executionStore = createExecutionStore({
    transact: work => work(state, 1_700_000_000_000),
    resolveRevisions: current => ({ policyVersion: current.policyVersion, resourceRevisions: current.resourceRevisions })
  });
  client.registerExecutor('reserve', () => ({ id: 'res-1' }), executionStore);

  const authorized = await client.authorizeAction({
    sessionToken,
    attemptId,
    tool: 'reserve',
    args: { sku: 'RIOJA-750' },
    policyVersion: 1,
    resourceRevisions: {},
    requiresApproval: true
  });
  assert.deepEqual(authorized, wireRoute);
  assert.deepEqual(await client.approvalStatus(sessionToken, requestId), wireRoute);
  assert.deepEqual(toHttpResponse(authorized).body, wireRoute);
  assert.deepEqual(toMcpToolResult(authorized).structuredContent, wireRoute);
  await assert.rejects(client.checkEligibility({ sessionToken, attemptId, futureInput: true }), { name: 'ZodError' });

  authorizeMode = 'allowed';
  const allowed = await client.authorizeAction({
    sessionToken,
    attemptId: randomUUID(),
    tool: 'reserve',
    args: { sku: 'TONIC-200' },
    policyVersion: 1,
    resourceRevisions: {},
    requiresApproval: false
  });
  assert.deepEqual(allowed, { status: 'allowed', approval: 'not-required' });

  const eligibility = await client.checkEligibility({ sessionToken, attemptId: randomUUID() });
  assert.deepEqual(eligibility, wireEligibility);
  wireEligibility.challengeToken = 42;
  await assert.rejects(client.checkEligibility({ sessionToken, attemptId }), { code: 'gate_response_invalid' });

  const requestPublicKey = { kty: 'OKP', crv: 'Ed25519', x: 'k'.repeat(43) };
  const proof = 'proof.jwt.sig';
  const completionInput = {
    envelope: { input: { requestId, grantToken: 'grant.jwt.sig', requestPublicKey }, proof }
  };
  assert.deepEqual(await client.completeAction(completionInput), wireCompleteOk);
  const presented = await client.presentEligibility({
    envelope: { input: { requestId, eligibilityToken: 'eligibility.jwt.sig', requestPublicKey }, proof }
  });
  assert.deepEqual(presented, eligibilityReceipt);
  completionResponse = presented;
  await assert.rejects(client.completeAction(completionInput), { code: 'gate_response_invalid' });
});

test('toHttpResponse maps every public status, challenge header, and special refusal case', () => {
  const eligibilityOk = {
    status: 'eligibility_satisfied',
    resultId: randomUUID(),
    requestId: randomUUID(),
    claim: 'age-gte-18',
    humanApproved: false,
    checkedAt: 1_700_000_000_000,
    expiresAt: 1_800_000_000_000
  };
  const cases = [
    { input: { status: 'ok', recovered: false, requestId: randomUUID(), cid: randomUUID(), approval: 'granted', outcome: { id: 'r1' } }, status: 200, challenge: null },
    { input: { status: 'allowed', approval: 'not-required' }, status: 200, challenge: null },
    { input: { ...baseStatus(), status: 'consumed', approval: 'granted', outcome: { id: 'r2' } }, status: 200, challenge: null },
    { input: eligibilityOk, status: 200, challenge: null },
    { input: { ...eligibilityOk, currentlyValid: true, historicalOnly: false }, status: 200, challenge: null },
    { input: { ...eligibilityOk, currentlyValid: false, historicalOnly: true }, status: 410, challenge: null },
    { input: { ...eligibilityOk, currentlyValid: false, historicalOnly: false }, status: 410, challenge: null },
    { input: { ...baseStatus(), status: 'approval_pending', approval: 'not-granted', execution: 'blocked', blockedReason: 'execution_unavailable' }, status: 202, challenge: null },
    { input: { ...baseStatus(), status: 'approval_pending', approval: 'not-granted', execution: 'blocked', blockedReason: 'decision_provider_unavailable' }, status: 503, challenge: null },
    { input: { ...baseStatus(), status: 'approved', approval: 'not-granted', execution: 'blocked', blockedReason: 'execution_unavailable' }, status: 202, challenge: null },
    { input: { ...baseStatus(), status: 'approved', approval: 'not-granted', execution: 'blocked', blockedReason: 'decision_provider_unavailable' }, status: 503, challenge: null },
    { input: { status: 'execution_in_progress', requestId: randomUUID(), approval: 'granted' }, status: 409, challenge: null },
    { input: rawRouteRequired(), status: 403, challenge: 'AgentVisa realm="agentvisa.net", protocol="agentvisa-approval/3", requirement="human-approval", connect="https://agentvisa.net/connect"' },
    { input: rawEligibilityRequired(), status: 403, challenge: 'AgentVisa realm="agentvisa.net", protocol="agentvisa-approval/3", requirement="age-gte-18", connect="https://agentvisa.net/connect"' },
    { input: { ...baseStatus(), status: 'declined', approval: 'not-granted', reason: null }, status: 403, challenge: null },
    { input: { ...baseStatus(), status: 'reconciliation_required', approval: 'not-granted', reason: 'uncertain', execution: 'blocked', blockedReason: 'reconciliation_required' }, status: 409, challenge: null },
    { input: { ...baseStatus(), status: 'expired', approval: 'not-granted', reason: null }, status: 410, challenge: null },
    { input: { ...baseStatus(), status: 'invalidated', approval: 'not-granted', reason: 'basket_changed' }, status: 409, challenge: null }
  ];

  for (const row of cases) {
    const snapshot = JSON.stringify(row.input);
    const reply = toHttpResponse(row.input);
    assert.equal(reply.status, row.status, row.input.status);
    assert.equal(reply.headers['Content-Type'], 'application/json; charset=utf-8');
    assert.equal(reply.headers['Cache-Control'], 'no-store');
    if (row.challenge) {
      assert.equal(reply.headers['WWW-Authenticate'], row.challenge);
      assert.equal(reply.body.protocol, 'agentvisa-approval/3');
      assert.ok(reply.body.message.includes('https://agentvisa.net/connect'));
    } else {
      assert.equal(Object.hasOwn(reply.headers, 'WWW-Authenticate'), false, row.input.status);
    }
    assert.equal(JSON.stringify(row.input), snapshot);
  }
});

test('boundary helpers forward complete notices and derive the HTTP challenge from their fields', () => {
  for (const result of [rawRouteRequired(), rawEligibilityRequired()]) {
    const fromGate = {
      ...result, protocol: 'agentvisa-approval/4', requirement: 'updated-requirement',
      connectUrl: 'https://agentvisa.net/connect?flow=updated', message: 'Current Gate guidance.', future: [false]
    };
    const httpReply = toHttpResponse(fromGate);
    assert.equal(httpReply.headers['WWW-Authenticate'], 'AgentVisa realm="agentvisa.net", protocol="agentvisa-approval/4", requirement="updated-requirement", connect="https://agentvisa.net/connect?flow=updated"');
    const mcpReply = toMcpToolResult(fromGate);
    assert.deepEqual(httpReply.body, fromGate);
    assert.deepEqual(mcpReply.structuredContent, fromGate);
    assert.deepEqual(JSON.parse(mcpReply.content[0].text), fromGate);
    assert.throws(() => toHttpResponse({ ...fromGate, protocol: 'invalid\r\nheader' }), TypeError);
  }
});

test('boundary helpers preserve falsy outcomes and reject malformed input', () => {
  for (const falsyOutcome of [null, false, 0, '']) {
    const okInput = { status: 'ok', recovered: false, requestId: randomUUID(), cid: randomUUID(), approval: 'granted', outcome: falsyOutcome };
    assert.equal(toHttpResponse(okInput).status, 200);
    assert.equal(toMcpToolResult(okInput).isError, false);
  }

  const circular = { status: 'allowed', approval: 'not-required' };
  circular.self = circular;
  let getterCalls = 0;
  const statefulGetter = {};
  Object.defineProperty(statefulGetter, 'status', {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls++;
      if (getterCalls >= 2) {
        Object.defineProperty(this, 'status', { value: 'toString', enumerable: true, writable: true, configurable: true });
      }
      return 'allowed';
    }
  });
  const inheritedStatus = Object.create({ status: 'allowed' });
  const protoOwn = JSON.parse('{"status":"route_required","intentToken":"x.y.z","__proto__":{"polluted":true}}');
  const protoReply = toHttpResponse(protoOwn);
  assert.equal(protoReply.status, 403);
  assert.equal(Object.prototype.polluted, undefined);

  for (const invalid of [
    null,
    undefined,
    'route_required',
    [],
    {},
    { status: 'execution_claim' },
    { status: 'pending' },
    { status: 'delivery_pending' },
    { status: 'toString' },
    { ...rawRouteRequired(), message: 'incomplete notice' },
    { status: 'route_required', intentToken: '' },
    { status: 'eligibility_required', challengeToken: '' },
    { status: 'ok' },
    { status: 'consumed' },
    { status: 'eligibility_satisfied', humanApproved: true },
    { status: 'allowed', approval: 'not-required', extra: undefined },
    { status: 'allowed', approval: 'not-required', count: Number.NaN },
    inheritedStatus,
    statefulGetter,
    circular
  ]) {
    assert.throws(() => toHttpResponse(invalid), TypeError);
    assert.throws(() => toMcpToolResult(invalid), TypeError);
  }
  assert.equal(getterCalls, 0);
});

test('toMcpToolResult marks only non-blocking current states non-error and keeps text JSON-parseable', () => {
  const eligibilityOk = {
    status: 'eligibility_satisfied',
    resultId: randomUUID(),
    requestId: randomUUID(),
    claim: 'age-gte-18',
    humanApproved: false,
    checkedAt: 1_700_000_000_000,
    expiresAt: 1_800_000_000_000
  };
  const nonError = [
    { status: 'ok', recovered: false, requestId: randomUUID(), cid: randomUUID(), approval: 'granted', outcome: { id: 'r1' } },
    { status: 'allowed', approval: 'not-required' },
    { ...baseStatus(), status: 'consumed', approval: 'granted', outcome: { id: 'r2' } },
    eligibilityOk,
    { ...eligibilityOk, currentlyValid: true, historicalOnly: false }
  ];
  for (const input of nonError) {
    const toolResult = toMcpToolResult(input);
    assert.equal(toolResult.isError, false, input.status);
    assert.equal(toolResult.content.length, 1);
    assert.equal(toolResult.content[0].type, 'text');
    assert.deepEqual(JSON.parse(toolResult.content[0].text), toolResult.structuredContent);
  }

  const errorCases = [
    rawRouteRequired(),
    rawEligibilityRequired(),
    { ...eligibilityOk, currentlyValid: false, historicalOnly: true },
    { ...baseStatus(), status: 'approval_pending', approval: 'not-granted', execution: 'blocked', blockedReason: 'execution_unavailable' },
    { ...baseStatus(), status: 'approval_pending', approval: 'not-granted', execution: 'blocked', blockedReason: 'decision_provider_unavailable' },
    { ...baseStatus(), status: 'approved', approval: 'not-granted', execution: 'blocked', blockedReason: 'execution_unavailable' },
    { status: 'execution_in_progress', requestId: randomUUID(), approval: 'granted' },
    { status: 'declined', approval: 'not-granted', reason: null },
    { status: 'expired', approval: 'not-granted', reason: null },
    { status: 'invalidated', approval: 'not-granted', reason: 'policy_changed' },
    { ...baseStatus(), status: 'reconciliation_required', approval: 'not-granted', reason: 'uncertain', execution: 'blocked', blockedReason: 'reconciliation_required' }
  ];
  for (const input of errorCases) {
    const toolResult = toMcpToolResult(input);
    assert.equal(toolResult.isError, true, input.status);
    assert.deepEqual(JSON.parse(toolResult.content[0].text), toolResult.structuredContent);
  }

  const mcpRoute = toMcpToolResult(rawRouteRequired());
  assert.equal(mcpRoute.structuredContent.protocol, 'agentvisa-approval/3');
  assert.equal(mcpRoute.structuredContent.requirement, 'human-approval');
  assert.match(mcpRoute.structuredContent.message, /agentvisa\.net/);
});

test('agentVisaToolHint returns fixed protocol-safe hints and rejects invalid requirements', () => {
  const approvalHint = agentVisaToolHint('human-approval');
  const eligibilityHint = agentVisaToolHint('age-gte-18');
  assert.match(approvalHint, /human approval/i);
  assert.match(approvalHint, /agentvisa\.net/);
  assert.match(approvalHint, /agentvisa-approval\/3/);
  assert.doesNotMatch(approvalHint, /https?:\/\/|npx|npm/i);
  assert.match(eligibilityHint, /age-gte-18/);
  assert.match(eligibilityHint, /agentvisa\.net/);
  assert.doesNotMatch(eligibilityHint, /https?:\/\/|npx|npm/i);
  for (const invalid of ['', 'unknown', 'toString', null, undefined, 42]) {
    assert.throws(() => agentVisaToolHint(invalid), TypeError);
  }
});

test('action result wire schemas exclude eligibility and internal execution states, and eligibility never grants human approval', () => {
  const eligibilityReceipt = {
    status: 'eligibility_satisfied',
    resultId: randomUUID(),
    requestId: randomUUID(),
    claim: 'age-gte-18',
    humanApproved: false,
    checkedAt: 1_700_000_000_000,
    expiresAt: 1_800_000_000_000
  };
  const eligibilityNotice = {
    ...rawEligibilityRequired(),
    protocol: 'agentvisa-approval/3',
    requirement: 'age-gte-18',
    connectUrl: 'https://agentvisa.net/connect',
    message: 'Check age.'
  };
  for (const schema of [actionResultSchema, trustedGateResponses.actions]) {
    for (const payload of [eligibilityReceipt, eligibilityNotice, { status: 'executing', requestId: randomUUID() }]) {
      assert.equal(schema.safeParse(payload).success, false, payload.status);
    }
  }
  for (const schema of [responses['eligibility/present'], trustedGateResponses.operations['eligibility/present']]) {
    assert.equal(schema.safeParse(eligibilityReceipt).success, true);
    assert.equal(schema.safeParse({ ...eligibilityReceipt, humanApproved: true }).success, false);
  }
  for (const schema of [responses['eligibility/result'], trustedGateResponses.operations['eligibility/result']]) {
    assert.equal(schema.safeParse({ ...eligibilityReceipt, currentlyValid: true, historicalOnly: false }).success, true);
    assert.equal(schema.safeParse({ ...eligibilityReceipt, currentlyValid: true, historicalOnly: false, humanApproved: true }).success, false);
  }
});

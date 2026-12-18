import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { json, jsonSchema, outcomeSchema, safeTime, resourceRevisionsSchema, toolSchema, hashSchema } from './wire.mjs';

export const executionStoreIdSchema = z.string().uuid();
const identitySchema = z.object({ requestId: z.string().uuid(), attemptId: z.string().uuid(), permitId: z.string().uuid(), executionGeneration: safeTime, policyVersion: safeTime, resourceRevisions: resourceRevisionsSchema, args: jsonSchema, tool: toolSchema, sessionBinding: hashSchema }).strict();
export const executionLedgerSchema = z.array(z.discriminatedUnion('state', [
  identitySchema.extend({ state: z.literal('closed') }),
  identitySchema.extend({ state: z.literal('committed'), outcome: outcomeSchema })
]));
const stores = new WeakSet();
const results = new WeakMap();
const reject = (code, message) => { throw Object.assign(new Error(message), { code, status: 409 }); };
const identity = context => identitySchema.parse(Object.fromEntries(Object.keys(identitySchema.shape).map(key => [key, context[key]])));
export function immutableExecution(value) {
  const cloned = structuredClone(value);
  const freeze = item => { if (item && typeof item === 'object') { Object.values(item).forEach(freeze); Object.freeze(item); } return item; };
  return freeze(cloned);
}
export function requireExecutionStore(store) {
  if (!stores.has(store)) reject('execution_store_required', 'Use a transactional execution store for business effects.');
  return store;
}
export function businessEvidence(result, context, expectedStoreId) {
  const recorded = results.get(result);
  if (!recorded || json(recorded.identity) !== json(identity(context))) reject('business_evidence_required', 'Recovery requires a matching transaction-store result.');
  if (!expectedStoreId || recorded.storeId !== expectedStoreId) reject('business_store_mismatch', 'Recovery evidence comes from an unrelated business store.');
  return { ...recorded.result, storeId: recorded.storeId };
}
export function createExecutionStore({ transact, resolveRevisions }) {
  if (typeof transact !== 'function' || typeof resolveRevisions !== 'function') throw new TypeError('A durable business transaction and revision resolver are required.');
  const transaction = work => transact(work);
  const mapResult = (value, fn) => value?.then ? value.then(fn) : fn(value);
  const ensureStoreId = state => {
    state.executionStoreId ??= randomUUID();
    return executionStoreIdSchema.parse(state.executionStoreId);
  };
  function lookup(state, expected) {
    ensureStoreId(state);
    state.executionLedger ??= [];
    executionLedgerSchema.parse(state.executionLedger);
    const row = state.executionLedger.find(entry => entry.requestId === expected.requestId);
    if (row && json(identity(row)) !== json(expected)) reject('stale_execution_generation', 'Business execution identity or generation differs.');
    return row;
  }
  const store = Object.freeze({
    storeId() {
      return transaction(state => ensureStoreId(state));
    },
    bind(context) {
      const snapshot = immutableExecution(context);
      const expected = identity(snapshot);
      return Object.freeze({ ...snapshot, commit(mutate) {
        if (typeof mutate !== 'function') throw new TypeError('A synchronous business mutation is required.');
        return transaction((state, at) => {
          safeTime.parse(at);
          if (snapshot.executionStoreId !== undefined && ensureStoreId(state) !== snapshot.executionStoreId) reject('business_store_mismatch', 'The business store identity changed.');
          const row = lookup(state, expected);
          if (row?.state === 'closed') reject('execution_closed', 'Reconciliation closed this business execution.');
          if (row?.state === 'committed') return structuredClone(row.outcome);
          if (snapshot.claimExpiresAt !== undefined && at >= snapshot.claimExpiresAt) reject('claim_expired', 'Approval expired before the business transaction.');
          const revisions = resolveRevisions(state, snapshot);
          if (revisions.policyVersion !== expected.policyVersion) reject('policy_changed', 'Business policy changed before the transaction.');
          if (Object.entries(expected.resourceRevisions).some(([key, revision]) => revisions.resourceRevisions[key] !== revision)) reject('resource_changed', 'Business resources changed before the transaction.');
          const outcome = outcomeSchema.parse(mutate(state, at));
          state.executionLedger.push({ ...expected, state: 'committed', outcome: structuredClone(outcome) });
          return outcome;
        });
      } });
    },
    recover(context, close = false) {
      const expected = identity(context);
      return mapResult(transaction(state => {
        const storeId = ensureStoreId(state);
        if (context.executionStoreId !== undefined && storeId !== context.executionStoreId) reject('business_store_mismatch', 'The business store identity changed.');
        let row = lookup(state, expected);
        if (!row && close) { row = { ...expected, state: 'closed' }; state.executionLedger.push(row); }
        const result = row ? row.state === 'committed' ? { state: 'committed', outcome: structuredClone(row.outcome) } : { state: 'closed' } : { state: 'unknown' };
        return { storeId, result };
      }), ({ storeId, result }) => {
      const evidence = immutableExecution(result);
      results.set(evidence, { identity: expected, storeId, result: evidence });
      return evidence;
      });
    }
  });
  stores.add(store);
  return store;
}

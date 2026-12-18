import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createExecutionStore } from '../index.js';

const expectedRefusalCodes = {
  expired: 'claim_expired',
  policy: 'policy_changed',
  resource: 'resource_changed',
  session: 'session_revoked',
  store: 'business_store_mismatch',
};

for(const refusal of Object.keys(expectedRefusalCodes)) test('customer transaction refuses '+refusal+' before effect',async()=>{
  let at=100;let state={effects:0,sessionActive:true,policyVersion:1,resourceRevisions:{cart:1}};
  const store=createExecutionStore({transact:work=>{const next=structuredClone(state);const result=work(next,at);state=next;return result;},resolveRevisions:data=>{if(!data.sessionActive) throw Object.assign(new Error('Sign in again.'),{code:'session_revoked'});return data;}});
  const context={requestId:randomUUID(),attemptId:randomUUID(),permitId:randomUUID(),executionGeneration:1,policyVersion:1,resourceRevisions:{cart:1},args:{item:'wine'},tool:'reserve',sessionBinding:'a'.repeat(43),claimExpiresAt:200,executionStoreId:store.storeId()};
  const bound=store.bind(context);
  if(refusal==='expired')at=200;
  if(refusal==='policy')state.policyVersion=2;
  if(refusal==='resource')state.resourceRevisions.cart=2;
  if(refusal==='session')state.sessionActive=false;
  if(refusal==='store')state.executionStoreId=randomUUID();
  assert.throws(()=>bound.commit(data=>++data.effects), { code: expectedRefusalCodes[refusal] });
  assert.equal(state.effects,0);
});

test('terminal no-effect fence prevents delayed executor and recovery is lossless',()=>{
  let state={effects:0};
  const store=createExecutionStore({transact:work=>{const next=structuredClone(state);const result=work(next,100);state=next;return result;},resolveRevisions:()=>({policyVersion:1,resourceRevisions:{}})});
  const context={requestId:randomUUID(),attemptId:randomUUID(),permitId:randomUUID(),executionGeneration:1,policyVersion:1,resourceRevisions:{},args:[],tool:'reserve',sessionBinding:'a'.repeat(43),claimExpiresAt:200,executionStoreId:store.storeId()};
  assert.equal(store.recover(context).state,'unknown');
  assert.equal(store.recover(context,true).state,'closed');
  assert.throws(()=>store.bind(context).commit(data=>++data.effects),{code:'execution_closed'});
  assert.equal(state.effects,0);
});


for (const [label, outcome] of [['bytes', 'x'.repeat(64000)], ['UTF-8 bytes', '😀'.repeat(4000)], ['nesting', Array.from({length: 17}).reduce(value => [value], null)]]) test('unreportable receipt rolls back its business effect: ' + label, () => {
  let state = { effects: 0 };
  const store = createExecutionStore({ transact: work => { const next = structuredClone(state); const result = work(next, 100); state = next; return result; }, resolveRevisions: () => ({ policyVersion: 1, resourceRevisions: {} }) });
  const context = { requestId: randomUUID(), attemptId: randomUUID(), permitId: randomUUID(), executionGeneration: 1, policyVersion: 1, resourceRevisions: {}, args: [], tool: 'reserve', sessionBinding: 'a'.repeat(43), claimExpiresAt: 200, executionStoreId: store.storeId() };
  assert.throws(() => store.bind(context).commit(data => { data.effects++; return outcome; }), err => err?.name === 'ZodError' && /16000|depth|nesting/i.test(err.message));
  assert.equal(state.effects, 0);
  assert.equal(store.recover(context).state, 'unknown');
  const bounded = 'x'.repeat(15998);
  assert.equal(store.bind(context).commit(data => { data.effects++; return bounded; }), bounded);
  assert.equal(store.recover(context).outcome, bounded);
  assert.equal(state.effects, 1);
});

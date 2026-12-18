import sdkPackage from './package.json' with { type: 'json' };
import { z } from 'zod';
import { assertJsonDepth } from './json.mjs';
import { createExecutionStore, executionLedgerSchema, executionStoreIdSchema, requireExecutionStore, immutableExecution, businessEvidence } from './execution.mjs';
import { HOSTED_BODY_BYTES, Failure, operations, requestSchema, trustedGateResponses, claimSchema, revisionsSchema, originSchema, environmentSchema, json, jsonSchema, parseApprovalWire, validateEndpoint, toolSchema } from './wire.mjs';
import { toMcpToolResult, agentVisaToolHint } from './boundary.mjs';
export { createExecutionStore, executionLedgerSchema, executionStoreIdSchema, Failure, toMcpToolResult, agentVisaToolHint };

const sdkHeader = `${sdkPackage.name}/${sdkPackage.version}`;
const executionContext = claimSchema.strip();
const clientOptionsSchema = z.object({ endpoint:originSchema, credential:z.string().regex(/^[A-Za-z0-9_-]{32,256}$/), vendorOrigin:originSchema, environment:environmentSchema, resolveRevisions:z.custom(value=>typeof value==='function'), loopbackTest:z.boolean().default(false), timeoutMs:z.number().int().min(100).max(30000).default(10000) }).strict();

export async function createAgentVisaClient(options) {
  const parsed = clientOptionsSchema.safeParse(options);
  if (!parsed.success) {
    if (parsed.error.issues.every(issue => issue.path.length === 1 && issue.path[0] === 'credential')) {
      throw new Failure('invalid_credential', 'Provide a valid server app credential (32 to 256 URL-safe characters: A-Z, a-z, 0-9, _, -).', 400);
    }
    throw parsed.error;
  }
  const {endpoint,credential,vendorOrigin,environment,resolveRevisions,loopbackTest,timeoutMs} = parsed.data;
  validateEndpoint(endpoint,environment,loopbackTest);
  const executors = new Map();
  let closed = false;
  function encodeRequest(operation,input,revisions) {
    const parsed = requestSchema(operation).parse({vendorOrigin,environment,input,...(revisions ? {revisions}: {})});
    const normalized = JSON.parse(JSON.stringify(parsed));
    assertJsonDepth(normalized, 24);
    const body = json(normalized);
    if (Buffer.byteLength(body) > HOSTED_BODY_BYTES) throw new Failure('request_too_large', 'Request body is too large.', 413);
    return body;
  }
  async function call(operation,input,{scope=false,revisions}={}) {
    if(closed) throw new Failure('client_closed','This approval client is closed.',503);
    const body = encodeRequest(operation,input,revisions);
    let response;
    let bytes;
    try {
      response = await fetch(endpoint+'/v1/'+operation+(scope ? '/scope':''),{method:'POST',headers:{'X-AgentVisa-SDK':sdkHeader,'content-type':'application/json',authorization:'Bearer '+credential},body,redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
      const chunks=[];let size=0;
      for await(const chunk of response.body) {size+=chunk.length;if(size>HOSTED_BODY_BYTES) throw new Error('Response size limit');chunks.push(chunk);}
      bytes=Buffer.concat(chunks);
    } catch {
      throw new Failure('gate_unavailable','The approval service could not confirm the result. Check the operation status before retrying.',503);
    }
    if(!response.ok) {
      let error;
      try {error=parseApprovalWire(bytes,trustedGateResponses.error);} catch {throw new Failure('gate_response_invalid','The approval service returned an invalid response.',503);}
      throw new Failure(error.code,error.message,response.status);
    }
    try {return parseApprovalWire(bytes,scope ? trustedGateResponses.scope : trustedGateResponses.operations[operation] ?? trustedGateResponses.actions);} catch {throw new Failure('gate_response_invalid','The approval service returned an invalid response.',503);}
  }
  const metadata = await call('metadata',{});
  async function scopedCall(operation,input) {
    const scope=await call(operation,input,{scope:true});
    const {requestId,sessionBinding,resourceKeys}=scope;
    const revisions=revisionsSchema.parse(await resolveRevisions({requestId,sessionBinding,resourceKeys}));
    if(Object.keys(revisions.resourceRevisions).some(key=>!scope.resourceKeys.includes(key))) throw new Failure('revision_scope','Return only the requested resource revisions.',400);
    return call(operation,input,{revisions});
  }
  async function executeClaim(result,executor) {
    if(result.status!=='execution_claim') return result;
    const context=immutableExecution(executionContext.parse(result.context));
    const store=requireExecutionStore(executor.executionStore);
    if(await store.storeId()!==context.executionStoreId) throw new Failure('business_store_mismatch','Use the business store bound to this claim.');
    try {
      const bound=store.bind(context);
      const guarded=Object.freeze({...bound,commit:async mutate=>{
        if(context.authorization==='agentvisa-permit') await scopedCall('execution/validate',{context});
        return bound.commit((state, at) => {
          const outcome = mutate(state, at);
          encodeRequest('execution/report', {context,evidence:{state:'committed',outcome}});
          return outcome;
        });
      }});
      const outcome=jsonSchema.parse(await executor.execute(guarded));
      const durable=await store.recover(context);
      const evidence=businessEvidence(durable,context,context.executionStoreId);
      if(evidence.state!=='committed'||json(evidence.outcome)!==json(outcome)) throw new Failure('business_outcome_required','Commit the outcome in the durable business transaction.');
      if(context.authorization==='agentvisa-permit') await call('execution/report',{context,evidence:{state:'committed',outcome}});
      return {status:'ok',recovered:false,requestId:context.requestId,cid:context.cid,approval:context.authorization==='agentvisa-permit'?'granted':'not-required',outcome};
    } catch(error) {
      if(context.authorization==='agentvisa-permit') {
        try { await call('execution/report',{context,evidence:{state:'unknown'}}); } catch {}
      }
      throw error;
    }
  }
  const client = {
    approvalFlow:'autonomous',companionOrigin:metadata.companionOrigin,jwk:metadata.jwk,issuerTrust:metadata.issuerTrust,
    events:()=>[],membershipStatus:()=>structuredClone(metadata.membership),keyDocument:()=>metadata.keyDocument,
    async refreshMetadata() {Object.assign(metadata,await call('metadata',{}));return client.membershipStatus();},
    close:async()=>{closed=true;},
    createSession:input=>scopedCall('sessions/create',input),
    authenticateSession:sessionToken=>scopedCall('sessions/authenticate',{sessionToken}),
    onAuthorizeSession:input=>scopedCall('sessions/authorize',input),
    revokeHostSession:input=>call('sessions/revoke',input),
    async authorizeAction({execute,executionStore,...input}) {
      if(execute!==undefined && typeof execute!=='function') throw new TypeError('An executor function is required.');
      const body=operations['actions/authorize'].parse({...input,...(execute ? {executionStoreId:await requireExecutionStore(executionStore).storeId()}: {})});
      const result=await scopedCall('actions/authorize',body);
      return execute ? executeClaim(result,{execute,executionStore}) : result;
    },
    registerExecutor(tool,execute,executionStore) {
      toolSchema.parse(tool);
      if(typeof execute!=='function') throw new TypeError('An executor function is required.');
      executors.set(tool,{execute,executionStore:requireExecutionStore(executionStore)});
    },
    async completeAction(input) {
        const first=executors.values().next().value;
      if(!first) throw new Failure('executor_not_found','Register the protected action before completing it.',503);
      const scope=await call('actions/complete',{...input,executionStoreId:await first.executionStore.storeId()},{scope:true});
      const executor=executors.get(scope.tool);
      if(!executor) throw new Failure('executor_not_found','Register this protected action before completing it.',503);
      return executeClaim(await scopedCall('actions/complete',{...input,executionStoreId:await executor.executionStore.storeId()}),executor);
    },
    async reconcileExecution({requestId,expectedGeneration,verifiedNoEffect=false}) {
      const status=await call('execution/status',{requestId});
      if(status.executionGeneration!==expectedGeneration) throw new Failure('stale_execution_generation','Recovery generation differs.');
      let store;
      for(const executor of executors.values()) if(await executor.executionStore.storeId()===status.executionStoreId) {store=executor.executionStore;break;}
      if(!store) throw new Failure('business_store_mismatch','Register the original durable business store for recovery.');
      const context=executionContext.parse(await call('execution/context',{requestId,expectedGeneration,executionStoreId:await store.storeId()}));
      const executor=executors.get(context.tool);
      if(!executor || executor.executionStore!==store) throw new Failure('executor_not_found','Register the original action and business store for recovery.');
      const durable=businessEvidence(await store.recover(context,verifiedNoEffect),context,context.executionStoreId);
      const {storeId:_storeId,...evidence}=durable;
      return call('execution/report',{context,evidence});
    },
    executionStatus:input=>scopedCall('execution/status',input),
    approvalStatus:(sessionToken,requestId)=>scopedCall('actions/status',{sessionToken,requestId}),
    attachRoute:input=>scopedCall('actions/attach',input),
    operationStatus:input=>scopedCall('operations/status',input),
    checkEligibility:input=>scopedCall('eligibility/check',input),
    presentEligibility:input=>scopedCall('eligibility/present',input),
    getEligibilityResult:input=>scopedCall('eligibility/result',input),
    deliverPending:async()=> (await call('decisions/deliver',{})).delivered
  };
  return Object.freeze(client);
}

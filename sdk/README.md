# AgentVisa server SDK

Install one package on your server. Start with Observe to see which requests
show signs of automation. Later, use the same SDK to require approval for a
specific action, such as placing a reservation. Browsing can stay open.

```sh
npm install @agentvisa.net/sdk@0.5.1
```

Observe needs no Gate account, credentials, shopper software or browser script.
Installing the package alone does not collect anything.

## Quick start: standalone Observe

Use a current patch of Node 22 (22.13 or later) or 24 with built-in `node:sqlite`.
Run one long-lived process with a private persistent directory
outside the web root. Already have an authorized access log? Run
`npx agentvisa-observe ./access.log` after installation to try the
[local report](OBSERVE.md#open-an-access-log) without changing your site.

Mount once after trusted host and session handling, before public routes,
body parsers and static files. Replace the origin, site and database path.
Supply your existing staff and measurement checks. Only `authorize` can be async.

In TypeScript, add this to your server. For JavaScript or Node HTTP, use
[the direct mount](OBSERVE.md#createobserver).

```ts doc=observe-site.ts kind=illustrative
import { createObserver } from '@agentvisa.net/sdk/observe';
import type { IncomingMessage } from 'node:http';
import type { Express } from 'express';

// These already belong to your application.
declare const app: Express;
declare function staffCanReadThisSite(req: IncomingMessage): Promise<boolean>;
declare function mayMeasureRequest(req: IncomingMessage): boolean;

const observe = createObserver({
  site: 'My shop', origin: 'https://shop.example', database: '/private/traffic.sqlite',
  authorize: staffCanReadThisSite, include: mayMeasureRequest
});
app.use(observe.middleware);
```

Keep `/_observe` and its children out of CDN caches.

1. Sign in as staff and open `/_observe`. Open **Coverage** and select **Run setup test**. A
   successful test checks storage and read-back, not public traffic.
2. Visit an eligible page that reaches the server. Refresh **Traffic**.
   Check **Recorded requests** and open **Request log**.
3. Open a request to see its evidence and inferred destination. Unresolved
   is a valid result. [Check your installation](OBSERVE.md#check-your-installation)
   if no requests appear.

Only add [route templates](OBSERVE.md#createobserver), [network verification](OBSERVE.md#verify-assistant-requests)
or [consented interactions](OBSERVE.md#add-named-interactions) if you need them.

The report covers permitted requests that reached this process. Cached responses
and requests excluded by your consent policy are missing. Automation signals
are not proof of who visited. Never use a traffic label to authorize an action.

## Protected actions (separate, optional)

Keep Observe mounted. Import `createAgentVisaClient` from `@agentvisa.net/sdk`
in the same backend. Apply your policy to the action you want to protect,
regardless of whether the caller appeared in the report. For example, leave
search open and require approval to reserve stock.

Connect your existing server login and protected business action to the Hosted Gate.
Human decisions stay in Companion. Your application owns permissions, policy, resource
revisions and the business transaction. The SDK supports Node.js 22 LTS and 24 LTS
(package engine `>=22`). Protected actions have no SQLite requirement.

No second storefront package is required. The matching agent-side release is
`@agentvisa.net/connector@0.5.3`. Observe does not need it.

On the agent's machine, use the Connector CLI or the local stdio MCP server
(`agentvisa-connector mcp`). Both default to `https://companion.agentvisa.net`
on first use. Enrollment requires confirmation on the person's approving device.
See [Connect an agent](https://agentvisa.net/connect/) or the [Markdown guide](https://agentvisa.net/connect.md).

This package supports isolated evaluation and explicitly arranged pilots against the
Hosted Gate, not an unconditional production service-level agreement. Installing from
npm alone does not grant service access. Request pilot access from AgentVisa to receive
a working Hosted Gate endpoint, assigned environment, registered storefront origin,
Companion origin, and scoped backend credential before running the integration. Store
that credential only in backend secret storage; `createAgentVisaClient` rejects a
malformed credential locally with `Failure` (`code: 'invalid_credential'`, `status: 400`).

## Connect the reservation executor

The default integration protects one `reserve` action. Human approval must occur within
the original 90-minute (5,400-second) window; timely approval grants 120 seconds for
first execution. See https://agentvisa.net/docs/ for the complete PostgreSQL and Express
reservation quickstart. This reference shows where your existing business transaction
connects to the SDK. It does not create a database, replace your authentication, or
reserve an item by itself.

```ts doc=sdk-example.ts kind=illustrative
import { createAgentVisaClient, createExecutionStore } from '@agentvisa.net/sdk';
import type { ClientOptions, ExecutionContext, ExecutionState, ImmutableJson,
  JsonValue, Revisions } from '@agentvisa.net/sdk';

interface Business<State extends ExecutionState> {
  transaction<Result>(work: (state: State, at: number) => Result): Promise<Result>;
  requireCurrentSessionRights(state: State, sessionBinding: string): void;
  revisionsInTransaction(state: State, context: ExecutionContext): Revisions;
  reserveExactItems(state: State, args: ImmutableJson): JsonValue;
}
export async function connect<State extends ExecutionState>(
  options: ClientOptions, business: Business<State>
) {
  const client = await createAgentVisaClient(options);
  const executionStore = createExecutionStore<State>({
    transact: work => business.transaction(work),
    resolveRevisions: (state, context) => {
      business.requireCurrentSessionRights(state, context.sessionBinding);
      return business.revisionsInTransaction(state, context);
    }
  });
  client.registerExecutor('reserve', context => context.commit(state => {
    return business.reserveExactItems(state, context.args);
  }), executionStore);
  return client;
}
```

`business` represents your existing durable transaction adapter. `transact` must commit
its synchronous callback's business effect and execution ledger atomically, roll back on
throw, and pass the current millisecond timestamp as the callback's second argument.
Persist `executionStoreId` and `executionLedger` beside the effect. Their exported Zod
schemas support your application's strict state parser. Keep an independent durable
restore fence; a stale backup must not erase an already committed ledger.

Return a compact JSON receipt: at most 16,000 canonical UTF-8 bytes and 16 levels of
nesting. The SDK validates the receipt and complete Hosted Gate report inside the
transaction. An invalid receipt throws before commit, so the adapter must roll back
the effect and ledger. Keep larger data in your application and return its reference.

Get current session authorization, policy and resource revisions in the transaction.
The SDK checks revisions, generation, store identity and claim expiry before applying
an effect. It also validates the claim with the service immediately before the local
transaction. That network check is not a distributed transaction: authority can change
after validation. The short claim deadline bounds the interval, while your transaction
must enforce your own current rights and revisions.

Production and private-staging require verified live authority activation; the current
service refuses simulated authority in those modes. Isolated local tests explicitly set
`loopbackTest: true` and a test environment. HTTPS is required otherwise.

`createSession`, `authenticateSession`, `onAuthorizeSession` and `revokeHostSession`
connect existing shopper authentication. `authorizeAction` accepts the exact action,
attempt ID, policy/resource revisions and optional `execute`/`executionStore` pair.
`attachRoute`, `approvalStatus`, `operationStatus`, `completeAction` and the eligibility
methods support the existing approval flow. `registerExecutor` selects local business
code by tool; the service never calls your application.

Use the Node, Express or Web adapters from `@agentvisa.net/sdk/http`. Mount them before
JSON parsing or preserve the raw bytes with `preserveAgentVisaBody`. Keep the configured
public origin and existing host-session resolver. Only mark a proxy trusted after your
server verifies its peer. Browser requests require the original origin/session; headless
requests require per-operation request proofs. The SDK refreshes public discovery metadata
before returning it. Credentials stay only in server configuration and Authorization
headers; never expose them to browsers, agents, URLs or logs.

A timeout does not establish failure. Save request ID and generation from the execution
context in a durable pending-operation journal before committing. After a restart,
register the same executor/store and call `reconcileExecution({ requestId,
expectedGeneration })`. Recovery uses the server app credential and works after shopper
session expiry. A matching committed ledger returns the same receipt. Unknown stays
pending. `verifiedNoEffect: true` writes a terminal ledger fence before reporting no effect;
use it only through an authorized backend recovery flow. Never retry an effect directly.
`executionStatus({requestId})` is an app-only inspection method, not an HTTP adapter route.

## Handle refusal and interruption

Keep the original attempt ID, exact proposed items and prices, session binding, and
request ID across retries. Read price and permissions from your store, not agent input.
Require approval for `reserve`. Delivery and eligibility alone do not authorize it.
Run stock changes only through the executor's `context.commit` callback. A completed
receipt belongs under `outcome`; show its reservation ID in your existing UI.

- On `declined`, keep the refusal and leave stock unchanged. Do not retry with a new ID.
- On `expired` or `invalidated`, recheck business state before a shopper-requested new proposal.
- If approval is unavailable, keep the action blocked and report temporary unavailability.
- After a timeout during execution, report a pending outcome and recover the original request.
- On `execution_in_progress`, wait rather than calling the reservation code again.
- On a recovered success, return the saved receipt without another stock change.

Keep normal shopper-session expiry and staff permissions. Backend recovery can outlive
the shopper session; a new protected action cannot bypass current host authorization.

`membershipStatus()`, `keyDocument()`, `events()` and metadata properties are cached.
Call `refreshMetadata()` to refresh explicitly; the HTTP adapters do so for discovery.
Call `close()` when the application stops. The public types include `HostedClient`,
`ClientOptions`, `ExecutionContext`, `ExecutionStore` and the action/result shapes.

## Return a Hosted Gate notice over HTTP or MCP

On `route_required`, the Gate returns `requirement: 'human-approval'` and an
`intentToken`. On `eligibility_required`, it returns `requirement: 'age-gte-18'`
and a `challengeToken`. Both results carry the Gate's `protocol`, `connectUrl`,
and `message`. Pass the whole result through so the agent receives the signed token,
the current instructions, and any additional fields. The Vendor supplies its action
and tool description. The agent chooses its Companion from its own configuration.

```ts doc=notice-example.ts kind=illustrative
import { agentVisaToolHint, toMcpToolResult } from '@agentvisa.net/sdk';
import type { HostedClient } from '@agentvisa.net/sdk';
import { toHttpResponse } from '@agentvisa.net/sdk/http';

type ActionInput = Parameters<HostedClient['authorizeAction']>[0];

export async function actionResponse(gate: HostedClient, input: ActionInput) {
  const { status, headers, body } = toHttpResponse(await gate.authorizeAction(input));
  return Response.json(body, { status, headers });
}

export const reserveDescription = 'Reserve the selected items. ' + agentVisaToolHint('human-approval');

export async function reserveTool(gate: HostedClient, input: ActionInput) {
  return toMcpToolResult(await gate.authorizeAction(input));
}
```

Build `input` on your backend with its authenticated session, server-resolved
reservation and approval policy. The static hint is available at tool registration.
The MCP helper includes the returned body in `structuredContent` and text `content`.
The HTTP helper sets `Cache-Control: no-store` and derives the challenge from the
Gate fields. For example, the response headers for a routing notice include

```http
HTTP/1.1 403 Forbidden
WWW-Authenticate: AgentVisa realm="agentvisa.net", protocol="agentvisa-approval/3", requirement="human-approval", connect="https://agentvisa.net/connect"
```

| Result passed to `toHttpResponse` | HTTP status |
| --- | --- |
| `route_required`, `eligibility_required` | 403 with the corresponding `WWW-Authenticate` challenge |
| `declined` | 403 without a challenge |
| `approval_pending`, `approved` | 202, or 503 when `blockedReason` is `decision_provider_unavailable` |
| `execution_in_progress`, `invalidated`, `reconciliation_required` | 409 |
| `expired`, historical or no-longer-valid `eligibility_satisfied` | 410 |
| `ok`, `consumed`, `allowed`, current `eligibility_satisfied` | 200 |

Both helpers can fill in the four notice fields for a unit-test fixture that
omits them all. A partial notice is an error.

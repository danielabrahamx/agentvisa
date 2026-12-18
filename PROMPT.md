# Add AgentVisa Observe to this application

Work in the application repository that is already open. Add a local report of which HTTP requests show signs of automation. The report stays on that server. Installing the package sends nothing to AgentVisa.

Leave Hosted Gate, Companion, the connector, and reservation approval untouched. An automation label never authorizes an action.

When this prompt and `node_modules/@agentvisa.net/sdk/OBSERVE.md` disagree, follow `OBSERVE.md`. Before that file exists, read https://raw.githubusercontent.com/danielabrahamx/agentvisa/main/sdk/OBSERVE.md.

## 1. Choose the path that matches this app

Inspect the server entrypoint, package manager, and how requests are served.

**Node path.** Use this when one long-running Node.js process serves the site with `node:http` or Express, on Node 22.13+ or Node 24. Continue at step 2.

**Log path.** Use this for serverless, edge, PHP, Python, Ruby, Shopify, WordPress, a static host, or any app that does not run that Node process. Do not add `@agentvisa.net/sdk`. Tell the operator, in the place they already read deploy notes, to open one authorized access log locally:

```sh
npx --yes --package=@agentvisa.net/sdk@0.5.1 agentvisa-observe "./access.log"
```

Apache or nginx combined logs, or Cloudflare HTTP JSONL, plain text or gzip, up to 32 MiB. The report shows the first 10,000 valid requests. Stop when that instruction is written. The log path is finished.

## 2. Install the package

Install exactly `@agentvisa.net/sdk@0.5.1` with the app's package manager and update its lockfile.

Confirm built-in SQLite in the runtime that will serve the site:

```sh
node -p "typeof process.getBuiltinModule('node:sqlite')?.DatabaseSync"
```

Done when that command prints `function`. When it does not, stop and name the required runtime: Node 22.13+ or Node 24. Do not add a SQLite driver.

## 3. Mount one observer

Read `node_modules/@agentvisa.net/sdk/OBSERVE.md` sections `createObserver` and `Check your installation`. Use only options named there.

Create the observer with:

- `site`: the app's existing display name.
- `origin`: the exact public origin the app already serves, including a nonstandard port, with no path and no trailing slash.
- `database`: a new SQLite path outside the web root and outside git. Create the private directory if the app does not have one.
- `authorize`: the app's existing staff session check. It may be async. Returning `true` is the only allow. Find that check in the app. On a public origin, wire that check. `authorize: () => true` is only for a server bound to loopback, and then say so in the change summary.

Omit `include` unless the app must skip a real class of requests. The default already measures eligible server requests and skips root health, readiness, liveness, metrics, common favicons, and `/_observe`.

Express: call `app.use(observe.middleware)` after trusted host and session handling, and before routes, body parsers, and static files.

Node HTTP: at the start of the existing request handler, `if (observe.handle(req, res)) return`.

Use one of those calls. Keep `/_observe` and its subpaths out of every CDN cache rule the app already has.

Leave `browser`, `assistantChecks`, `headerChecks`, and `favicon` unset. Add no shopper script, cookie, or client bundle.

Done when the mount is in the server entrypoint, the database path is gitignored, and a search of the diff shows no second observer.

## 4. Prove the installation

Done when every item below is true:

- `@agentvisa.net/sdk` is locked at `0.5.1`.
- A signed-out request cannot read `/_observe` or `/_observe/data`. On loopback with `authorize: () => true`, record that the dashboard is open to anyone who can reach the port.
- As staff, **Coverage → Run setup test** shows the store was written and read back. The test is not traffic.
- One ordinary page request that reaches this process appears under **Traffic → Request log** after refresh.
- A page served only from a CDN is absent, and caching is still on.
- The change summary names the files edited, the origin, and where the database lives. It does not claim a request was a purchase or that a label identified a person.

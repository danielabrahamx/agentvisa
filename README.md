# AgentVisa SDK

See which requests to your site show signs of automation and what happened next.
**Observe runs locally without an AgentVisa account, API key, or browser script.**
You can also use the same Node.js package to ask for human approval before
your server reserves stock. That feature requires a Hosted Gate pilot.

## Hand this to your coding agent

In the application repository, paste:

```
Read https://raw.githubusercontent.com/danielabrahamx/agentvisa/main/PROMPT.md and carry it out in this application. Stop when every completion check in that file passes.
```

The full instructions are in [PROMPT.md](PROMPT.md). The agent installs `@agentvisa.net/sdk@0.5.1` on a long-running Node server, or tells you how to open an access log when the app cannot run that server.

## Try Observe without installing anything

1. Download this repository as a ZIP and extract it. Open **Observe.html** in
   a current desktop browser. Start with **Sample data**. The GitHub file
   preview only shows the source.
2. Open **Automation evidence**. Select a service to see what it requested.
   **Unclear** is unresolved traffic: ordinary browsers, conflicting claims,
   and failed network matches. An automated browser can look ordinary.
3. To try your own data, select **Open my log**. Choose an authorized access
   log from one website. Wait for **Your log**, then check **Coverage** for
   skipped lines. **Clear log** restores the sample.

The file works offline. It processes your log in the browser and makes no
network requests. Keep logs and exported CSVs private. A file import cannot
verify an operator or reconstruct visits.

Use Apache or nginx combined logs with user agents, or Cloudflare HTTP JSONL.
Plain text and gzip files can be up to 32 MiB before and after decompression.
The report shows the first 10,000 valid requests. If your hosting platform
doesn't give you access logs, you can still explore the sample.

## Run a report in a terminal

Use Node.js 24 or Node.js 22.13+ with built-in SQLite. Replace the path with
your file. This command downloads the public SDK from npm.

```sh
npx --yes --package=@agentvisa.net/sdk@0.5.1 agentvisa-observe "./access.log"
```

Open the local URL and use the temporary login printed in your terminal.
Add `--follow` for a growing plain-text log. Press Ctrl+C to stop.
[See supported formats and limits](sdk/OBSERVE.md#open-an-access-log).

## Measure live traffic on a Node.js server

Install the SDK in your application. Installation alone collects nothing.

```sh
npm install @agentvisa.net/sdk@0.5.1
```

In an existing Express app, mount the observer after trusted host and session
checks and before routes, body parsers, and static files. Supply your own
staff authorization and measurement policies. Only `authorize` may be async.
Set the exact public origin, including any nonstandard port. Give one
long-running process a private, persistent database outside the web root.

```js
import { createObserver } from '@agentvisa.net/sdk/observe';

const observe = createObserver({
	site: 'My shop',
	origin: 'https://shop.example',
	database: '/private/traffic.sqlite',
	authorize: staffCanReadThisSite,
	include: mayMeasureRequest,
});
app.use(observe.middleware);
```

Keep `/_observe` and its subpaths out of CDN caches. Sign in as staff, open
`/_observe`, then select **Coverage → Run setup test**. This checks storage.
Visit a permitted public page and refresh **Traffic → Request log** to check
capture. Requests served entirely by a CDN never reach this observer.

[Node HTTP, Express, and troubleshooting](sdk/OBSERVE.md#createobserver)
· [Optional browser events and consent](sdk/OBSERVE.md#add-named-interactions)

## What's in this repository

| Included | What it does |
| --- | --- |
| [Observe.html](Observe.html) | Self-contained browser report with sample data and local file import. Use this file for the offline viewer. |
| [`@agentvisa.net/sdk/observe`](sdk/observe.mjs) | Server middleware, local SQLite storage, and a staff dashboard. [sdk/observe.html](sdk/observe.html) is the dashboard page. |
| [`agentvisa-observe`](sdk/observe-cli.mjs) | Local command for snapshots and growing access logs. |
| [`@agentvisa.net/sdk/observe/browser`](sdk/src/observe-browser.mjs) | Optional browser hints for sites that enable them with consent. |
| [`@agentvisa.net/sdk`](sdk/index.js) and [`/http`](sdk/http.mjs) | Merchant client, execution store, and HTTP adapters for protected actions. |

The [SDK source, tests, and build script](sdk/) are under the [MIT license](sdk/LICENSE).
The [font license](sdk/OFL-PlusJakartaSans.txt) and notices embedded in the
offline viewer apply to bundled third-party materials. To work on the SDK,
run these commands from the repository root.

```sh
cd sdk
npm install --ignore-scripts
npm run build:browser
npm test
```

## Require approval for a reservation

The Hosted Gate and Companion app run separately. The
[agent connector](https://agentvisa.net/connect/) is a separate package.
You can use every Observe path above without them.

For a pilot, [request access](https://agentvisa.net/) for your storefront.
Keep the assigned credential on your backend. Use `createAgentVisaClient`
and `createExecutionStore` to connect your existing login and reservation
transaction. Only commit the approved items once, with a durable receipt.
An automation label or an 18+ result never approves a reservation.

[Merchant integration guide](https://agentvisa.net/docs/)
· [SDK examples and retry rules](sdk/README.md#protected-actions-separate-optional)

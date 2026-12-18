# Observe: install on your site

Install `@agentvisa.net/sdk` in your Node server project or an empty directory
for log analysis. No Gate, account or shopper software required.

```sh
npm install @agentvisa.net/sdk@0.5.1
```

| Your site | Start here | First sign it works |
| --- | --- | --- |
| Existing Node or Express server | [Mount the observer](#createobserver) | [Check setup and a real request](#check-your-installation) |
| Server with a growing log | [Follow the file](#open-an-access-log) | **Following log** and recent rows |
| Hosted shop, publisher or static site | [Open an access log](#open-an-access-log) | Check the imported rows and coverage |

For an agency, separate each client's exports, staff permissions and database.
Never add CDN and origin counts together. Both can describe the same request.

## Open an access log

After installation, use the included command on Node 22.13+ or 24. Replace
the path with an authorized log from one site. The log stays local.

```sh
npx agentvisa-observe "/path/to/access.log" --follow
```

Open the printed loopback URL and use the temporary username and password
shown in that terminal. `--port 3100` selects a port. Ctrl+C stops the
server. Omit `--follow` for a fixed snapshot, including `.gz` files.

If you have the optional offline kit, use `node tools/observe.mjs` instead of
`npx agentvisa-observe` or open its standalone `Observe.html` in a modern
browser. Choose **Open my log** or drop a file onto the page. No server,
login or network access is required. **Your log** replaces the simulated
sample. **Clear log** restores the sample. Close the page to discard the
report. A failed import leaves the previous report visible. Keep CSVs private.

Use `--follow` with a plain-text file. It can start empty.
Under **Filters**, **Refresh every 30s** starts on. You can pause it or select **Refresh**.
Each refresh reads the
current file again. It shows up to 10,000 recent entries from the last
32 MiB, even on a larger file. A new file at the same path replaces the old
one after rotation. This is not an archive. Refresh pauses on hidden tabs,
older request pages and while inspecting evidence. A missing file during
rotation clears the old results. Restore the file at the same path.
The next refresh retries with your filters.

Use an authorized export for **one website**. Split mixed-host exports
first. Choose Apache or nginx combined logs with user agents. Common logs
give counts but lack client names. Cloudflare HTTP JSONL needs one object
per line with `EdgeStartTimestamp` (ISO 8601
with zone or Unix seconds, milliseconds, microseconds or nanoseconds),
`ClientRequestMethod`, `ClientRequestPath` or `ClientRequestURI`, and numeric
`EdgeResponseStatus`. Include `ClientRequestUserAgent` for service hints
and `CacheCacheStatus` for cache evidence. Include `ClientRequestHost`
to catch different hosts among the rows read. Observe compares those
names in memory and discards them. Do not upload logs to AgentVisa.

Add `--trusted-edge` only for a Cloudflare export from your own zone. Each
row then keeps fixed codes for its `BotScore` band (1 automated, 2–29 likely
automated, 30–99 likely human), its `VerifiedBotCategory` (an unlisted
category becomes `other`) and the transport, TLS version and ALPN class of
its `JA4`. If your trusted export supplies a normalized `BotManagementDecision`,
only `allow`, `block` and `challenge` are recognized. This is an optional
operator convention, not a required Cloudflare field. The raw score,
category, fingerprint and any IP are discarded.
The codes appear in request details and Coverage. They never change the
evidence group, role or provider. Without the flag these fields are ignored.

Static snapshots accept plain text or gzip up to 32 MiB both before and
after decompression. Extract ZIP files first. The report shows the first
10,000 valid requests, one per line.
The report shows omissions, including invalid lines, excluded paths and
lines over 64 KiB. Split larger exports. The last day is relative to the
latest imported request. The snapshot omits addresses, raw headers, path
values and query strings. Non-root paths are `unmapped`. Resource types
and inferred destination groups remain. A file cannot prove an identity
or reconstruct a visit.

## Read the dashboard

**Traffic** shows how many requests the site recorded and how many showed
signs of automation. Select a total, page or tool to see the matching
requests. Open **Technical details** for the method, route and evidence.

One basket change can send a cart update and a second request to refresh
the page data. That counts as two requests. Images, scripts and other files
appear separately under **Files and resources**. Use **Journeys** for
linked visits and named actions when the site supplies them.

**Show only flagged requests** narrows the report to possible and verified
automation. Open **Automation evidence** to see the three groups:

- **Verified** means independent merchant evidence or a matching service and
  dedicated provider network. It is unavailable when the source cannot
  verify anything. No verified matches does not mean no machines visited.
- **Self-declared** means a recognized service named itself. This includes
  crawlers, user fetchers, browser agents, link previews and monitoring.
- **Suspected** means a tool marker such as a headless browser, an HTTP
  library or a command-line client. This also covers some unfamiliar versioned
  names ending in `Bot`, `Crawler` or `Spider`. Only the marker class is kept
  for those names. People can use these tools manually.

The overview combines self-declared and suspected requests under **Possible**.
**Unclear** means **Unresolved** in the detailed evidence. This includes
ordinary browsers, conflicting claims and failed network matches. Automated
browsers can look ordinary. Independent human evidence appears separately.

Open **Requests over time** and select a bar to inspect that interval.
Use **Automation evidence** to filter by purpose or service, or **Destinations
and resources** to filter by route or type. The **Request log** shows
individual results. **Export CSV** includes the selected requests and omits
session keys, raw traffic, receipts and browser events. Check **Coverage**
for missing sources, retention, skipped rows and losses. Counts also miss
cached copies, including a provider reusing one fetch for many readers, and
scrapers that send ordinary browser names. Do not estimate downstream reads
from cache hits.

**Inferred destinations** use fixed path patterns on both logs and origin
requests. For example, `/products/...` becomes Product, `/journal/...`
becomes Article and `/api/cart` becomes API. Other groups include Home,
Collection, Search, Cart, Checkout and Resource. Unrecognized paths become
Other. Older rows without a group show Not recorded. A group describes a
request, not a page render or an order. Use trusted `routes` for finer
origin detail. No URL, slug, query or path fingerprint is needed.

Service and purpose are different. For example, `GPTBot` declares a training
role, `OAI-SearchBot` search and `ChatGPT-User` user-directed retrieval. A
training request does not establish that a page entered a dataset. A fetch
does not establish a purchase or even a browser view. Older observations
without a service code may have an unknown role. Observe does not apply
today's network lists to historical requests.

## What you learn

**Requests** tell you which pages and APIs reached the observer, even when no
JavaScript ran. A request is not proof of a render or a read. **Visits** group
activity only when you supply a permitted server session. One session can involve
a person and an assistant. An **attempt** is a named operation, possibly with
multiple steps. A **completion** requires an explicit committed receipt. Define
one goal and keep its meaning stable.

The dashboard distinguishes interactive assistants, user-requested fetches,
crawlers, other automation and unresolved traffic. No identified assistants does
not mean no assistants. Rule 3.0 recognizes product names, not arbitrary
substrings. It stores bounded service and role codes, not the header. Conflicting names cannot
verify a provider. Referrals, HeadlessChrome, browser events and challenge
results do not identify an assistant. Never use these labels to authorize requests.

## Deploy on a Node server

Use the latest patch of Node 22 or 24 with built-in `node:sqlite`. On Node 22,
SQLite works without a flag starting in 22.13. Check the runtime your site uses
with `node -p "typeof process.getBuiltinModule('node:sqlite')?.DatabaseSync"`.
It should print `function`.

Use one long-running process and one private persistent local SQLite
file per origin and site. Do not put it under a web root, commit it or share it
across replicas. Protect its directory (0700), WAL, backups and the dashboard
as sensitive merchant data. No service credentials or extra database server.
The existing SDK supports other runtimes for other features; Observe is tested
on Node HTTP and Express 5 on Linux. No Web Request adapter, ephemeral serverless
store, network filesystem, edge worker or shared hosted ingestion is provided.
Shopify-hosted themes, WordPress/PHP-only blogs and static hosts cannot run this
middleware. An authorized supported log export can still provide a snapshot.
A CDN hit that bypasses the server is missing from origin coverage. Do not
disable caching to improve the numbers.

### createObserver

Use the same npm dependency for Observe and optional [protected actions](README.md#protected-actions-separate-optional).
If upgrading from a local archive, replace the `file:` dependency with the
npm release and commit the updated lockfile before deploying.

Import `createObserver` from `@agentvisa.net/sdk/observe`. Pass static, trusted
configuration. The only required keys are `site` (display name), `origin` (exact
public origin, no path or trailing slash) and `database` (dedicated SQLite path).
Bad configuration can throw at construction. Failure to open storage instead
disables persistence and marks the report unhealthy. Start with:

```js
import { createObserver } from '@agentvisa.net/sdk/observe';

const observe = createObserver({
  site: 'My shop', origin: 'https://shop.example', database: '/private/traffic.sqlite',
  authorize: req => isSignedInStoreAdmin(req),
  include: req => mayMeasureThisRequest(req)
});
app.use(observe.middleware);
```

For Node HTTP replace `app.use(...)` with `if (observe.handle(req, res)) return;`
at the start of your existing request handler. Do not install both.

The two callbacks here belong to **your** application, not the SDK. Use real
server-side staff authentication and site membership; do not trust a browser
flag or forwarded header. `authorize(req, res)` may be async and must return
`true`; absent, false or failing denies access. Others are synchronous.
`include` defaults to eligible server requests; implement objections and any
required opt-in here. If `include` fails, Observe skips the request.

Start without linking. To add visits later, supply `consent: req => mayLinkThisVisit(req)`
and `session: req => validatedShortShopSession(req)`. `consent` defaults to false for linking and browser
collection. `Sec-GPC: 1` prevents linking and browser collection even if
`consent` returns true. The browser module also checks `navigator.globalPrivacyControl`.
Use `include` to exclude the unlinked server request too when required.
Only return a validated short-lived random checkout/session ID
from `session` as a nonblank string of at most 256 characters, or return
`undefined`. Never use a user ID, email, IP or raw cookie. Observe itself sets
no cookie. Without a link the request still counts, unless excluded. If your
app establishes a new session in the handler, call `observe.link(req, id)`
before responding. Never put visitor IDs in cached HTML or cache keys.

On Express, mount at the root after host validation and any session
middleware needed by your checks. Mount before route authentication, body parsers,
static handlers and protected routes. Do not change proxy trust or existing
CSRF checks. Preserve the exact public Host through the trusted proxy. On
HTTP/2 without a Host header, Observe accepts only an exact `:authority`.
A Host that disagrees with `:authority` counts as a Host mismatch. Keep
`/_observe` and its children uncacheable, including at the CDN. Require HTTPS
outside loopback. Dashboard files, `GET /_observe/data` and `POST /_observe/test`
require staff access. The test verifies receipt, durable write and a separate
dashboard read, not your entire routing/CDN configuration. Always visit an
ordinary page as well. The test skips the write at the event limit so it cannot
displace real traffic. Public collector and script exist only with `browser: true`.
The SDK sends no visitor data to AgentVisa or other providers.

For specific origin routes, add `routes: ['/articles/:slug', '/products/:sku', '/api/orders']`.
A `:name` matches one segment. Matching is case-sensitive. Exact template
matches take priority over a fallback that tolerates one trailing slash.
Unmatched paths become `unmapped` (root stays `/`); query strings and hashes
are never stored. Include API endpoints. Exclude custom health endpoints,
staff pages, unusual assets, previews and internal traffic with `include`.
Observe excludes `/health`, `/healthz`, `/ready`, `/readyz`, `/livez` and
`/metrics` at the root or under `/api`, common root favicons and its own
routes. A page like `/articles/health` still counts.
It records requests for robots files, sitemaps, feeds, PDFs, images, media,
scripts, styles and prefetches as separate **resources**. They never start
visits or contribute actions. They share the event cap, so high asset volume
shortens the visible history. Use `include` to narrow the scope when needed.
Set `favicon: true` to record GET and HEAD requests for those root favicons as
the `favicon` resource class. **Destinations and resources** and **Coverage**
then show favicons per GET page request (excluding the API group), or
Unavailable when there are none. Browsers cache favicons, so the ratio
describes coverage only. It is not a per-visit test or a human indicator.
These rows omit route, response details and identity. They do not run
`identify`, header checks, signature verification or session linking.

## Check your installation

1. Open `/_observe` as staff. Confirm a signed-out window cannot read it
   or `/_observe/data`. Never relax staff checks to diagnose setup.
2. Open **Coverage** and select **Run setup test**. Look for reached, stored and visible. A
   successful check verifies this dashboard and store, not the public route.
   The check never counts as traffic. A full store skips the test write.
3. Open a permitted public page that reaches the origin. Return to **Traffic**,
   select **Refresh** and open **Request log**. Check the time, status and
   destination. A browser request may have no automation signals.

| What you see | What to check |
| --- | --- |
| No dashboard | Check the exact public Host, root mount, staff session and `authorize`. An omitted callback denies access. |
| Test passed, no traffic | Check `include`, middleware order and CDN hits. A cached response may never reach Node. Do not disable caching. |
| Earlier requests only | Check the last request time and restart counters. Open another eligible page before concluding capture stopped. |
| Partial coverage | Open **Coverage**. Check callback failures, drops, rejections, storage limits and provider list status. |
| Storage unavailable | Check the private directory, free space, file permissions and site binding. The site can still serve requests. |
| Requests but no visits | Expected without a consented session. Do not enable browser collection to fix a missing origin request. |

If the dashboard itself cannot open, inspect `observe.read()` privately in
your server process. `config.authorized`, `config.linking` and `config.session`
indicate installed callbacks, not permission decisions. `health.bindingMismatch`
means the file belongs to a different site or origin. Use the correct file
instead of changing its binding. `health.capture` counts Host mismatches,
policy exclusions, callback errors and finished or closed eligible requests
since startup. `lastRequestAt` is Unix milliseconds. These counters are
not stored traffic totals. Never log or serve the snapshot publicly.

## Verify assistant requests

On a direct Node origin, add `assistantChecks: true` to `createObserver`.
No shopper script, session link, account or API key is required. The default
is `false`. Enable checks only where your policy permits processing an
address for this purpose. Apply exclusions through `include`.

**Behind a proxy**, the socket identifies the proxy. Supply the original
address only if your application already validates its proxy chain. For
example, with Express configured to trust only the actual proxy addresses,
and an edge that replaces incoming forwarding headers, use:

```js
const observe = createObserver({
  site: 'My shop', origin: 'https://shop.example', database: '/private/traffic.sqlite',
  authorize: req => isSignedInStoreAdmin(req),
  include: req => mayMeasureThisRequest(req),
  assistantChecks: { clientAddress: req => req.ip }
});
```

Do not switch on blanket proxy trust. Never return a raw client-supplied
header. If the source cannot be established, return `undefined`. Observe
does not read forwarding headers itself. It compares one address in memory,
then discards it. It never stores it, sends it to a provider or links visits
with it. A matching address without a matching name is insufficient.

| Request | Evidence required | What the report can say |
| --- | --- | --- |
| [Claude-Agent](https://support.claude.com/en/articles/18234133-how-do-anthropic-hosted-browsers-identify-themselves-when-they-browse-the-web-on-a-user-s-behalf) | Product token and [exclusive hosted-browser network](https://claude.com/.well-known/sail) | Anthropic interactive browser |
| [ChatGPT-User](https://developers.openai.com/api/docs/bots) | Product token and [fetch network](https://openai.com/chatgpt-user.json) | OpenAI user-requested fetch, not browser control |
| [Perplexity-User](https://docs.perplexity.ai/docs/resources/perplexity-crawlers) | Product token and [fetch network](https://www.perplexity.ai/perplexity-user.json) | Perplexity user-requested fetch |
| [Claude-User](https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler) | Product token and [shared list](https://claude.com/crawling/bots.json) | Network match, role unverified. Other Anthropic bots share the list. |
| [ChatGPT cloud browser](https://developers.openai.com/commerce/agent-access) | Independent verification of the signed agent, not the `Signature-Agent` header alone | OpenAI interactive browser only with trusted proof |
| GPTBot, OAI-SearchBot, ClaudeBot, Claude-SearchBot, PerplexityBot | Name only by default | Declared crawler, excluded from visits |

Network verification means the request came from infrastructure the provider
lists for that service. It does not verify an individual, prompt, model or
intent. An assistant using an ordinary browser can look identical to a person.
The dashboard shows request counts when there are no linked visits. Open a
provider row to see the route, evidence and reason. A network mismatch remains
a claim, excluded from both verified and suspected assistant counts.

The server fetches the four fixed public lists over HTTPS at startup and
every 30 minutes. Providers can see the server's outgoing address. No request
to the shop waits for a list. `await observe.refreshAssistantChecks()` requests
a refresh outside the shop path. Check `observe.read().health.assistantChecks`
or **Coverage & installation**. `checkedAt` is the last successful retrieval
in Unix milliseconds. A `degraded` list remains usable until its one-hour
limit, shortened by HTTP freshness, response age and any earlier SAIL expiry.
`loading`, `unavailable` and `stale` cannot verify traffic. Earlier events
are not relabelled. Checks support IPv4, mapped clients and IPv6. For the
fixed JSON lists, JAFAR service labels narrow scope but never prove exclusive
use. A label match stays declared, even when an unlabelled entry repeats the
same range. Existing dedicated feeds without labels retain their
provider-specific policy. The supported SAIL -00 subset resolves
named sets by longest prefix. Only an exclusive range used by one matching
service can verify it. A miss on an incomplete list is not a contradiction.
Only the known root, service and prefix-set fields are supported. A new SAIL schema, redirect,
unexpected prefix, response over 128 KiB or timeout after five seconds can
leave a service without coverage. To stop checks, set `assistantChecks: false`
and restart. `observe.close()` stops refreshes.

### Use a verified edge result for ChatGPT

If you already use [Vercel BotID](https://vercel.com/docs/botid/verified-bots),
read its **server-side** result for the same request before calling Observe.
For example, where `botResults` is your server's `WeakMap` keyed by request,
use this `identify` callback. Do not populate the map from a request header,
body, query parameter or browser event.

```js
function identify(req) {
  const bot = botResults.get(req);
  if (bot?.isVerifiedBot === true && bot.verifiedBotName === 'chatgpt-operator') {
    return { actor: 'agent', provider: 'OpenAI', via: 'provider_check' };
  }
}
```

A missing or unsuccessful edge result must not grant a verified identity.
The edge may answer some requests without contacting the origin.

### Verify signed requests

`webBotAuth` checks a bounded subset of Web Bot Auth -01 over RFC 9421:
one `web-bot-auth` signature covering `@authority` or `@target-uri` and its
own `Signature-Agent` member, Ed25519 or RSA-PSS-SHA512, at most 24 hours
old. List up to 16 key directories by their exact HTTPS URL:

```js
webBotAuth: { directories: [
  { url: 'https://agent.example/.well-known/http-message-signatures-directory', provider: 'OpenAI', actor: 'agent' },
  { url: 'https://signer.example/keys', keys: [pinnedPublicJwk] }
] }
```

Without `keys`, the server fetches the directory in the background at
startup and schedules refreshes at intervals of one to 30 minutes. A fetched
key expires after at most an hour, sooner if required by HTTP freshness.
`keys` pins up to 32
public JWKs instead; you rotate them yourself. A request never chooses a
URL. Observe copies the signature fields, method, target and arrival time
when it first sees the request. Later middleware changes are ignored, and
time and replay checks use the arrival time. The response does not wait for
verification. The row commits once verification ends. `await observe.drainSignatures()` waits
for pending rows. `refreshAssistantChecks()` also refreshes directories.
`close()` stores pending rows without a signature result.

A valid signature sets `signerVerified` and, with `provider`, `signer`. That
proves who signed, not a role. Only a directory with `actor` (`agent`,
`fetch` or `crawler`) makes the request verified, with `reason:
'web_bot_auth'` and `evidence: 'signature'`. That role replaces unverified
names, services and header hints, and sets `conflict` if a named provider
differs. Merchant proof from `identify` still wins. Supported providers are
OpenAI, Amazon, Anthropic and Perplexity. Up to four verifications run at
once within 256 pending requests. Further signed requests are stored
without a result. Replay protection holds 4,096 signatures per process,
not across processes. When it is full, expired entries are dropped, and a
signed request that arrived before a dropped entry expired is stored without
a result. A covered authority alone does not bind the path,
method or body. Body digests, agent cards, signed metadata and initiation
assertions are not checked. Directory status is not shown in Coverage.
With no verified request and no usable network or merchant check, the
dashboard shows **Web Bot Auth configured** in place of a verified count. That does not mean keys are
available.

### Header checks

`headerChecks: true` compares a few request headers in memory and keeps
at most three fixed codes in `anomalies`: `ua_ch_mismatch` (a Chromium
client hint contradicts the Chrome version or browser in the user agent),
`sec_fetch_inconsistent` (an impossible Fetch Metadata combination, or none
from a recent Chrome, Firefox or Safari on an HTTPS origin) and
`header_profile_anomalous` (a browser user agent without `Accept` or
`Accept-Language`, `Pragma` without `Cache-Control`, or Host not first from
Chrome or Firefox on HTTP/1). Header order is never compared on HTTP/2 or
when a forwarding header such as `X-Forwarded-For` or `Via` is present.
Codes apply only to requests that are otherwise unresolved, and only as
suspected automation without a provider or service. Named services, tool
markers, network and merchant results are unchanged. User-agent switchers,
privacy tools and proxies that strip or reorder headers without a
forwarding header can trigger a code. The default is `false`.

## Add named interactions

Turn on `browser: true`, supply `consent` and `session`, and register e.g.
`actions: ['list.save', 'order.place']`, `views: ['product', 'list']`,
`goal: 'order.place'`, `checkout: 'order.place'`. Set `basket` to your add
action if relevant. Use stable lower-case names up to 48 characters, beginning
with a letter, followed by letters, numbers, dots, underscores or hyphens.
`journey` is an optional ordered array of `{ label, action, kind?, outcome? }`
step definitions, not a required sequence. API visits can skip every UI step.
Never use visitor-controlled values for names, labels, templates or campaigns.

### startObserve

The standalone browser export is `@agentvisa.net/sdk/observe/browser` for a
bundler or `/_observe/browser.js` from the observer. Start once **after** consent
and a valid session, in an existing same-origin module. Keep business handlers
independent of that import. Use native buttons, e.g.
`<button data-av-action="list.save">Save</button>`. Render the same attributes
when replacing controls. Mark a form and its submit button with the same action.

```js
let tracking;
const permission = new AbortController();
if (mayMeasureInBrowser()) {
  import('/_observe/browser.js').then(({ startObserve }) => {
    tracking = startObserve({
      permitted: mayMeasureInBrowser, signal: permission.signal,
      actions: ['list.save', 'order.place'],
      views: ['product', 'list'], view: () => location.hash === '#list' ? 'list' : 'product'
    });
  }).catch(() => {});
}
// In the consent manager's withdrawal handler: permission.abort();
// In your existing handler, after updating the visible list:
// tracking?.result('list.save', 'ui_success', { quantity: itemCount });
```

Use `result` for `ui_success`, `ui_failure` or `validation`. Optional codes:
`required`, `format`, `range`, `invalid`, `network`, `unavailable`. No raw
messages, selectors or values. `begin(action)` starts a custom activation
without a marked button. Do not instrument one activation both ways. `attempt(action)`
returns the latest ephemeral attempt. For overlapping operations, capture it
before awaiting and pass it to `result` explicitly. Native `click`, `submit`
and invalid events are delegated. Hash and history navigation deduplicate
unchanged view names. Call `navigate()` after app-driven route changes such
as `pushState`. Hidden/pagehide triggers `flush()`; it does not mean a visit
ended. Tell Observe about **every** app-driven route change, even when two
routes use the same view name. This resets interaction state without
counting an extra view.

**Wire withdrawal to `permission.abort()` synchronously** and update
server consent. Aborting discards the queue and stops collection, even
if no further input occurs or the import is still pending. Use a fresh
controller and a new instance after reconsent. `stop()` also discards the
queue. Neither can recall a batch already sent.

`permitted()` must synchronously return `true`. Include the site's DNT
policy in that check and in server consent. A refusal, exception or GPC
observed at a check stops the instance. Polling cannot see a withdrawal
and re-grant between checks. If you use the older API without a signal,
call `stop()` immediately on withdrawal.

### Optional browser hints

The default sends plain events. `automationHints: true` alone retains the
original WebDriver-only behavior. Enable the additional fields only with
fresh consent for them and a compatible receiver on **every** server:
pass `automationHints: true, hintVersion: 1, signal: permission.signal`
to `startObserve`. This is an explicit assertion by the site, not automatic
version discovery. Do not infer compatibility from stored `v: 1` rows.
Upgrade receivers first. Before rolling back, turn off the extra fields,
stop existing senders and drain in-flight batches or keep the compatible
endpoint until cached clients retire. An old receiver rejects an explicitly
enabled new-format batch. The receiver checks browser consent, not whether
the client was configured to collect hints.

Hints never add events, store coordinates, keys, values or browser strings,
or change identity. Each can be wrong:

- `webdriver` and `uaDataMismatch` on mapped views. The second compares the
  low-entropy `navigator.userAgentData` with `navigator.userAgent` locally and
  sets one bit only for a different OS family, a Firefox or Safari string with
  Chromium brands, or a different Chromium major version. Missing data can
  leave a comparison unavailable. Reduced or custom strings and UA switcher
  extensions can still give misleading results.
- `mouseTeleport` on a delegated click: a trusted `pointerType: 'mouse'`
  click with `detail >= 1` whose pointer reached the mapped control in exactly
  one `pointermove` since the previous click of any kind (or since startup),
  coming from outside that control. This is how Playwright, Puppeteer and
  WebDriver move before a click; a hand-moved pointer sends a path of many
  events. Coalesced samples count as separate moves, so a busy page does not
  turn a path into one jump. Observe counts events and remembers which
  element is under the pointer in memory. On the first move after a click it
  reads that move's position and reported movement once, to find the element
  under the starting point in the current layout; it never stores or sends
  coordinates. It never sets the bit with zero moves (a resting pointer,
  repeated clicks on one control, a layout shift or a control appearing under
  a still pointer), on a one-event jiggle inside the control, on a one-event
  nudge after content shifted or scrolled under the pointer, when the single
  move ended over a different element, or for keyboard and screen-reader
  activation (`detail: 0`), touch, pen, an unspecified pointer, an untrusted
  click or `begin`. Route changes do not reset it, because the pointer has
  not moved. Tools that warp the pointer in one step can set it for a person:
  voice control ("click Save"), eye or head tracking with dwell click, switch
  access with point scanning, mouse keys with large steps, OS "snap to
  default button", remote desktop or screen sharing that sends sparse updates,
  and a first click after the pointer rested on the control and moved by one
  event when the browser reports no movement for it (Chrome reports none for
  the first move on a page). Treat it as a hint, never as a reason to block.
- `untrusted` when a delegated click or submit has `isTrusted === false`, never
  on `begin`. Voice-control and extension tools that call `click()` set it.
- `programmaticFill` on a mapped submit after a text `input` event in that form
  without a keydown on the same field first. Paste, drop, cut, replacement,
  undo, composition and autofilled fields (`:autofill` or `:-webkit-autofill`,
  whichever the browser supports) are excluded. Where neither selector is
  supported, autofill cannot be excluded. Every route change, including
  `navigate()`, clears pending state. Password managers, dictation and some
  mobile suggestion bars can still set it. Observe cannot tell them apart
  from a script.
- `latency` on delegated clicks and submits: `lt250ms`, `250ms_1s`, `1s_3s`,
  `3s_10s` (up to and including 10 seconds) or `gt10s`. The clock is per
  control, not per action name. It starts at permitted startup, every route
  change (even to the same view name) or the control's observed insertion, so
  a control revealed and clicked within 250 ms reads `lt250ms`. A replacement
  cannot inherit another element's clock. If the control was not observed,
  for example inside an inserted container, the field is absent. This is not
  a measure of visibility.

These events are separate from request counts, never proof of an assistant,
and absence is not proof of a person. **Journeys** also shows patterns such as
three reads of a route template in one linked visit. Different products can
share a route. Patterns never assign an identity.

Only use a merchant-approved correlation field on **unsigned** requests. Never
alter signed bytes. Pass the same opaque attempt to the business hook and UI
callback. A client-controlled ID is for correlation within one session and action,
never for deduping sales, identifying a platform, or authorizing a transaction.
If no safe link exists, keep the observations separate.

## Business and optional sources

Call `observe.outcome(req, { action: 'order.place', attempt, outcome: 'completed',
receipt: committed.id })` after the transaction commits and before ending the
response. A `200`, accepted request or click is not enough. Use `updated` for
a basket change; `quantity` is an optional integer from 0 to 9999. Other outcomes:
`started`, `pending`, `validation`, `refused`, `denied`, `error`, `timeout`,
`route_required`, `eligibility_required`. The last two are application notices,
not edge blocks. Only `completed` accepts (and requires) a stable operation or
receipt ID. Distinct retries remain requests. The same receipt counts once
per action **while retained**. This is observation, not transaction idempotency.
`link` can come before or after `outcome` on the same request. Both the
request and its completion use the final permitted link when the response
finishes or closes. An in-flight completion is not yet in the report.

`identify(req)` may return `{ actor, provider?, via }` from an independent
merchant verifier. Allowed actors: `agent`, `fetch`, `crawler`, `automation`,
`human`. Providers: `OpenAI`, `Anthropic`, `Perplexity`, or omit. `via`: `signature`,
`provider_check`, `infrastructure`. Valid merchant proof takes precedence over
network checks. A conflicting header sets `conflict` on the event.
The verifier must be outside client control. Raw names alone never qualify.

`observe.record(input)` is a server-only adapter, not an HTTP endpoint. It
accepts an event ID `id`, occurrence time `at` (Unix ms), `source` and the
following strict fields. Use stable IDs on replay, within retention. Supply
`session` only with permission, and `identity` only with independent verification.
The caller must enforce the same site and deletion/consent policy on imports.

| Source | Required evidence |
| --- | --- |
| `business` | `result` as for `outcome`; e.g. a read-only committed receipt hook |
| `edge` | `outcome` = `blocked`, `issued`, `passed`, `failed` or `unresolved`; optional `action` and `attempt` together |
| `captcha` | `action`, `attempt`, challenge `outcome` as above except `blocked` |
| `mcp`, `webmcp` | `action`, `attempt`, `outcome: 'invoked'` at actual tool invocation; not an identity |
| `analytics` | `outcome: 'sent'` with permitted `session`, or `reported` from an export; same per-event random `join`, optional allowlisted `campaign`, no identity |

Declare source status with e.g. `sources: { edge: 'sampled', analytics: 'stale' }`.
Values: `connected`, `disconnected` (default), `sampled`, `stale`, `unsupported`.
This is a coverage declaration, not a connector or freshness check. Register
campaign names in `campaigns`. Join only one send to one export row and one
eligible visit. Unmatched and ambiguous keys are not confirmed. Never send raw
analytics identifiers or edit the analytics dataset. An export confirms event
overlap, not that the external report defines sessions or conversions like Observe.

## Counting, privacy and limits

`read()` returns a privileged snapshot of retained redacted events, configuration,
time and health. Do not expose it in your own public routes or logs. IDs and
session links are keyed per database; the key stays in its site-bound file.
Client IDs are scoped by session. Browser events clamp forward clock skew to server
receive time and keep their validated event time so a delayed retry keeps the same ID
across a rotation; a slow client clock across an eight-hour boundary shares that delayed window.
Sessions rotate on fixed eight-hour UTC
boundaries; inactivity splits visits earlier (`idleMinutes: 30`, range 1–480).
Visits require a linked origin or tool event and exclude crawlers and resources.
First visits before session creation, cache-only visits and browser-only
batches can remain unlinked. A date boundary can truncate a journey. Filters
select matching events and whole matching visits/attempts in that window.
Out-of-order evidence is sorted by occurrence; browser clocks are untrusted.
The optional `now` callback is a test clock.

Engagement here means a mapped attempt, not GA4 engagement. Conversion is
visits with at least one committed goal divided by eligible visits. Scenarios
recompute both counts, first removing visits with verified assistant evidence
(including mixed visits), then suspected browser and fetch claims too. A mixed visit
does not tell you who performed the action. Missing denominators or goals
are unavailable. These are sensitivity checks; never infer lost revenue.

`forget(session)` synchronously removes retained linked rows for that short
session across rotations. First revoke consent, stop the browser instance
and prevent new links. Exclude your withdrawal endpoint with `include`.
Observe also discards pending writes already linked to the forgotten session
in this process. Drain any work that could still supply the old ID, including
late `link` calls and imports. Check that `forget` returns `true`. It is
not a blocklist for future writes. Handle derived reports, backups and replays under your
own deletion policy. Unlinked rows cannot be looked up by visitor. Never
supply account IDs, secrets, payment fields, form contents or URLs as metadata.

Defaults: 14 days (`retentionDays`, 1–90), 10,000 events (`maxEvents`, 1–50,000).
Expiry runs on startup, read, write and hourly while running. SQLite reuses
freed space; back up consistently with WAL. The memory queue is written in one
transaction after a browser batch response once 64 events are queued, as soon
as 256 are queued, or within a second; reading the data, `forget` and `close`
write it first. Other processes reading the same file, such as the CLI, can lag
by up to that second. Non-receipt imports and browser batches cap at 510 queued
events, reserving 514 slots up to 1,024 total for live server requests and
committed receipts.
Pending and retained duplicate IDs share no extra queue slot, and SQLite enforces
unique receipts. A browser batch or a request with its receipts enters the queue
as a unit. Check Coverage for drops and ignored duplicates since restart.
CSV exports include coverage for the selected period and process-wide counters,
including host mismatches and callback errors since restart.
`record` and `outcome` are best effort, not durable
acknowledgements. On a crash an unwritten batch (up to about a second of
events) may be lost; call `close()` on shutdown. No network call
is needed to complete a shop request. SQLite writes and report reads are
synchronous on that process and large snapshots can pause it. Load-test at
your own volume. Not intended for high-throughput or multi-writer deployment.

Browser v1: 16 events / 16 KiB maximum per same-origin JSON POST, 60 batches
per session and 600 per site per minute. Reject timestamps over an hour old
or over one minute ahead. Rejections, drops and cap evictions are process
counters. `tracking.stats` is local only; it counts accepted transport events
and dropped sends, not verified persistence. Events in a hidden, offline or
blocked browser can disappear without notice. Delivery uses same-origin
keepalive fetch every three seconds, on a full batch and on hide, and discards
failed sends (including HTTP 503) without retrying. No browser
storage, retry tracking, fingerprints or background vendor service.

## Recovery and rollback

If no events appear, check staff access, exact public Host, `include`, origin
traffic versus CDN hits and middleware order. For browser gaps check consent,
session validity, script/connect CSP and same-origin transport. Do not relax CSP
or authentication. If storage fails, check the mount, free space, directory
permissions and site/origin binding. Stop, restore the same site's consistent
backup if necessary, restart with the same file and rerun the diagnostic.
Use `observe.close()` on graceful shutdown after requests drain. To roll back,
stop browser imports and start with `enabled: false` (no endpoints, writes or
listeners), or remove the middleware and hooks. Handle retained files separately:
an offline database cannot run scheduled expiry.

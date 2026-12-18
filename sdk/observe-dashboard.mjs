import { buildReport, groups, originCoverage, step, suspected, verified, trafficDestination, trafficEvidence, trafficPurpose, trafficService } from './report.js';

const $ = selector => document.querySelector(selector);
const esc = value => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const time = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
const day = ms => time(ms).slice(0, 10);
const words = value => String(value).replaceAll('_', ' ');
const number = n => n == null ? 'Unavailable' : n.toLocaleString('en');
const percent = (n, d) => n == null || !d ? 'Unavailable' : (100 * n / d).toFixed(1) + '%';
const sequences = rows => rows.flatMap(row => row.events ?? row);
const actorNames = { agent: 'Interactive agent', fetch: 'User-requested fetch', crawler: 'Crawler',
  automation: 'Other automation', human: 'Verified human', unknown: 'Unresolved' };
const reasons = {
  no_identity: 'No reliable identity', name_only: 'Unverified name in request headers', conflicting_claims: 'Conflicting claims',
  automation_marker: 'Automation marker, not assistant proof', signature: 'Signature verified by merchant',
  infrastructure: 'Merchant-verified infrastructure', provider_check: 'Provider-specific merchant check',
  provider_network: 'Service name and published network matched',
  shared_network: 'Provider network matched, but other services share it',
  network_mismatch: 'Source outside the published network',
  network_unavailable: 'Network list unavailable at request time',
  network_stale: 'Network list expired at request time',
  network_no_address: 'No trusted source address available',
  header_anomaly: 'Browser headers inconsistent, not identity proof',
  web_bot_auth: 'Signature from a configured directory with an operator-assigned role'
};
const anomalies = {
  ua_ch_mismatch: 'Client hints contradict the user agent', sec_fetch_inconsistent: 'Fetch Metadata missing or impossible',
  header_profile_anomalous: 'Unusual browser header profile'
};
const evidence = {
  verified: ['Verified', 'A merchant check, a service name matched to dedicated provider infrastructure, or a signature with an operator-assigned role. This does not prove intent.'],
  declared: ['Self-declared', 'The client named a machine service. We could not independently verify the claim.'],
  suspected: ['Suspected', 'The request has a software marker or, with header checks on, inconsistent browser headers. Someone could be using that software manually.'],
  unknown: ['Unresolved', 'No reliable signal, or conflicting evidence. This includes both people and undetected automation.'],
  human: ['Verified human', 'The merchant supplied independent human evidence for this request.']
};
const purposes = {
  retrieval: 'User-requested fetch', interactive: 'Interactive agent', search: 'Search indexing',
  training: 'Training crawler', preview: 'Link preview', monitoring: 'Monitoring',
  collection: 'Data collection', other: 'Other automation', unknown: 'Unknown role'
};
const destinations = {
  home: 'Home', product: 'Product', collection: 'Collection', article: 'Article', search: 'Search',
  cart: 'Cart', checkout: 'Checkout', api: 'API', resource: 'Resource', other: 'Other', unknown: 'Not recorded'
};
const missedTraffic = 'Counts miss two kinds of traffic. Cached copies: a CDN hit, or a provider reusing one fetch for many readers, never reaches the server. Undisclosed clients: some scrapers send ordinary browser names. Do not estimate downstream reads from cache hits.';
const destinationHint = 'Inferred from path groups, not business activity. A checkout request does not mean an order was placed.';
const dayMs = 86400000;
const request = e => e.kind === 'request' || e.kind === 'resource';
const firstTraffic = () => data.config.imported ? data.events[0] : data.events.find(request);
const resource = e => e.resource ?? 'request';
const machine = e => ['verified', 'declared', 'suspected'].includes(trafficEvidence(e));
const label = (key, value) => {
  if (key === 'machine') return value === 'signals' ? 'Machine signals only' : evidence[value][0];
  if (key === 'purpose') return purposes[value];
  if (key === 'destination') return destinations[value];
  if (key === 'actor') return actorNames[value];
  if (key === 'resource' && value === 'request') return 'Page or API';
  return key === 'route' || key === 'action' ? value : words(value);
};
let data, links, pages, timers, shown, filtered = [], page = 0, view = 'traffic';
let following, autoChoice, activeLoad;
const filters = $('#filters');
const fields = filters.elements;
const period = $('#period');
const detail = $('dialog');
const test = $('#test');
const auto = $('#auto input');

function showTest(check) {
  const result = $('#test-result');
  const latest = data.events.findLast(e => e.kind === 'test');
  const visible = check?.id && data.events.some(e => e.kind === 'test' && e.id === check.id);
  result.classList.toggle('alert', Boolean(check && (!check.stored || !visible)));
  if (check?.failed) result.textContent = 'Could not run the test. Check staff access and the configured origin, then try again.';
  else if (check?.full) result.textContent = 'Observer reached. Test skipped to preserve traffic at the event limit. Check Coverage.';
  else if (check) {
    result.textContent = `Reached observer. Stored: ${check.stored ? 'yes' : 'no'}. Visible in report: ${visible ? 'yes' : 'no'}.` +
      (!check.stored ? ' Check storage in Coverage.' : !visible ? ' Check the retention limit and that the report reads the same database.' : '');
  } else result.textContent = latest ? `Last stored test visible in this report: ${time(latest.received ?? latest.at)}.` :
    'Check that Observe can store a test and read it back.';
}

function link(title, definition, rows) {
  return links.push({ title, definition, rows }) - 1;
}
function row(label, rows, definition, { count = rows.length, total, hint = '', unavailable = false } = {}) {
  const bar = total ? `<meter aria-hidden="true" min="0" max="${total}" value="${count}"></meter>` : '';
  return `<button class="row" data-show="${link(label, definition, rows)}"><span>${esc(label)}
    ${hint ? `<small>${esc(hint)}</small>` : ''}</span>${bar}<b>${unavailable ? 'Unavailable' : number(count)}</b></button>`;
}
function card(label, count, hint, definition, rows) {
  return `<button class="metric" data-show="${link(label, definition, rows)}">${esc(label)}
    <span class="big ${count == null ? 'na' : ''}">${number(count)}</span><small>${esc(hint)}</small></button>`;
}
function list(events, key, definition) {
  return groups(events, key).map(([name, rows]) => row(name, rows, definition)).join('') || '<p>No matching evidence.</p>';
}
function details(title, content) {
  return `<details><summary>${esc(title)}</summary>${content}</details>`;
}
function setStatus(message, error = false) {
  $('#status').textContent = message;
  $('#status').classList.toggle('alert', error);
}
function dateRange() {
  if (period.value === 'custom') return;
  const all = period.value === 'all';
  const first = firstTraffic() ?? data.events.find(e => e.kind !== 'test');
  fields.from.value = day(all ? first?.at ?? data.now : data.now - (Number(period.value) - 1) * dayMs);
  fields.until.value = day(all && data.config.imported ? data.events.at(-1)?.at ?? data.now : data.now);
}
function populate() {
  const events = data.events.filter(e => e.kind !== 'test');
  const traffic = events.filter(request);
  const properties = { service: trafficService, purpose: trafficPurpose, destination: trafficDestination, resource, route: e => e.route };
  for (const select of filters.querySelectorAll('select')) {
    const { name, value } = select;
    const values = name === 'machine' ? ['signals', ...Object.keys(evidence)] : [...new Set(
      (properties[name] ? traffic : events).map(properties[name] ?? (e => e[name])).filter(Boolean))].sort();
    if (value && !values.includes(value)) values.push(value);
    select.innerHTML = '<option value="">All</option>' + values.map(v =>
      `<option value="${esc(v)}">${esc(label(name, v))}</option>`).join('');
    if (values.includes(value)) select.value = value;
    select.parentElement.hidden = !values.length;
  }
  dateRange();
}

function verification() {
  const checks = Object.values(data.health.assistantChecks ?? {});
  const usable = check => check.state === 'ready' || check.state === 'degraded';
  const dedicated = checks.some(check => !check.shared && usable(check));
  const warning = !checks.length ? '' : !dedicated ? 'Provider checks unavailable.' :
    checks.some(check => !usable(check)) ? 'Some provider checks are unavailable.' : '';
  return { available: data.config.merchantChecks || dedicated, warning, signatures: Boolean(data.config.webBotAuth) };
}
const signatureOnly = 'Web Bot Auth is configured, but no request here has a verified signature from a directory with an assigned role. This does not show whether signing keys are available, and a signer alone is not an identity. No provider network list or merchant check is usable. See Coverage.';

function quantity(count, noun = 'request') {
  return number(count) + ' ' + noun + (count === 1 ? '' : 's');
}

function trafficSummary(rows, pages, machines, files, options) {
  const counts = Object.groupBy(rows, trafficEvidence);
  const confirmed = counts.verified ?? [];
  const possible = machines.filter(e => trafficEvidence(e) !== 'verified');
  const categories = [
    ['verified', 'Verified', confirmed, evidence.verified[1]],
    ['possible', 'Possible', possible, 'A service named itself or a software tool left a clue. Neither proves who sent the request.'],
    ['unknown', 'Unclear', counts.unknown ?? [], evidence.unknown[1]],
    ['human', 'Human', counts.human ?? [], evidence.human[1]]
  ].filter(([, , items]) => items.length);
  let x = 0;
  const bar = categories.map(([key, , items]) => {
    const start = x;
    x += items.length;
    return `<rect class="${key}" x="${start}" width="${items.length}" height="1"/>`;
  }).join('');
  const legend = categories.map(([key, title, items, why]) =>
    `<button data-show="${link(title, why, items)}"><i class="dot ${key}"></i>${number(items.length)} ${title.toLowerCase()}</button>`).join('');
  const headline = machines.length ? `${machines.length === rows.length ? '' : number(machines.length) + ' of '}${quantity(rows.length)} showed signs of automation` :
    'No clear signs of automation';
  const hint = !machines.length ? (counts.unknown ? 'People and automated browsers can look alike.' : 'All matched requests have independent human verification.') :
    !possible.length ? 'The source was verified for each of these requests.' :
    confirmed.length ? 'Only some sources could be verified.' :
    counts.suspected && !counts.declared ? 'These requests named software tools. People can use the same tools manually.' :
    'The service names and software clues are unverified.';
  const piece = (title, why, items) => `<button data-show="${link(title, why, items)}">
    <span>${title}</span><b>${number(items.length)}</b></button>`;
  const title = Object.keys(options).some(k => k !== 'from' && k !== 'until' && options[k]) ? 'Matching requests' :
    data.config.imported ? 'Log requests' : 'Recorded requests';
  return `<section class="summary" aria-label="Request summary">
    <div class="total">
      <button class="headline" data-show="${link(title, 'One action can load a page, request data and download several files. Each request counts once.', rows)}">
        <span>${title}</span><strong>${number(rows.length)}</strong></button>
      ${piece('Pages and data', 'Page loads and data requests. One click can send several requests.', pages)}
      ${piece('Files and resources', 'Includes images, scripts, stylesheets, feeds and other resource requests.', files)}
    </div>
    <div class="signals">
      <h2>${headline}</h2><p>${hint}</p>
      <svg aria-hidden="true" viewBox="0 0 ${rows.length} 1" preserveAspectRatio="none">${bar}</svg>
      <div class="legend">${legend}</div>
      ${options.machine ? '<button class="text-link" data-scope="">Show all sources</button>' :
        machines.length ? '<button class="text-link" data-scope="signals">Show only flagged requests</button>' : ''}
    </div></section>`;
}

// Only use configured templates and the existing coarse destination labels.
function pageName(e) {
  if (!e.route || e.route === 'unmapped') {
    const destination = trafficDestination(e);
    return destination === 'unknown' ? 'Unmapped' : destinations[destination] + ' (inferred)';
  }
  if (e.route === '/') return 'Home page';
  const name = /^\/(?:api\/)?([a-z][a-z_-]*)\/?$/i.exec(e.route)?.[1];
  if (!name) return e.route;
  return words(name[0].toUpperCase() + name.slice(1)).replaceAll('-', ' ');
}

function fileName(e) {
  const names = { asset: 'Scripts, styles and fonts', image: 'Images', media: 'Audio and video', robots: 'Crawler rules',
    feed: 'Feeds', sitemap: 'Sitemaps', document: 'Documents', prefetch: 'Preloaded files', favicon: 'Favicons', other: 'Other files' };
  return Object.hasOwn(names, e.resource) ? names[e.resource] : 'Other files';
}

function pageLabels(rows) {
  const routes = new Map();
  const ambiguous = new Set();
  for (const e of rows) {
    const label = pageName(e);
    if (routes.has(label) && routes.get(label) !== e.route) ambiguous.add(label);
    routes.set(label, e.route);
  }
  return e => ambiguous.has(pageName(e)) ? e.route : pageName(e);
}

function highlights(title, items, key, description) {
  const ranked = groups(items, key);
  const item = ([name, group]) => `<button class="rank" data-show="${link(name, description, group)}">
    <span>${esc(name)}</span><meter aria-hidden="true" value="${group.length}" max="${ranked[0][1].length}"></meter>
    <b>${number(group.length)}</b></button>`;
  return `<section class="highlights"><div class="line"><h2>${title}</h2><small>${quantity(items.length)}</small></div>
    ${ranked.slice(0, 5).map(item).join('')}
    ${ranked.length > 5 ? details(`Show ${ranked.length - 5} more`, ranked.slice(5).map(item).join('')) : ''}</section>`;
}

function drilldown(id, title, hint, content) {
  return `<details class="drill" id="${id}"><summary><span>${title}</span><small>${esc(hint)}</small></summary>${content}</details>`;
}

function breakdown(rows) {
  const counts = Object.groupBy(rows, trafficEvidence);
  const { available, warning, signatures } = verification();
  const keys = Object.keys(evidence).filter(k => k !== 'human' || counts[k]);
  const heading = data.config.imported ? 'Log requests' : 'Origin requests';
  const metrics = keys.map(k => {
    const group = counts[k] ?? [];
    const [name, why] = evidence[k];
    if (k === 'verified' && !group.length && !available) {
      if (data.config.imported) return card(name, null, 'Log names only',
        'A log cannot verify identities. Look at self-declared names and suspected traffic.', []);
      if (signatures) return card(name, null, 'Web Bot Auth configured', signatureOnly, []);
      if (warning) return card(name, null, 'No usable checks',
        'No dedicated provider list is currently usable. See Coverage for each list. A missing check is not a negative result.', []);
      return card(name, null, 'Checks off',
        'Enable provider network checks on the origin or supply an independent merchant check. Open Coverage for details.', []);
    }
    return `<button class="metric" data-show="${link(name, why, group)}">
      <span><i class="dot ${k}"></i>${name}</span><span class="big">${number(group.length)}</span>
      <small>${rows.length ? percent(group.length, rows.length) + ' of filtered requests' : 'No requests'}</small></button>`;
  }).join('');
  const resources = rows.filter(e => e.kind === 'resource').length;
  return `<section class="numbers">
    ${card(heading, rows.length, `${number(resources)} resource${resources === 1 ? '' : 's'} included`,
      'Observed HTTP requests, including separately tracked resources. These are not unique visitors or page views.', rows)}
    ${metrics}</section>`;
}

const shortDate = new Intl.DateTimeFormat('en-GB', { month: 'short', day: 'numeric', timeZone: 'UTC' });
function coverageStatus(from, until) {
  const { config, events, health, now } = data;
  const log = config.imported;
  const first = firstTraffic();
  if (!first || until <= first.at || from > now && !log) return 'Unknown';
  if (log) return log.truncated || log.skipped ? 'Partial' : 'Loaded log only';
  if (health.dropped || health.rejected || health.capture?.hostMismatch || health.capture?.callbackErrors ||
      from <= first.at && (health.evicted || events.length >= config.maxEvents)) return 'Partial';
  return from < first.at ? 'Unknown before first record' : 'Recorded traffic only';
}

function timeline(rows, { from, until }) {
  const hours = until - from === dayMs;
  const size = hours ? dayMs / 24 : dayMs * Math.ceil((until - from) / (31 * dayMs));
  const bins = Array.from({ length: Math.ceil((until - from) / size) }, () => []);
  for (const e of rows) bins[Math.floor((e.at - from) / size)].push(e);
  const highest = Math.max(1, ...bins.map(b => b.length));
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(highest / 4)));
  const max = 4 * unit * Math.ceil(highest / (4 * unit));
  const grid = Array.from({ length: 5 }, (_, i) =>
    `<div><span>${number(max - max * i / 4)}</span></div>`).join('');
  const bars = bins.map((bucket, i) => {
    const start = from + size * i;
    const end = Math.min(until, start + size);
    const date = hours ? time(start).slice(11, 16) : shortDate.format(start);
    const range = size > dayMs ? date + ' to ' + shortDate.format(end - 1) : date;
    const parts = Object.groupBy(bucket, trafficEvidence);
    let y = 100;
    const content = Object.keys(evidence).map(k => {
      if (!parts[k]) return '';
      const h = 100 * parts[k].length / max;
      y -= h;
      return `<rect class="${k}" width="100" y="${y}" height="${h}"/>`;
    }).join('');
    const status = coverageStatus(start, end);
    const summary = `${range} UTC, ${status === 'Unknown' ? 'coverage unknown' :
      number(bucket.length) + ' recorded requests, ' + status}`;
    const title = Object.entries(parts).map(([k, list]) => `${evidence[k][0]}: ${number(list.length)}`).join(' / ');
    const tick = i % Math.ceil(bins.length / 7) === 0;
    return `<button class="bin" data-show="${link(summary, title, bucket)}" aria-label="${esc(summary + '. ' + title)}"
      ${bucket.length ? '' : 'disabled'} title="${esc(summary + ' ' + title)}">
      <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">${content}</svg>
      ${tick ? `<span>${date}</span>` : ''}</button>`;
  }).join('');
  return `<section class="timeline"><div class="line"><h2>Request volume</h2>
    <small>${hours ? 'Hourly' : size === dayMs ? 'Daily' : `${size / dayMs}-day intervals`} &middot; UTC</small></div>
    <div class="plot"><div class="rules" aria-hidden="true">${grid}</div>
      <div class="bars">${bars}</div></div>
    <p>Select a bar to see requests. A blank interval can mean missing records or no matching requests.</p></section>`;
}

function roles(rows) {
  const machines = rows.filter(machine);
  const split = groups(machines, trafficPurpose);
  let offset = 0;
  const arcs = split.map(([role, items]) => {
    const length = 100 * items.length / machines.length;
    const arc = `<circle class="${role}" cx="60" cy="60" r="52" pathLength="100"
      stroke-dasharray="${length} ${100 - length}" stroke-dashoffset="${-offset}"/>`;
    offset += length;
    return arc;
  }).join('');
  const band = `<button class="donut" data-show="${link('Machine signals',
    'Verified, self-declared and suspected requests combined. Unverified signals may include people.', machines)}">
    <svg aria-hidden="true" viewBox="0 0 120 120"><circle cx="60" cy="60" r="52"/>${arcs}</svg>
    <strong>${number(machines.length)}</strong><small>${machines.length === 1 ? 'signal' : 'signals'}</small></button>`;
  return `<section class="purpose"><div class="line"><h2>Machine purpose</h2></div>
    <div class="split">${band}
      <div>${split.map(([role, items]) => `<button class="key" data-machines data-filter="purpose" data-value="${role}">
        <i class="dot ${role}"></i>${purposes[role]}<b>${number(items.length)}</b></button>`).join('') ||
        '<p>No machine signals here. Ordinary browsers can also be automated.</p>'}</div></div>
    <p>Roles include unverified claims. A training crawler request does not prove training use.</p></section>`;
}

function ranking(title, rows, key, read, fallback = '') {
  const ranked = groups(rows, read);
  const button = ([value, items]) => `<button class="rank" ${key === 'service' ? 'data-machines' : ''} data-filter="${key}" data-value="${esc(value)}">
    <span>${esc(label(key, value))}</span><meter aria-hidden="true" value="${items.length}" max="${ranked[0][1].length}"></meter>
    <b>${number(items.length)}</b></button>`;
  return `<section><div class="line"><h2>${title}</h2><small>Requests</small></div>
    ${key === 'destination' ? `<p>${destinationHint}</p>` : ''}
    ${ranked.slice(0, 5).map(button).join('') || `<p>${fallback}</p>`}
    ${ranked.length > 5 ? details(`${ranked.length - 5} more groups`, ranked.slice(5).map(button).join('')) : ''}</section>`;
}

function logTable(rows) {
  const chunk = 12;
  const end = rows.length - page * chunk;
  const start = Math.max(0, end - chunk);
  return `<section id="log"><div class="line"><h2>Request log</h2><small>Newest first &middot; UTC</small></div>
    ${data.config.imported ? '<p>Individual paths are hidden. Destinations are inferred, not observed actions.</p>' :
      rows.some(e => e.route === 'unmapped') ? '<p>Unmapped paths are hidden. Configure route templates for more detail without storing individual addresses.</p>' : ''}
    <div class="columns tag"><span>Time</span><span>Evidence</span><span>Purpose</span><span>Service hint</span><span>Destination</span><span>Status</span></div>
    ${rows.slice(start, end).reverse().map(e => {
      const k = trafficEvidence(e);
      const service = trafficService(e);
      const target = e.kind === 'resource' ? `${words(e.resource ?? 'other')}${e.route && e.route !== 'unmapped' ? ' / ' + e.route : ''}` : e.route;
      const destination = trafficDestination(e);
      const hidden = e.route === 'unmapped' ? ' The original path was not retained.' : '';
      return `<button class="columns entry" data-show="${link('Request details', evidence[k][1] + hidden, [e])}">
        <span>${esc(shortDate.format(e.at))} &middot; ${time(e.at).slice(11, 19)}</span>
        <span><span class="badge ${k}">${evidence[k][0]}</span></span>
        <span>${esc(purposes[trafficPurpose(e)])}</span><b>${esc(service)}</b>
        <span class="target">${destinations[destination]}${destination === 'unknown' ? '' : ' (inferred)'}
          <code>${esc(e.method)} ${esc(target ?? 'Unmapped')}</code></span>
        <span class="${e.status >= 400 ? 'alert' : ''}">${e.status ?? 'N/A'} &rsaquo;</span></button>`;
    }).join('')}
    <div class="line pager"><small>${number(rows.length - end + 1)} to ${number(rows.length - start)} of ${number(rows.length)}</small>
      <div><button data-page="-1" ${page ? '' : 'disabled'}>Newer</button>
      <button data-page="1" ${start ? '' : 'disabled'}>Older</button></div></div></section>`;
}
function faviconRatio({ favicon }) {
  if (!data.config.favicon && !favicon.favicons) return '';
  return `<p>Favicons per page request: ${favicon.ratio === null ? 'Unavailable (no GET page requests)' : favicon.ratio.toFixed(2)}
    &middot; ${number(favicon.favicons)} favicons / ${number(favicon.pages)} GET page requests. Browsers cache favicons,
    so a low ratio does not show automation and a high ratio does not show people. Not linked to visits.</p>`;
}
function traffic(r, options, origin) {
  const total = origin?.total ?? data.events.length;
  const rows = r.traffic;
  const controlled = r.events.filter(e => e.webdriver);
  const hints = controlled.length ? `<section>${row('Views reporting browser automation', controlled,
    'The browser reported WebDriver control. These views do not add requests or verify identity.')}</section>` : '';
  if (!total) {
    if (data.config.imported) return `<section class="welcome"><h2>Waiting for log entries</h2>
      <p>Visit a public page and check that the current file receives combined or common access logs or Cloudflare HTTP JSONL. Select Refresh to check again.</p></section>`;
    return `<section class="welcome"><h2>Waiting for the first request</h2>
      <p>Visit a public page in a separate browser, allow measurement if prompted, then refresh this report.</p>
      <button data-view="coverage">Check setup</button></section>${hints}`;
  }
  if (!rows.length) return `<section class="welcome"><h2>No matching requests</h2>
    <p>${quantity(total)} recorded before applying dates and filters.
    ${options.machine === 'signals' ? 'Ordinary browsers can also be automated.' :
      'Try a wider date range or remove a filter.'}</p>
    <button data-clear>Show all requests</button></section>${hints}`;
  const machines = rows.filter(machine);
  const files = rows.filter(e => e.kind === 'resource');
  const mismatch = rows.filter(e => e.reason === 'network_mismatch');
  const panels = [];
  if (r.requests.length) panels.push(highlights('Pages and data', r.requests, pageLabels(r.requests),
    'Requests grouped by page or API name. A request does not confirm an action was completed.'));
  if (machines.length) panels.push(highlights('Tools and services', machines, trafficService,
    'Software associated with possible or verified automation. A tool name alone does not verify a source.'));
  if (files.length && panels.length < 2) panels.push(highlights('Files and resources', files,
    fileName, 'Files and other resources can load automatically with a page.'));
  return `${trafficSummary(rows, r.requests, machines, files, options)}
    <div class="grid focus-panels">${panels.join('')}</div>
    <p class="count-note">One action can send several requests. ${data.config.imported ? 'Counts cover only the loaded log.' :
      'Only eligible requests that reach Observe are counted. Earlier blocks and cached pages may be missing.'}</p>
    <div class="explore">
      ${drilldown('automation', 'Automation evidence', 'Confidence, purpose and service',
        breakdown(rows) +
        (mismatch.length ? row('Names outside published networks', mismatch, 'Counted as unresolved. Check proxy configuration before drawing conclusions.') : '') +
        (controlled.length ? row('Views reporting browser automation', controlled,
          'The browser reported WebDriver control. These views do not add requests or verify identity.') : '') +
        (machines.length ? `<div class="grid">${roles(rows)}${ranking('Machine services', machines, 'service', trafficService)}</div>` : ''))}
      ${drilldown('volume', 'Requests over time', options.until - options.from === dayMs ? 'Hourly · UTC' : 'By date · UTC', timeline(rows, options))}
      ${drilldown('targets', 'Destinations and resources', 'Filter by request type',
        `<div class="grid">${ranking('Inferred destinations', rows, 'destination', trafficDestination)}
        ${data.config.imported ? '' : ranking('Top routes', rows.filter(e => e.route), 'route', e => e.route)}
        ${ranking('Resources', rows, 'resource', resource)}</div>${faviconRatio(r)}`)}
      ${drilldown('requests', 'Request log', quantity(rows.length) + ' · Newest first', logTable(rows))}
    </div>`;
}
function overview(r) {
  const { visits, requests, crawlers, unlinked } = r;
  const known = visits.filter(v => v.known);
  const possible = visits.filter(v => v.possible && !v.known);
  const confirmed = requests.filter(verified);
  const claims = requests.filter(suspected);
  const linked = visits.length > 0;
  const { available, signatures } = verification();
  const signed = requests.filter(e => e.evidence === 'signature').length;
  const basis = `Only visits linked with permission across less than ${data.config.idleMinutes} minutes of inactivity. Not unique people or agents.`;
  const kinds = Object.entries(actorNames).map(([key, label]) => {
    const rows = requests.filter(e => e.actor === key);
    return row(label, rows, 'Eligible origin requests, not unique visitors. Claims are not verification.',
      { total: requests.length, hint: rows.length ? `${rows.filter(e => e.confidence === 'verified').length} verified` : '' });
  }).join('');
  const providers = groups(requests.filter(e => e.provider), e => e.provider);
  const unknown = requests.filter(e => !e.provider);
  const mismatches = unknown.filter(e => e.reason === 'network_mismatch');
  const assistantCard = (label, sessions, hits, explanation) => linked ?
    card(label + ' visits', sessions.length, `${hits.length} requests / ${percent(sessions.length, visits.length)} of visits`,
      explanation + ' ' + basis, [...sequences(sessions), ...hits]) :
    card(label + ' requests', hits.length, 'No linked visits', explanation + ' Requests are not unique visitors.', hits);
  return `<div class="cards">
    ${card('Page & API requests', requests.length, `${unlinked.length} without a visit link`, 'Eligible page and API requests that reached this server. Excludes resources, prefetch, health checks and observation transport.', requests)}
    ${card('Observed visits', linked ? visits.length : null, linked ? 'Linked, excluding crawlers' : 'No eligible links in range', basis, visits)}
    ${!known.length && !confirmed.length && !available ?
      card('Verified assistant ' + (linked ? 'visits' : 'requests'), null,
        !signatures ? 'No usable checks' : signed ? 'Web Bot Auth usable, no assistants' : 'Web Bot Auth configured',
        !signatures ? 'No independent assistant check is available. See Coverage for details.' : !signed ? signatureOnly :
          `Web Bot Auth is usable: ${quantity(signed)} here ${signed === 1 ? 'has' : 'have'} a verified signature from a directory with an assigned role, but none is an interactive browser or user-requested fetch, so no assistant request here has a verified signature. A signer alone is not an identity. No provider network list or merchant check is usable. See Coverage.`, []) :
      assistantCard('Verified assistant', known, confirmed, 'Interactive browser or user-requested fetch. This verifies the source, not the person, model or reason for visiting.')}
    ${assistantCard('Suspected assistant', possible, claims, 'An unverified browser or fetch claim. Visits with verified assistant evidence are excluded.')}
  </div>
  <div class="grid"><section><h2>Who reached the site?</h2>
    <p>${confirmed.length || known.length ? 'Verified evidence is present.' : 'No verified assistants identified. Unresolved traffic could include people or assistants.'}
    ${crawlers.length} crawler requests are counted separately from visits.</p>${kinds}
    ${confirmed.length ? list(confirmed, e => `${e.provider ?? 'Provider unknown'} / ${actorNames[e.actor]}`, 'Verified assistant requests, including those without visit links. Open a request to see the evidence.') : ''}
    ${mismatches.length ? row('Names outside published networks', mismatches, 'Counted as unresolved. Check the proxy configuration before drawing conclusions about these requests.') : ''}
    ${details(`Verified providers (${providers.length}) & claims`, `<p>Origin requests by provider, including crawlers. Unverified names appear separately.</p>` +
      providers.map(([name, rows]) => row(name, rows, 'Requests with provider evidence. Each request counts once.')).join('') +
      row('Unknown provider', unknown, 'Origin requests without independently verified provider attribution.') +
      list(unknown.filter(e => e.claim), e => e.claim + ' claim', 'Header claim, not a verified provider.'))}
    ${details('Channels & pages reached', list(r.events, e => e.channel, 'Observed channel per event. HTTP does not distinguish a browser from a direct client.') +
      list(requests, e => `${e.method} ${e.route}`, 'Allowlisted origin route template. Unmapped routes are intentionally hidden.'))}
    </section><section><h2>What did they do?</h2>
    <p>${data.config.mapped ? `${r.attempts.length} distinct attempts. A click and submit can belong to one attempt.` :
      'No action map yet. Open a page or API count to see which requests arrived.'} A completion needs a committed receipt.</p>
    ${journey(r)}
    ${details('Observed actions & views', list(r.events.filter(e => e.action), step, 'Individual observations. One action can produce multiple events.'))}
    </section></div>
    ${r.patterns.length ? `<section><h2>Activity patterns</h2><p>Patterns describe linked traffic, not who controlled it.</p>
      ${r.patterns.map(pattern => row(pattern.label, pattern.events, pattern.description, { hint: pattern.description })).join('')}</section>` : ''}`;
}
function journey(r) {
  const { config } = data;
  const browserSeen = data.events.some(e => e.source === 'browser');
  const steps = config.journey.map(item => {
    const rows = r.events.filter(e => e.action === item.action && (!item.kind || e.kind === item.kind) && (!item.outcome || e.outcome === item.outcome));
    const missing = !browserSeen && ['activate', 'view', 'ui_success', 'submit'].includes(item.kind);
    return row(item.label, rows, `Matching ${item.kind || item.outcome} events for ${item.action}. Steps may be skipped; they are not a funnel of unique people.`, { unavailable: missing });
  }).join('');
  const common = groups(r.attempts, a => a.action).slice(0, 4).map(([action, rows]) =>
    row(action, rows, 'Distinct observed attempts for this named action. Click for the redacted steps.')).join('');
  return (steps || common) + row('Distinct attempts', r.attempts, 'A named action with an attempt link. Unlinked server requests stand alone.', { unavailable: !config.mapped }) +
    row('Confirmed completions', r.completions, 'Unique business receipts reported by the merchant, never inferred from clicks or status codes.', { unavailable: !config.goal && !r.completions.length }) +
    (!config.mapped ? list(r.requests, e => e.route, 'Origin requests by configured route template, not observed page renders.') : '');
}
function outcomes(r) {
  const { attempts, visits, events } = r;
  const linked = Boolean(visits.length);
  const browse = visits.filter(v => v.browse);
  const endings = r.last.slice(0, 8).map(([name, items]) => row(name, items, 'Last observed step per visit. Check the timeline before assuming a cause.')).join('');
  const challenges = events.filter(e => ['edge', 'captcha'].includes(e.source) && e.outcome !== 'blocked');
  const resolved = new Map();
  for (const e of challenges) {
    if (e.attempt && e.outcome !== 'issued') resolved.set(e.source + e.attempt, e.at);
  }
  const outstanding = challenges.filter(e => e.outcome === 'issued' && (!e.attempt ||
    (resolved.get(e.source + e.attempt) ?? -1) < e.at));
  return `<div class="grid"><section><h2>Where evidence stops</h2>
    <p>Open for ${data.config.idleMinutes} minutes after activity. Later evidence can change the result. Browsing alone can be successful research.</p>
    ${row('Visits with no observed action', browse, 'No mapped attempt in this visit. This is not a lost sale.', { unavailable: !linked || !data.config.mapped })}
    ${row('Still open', visits.filter(v => v.open), 'Inactivity window is still open.', { unavailable: !linked })}
    ${row('No further activity observed', visits.filter(v => !v.open && !v.events.some(e => e.receipt)), 'Reason unknown. Absence of events does not show departure.', { unavailable: !linked })}
    <h3>Attempts by current result</h3>
    ${list(attempts, a => a.state, 'Latest supported result for an attempt. Unfinished means no further activity observed, reason unknown. Updated is not a completed business goal.')}
    ${details('Most frequent last steps', endings || '<p>No linked visits.</p>')}
  </section><section><h2>Friction & recovery</h2>
    <p>An error followed by a successful retry can count as both friction and recovery. A 403 alone is not a firewall block.</p>
    ${row('Attempts with friction', attempts.filter(a => a.friction.length), 'Observed validation, challenge, refusal, interruption or failure on a named attempt.', { unavailable: !data.config.mapped })}
    ${row('Recovered attempts', attempts.filter(a => a.recovered), 'Friction followed by an update or completion on that attempt.', { unavailable: !data.config.mapped })}
    ${row('Edge blocks', r.edge.filter(e => e.outcome === 'blocked'), 'Direct edge decisions only. Not added to origin requests.', { unavailable: !r.edge.length && data.config.sources.edge !== 'connected' })}
    ${list(r.issues, e => words(e.code ?? e.outcome ?? (e.interrupted ? 'interrupted' : e.status ?? e.kind)), 'Direct evidence events, not explanations for later silence.')}
    ${details('Challenge evidence', list(challenges, e => `${e.source} / ${e.outcome}`, 'Direct challenge reports by source.') +
      row('Issued, no linked result', outstanding, 'No linked pass, failure or explicit unresolved result was received for this issue.'))}
  </section></div>`;
}
function ratios(rows) {
  return rows.map((s, i) => {
    const label = ['All eligible visits', 'Without verified assistants', 'Without verified or suspected'][i];
    const mix = s.campaigns.map(([name, visits]) => `${name}: ${visits.length}/${s.total}`).join(', ');
    return `<div class="scenario">${row(label, s.visits, 'Denominator: linked non-crawler visits. Numerator: visits with a matching committed goal in the same window. Includes unresolved traffic.', { hint: `${number(s.converted)} converting / ${s.total} visits` })}
      <strong>${s.rate === null ? 'Unavailable' : s.rate.toFixed(2) + '%'}</strong>
      <strong>${s.delta === null ? 'Unavailable' : i ? `${s.delta > 0 ? '+' : ''}${s.delta.toFixed(2)} pp` : 'Baseline'}</strong>
      <p>Any action ${data.config.mapped ? percent(s.engaged, s.total) : 'unavailable'} &middot; Basket add ${percent(s.basket, s.total)}
      &middot; Checkout started ${percent(s.checkout, s.total)}${mix ? ' &middot; Campaigns: ' + esc(mix) : ''}</p></div>`;
  }).join('');
}
function marketing(r) {
  const { overlap, visits } = r;
  const linked = overlap.matched.length > 0;
  const reported = overlap.records.filter(e => e.outcome === 'reported');
  return `<section><h2>Does this change marketing figures?</h2>
    <p class="note">${linked ? 'Some visits are linked to a reporting export. This does not reproduce your analytics provider’s conversion rate.' : 'Marketing impact unverified. No confirmed overlap with a reporting dataset for this selection.'}</p>
    <h3>SDK-only scenario &middot; ${data.config.goal ? esc(data.config.goal) : 'no goal configured'}</h3>
    <p>Same selected dates and visit window for every row. Excluding sessions changes both counts. Remaining traffic is not necessarily human. Changes are in percentage points (pp).</p>
    ${ratios(r.scenarios)}
    <p>Unclassified ${percent(visits.filter(v => v.unknown).length, visits.length)} &middot; Mixed ${percent(visits.filter(v => v.mixed).length, visits.length)}.
    ${visits.length < 100 ? 'Small sample: a single visit can move the rate substantially.' : 'Check sample sizes before acting.'} These are not causal effects or lost sales.</p>
    ${details('Reporting overlap', `<p>Read-only export matches across the date window, scoped to selected visits for matches. Unmatched and ambiguous keys are shown for the whole window.</p>` +
      row('Analytics sends attempted', overlap.records.filter(e => e.outcome === 'sent'), 'Merchant-reported send attempts, not delivery.', { unavailable: !overlap.records.length }) +
      row('Reported events', reported, 'Explicit reports from an analytics dataset.', { unavailable: !reported.length }) +
      ['matched', 'unmatched', 'ambiguous'].map(key => row(key, overlap[key], 'One matched key requires one attempted send linked to one eligible visit and one export row. Duplicate candidates are ambiguous.', { unavailable: !overlap.records.length })).join('') +
      (linked ? '<h3>SDK goal among matched visits</h3>' + ratios(overlap.scenarios) : ''))}
  </section>`;
}
function coverage(r, origin) {
  const { config, health } = data;
  if (config.imported) {
    const { skipped, format, truncated, follow, missingAgent, omissions } = config.imported;
    return `<section><h2>${follow ? 'Following an access log' : 'About this snapshot'}</h2>
      <p>${esc(format)} &middot; ${number(skipped)} skipped lines. ${truncated ? 'The file exceeded the import limit. This report is partial.' : ''}</p>
      ${omissions?.invalid ? `<p>Invalid lines: ${number(omissions.invalid)}. Check the timestamp, method, path and numeric status. Use combined or common format, or one Cloudflare HTTP JSON object per line.</p>` : ''}
      ${omissions?.excluded ? `<p>Excluded requests: ${number(omissions.excluded)}. Observe skips its own routes, common health checks, favicons and unsupported methods.</p>` : ''}
      ${omissions?.oversized ? `<p>Lines over 64 KiB: ${number(omissions.oversized)}. Export only the required fields and the user agent.</p>` : ''}
      ${missingAgent ? `<p>${number(missingAgent)} requests lack a client name. Include the user agent in a combined log or the ClientRequestUserAgent field in Cloudflare. Some clients omit it.</p>` : ''}
      <p>This report uses only your local file. No session links, addresses or provider network checks.
      Names in the file are claims. ${follow ? 'Each refresh replaces this report with up to 10,000 recent entries from the last 32 MiB. Older files are not included after rotation.' : 'Open a newer export to update the report.'}</p>
      <p>Unmapped means the path was hidden. Logs retain resource types and inferred destination groups, not individual addresses.</p>
      <p>${missedTraffic}</p>
      ${list(r.traffic, e => e.cache ? 'Cache: ' + e.cache : 'Cache status unavailable', 'Status from the log, not an independent origin observation.')}
      ${config.imported.trustedEdge ? `<h3>Trusted edge codes</h3>
        <p>${number(r.traffic.filter(e => Array.isArray(e.edgeEvidence)).length)} of ${number(r.traffic.length)} requests have coarse edge codes. They come from your edge configuration and never change the evidence group or provider.</p>
        ${groups(r.traffic.flatMap(e => Array.isArray(e.edgeEvidence) ? e.edgeEvidence.map(code => [code, e]) : []), ([code]) => code)
          .map(([code, pairs]) => row(words(code), pairs.map(([, e]) => e), 'Requests with this edge code. One request can carry several codes.')).join('')}` : ''}</section>`;
  }
  const first = firstTraffic();
  const seen = data.events.filter(e => e.source === 'browser');
  const tests = data.events.filter(e => e.kind === 'test');
  const checks = Object.entries(health.assistantChecks ?? {});
  const { capture } = health;
  const configured = flag => flag ? 'configured' : 'not configured';
  return `<section><h2>Coverage & installation</h2>
    ${origin.state !== 'unavailable' ? `<p>${number(origin.total)} retained requests${first ? ` since ${time(first.received ?? first.at)}` : ''}. Cached responses and upstream decisions may never reach this server.
      Retention: ${config.retentionDays} days or ${number(config.maxEvents)} events, whichever comes first.</p>
      ${row('Test requests (excluded)', tests, 'Staff setup diagnostics only. Never included in genuine traffic.')}
      ${row('Filtered events', r.events, 'All matching stored observations, including unlinked and browser-only evidence.')}` : ''}
    <h3>Since this process started</h3>
    ${capture ? `<p>${number(capture.requests)} requests${capture.lastRequestAt != null ? ` &middot; Last request ${time(capture.lastRequestAt)}` : ''}.
      These counts reset on restart and do not follow report filters or retention.</p>
      <p>Host mismatches: ${number(capture.hostMismatch)} &middot; Excluded: ${number(capture.excluded)} &middot; Callback errors: ${number(capture.callbackErrors)}</p>` : ''}
    <p>${number(health.dropped)} dropped events &middot; ${number(health.rejected)} rejected inputs &middot; ${number(health.evicted)} evicted for space &middot; ${number(health.duplicates)} duplicates ignored.
      Browser delivery failures may be invisible here.</p>
    <h3>Access & visit links</h3>
    ${config.authorized != null ? `<p>Staff access: ${configured(config.authorized)} &middot; Consent: ${configured(config.linking)} &middot; Session: ${configured(config.session)}</p>` : ''}
    <p>Browser: ${!config.browser ? 'off' : seen.length ? 'events received; partial by consent and delivery' : 'no events yet; check consent, session and script loading'}.
      Request detection works without browser tracking or visit links.</p>
    <h3>Assistant network checks</h3>
    <p>${checks.length ? 'Only a matching service name and dedicated network count as network verified. Degraded lists still have valid data. Expired lists cannot verify requests.' : 'Off. Request headers alone cannot verify an assistant. Set assistantChecks on a direct origin, or supply a trusted client address behind a proxy.'}</p>
    ${checks.map(([name, { state, checkedAt, shared }]) => `<div class="source"><strong>${esc(name)}</strong><span>${esc(state)}${shared ? ' (shared)' : ''}${checkedAt ? ' / ' + esc(time(checkedAt)) : ''}</span></div>`).join('')}
    <h3>Optional server checks</h3>
    <p>${missedTraffic}</p>
    <p>Web Bot Auth: ${config.webBotAuth ? 'configured' : 'off'} &middot; Header checks: ${config.headerChecks ? 'on' : 'off'} &middot; Favicons: ${config.favicon ? 'recorded' : 'excluded'}</p>
    ${config.webBotAuth || r.traffic.some(e => e.signerVerified) ? row('Verified signatures', r.traffic.filter(e => e.signerVerified === true),
      'A signature from a configured key directory. Only a directory with an explicit role makes the request verified. A signer alone is not an agent, purpose or permission.',
      { hint: `${number(r.traffic.filter(e => e.evidence === 'signature').length)} with an assigned role` }) : ''}
    ${config.headerChecks || r.traffic.some(e => e.anomalies) ? row('Header inconsistencies', r.traffic.filter(e => e.reason === 'header_anomaly'),
      'Suspected automation only, never an identity. Privacy tools, extensions and proxies that rewrite headers can trigger it.') : ''}
    ${faviconRatio(r)}
    <h3>Other sources</h3>
    ${Object.entries(config.sources ?? {}).map(([source, status]) => `<div class="source"><strong>${esc(source)}</strong><span>${esc(status)}</span></div>`).join('')}
  </section>`;
}

function coverageWarnings(origin) {
  const { config, health, events } = data;
  const { imported } = config;
  if (imported) {
    if (!imported.skipped && !imported.truncated && !imported.missingAgent) return [];
    return ['Some log entries are incomplete or missing.'];
  }
  const { capture, dropped, rejected, evicted } = health;
  const issues = [];
  if (origin.state === 'unavailable') {
    if (health.sqliteUnavailable) issues.push('Storage is unavailable. This server needs built-in SQLite. Use a current patch of Node 22 (22.13 or later) or 24 with node:sqlite enabled, then restart.');
    else if (health.bindingMismatch) issues.push('Storage is unavailable. This database belongs to a different site or origin. Check the configured site and origin, or choose a separate private database, then restart.');
    else issues.push('Storage is unavailable. Check the private database path, site binding, free space and write access, then restart. Counts are unavailable.');
  }
  if (origin.state === 'missing') issues.push('Requests reached this process but none are retained. Check retention and storage, then visit a public page and refresh.');
  if (view === 'coverage' && origin.state === 'stale') issues.push('No requests in the last 24 hours. If you expected traffic, visit a page that reaches this server and refresh.');
  if (view === 'coverage' && origin.state === 'retained') issues.push('Only earlier requests are retained. Visit a public page and refresh to check capture since restart.');
  if (origin.missing.includes('authorize')) issues.push('Configure authorize to check staff access.');
  const browser = origin.missing.filter(key => key !== 'authorize');
  if (browser.length) issues.push(`Browser collection needs ${browser.join(' and ')}. Configure the missing callbacks or turn off browser collection.`);
  if (capture?.hostMismatch) issues.push(`Host mismatches since restart: ${number(capture.hostMismatch)}. Check that the public Host matches the configured origin.`);
  if (capture?.callbackErrors) issues.push(`Callback errors since restart: ${number(capture.callbackErrors)}. Check your Observe callbacks for failures.`);
  if (view === 'coverage' && capture?.excluded && !capture.requests) issues.push(`${number(capture.excluded)} excluded since restart. Check the include rule and try an eligible page.`);
  const full = events.length >= config.maxEvents;
  if (full || dropped || rejected || evicted) {
    issues.unshift(`Partial coverage. ${full ? 'Event limit reached. ' : ''}${number(dropped)} dropped, ${number(rejected)} rejected and ${number(evicted)} evicted since restart. Empty periods may have missing records.`);
    if (full || evicted) issues.push('Review the event limit and retention window.');
    if (dropped || rejected) issues.push('Check storage and submitted event formats.');
  }
  const { warning } = verification();
  if (warning) issues.push(warning);
  return issues;
}

function showHealth(origin, warning) {
  const { imported } = data.config;
  const labels = { unavailable: 'Collection failing', empty: 'No traffic yet', missing: 'No requests retained',
    stale: 'No recent requests', retained: 'Showing traffic from before restart', working: 'Recording traffic' };
  $('#health').textContent = imported ? (imported.follow ? 'Following log' : 'Local snapshot') : labels[origin.state];
  $('#health').classList.toggle('alert', Boolean(warning) || ['retained', 'stale', 'missing'].includes(origin?.state));
  $('#latest').textContent = imported && !data.events.length ? 'No valid requests yet' :
    imported?.follow ? `Last log entry ${time(data.events.at(-1).at)}` :
    imported ? `${day(data.events[0].at)} to ${day(data.events.at(-1).at)} UTC` :
    origin.lastRequestAt != null ? `Last request ${shortDate.format(origin.lastRequestAt)}, ${time(origin.lastRequestAt).slice(11, 16)} UTC` : '';
  $('#setup').hidden = Boolean(imported) || view !== 'coverage';
}

function render(keepOpen = true) {
  if (!data) return;
  links = [];
  page = 0;
  filtered = [];
  $('#export').disabled = true;
  $('#export').hidden = view !== 'traffic';
  for (const button of document.querySelectorAll('nav button')) {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  $('h1').textContent = { traffic: 'Traffic overview', journeys: 'Customer journeys', coverage: 'Coverage & setup' }[view];
  const options = Object.fromEntries(new FormData(filters));
  const selected = Object.keys(options).filter(k => k !== 'from' && k !== 'until' && options[k]);
  $('#toggle span').textContent = selected.length ? `Filters (${selected.length})` : 'Filters';
  $('#active').innerHTML = selected.map(k =>
    `<button data-filter="${k}" data-value="" aria-label="Remove ${esc(k)} filter">${esc(label(k, options[k]))} &times;</button>`).join('') +
    (period.value === 'custom' ? `<span>${esc(options.from)} to ${esc(options.until)}</span>` : '');
  options.from = Date.parse(options.from);
  options.until = Date.parse(options.until) + dayMs;
  const { imported } = data.config;
  const origin = imported ? null : originCoverage(data);
  const issues = coverageWarnings(origin);
  showHealth(origin, issues.length);
  const report = $('#report');
  const fullWarning = view === 'coverage' || origin?.state === 'unavailable';
  const warning = !issues.length ? '' : fullWarning ? `<div class="note warning">${esc(issues.join(' '))}</div>` :
    `<div class="note warning">${esc(issues[0])} <button data-view="coverage">Check coverage</button></div>`;
  if (!(options.until > options.from)) {
    report.innerHTML = warning + '<p class="note warning">Choose a valid date range, with the start no later than the end.</p>';
    return;
  }
  const r = buildReport(data, options);
  if (view === 'coverage' || origin?.state === 'unavailable') {
    report.innerHTML = (imported ? '' : warning) + coverage(r, origin);
    return;
  }
  if (view === 'traffic') {
    const opened = keepOpen ? [...report.querySelectorAll('.drill[open]')].map(el => el.id) : [];
    filtered = r.traffic;
    $('#export').disabled = !filtered.length;
    report.innerHTML = warning + traffic(r, options, origin);
    for (const id of opened) {
      const panel = document.getElementById(id);
      if (panel) panel.open = true;
    }
    return;
  }
  if (!r.visits.length && !r.attempts.length && !r.events.some(e => e.action || e.source !== 'server')) {
    report.innerHTML = warning + `<section class="welcome"><h2>No linked visits to show</h2>
      <p>${data.config.linking ? 'No visits match the selected dates and filters.' :
        'This site records individual requests. Without visit links, Observe cannot tell which requests belong to the same shopper.'}</p>
      <button data-view="traffic">View traffic</button>
      <button data-view="coverage">Check coverage</button></section>`;
    return;
  }
  const platformRows = r.platforms.map(p => row(p.name, p.rows, 'Distinct attempts by verified provider on the attempt itself. Unresolved means no reported UI or business success.',
    { hint: `${p.unresolved.length} unresolved / ${p.problems.length} with friction / ${p.completed.length} completed` })).join('');
  const empty = !r.events.length ? `<p class="note">${data.events.some(e => e.kind !== 'test') ? 'No events match these filters. Try resetting them.' :
    'No traffic yet. Open a shop page and refresh. If it is still empty, check the observer mount and the origin, or run the setup test.'}</p>` : '';
  const gaps = !data.config.browser ? 'Browser tracking is off. ' : !data.events.some(e => e.source === 'browser') ? 'No browser events yet. ' : '';
  report.innerHTML = `${warning}${empty}<p class="fine">${gaps}${r.unlinked.length ? 'Unlinked requests do not establish visits. ' : ''}Filters match events; visits and attempts retain their in-range context. Open a count for evidence.</p>
    ${overview(r)}${outcomes(r)}
    <section class="recommend"><span class="tag">Next decision</span><p>${esc(r.decision)}</p></section>
    <section><h2>Demand by platform</h2><p>Ranked by distinct attempts, then unresolved results. Only verified providers are named.</p>${platformRows || '<p>No named action attempts yet.</p>'}</section>
    ${marketing(r)}`;
}

function showMore() {
  const slice = pages.slice(shown, shown + 50);
  $('#evidence').insertAdjacentHTML('beforeend', slice.map(e => {
    const group = e.session ?? e.attempt;
    const prev = timers.get(group);
    if (group) timers.set(group, e.at);
    const delta = prev === undefined ? '' : ` (+${e.at - prev} ms)`;
    const description = [[e.method, e.route].filter(Boolean).join(' '), e.status, e.ms != null ? `${e.ms} ms` : '', e.action,
      e.kind, e.outcome, e.code, e.quantity != null ? `quantity ${e.quantity}` : ''].filter(Boolean).join(' / ');
    const actor = e.resource === 'favicon' ? 'Aggregate only, identity not checked' :
      `${actorNames[e.actor] ?? 'Test'} / ${e.confidence ?? 'excluded'} / ${e.provider ?? 'provider unknown'}`;
    const service = request(e) ? [evidence[trafficEvidence(e)][0], purposes[trafficPurpose(e)], trafficService(e), e.resource, e.cache].filter(Boolean).join(' / ') : '';
    const destination = request(e) ? `<p>Inferred destination: ${destinations[trafficDestination(e)]} (not an action)</p>` : '';
    const proof = [e.channel, e.webdriver && 'Browser reports WebDriver control', e.evidence, e.feed, reasons[e.reason], e.claim && e.claim + ' claim', e.conflict && 'conflicting evidence',
      ...(Array.isArray(e.anomalies) ? e.anomalies.map(code => anomalies[code]) : []),
      e.signerVerified === true && 'Signature verified' + (e.signer ? ' for ' + e.signer : '') + (e.evidence === 'signature' ? '' : ', signature assigns no role'),
      Array.isArray(e.edgeEvidence) && 'Edge codes: ' + e.edgeEvidence.map(words).join(', '),
      e.rule && 'rule ' + e.rule, e.reference].filter(Boolean).join(' / ');
    const technical = `${destination}${service ? `<p>${esc(service)}</p>` : ''}<p>${esc(actor)}</p><small>${esc(proof)}</small>
      <small>Received ${time(e.received)} &middot; ${e.session ? 'Link ' + esc(e.session.slice(0, 8)) : 'Unlinked'}
      ${e.attempt ? ' / Attempt ' + esc(e.attempt.slice(0, 8)) : ''}</small>`;
    const stamp = `<small>${esc(time(e.at))}${delta} &middot; ${esc(e.source)}</small>`;
    if (!request(e)) return `<article>${stamp}<strong>${esc(description)}</strong>${technical}</article>`;
    const name = e.kind === 'resource' ? fileName(e) : pageName(e);
    const tool = trafficService(e);
    const clue = tool === 'Unknown' ? reasons[e.reason] : tool;
    return `<article>${stamp}
      <strong>${esc(name)} &middot; ${e.interrupted ? 'Interrupted' : e.status ? 'HTTP ' + esc(e.status) : 'No status'}</strong>
      <p>${evidence[trafficEvidence(e)][0]}${clue ? ' &middot; ' + esc(clue) : ''}</p>
      ${details('Technical details', `<code>${esc(description)}</code>${technical}`)}
    </article>`;
  }).join(''));
  shown += slice.length;
  $('#more').hidden = shown >= pages.length;
}
$('#more').onclick = showMore;
detail.onclose = () => {
  timers = pages = undefined;
  $('#evidence').replaceChildren();
};
document.addEventListener('click', event => {
  const control = event.target.closest('button');
  if (!control || !data) return;
  const action = control.dataset;
  if ('scope' in action) {
    fields.machine.value = action.scope;
    render();
    ($('#active button') ?? $('#toggle')).focus();
    return;
  }
  if (action.view) {
    view = action.view;
    render();
    if (!control.isConnected) $('nav button[aria-current]').focus();
    return;
  }
  if (action.filter) {
    fields[action.filter].value = action.value;
    if ('machines' in action && !fields.machine.value) fields.machine.value = 'signals';
    render();
    ($('#active button') ?? $('#toggle')).focus();
    return;
  }
  if ('clear' in action) {
    resetFilters('all');
    period.focus();
    return;
  }
  if (action.page) {
    page += Number(action.page);
    // Log entries are the last evidence links registered on the traffic screen.
    links.length -= document.querySelectorAll('#log .entry').length;
    $('#log').outerHTML = logTable(filtered);
    $('#log .entry').focus();
    return;
  }
  const button = event.target.closest('[data-show]');
  if (!button) return;
  const item = links[button.dataset.show];
  $('#detail-title').textContent = item.title;
  $('#explanation').textContent = item.definition;
  const selected = sequences(item.rows);
  const attempts = new Set(selected.map(e => e.attempt).filter(Boolean));
  const ids = new Set(selected.map(e => e.id));
  pages = data.events.filter(e => ids.has(e.id) || attempts.has(e.attempt));
  timers = new Map();
  shown = 0;
  const extra = pages.length - ids.size;
  $('#evidence').textContent = !pages.length ? 'No supporting events available.' :
    quantity(ids.size, selected.every(request) ? 'request' : 'event') + (extra ? ' and ' + quantity(extra, 'related event') : '');
  showMore();
  detail.showModal();
  detail.scrollTop = 0;
});
function present(snapshot, check) {
  if (detail.open) detail.close();
  const continuing = following;
  following = Boolean(snapshot.config.imported?.follow);
  data = snapshot;
  const imported = Boolean(data.config.imported);
  $('#site').textContent = data.site;
  $('[data-view="journeys"]').hidden = imported;
  $('#refresh').hidden = $('#auto').hidden = imported && !following;
  auto.checked = autoChoice ?? following;
  period.disabled = $('#toggle').disabled = false;
  if (!imported) showTest(check);
  period.options[0].textContent = imported ? 'Latest day' : 'Today';
  period.options[3].textContent = imported ? 'All loaded' : 'All retained';
  if (imported && !continuing) {
    view = 'traffic';
    period.value = 'all';
    for (const field of filters.querySelectorAll('select')) field.value = '';
  }
  $('.tools').hidden = false;
  populate();
  render(!imported || continuing);
  $('#report').setAttribute('aria-busy', 'false');
}
async function sendTest() {
  try {
    const response = await fetch('/_observe/test', { method: 'POST', signal: AbortSignal.timeout(25000) });
    if (response.ok) return await response.json();
  } catch { /* The report may still be readable even if the test failed. */ }
  return { failed: true };
}

function canRefresh() {
  return auto.checked && !document.hidden && !detail.open && !page && !$('#report').contains(document.activeElement);
}

async function load(runTest = false, background = false) {
  // A manual refresh supersedes a slow poll. Never replace evidence being inspected.
  const pending = activeLoad = {};
  const stale = () => activeLoad !== pending || (background && !canRefresh());
  if (!background) $('#refresh').disabled = test.disabled = true;
  $('#report').setAttribute('aria-busy', 'true');
  if (!background) setStatus(runTest ? 'Sending an excluded test request...' : 'Loading observations...');
  const check = runTest ? await sendTest() : undefined;
  let response;
  try {
    response = await fetch('/_observe/data', { cache: 'no-store', signal: AbortSignal.timeout(25000) });
    if (!response.ok) throw new Error();
    const snapshot = await response.json();
    if (stale()) return;
    present(snapshot, check);
    setStatus('');
  } catch {
    if (stale()) return;
    // Rotation can interrupt even the first fetch, before we know the dashboard mode.
    if (following === undefined && response?.status === 503) auto.checked = autoChoice ?? true;
    if (detail.open) detail.close();
    data = undefined;
    links = [];
    filtered = [];
    page = 0;
    $('#active').replaceChildren();
    $('#report').replaceChildren();
    toggleFilters(false);
    $('#setup').hidden = $('#export').hidden = true;
    $('#export').disabled = period.disabled = $('#toggle').disabled = true;
    $('#auto').hidden = !following && !auto.checked && autoChoice === undefined;
    $('.tools').hidden = false;
    $('#refresh').hidden = false;
    $('#health').classList.add('alert');
    $('#health').textContent = 'Report unavailable';
    $('#latest').textContent = '';
    const diagnostic = check?.reached ? `Test reached observer. Stored: ${check.stored ? 'yes' : 'no'}. Visible in report: unavailable. ` : '';
    setStatus([401, 403].includes(response?.status) ? `${diagnostic}Staff access required. Sign in again and check dashboard access, then refresh.` :
      following ? 'Cannot read the current log. Check the terminal and restore the file at the same path after rotation. Your filters will carry over to the next refresh.' :
      following === undefined && response?.status === 503 ? 'Report temporarily unavailable. Check the server or log file, then refresh.' :
      `${diagnostic}Could not load the report. Check staff access and server availability, then refresh.`, true);
  } finally {
    if (activeLoad === pending) {
      activeLoad = undefined;
      $('#refresh').disabled = test.disabled = false;
      $('#report').setAttribute('aria-busy', 'false');
    }
  }
}
auto.onchange = () => { autoChoice = auto.checked; };
$('#refresh').onclick = () => load();
test.onclick = () => load(true);
function toggleFilters(open) {
  filters.hidden = !open;
  $('#toggle').setAttribute('aria-expanded', String(open));
}
$('#toggle').onclick = () => toggleFilters(filters.hidden);
period.onchange = () => {
  if (!data) return;
  if (period.value === 'custom') {
    toggleFilters(true);
    fields.from.focus();
  }
  dateRange();
  render();
};
filters.onchange = e => {
  if (e.target.type === 'date') period.value = 'custom';
  render();
};
function resetFilters(range) {
  for (const field of filters.querySelectorAll('select')) field.value = '';
  period.value = range;
  dateRange();
  render();
}
filters.onreset = event => {
  event.preventDefault();
  if (data) resetFilters(data.config.imported ? 'all' : '7');
};
filters.onsubmit = e => e.preventDefault();
$('#export').onclick = () => {
  if (!filtered.length) return;
  const cell = value => {
    const text = String(value ?? '');
    return `"${/^\s*[=+@-]/.test(text) ? "'" : ''}${text.replaceAll('"', '""')}"`;
  };
  const status = coverageStatus(Date.parse(fields.from.value), Date.parse(fields.until.value) + dayMs);
  const { dropped, evicted, rejected, duplicates, capture } = data.config.imported ? {} : data.health;
  const lines = filtered.map(e => [time(e.at), e.source, e.method, e.route, resource(e), trafficDestination(e), e.status,
    trafficEvidence(e), trafficPurpose(e), trafficService(e), e.reason, e.provider, e.cache, status,
    dropped, evicted, rejected, duplicates, capture?.hostMismatch, capture?.callbackErrors, data.config.imported?.skipped].map(cell).join(','));
  lines.unshift('Time UTC,Source,Method,Route template,Resource,Inferred destination,Status,Evidence,Role hint,Service hint,Reason,Verified provider,Cache,Coverage,Dropped since restart,Evicted since restart,Rejected since restart,Duplicates since restart,Host mismatches since restart,Callback errors since restart,Skipped log lines');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  const sample = data.config.imported?.sample ? '-sample' : '';
  a.download = `observe${sample}-${fields.from.value}-${fields.until.value}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
if (!document.body.hasAttribute('data-offline')) {
  load();
  setInterval(() => {
    if (!activeLoad && canRefresh()) load(false, true);
  }, 30000);
}
export { present };

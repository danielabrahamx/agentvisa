// Shared by the private dashboard and the deterministic reporting checks.
export function groups(items, key) {
  const buckets = new Map();
  for (const item of items) {
    const value = key(item);
    const bucket = buckets.get(value);
    if (bucket) bucket.push(item);
    else buckets.set(value, [item]);
  }
  return [...buckets].sort((a, b) => b[1].length - a[1].length);
}
const isTraffic = e => e.kind === 'request' || e.kind === 'resource';
const contradicted = e => e.conflict || e.reason === 'network_mismatch' || e.reason === 'conflicting_claims';
const machineActors = new Set(['agent', 'fetch', 'crawler', 'automation']);
const isSignal = evidence => evidence === 'verified' || evidence === 'declared' || evidence === 'suspected';
const purposes = new Set(['training', 'search', 'retrieval', 'interactive', 'preview', 'monitoring', 'collection', 'other']);
const destinations = new Set(['home', 'product', 'collection', 'article', 'search', 'cart', 'checkout', 'api', 'resource', 'other']);
const services = {
  openai_training: 'GPTBot', openai_search: 'OAI-SearchBot', openai_user: 'ChatGPT-User', openai_agent: 'ChatGPT agent',
  anthropic_training: 'ClaudeBot', anthropic_search: 'Claude-SearchBot', anthropic_user: 'Claude-User',
  anthropic_agent: 'Claude-Agent', perplexity_search: 'PerplexityBot', perplexity_user: 'Perplexity-User',
  google_search: 'Googlebot', bing_search: 'Bingbot', duckduckgo_search: 'DuckDuckBot',
  baidu_search: 'Baiduspider', yandex_search: 'YandexBot', common_crawl: 'CCBot',
  apple_crawler: 'Applebot', amazon_crawler: 'Amazonbot', meta_crawler: 'Meta-ExternalAgent',
  bytedance_crawler: 'Bytespider', ahrefs_crawler: 'AhrefsBot', semrush_crawler: 'SemrushBot',
  slack_preview: 'Slackbot', facebook_preview: 'Facebook preview', twitter_preview: 'Twitterbot',
  discord_preview: 'Discordbot', linkedin_preview: 'LinkedInBot', telegram_preview: 'TelegramBot',
  skype_preview: 'Skype preview', uptimerobot_monitor: 'UptimeRobot', pingdom_monitor: 'Pingdom',
  statuscake_monitor: 'StatusCake', datadog_monitor: 'Datadog Synthetics', kubernetes_probe: 'Kubernetes probe',
  aws_elb_health: 'AWS ELB health check', browser_headless_chrome: 'HeadlessChrome',
  browser_playwright: 'Playwright', browser_puppeteer: 'Puppeteer', cli_curl: 'curl', cli_wget: 'Wget',
  python_requests: 'Python Requests', python_httpx: 'HTTPX', python_urllib: 'Python urllib',
  python_scrapy: 'Scrapy', node_fetch_native: 'Node.js fetch',
  generic_bot: 'Unlisted bot marker', generic_crawler: 'Unlisted crawler marker',
  python_aiohttp: 'aiohttp', go_http_client: 'Go HTTP client', node_fetch: 'node-fetch', js_undici: 'Undici',
  js_axios: 'Axios', java_okhttp: 'OkHttp', perl_libwww: 'libwww-perl', http_postman: 'Postman'
};
const historicalFeeds = new Set(['ChatGPT-User', 'Claude-User', 'Claude-Agent', 'Perplexity-User']);

export function trafficEvidence(e) {
  if (e.actor === 'human' && e.confidence === 'verified') return 'human';
  if (!machineActors.has(e.actor)) return 'unknown';
  if (e.confidence === 'verified') return 'verified';
  if (contradicted(e)) return 'unknown';
  return e.confidence === 'declared' || e.confidence === 'suspected' ? e.confidence : 'unknown';
}

export function trafficPurpose(e) {
  if (contradicted(e)) {
    if (e.evidence !== 'merchant' || !verified(e)) return 'unknown';
    const role = e.actor === 'agent' ? 'interactive' : 'retrieval';
    return e.purpose === role ? role : 'unknown';
  }
  return purposes.has(e.purpose) ? e.purpose : 'unknown';
}

export function trafficService(e) {
  if (contradicted(e)) return 'Unknown';
  // Older records can name a checked feed, but a provider alone cannot distinguish its services.
  if (!e.service && historicalFeeds.has(e.feed)) return e.feed;
  return Object.hasOwn(services, e.service) ? services[e.service] : 'Unknown';
}

// Do not guess from a merchant template or expose a path from an unfamiliar record.
export const trafficDestination = e => destinations.has(e.destination) ? e.destination : 'unknown';
const assistant = e => e.actor === 'agent' || e.actor === 'fetch';
export const verified = e => assistant(e) && trafficEvidence(e) === 'verified';
export const suspected = e => assistant(e) && trafficEvidence(e) === 'declared';
export const step = e => [e.action ?? e.route ?? e.source, e.outcome ?? e.kind].join(' / ');
const problemOutcomes = new Set(['denied', 'blocked', 'failed', 'issued', 'unresolved', 'error', 'timeout', 'refused', 'validation',
  'route_required', 'eligibility_required']);
const problem = e => e.interrupted || e.status >= 500 || e.kind === 'validation' || e.kind === 'ui_failure' ||
  problemOutcomes.has(e.outcome);
const round = n => Math.round(n * 100) / 100;
const completed = e => e.kind === 'business' && e.outcome === 'completed' && e.receipt;
const eligible = e => (e.kind === 'request' || e.kind === 'mcp' || e.kind === 'webmcp') && e.actor !== 'crawler';

// Setup health describes the whole origin, not the selected dates, browser events
// or staff tests. Process counters can outlive expired rows, and vice versa.
export function originCoverage({ events, health, config, now }) {
  const requests = events.filter(isTraffic);
  const lastRequestAt = requests.length ? Math.max(...requests.map(e => e.received ?? e.at)) : undefined;
  const state = health.storage !== 'ready' ? 'unavailable' :
    !requests.length ? (health.capture?.requests ? 'missing' : 'empty') :
    now - lastRequestAt >= 86400000 ? 'stale' :
    health.capture?.requests === 0 ? 'retained' : 'working';
  const missing = [];
  if (config.authorized === false) missing.push('authorize');
  if (config.browser && config.linking === false) missing.push('consent');
  if (config.browser && config.session === false) missing.push('session');
  return { state, total: requests.length, lastRequestAt, missing };
}

const unlinkedSources = new Set(['analytics', 'edge', 'captcha']);

function journeys(events, idle, now) {
  const visits = [];
  const current = new Map();
  for (const e of events) {
    if (!e.session || e.kind === 'resource' || e.actor === 'crawler' || unlinkedSources.has(e.source)) continue;
    let visit = current.get(e.session);
    if (!visit || e.at - visit.last >= idle) {
      visit = { events: [], start: e.at };
      current.set(e.session, visit);
      visits.push(visit);
    }
    visit.events.push(e);
    visit.last = e.at;
  }
  const measured = [];
  for (const v of visits) {
    let counted = false, known = false, possible = false, machine = false, human = false, browse = true;
    for (const e of v.events) {
      const evidence = trafficEvidence(e);
      counted ||= eligible(e);
      if (assistant(e)) {
        known ||= evidence === 'verified';
        possible ||= evidence === 'declared';
      }
      machine ||= isSignal(evidence);
      human ||= evidence === 'human';
      if (e.attempt) browse = false;
    }
    // A browser batch alone cannot establish a new measured visit or an identity.
    if (!counted) continue;
    measured.push(Object.assign(v, { known, possible, mixed: machine && human, unknown: !machine && !human,
      browse, open: now - v.last < idle, lastStep: step(v.events.at(-1)) }));
  }
  return measured;
}

function activityPatterns(visits, matches, basket) {
  const repeated = [], breadth = [], updates = [];
  for (const visit of visits) {
    const reads = [];
    const counts = new Map();
    for (const e of visit.events) {
      if (!matches(e)) continue;
      if (basket && e.action === basket && e.outcome === 'updated' &&
        (e.kind === 'request' || e.kind === 'business')) updates.push(e);
      if (e.kind !== 'request' || e.method !== 'GET' && e.method !== 'HEAD' || !e.route || e.route === 'unmapped') continue;
      reads.push(e);
      counts.set(e.route, (counts.get(e.route) ?? 0) + 1);
    }
    for (const e of reads) {
      if (counts.get(e.route) >= 3) repeated.push(e);
      if (counts.size >= 3) breadth.push(e);
    }
  }
  return [
    { label: 'Repeated route requests', events: repeated,
      description: 'At least 3 GET or HEAD requests to the same route template in one visit. The items can differ.' },
    { label: 'Requests across routes', events: breadth,
      description: 'GET or HEAD requests to at least 3 distinct route templates in one visit.' },
    { label: 'Basket updates', events: updates,
      description: 'The server reported an update to the configured basket action in a linked visit.' }
  ].filter(pattern => pattern.events.length);
}

function attemptsFor(events, idle, now, goal) {
  return groups(events.filter(e => e.attempt && e.kind !== 'resource'), e => e.attempt).map(([, rows]) => {
    const last = rows.at(-1);
    const friction = [];
    let success, updated, signed, ui = false, refused = false, denial = false, technical = false, possible = false;
    for (const e of rows) {
      if (problem(e)) friction.push(e);
      success ??= completed(e) ? e : undefined;
      updated ??= e.outcome === 'updated' ? e : undefined;
      signed ??= verified(e) ? e : undefined;
      possible ||= suspected(e);
      ui ||= e.kind === 'ui_success';
      refused ||= e.outcome === 'refused';
      denial ||= e.outcome === 'blocked' || e.outcome === 'denied';
      technical ||= e.status >= 500 || Boolean(e.interrupted) || e.outcome === 'error' || e.outcome === 'timeout';
    }
    const uiOnly = last.action !== goal && ui;
    const state = success ? 'completed' : updated ? 'updated' : refused ? 'refused' : denial ? 'denied' :
      technical ? 'technical failure' : uiOnly ? 'UI success only' : now - last.at < idle ? 'pending' : 'unfinished';
    const end = success ?? updated;
    return { events: rows, state, friction, recovered: Boolean(end && friction.some(e => e.at <= end.at)),
      platform: signed?.provider ?? 'Unknown', known: signed !== undefined, possible,
      action: last.action, duration: last.at - rows[0].at };
  });
}

function comparisons(visits, config) {
  const { goal, basket, checkout } = config;
  // What each visit reached, found in one pass and shared by every cohort.
  const reached = new Map(visits.map(v => {
    let converted = false, added = false, started = false;
    for (const e of v.events) {
      converted ||= Boolean(completed(e)) && e.action === goal;
      added ||= e.action === basket && (e.outcome === 'updated' || e.kind === 'ui_success');
      started ||= e.action === checkout && Boolean(e.attempt);
    }
    return [v, { converted, added, started }];
  }));
  let baseline;
  return [visits, visits.filter(v => !v.known), visits.filter(v => !v.known && !v.possible)].map((cohort, i) => {
    const count = key => cohort.filter(v => reached.get(v)[key]).length;
    const converted = goal ? count('converted') : null;
    const total = cohort.length;
    const ratio = total && converted !== null ? 100 * converted / total : null;
    if (!i) baseline = ratio;
    return { visits: cohort, total, converted, rate: ratio === null ? null : round(ratio),
      delta: ratio === null || baseline === null ? null : round(ratio - baseline),
      engaged: cohort.filter(v => !v.browse).length,
      basket: basket ? count('added') : null,
      checkout: checkout ? count('started') : null,
      campaigns: groups(cohort.filter(v => v.campaign), v => v.campaign) };
  });
}

function marketing(events, allVisits, selectedVisits, config) {
  const overlap = { matched: [], ambiguous: [], unmatched: [] };
  const matched = new Set();
  const records = events.filter(e => e.source === 'analytics');
  const bySession = records.length ? Map.groupBy(allVisits, v => v.events[0].session) : new Map();
  for (const [, rows] of groups(records, e => e.join)) {
    const sent = rows.filter(e => e.outcome === 'sent');
    const reports = rows.filter(e => e.outcome === 'reported');
    const candidates = (bySession.get(sent[0]?.session) ?? []).filter(v =>
      sent[0].at >= v.start && sent[0].at < v.last + config.idleMinutes * 60000);
    if (sent.length > 1 || reports.length > 1 || candidates.length > 1) overlap.ambiguous.push(rows);
    else if (!reports.length || !sent.length || candidates.length !== 1) overlap.unmatched.push(rows);
    else {
      const visit = candidates[0];
      if (!selectedVisits.has(visit)) continue;
      visit.campaign ??= reports[0].campaign;
      matched.add(visit);
      overlap.matched.push(rows);
    }
  }
  return { ...overlap, records, scenarios: comparisons([...matched], config) };
}

export function buildReport(data, filters = {}) {
  const { now, config } = data;
  const idle = config.idleMinutes * 60000;
  const from = filters.from ?? 0, until = filters.until ?? Infinity;
  const all = data.events.filter(e => e.kind !== 'test' && e.at >= from && e.at < until);
  const fields = ['source', 'actor', 'confidence', 'action', 'route'].filter(key => filters[key]);
  const { machine, purpose, service, destination, resource } = filters;
  const trafficOnly = machine || purpose || service || destination || resource || filters.route;
  // Without event filters every in-range event is selected, so the selection needs no lookup.
  const narrowed = fields.length > 0 || Boolean(trafficOnly);
  const events = !narrowed ? all : all.filter(e => {
    if (!fields.every(key => filters[key] === e[key])) return false;
    if (!trafficOnly) return true;
    if (!isTraffic(e)) return false;
    if (machine) {
      const evidence = trafficEvidence(e);
      if (machine === 'signals' ? !isSignal(evidence) : machine !== evidence) return false;
    }
    return (!purpose || purpose === trafficPurpose(e)) && (!service || service === trafficService(e)) &&
      (!destination || destination === trafficDestination(e)) &&
      (!resource || resource === (e.kind === 'request' ? 'request' : e.resource ?? 'other'));
  });
  const selected = narrowed && new Set(events);
  const matches = narrowed ? e => selected.has(e) : () => true;
  const traffic = [], requests = [], edge = [], issues = [], unlinked = [], crawlers = [];
  const matchingRequests = new Set();
  let favicons = 0, pages = 0;
  for (const e of events) {
    if (e.source === 'edge') edge.push(e);
    if (problem(e)) issues.push(e);
    if (!isTraffic(e)) continue;
    traffic.push(e);
    // An aggregate only. Browsers cache favicons, so a low ratio is not a sign of automation.
    if (e.resource === 'favicon') favicons++;
    if (e.kind !== 'request') continue;
    requests.push(e);
    if (e.request) matchingRequests.add(e.request);
    if (e.method === 'GET' && e.destination !== 'api') pages++;
    if (!e.session) unlinked.push(e);
    if (e.actor === 'crawler') crawlers.push(e);
  }
  const allVisits = journeys(all, idle, now);
  const visits = narrowed ? allVisits.filter(v => v.events.some(matches)) : allVisits;
  const patterns = activityPatterns(visits, matches, config.basket);
  const allAttempts = attemptsFor(all, idle, now, config.goal);
  const attempts = narrowed ? allAttempts.filter(a => a.events.some(matches)) : allAttempts;
  // A receipt is stored separately from the request. A request-only filter must
  // retain that receipt on the same attempt, not pick up other orders on the visit.
  const matchingAttempts = new Set(attempts.map(a => a.events[0].attempt));
  const completions = all.filter(e => completed(e) && (matches(e) ||
    (!filters.action || e.action === filters.action) &&
    (matchingAttempts.has(e.attempt) || Boolean(e.request && matchingRequests.has(e.request)))));
  const platforms = groups(attempts, a => a.platform).map(([name, rows]) => ({
    name, rows, unresolved: rows.filter(a => !['completed', 'updated', 'UI success only'].includes(a.state)),
    problems: rows.filter(a => a.friction.length), completed: rows.filter(a => a.state === 'completed')
  })).sort((a, b) => b.rows.length - a.rows.length || b.unresolved.length - a.unresolved.length);
  const repeated = groups(attempts.filter(a => (a.known || a.possible) && a.friction.length && !a.recovered),
    a => a.platform + ' / ' + a.action)[0];
  const normal = attempts.filter(a => a.known && a.state === 'completed' && !a.friction.length);
  const decision = repeated?.[1].length >= 2 ? `Investigate ${repeated[0]}: ${repeated[1].length} distinct assistant-related attempts show friction without observed recovery.` :
    normal.length >= 2 ? `No change suggested. ${normal.length} verified attempts completed without observed friction.` :
    requests.length && !visits.length ? 'Collect more evidence. Enable permitted visit links to follow actions beyond a single request.' :
    !config.mapped && requests.length ? 'Map the first meaningful action to see what happens after a request.' :
    !config.browser && requests.length ? 'Add consented browser events to distinguish a page request from an interaction.' :
    'Collect more evidence. No repeated assistant-specific problem is established here.';
  const overlap = marketing(all, allVisits, new Set(visits), config);
  const favicon = { favicons, pages, ratio: pages ? round(favicons / pages) : null };
  return { events, traffic, requests, visits, patterns, attempts, completions, edge, platforms, decision, overlap, favicon,
    scenarios: comparisons(visits, config), issues, last: groups(visits, v => v.lastStep), unlinked, crawlers };
}

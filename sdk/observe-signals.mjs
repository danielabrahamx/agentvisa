import { z } from 'zod';

const openai = 'https://developers.openai.com/api/docs/bots';
const anthropic = 'https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler';
const perplexity = 'https://docs.perplexity.ai/docs/resources/perplexity-crawlers';
const agent = { provider: 'OpenAI', actor: 'agent', service: 'openai_agent', purpose: 'interactive',
  reference: 'https://developers.openai.com/commerce/agent-access' };

// Each feed is checked for the service named by its id. A SAIL document must
// list that service, or the name stays a claim instead of guessing at scope.
export const feeds = {
  'ChatGPT-User': { url: 'https://openai.com/chatgpt-user.json' },
  'Perplexity-User': { url: 'https://www.perplexity.ai/perplexity-user.json' },
  'Claude-User': { url: 'https://claude.com/crawling/bots.json', shared: true },
  'Claude-Agent': { url: 'https://claude.com/.well-known/sail', format: 'sail' }
};

// Service and purpose describe the named client's advertised role. Only the
// fixed codes on the right can reach storage, never a product or version string.
const crawler = (provider, service, purpose, reference) => ({ provider, service, purpose, actor: 'crawler', reference });
const preview = (provider, service) => ({ provider, service, purpose: 'preview', actor: 'automation' });
const monitor = (provider, service) => ({ provider, service, purpose: 'monitoring', actor: 'automation' });
const google = crawler('Google', 'google_search', 'search');
const semrush = crawler('Semrush', 'semrush_crawler', 'collection');
const slack = preview('Slack', 'slack_preview');
const pingdom = monitor('Pingdom', 'pingdom_monitor');
const registry = new Map([
  ['gptbot', crawler('OpenAI', 'openai_training', 'training', openai)],
  ['oai-searchbot', crawler('OpenAI', 'openai_search', 'search', openai)],
  ['chatgpt-user', { provider: 'OpenAI', actor: 'fetch', service: 'openai_user', purpose: 'retrieval',
    reference: openai, feed: 'ChatGPT-User' }],
  ['claudebot', crawler('Anthropic', 'anthropic_training', 'training', anthropic)],
  ['claude-searchbot', crawler('Anthropic', 'anthropic_search', 'search', anthropic)],
  ['claude-user', { provider: 'Anthropic', actor: 'fetch', service: 'anthropic_user', purpose: 'retrieval',
    reference: anthropic, feed: 'Claude-User' }],
  ['claude-agent', { provider: 'Anthropic', actor: 'agent', service: 'anthropic_agent', purpose: 'interactive', feed: 'Claude-Agent',
    reference: 'https://support.claude.com/en/articles/18234133-how-do-anthropic-hosted-browsers-identify-themselves-when-they-browse-the-web-on-a-user-s-behalf' }],
  ['perplexitybot', crawler('Perplexity', 'perplexity_search', 'search', perplexity)],
  ['perplexity-user', { provider: 'Perplexity', actor: 'fetch', service: 'perplexity_user', purpose: 'retrieval',
    reference: perplexity, feed: 'Perplexity-User' }],
  ['googlebot', google],
  ['googlebot-image', google],
  ['googlebot-video', google],
  ['bingbot', crawler('Microsoft', 'bing_search', 'search')],
  ['duckduckbot', crawler('DuckDuckGo', 'duckduckgo_search', 'search')],
  ['baiduspider', crawler('Baidu', 'baidu_search', 'search')],
  ['yandexbot', crawler('Yandex', 'yandex_search', 'search')],
  ['ccbot', crawler('Common Crawl', 'common_crawl', 'collection')],
  ['applebot', crawler('Apple', 'apple_crawler', 'collection')],
  ['amazonbot', crawler('Amazon', 'amazon_crawler', 'collection')],
  ['meta-externalagent', crawler('Meta', 'meta_crawler', 'collection')],
  ['bytespider', crawler('ByteDance', 'bytedance_crawler', 'collection')],
  ['ahrefsbot', crawler('Ahrefs', 'ahrefs_crawler', 'collection')],
  ['semrushbot', semrush],
  ['semrushbot/7~bl', semrush],
  ['slackbot-linkexpanding', slack],
  ['slackbot', slack],
  ['facebookexternalhit', preview('Meta', 'facebook_preview')],
  ['twitterbot', preview('X', 'twitter_preview')],
  ['discordbot', preview('Discord', 'discord_preview')],
  ['linkedinbot', preview('LinkedIn', 'linkedin_preview')],
  ['telegrambot', preview('Telegram', 'telegram_preview')],
  ['skypeuripreview', preview('Skype', 'skype_preview')],
  ['uptimerobot', monitor('UptimeRobot', 'uptimerobot_monitor')],
  ['pingdombot', pingdom],
  ['pingdom.com_bot_version_1.4_', pingdom],
  ['statuscake', monitor('StatusCake', 'statuscake_monitor')],
  ['datadogsynthetics', monitor('Datadog', 'datadog_monitor')],
  ['kube-probe', monitor('Kubernetes', 'kubernetes_probe')],
  ['elb-healthchecker', monitor('Amazon', 'aws_elb_health')]
]);

// A named service can itself use a library or a headless browser. These
// markers alone say nothing about who operated it or what they wanted.
const markers = new Map([
  ['headlesschrome', 'browser_headless_chrome'],
  ['playwright', 'browser_playwright'],
  ['puppeteer', 'browser_puppeteer'],
  ['curl', 'cli_curl'],
  ['wget', 'cli_wget'],
  ['python-requests', 'python_requests'],
  ['python-httpx', 'python_httpx'],
  ['python-urllib', 'python_urllib'],
  ['scrapy', 'python_scrapy'],
  ['aiohttp', 'python_aiohttp'],
  ['go-http-client', 'go_http_client'],
  ['node-fetch', 'node_fetch'],
  ['undici', 'js_undici'],
  ['axios', 'js_axios'],
  ['okhttp', 'java_okhttp'],
  ['libwww-perl', 'perl_libwww'],
  ['postmanruntime', 'http_postman']
]);
const actor = z.enum(['agent', 'fetch', 'crawler', 'automation', 'human']);
const proof = z.object({
  actor, provider: z.enum(['OpenAI', 'Anthropic', 'Perplexity']).optional(),
  via: z.enum(['signature', 'infrastructure', 'provider_check'])
}).strict();

const versioned = /^[^/]+\/\d+(?:\.\d+)*$/;

export function classify(identity, headers = {}, check) {
  // Telegram's preview client names TwitterBot in a compatibility comment.
  const ua = (headers['user-agent'] ?? '').toLowerCase().replaceAll('telegrambot (like twitterbot)', 'telegrambot');
  const matches = new Set();
  const clients = new Set();
  if (ua === 'node') clients.add('node_fetch_native');
  for (const token of ua.split(/[\s();,]+/)) {
    const slash = token.indexOf('/');
    const name = slash > 0 && versioned.test(token) ? token.slice(0, slash) : token;
    const product = registry.get(name);
    if (product) matches.add(product);
    const marker = markers.get(name);
    if (marker) clients.add(marker);
    // Unlisted, versioned products can suggest automation without supplying an identity.
    if (!product && name !== token && !name.startsWith('not') && /^[a-z][a-z0-9]{3,55}(bot|crawler|spider)$/.test(name)) {
      clients.add(name.endsWith('bot') ? 'generic_bot' : 'generic_crawler');
    }
  }
  if (headers['signature-agent'] === '"https://chatgpt.com"') matches.add(agent);
  const product = matches.size === 1 ? matches.values().next().value : undefined;
  const { provider: claim, actor: type, reference, feed, service, purpose } = product ?? {};
  const verified = identity && proof.safeParse(identity).data;
  const conflict = matches.size > 1 || Boolean(verified && claim &&
    (verified.actor !== type || verified.provider && verified.provider !== claim));
  const evidence = { rule: '3.0', claim, reference, conflict, purpose: 'unknown' };
  // Merchant proof covers the actor and optional provider, never a more
  // specific service from an unverified header.
  if (verified) return { ...evidence, actor: verified.actor, provider: verified.provider,
    purpose: verified.actor === 'agent' ? 'interactive' : verified.actor === 'fetch' ? 'retrieval' : 'unknown',
    confidence: 'verified', reason: verified.via, evidence: 'merchant' };
  if (conflict) return { ...evidence, actor: 'unknown', confidence: 'unknown', reason: 'conflicting_claims', evidence: 'header' };
  if (feed && check) {
    const result = check(feed);
    if (result === 'matched' && !feeds[feed].shared) {
      return { ...evidence, service, purpose, feed, actor: type, provider: claim, confidence: 'verified',
        reason: 'provider_network', evidence: 'network' };
    }
    if (result === 'mismatch') {
      return { ...evidence, feed, actor: 'unknown', confidence: 'unknown',
        reason: 'network_mismatch', evidence: 'network' };
    }
    // A shared prefix cannot verify one service, and an incomplete list
    // cannot disprove a claim outside it.
    return { ...evidence, service, purpose, feed, actor: type, confidence: 'declared', evidence: 'header',
      reason: result === 'unlisted' ? 'name_only'
        : result === 'matched' || result === 'shared' ? 'shared_network' : 'network_' + result };
  }
  if (claim) return { ...evidence, service, purpose, actor: type, confidence: 'declared', reason: 'name_only', evidence: 'header' };
  if (clients.size) {
    return { ...evidence, service: clients.size === 1 ? clients.values().next().value : undefined,
      actor: 'automation', confidence: 'suspected', reason: 'automation_marker', evidence: 'header' };
  }
  return { ...evidence, actor: 'unknown', confidence: 'unknown', reason: 'no_identity', evidence: 'none' };
}

const name = z.string().regex(/^[a-z][a-z0-9._-]{0,47}$/);
const key = z.string().min(1).max(256);
const time = z.number().int().nonnegative();
const decision = z.enum(['issued', 'passed', 'failed', 'unresolved']);
const business = z.object({
  action: name, attempt: key.optional(),
  outcome: z.enum(['started', 'updated', 'completed', 'refused', 'denied', 'pending', 'error',
    'timeout', 'validation', 'route_required', 'eligibility_required']),
  receipt: key.optional(), quantity: z.number().int().min(0).max(9999).optional()
}).strict().refine(e => (e.outcome === 'completed') === Boolean(e.receipt));

export function schemas(actions, views, campaigns) {
  const allowed = name.refine(n => actions.includes(n));
  const common = { id: key, at: time, session: key.optional(), identity: proof.optional() };
  const attempt = { action: allowed, attempt: key };
  return {
    business: business.refine(e => actions.includes(e.action)),
    adapter: z.discriminatedUnion('source', [
      z.object({ ...common, source: z.literal('edge'), outcome: z.union([decision, z.literal('blocked')]),
        action: allowed.optional(), attempt: key.optional() }).strict(),
      z.object({ ...common, ...attempt, source: z.literal('captcha'), outcome: decision }).strict(),
      z.object({ ...common, ...attempt, source: z.enum(['mcp', 'webmcp']), outcome: z.literal('invoked') }).strict(),
      z.object({ id: key, at: time, source: z.literal('analytics'), session: key.optional(),
        outcome: z.enum(['sent', 'reported']), join: key,
        campaign: name.refine(c => campaigns.includes(c)).optional() }).strict(),
      z.object({ ...common, source: z.literal('business'), result: business.refine(e => actions.includes(e.action)) }).strict()
    ]),
    browser: z.array(z.object({
      v: z.literal(1), id: z.uuid(), page: z.uuid(), at: time,
      kind: z.enum(['view', 'activate', 'submit', 'validation', 'ui_success', 'ui_failure']),
      action: name, attempt: z.uuid().optional(),
      webdriver: z.literal(true).optional(),
      // Opt-in shadow hints: single bits and one coarse bucket, never identity evidence.
      uaDataMismatch: z.literal(true).optional(), mouseTeleport: z.literal(true).optional(),
      untrusted: z.literal(true).optional(), programmaticFill: z.literal(true).optional(),
      latency: z.enum(['lt250ms', '250ms_1s', '1s_3s', '3s_10s', 'gt10s']).optional(),
      quantity: z.number().int().min(0).max(9999).optional(),
      code: z.enum(['required', 'format', 'range', 'network', 'unavailable', 'invalid']).optional()
    }).strict().refine(e => (e.kind === 'view' ? views.includes(e.action) && !e.attempt : actions.includes(e.action) && e.attempt)
      && (e.webdriver === undefined && e.uaDataMismatch === undefined || e.kind === 'view')
      && (e.mouseTeleport === undefined || e.kind === 'activate')
      && (e.programmaticFill === undefined || e.kind === 'submit')
      && (e.untrusted === undefined && e.latency === undefined || ['activate', 'submit'].includes(e.kind))
      && (e.quantity === undefined || e.kind === 'ui_success')
      && (e.code === undefined || ['validation', 'ui_failure'].includes(e.kind)))).min(1).max(16)
  };
}

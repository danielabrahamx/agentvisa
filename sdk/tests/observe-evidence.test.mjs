import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createObserver } from '@agentvisa.net/sdk/observe';

const request = globalThis.fetch;

async function shop(t, options = {}) {
  const server = createServer((req, res) => {
    if (!observer.handle(req, res)) res.end('article');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const observer = createObserver({ site: 'press', database: ':memory:', origin, ...options });
  t.after(() => { server.close(); observer.close(); });
  if (options.assistantChecks) await observer.refreshAssistantChecks();
  let count = 0;
  return async (ua, headers = {}) => {
    const response = await request(origin + '/articles/sample-slug?sample-query=1', {
      headers: { 'user-agent': ua, referer: 'https://chatgpt.com/sample-referral', ...headers }
    });
    assert.equal(await response.text(), 'article');
    const { events } = observer.read();
    assert.equal(events.length, ++count);
    const event = events.at(-1);
    assert.doesNotMatch(JSON.stringify(event), /sample-|user-agent|Mozilla|signature-agent/i);
    return event;
  };
}

test('different declared roles survive on the same URL without verifying a supplier', async t => {
  const visit = await shop(t);
  for (const [ua, actor, claim, service, purpose] of [
    ['Mozilla/5.0 (compatible; GPTBot/1.2; +https://example.org/sample-info)', 'crawler', 'OpenAI', 'openai_training', 'training'],
    ['OAI-SearchBot/1.0', 'crawler', 'OpenAI', 'openai_search', 'search'],
    ['ChatGPT-User/1.0', 'fetch', 'OpenAI', 'openai_user', 'retrieval'],
    ['ClaudeBot', 'crawler', 'Anthropic', 'anthropic_training', 'training'],
    ['Claude-SearchBot/1.0', 'crawler', 'Anthropic', 'anthropic_search', 'search'],
    ['Claude-User/1.0', 'fetch', 'Anthropic', 'anthropic_user', 'retrieval'],
    ['Mozilla/5.0 (compatible; Claude-Agent/1.0) HeadlessChrome/152.0', 'agent', 'Anthropic', 'anthropic_agent', 'interactive'],
    ['PerplexityBot/1.0', 'crawler', 'Perplexity', 'perplexity_search', 'search'],
    ['Perplexity-User/1.0', 'fetch', 'Perplexity', 'perplexity_user', 'retrieval']
  ]) {
    const e = await visit(ua);
    assert.deepEqual([e.actor, e.claim, e.service, e.purpose], [actor, claim, service, purpose], ua);
    assert.deepEqual([e.confidence, e.reason, e.evidence, e.provider], ['declared', 'name_only', 'header', undefined]);
  }
  const browser = await visit('Mozilla/5.0', { 'signature-agent': '"https://chatgpt.com"' });
  assert.deepEqual([browser.service, browser.purpose, browser.confidence, browser.provider],
    ['openai_agent', 'interactive', 'declared', undefined]);
});

test('self-named crawlers, link previews and monitors carry separate, unverified service codes', async t => {
  const visit = await shop(t);
  for (const [ua, service, purpose] of [
    ['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'google_search', 'search'],
    ['Googlebot-Image/1.0 Googlebot/2.1', 'google_search', 'search'],
    ['Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)', 'bing_search', 'search'],
    ['DuckDuckBot/1.1', 'duckduckgo_search', 'search'],
    ['Baiduspider/2.0', 'baidu_search', 'search'],
    ['YandexBot/3.0', 'yandex_search', 'search'],
    ['CCBot/2.0 (https://commoncrawl.org/faq/)', 'common_crawl', 'collection'],
    ['Mozilla/5.0 (Applebot/0.1; +http://www.apple.com/go/applebot)', 'apple_crawler', 'collection'],
    ['Amazonbot/0.1', 'amazon_crawler', 'collection'],
    ['meta-externalagent/1.1', 'meta_crawler', 'collection'],
    ['Bytespider', 'bytedance_crawler', 'collection'],
    ['AhrefsBot/7.0', 'ahrefs_crawler', 'collection'],
    ['SemrushBot/7~bl', 'semrush_crawler', 'collection'],
    ['Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'slack_preview', 'preview'],
    ['facebookexternalhit/1.1', 'facebook_preview', 'preview'],
    ['Discordbot/2.0', 'discord_preview', 'preview'],
    ['Twitterbot/1.0', 'twitter_preview', 'preview'],
    ['TelegramBot (like TwitterBot)', 'telegram_preview', 'preview'],
    ['LinkedInBot/1.0', 'linkedin_preview', 'preview'],
    ['SkypeUriPreview Preview/0.5', 'skype_preview', 'preview'],
    ['Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)', 'uptimerobot_monitor', 'monitoring'],
    ['Pingdom.com_bot_version_1.4_(http://www.pingdom.com/)', 'pingdom_monitor', 'monitoring'],
    ['StatusCake/1.0', 'statuscake_monitor', 'monitoring'],
    ['DatadogSynthetics', 'datadog_monitor', 'monitoring'],
    ['kube-probe/1.29', 'kubernetes_probe', 'monitoring'],
    ['ELB-HealthChecker/2.0', 'aws_elb_health', 'monitoring']
  ]) {
    const e = await visit(ua);
    assert.deepEqual([e.service, e.purpose, e.confidence, e.provider], [service, purpose, 'declared', undefined], ua);
    assert.equal(e.actor, ['search', 'collection'].includes(purpose) ? 'crawler' : 'automation');
  }
});

test('software markers suggest automation without attributing an operator, assistant or purpose', async t => {
  const visit = await shop(t);
  for (const [ua, service] of [
    ['Mozilla/5.0 HeadlessChrome/132.0.0.0 Safari/537.36', 'browser_headless_chrome'],
    ['Playwright/1.42.0', 'browser_playwright'],
    ['Puppeteer/22.0', 'browser_puppeteer'],
    ['curl/8.7.1', 'cli_curl'],
    ['Wget/1.21.4', 'cli_wget'],
    ['python-requests/2.32.4', 'python_requests'],
    ['python-httpx/0.28.1', 'python_httpx'],
    ['Python-urllib/3.13', 'python_urllib'],
    ['Python/3.11 aiohttp/3.11.8', 'python_aiohttp'],
    ['Go-http-client/2.0', 'go_http_client'],
    ['node-fetch/1.0 (+https://example.org/sample-client)', 'node_fetch'],
    ['undici', 'js_undici'],
    ['axios/1.7.7', 'js_axios'],
    ['okhttp/4.12.0', 'java_okhttp'],
    ['libwww-perl/6.77', 'perl_libwww'],
    ['PostmanRuntime/7.44.0', 'http_postman'],
    ['Playwright/1.42.0 HeadlessChrome/120.0', undefined]
  ]) {
    const e = await visit(ua);
    assert.deepEqual([e.service, e.actor, e.confidence, e.purpose, e.reason],
      [service, 'automation', 'suspected', 'unknown', 'automation_marker'], ua);
    assert.equal(e.provider ?? e.claim, undefined);
  }
});

test('unlisted machine clients keep a bounded hint, never a provider or a role', async t => {
  const visit = await shop(t);
  for (const [ua, service] of [
    ['node', 'node_fetch_native'], ['Scrapy/2.12.0', 'python_scrapy'],
    ['StockMonitorBot/1.0', 'generic_bot'], ['Mozilla/5.0 (compatible; IndependentCrawler/2.0)', 'generic_crawler'],
    ['ArchiveSpider/3.0', 'generic_crawler']
  ]) {
    const event = await visit(ua);
    assert.deepEqual([event.actor, event.confidence, event.purpose, event.provider, event.claim, event.service],
      ['automation', 'suspected', 'unknown', undefined, undefined, service]);
    assert.doesNotMatch(JSON.stringify(event), /StockMonitor|IndependentCrawler|ArchiveSpider/);
  }
  for (const ua of ['Mozilla/5.0 (Node)', 'Robot/2.0', 'SiteBot/invalid', 'NotGPTBot/1.0', 'https://sample.org/StockBot/1.0']) {
    assert.equal((await visit(ua)).actor, 'unknown', ua);
  }
});

test('ordinary browsers, referrals, robots directives and partial product names stay unresolved', async t => {
  const visit = await shop(t);
  for (const ua of ['', 'Mozilla/5.0 AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36',
    'Google-Extended Applebot-Extended', 'Not-Googlebot/1.0', 'Googlebot-Preview', 'Fake-curl/8.0',
    'python-requests-preview', 'HeadlessChrome/123x', 'GPTBot/1.0/sample-suffix', 'SemrushBot/7~bl/1.0',
    'Browser/1.0 (+https://example.org/Slackbot)', 'sample-bot/1.0', 'constructor __proto__']) {
    const e = await visit(ua, { 'signature-agent': '"https://chatgpt.com.example.org"' });
    assert.deepEqual([e.actor, e.confidence, e.purpose, e.service, e.claim, e.reason],
      ['unknown', 'unknown', 'unknown', undefined, undefined, 'no_identity'], ua);
  }
});

test('contradictory declarations cannot win by order, same provider, or accompanying client marker', async t => {
  const visit = await shop(t);
  for (const ua of ['GPTBot OAI-SearchBot', 'OAI-SearchBot GPTBot', 'Googlebot Slackbot curl/8.1',
    'Claude-Agent/1.0, ChatGPT-User/1.0']) {
    const e = await visit(ua);
    assert.deepEqual([e.conflict, e.actor, e.service, e.purpose, e.confidence, e.reason],
      [true, 'unknown', undefined, 'unknown', 'unknown', 'conflicting_claims'], ua);
  }
  const same = await visit('GPTBot/1.0; gptBOT/1.0');
  assert.deepEqual([same.conflict, same.service, same.confidence], [false, 'openai_training', 'declared']);
});

test('merchant actor proof survives conflicting headers and cannot authenticate a claimed crawler role', async t => {
  let identity = { actor: 'crawler', provider: 'OpenAI', via: 'infrastructure' };
  const visit = await shop(t, { identify: () => identity });
  const crawler = await visit('GPTBot/1.0');
  assert.deepEqual([crawler.confidence, crawler.provider, crawler.service, crawler.purpose, crawler.conflict],
    ['verified', 'OpenAI', undefined, 'unknown', false]);
  identity = { actor: 'human', via: 'signature' };
  const human = await visit('UptimeRobot/2.0');
  assert.deepEqual([human.actor, human.confidence, human.evidence, human.conflict, human.service, human.purpose],
    ['human', 'verified', 'merchant', true, undefined, 'unknown']);
  identity = { actor: 'agent', provider: 'Anthropic', via: 'provider_check' };
  const agent = await visit('Googlebot/2.1 GPTBot/1.0');
  assert.deepEqual([agent.actor, agent.provider, agent.conflict, agent.service, agent.purpose],
    ['agent', 'Anthropic', true, undefined, 'interactive']);
});

test('only a matched dedicated feed verifies the declared service', async t => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ creationTime: '2026-01-02T11:00:00', prefixes: [{ ipv4Prefix: '192.0.2.0/24' }] }));
  let address = '192.0.2.10';
  const visit = await shop(t, { assistantChecks: { clientAddress: () => address } });
  const dedicated = await visit('ChatGPT-User/1.0');
  assert.deepEqual([dedicated.service, dedicated.purpose, dedicated.confidence, dedicated.provider, dedicated.feed],
    ['openai_user', 'retrieval', 'verified', 'OpenAI', 'ChatGPT-User']);
  const shared = await visit('Claude-User/1.0');
  assert.deepEqual([shared.service, shared.purpose, shared.confidence, shared.provider, shared.reason],
    ['anthropic_user', 'retrieval', 'declared', undefined, 'shared_network']);
  address = '198.51.100.10';
  const mismatch = await visit('ChatGPT-User/1.0');
  assert.deepEqual([mismatch.actor, mismatch.claim, mismatch.service, mismatch.purpose, mismatch.confidence, mismatch.reason],
    ['unknown', 'OpenAI', undefined, 'unknown', 'unknown', 'network_mismatch']);
  assert.doesNotMatch(JSON.stringify([dedicated, shared, mismatch]), /192\.0\.2\.|198\.51\.100\./);
});

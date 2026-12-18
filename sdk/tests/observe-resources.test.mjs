import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createObserver } from '@agentvisa.net/sdk/observe';
import { parseLog } from '../observe-logs.mjs';
import { buildReport } from '../observe-report.mjs';

async function shop(t, options = {}, respond = (req, res) => res.end('shop')) {
  const dir = await mkdtemp(join(tmpdir(), 'observe-resources-'));
  const server = createServer((req, res) => {
    if (!observer.handle(req, res)) respond(req, res, observer);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const observer = createObserver({ site: 'shop', origin, database: join(dir, 'events.db'), ...options });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    observer.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { observer, get: (path, init) => fetch(origin + path, init) };
}

test('origin and log destinations describe the same areas without retaining path values', async t => {
  const { get, observer } = await shop(t);
  const paths = [
    ['/', 'home'], ['/products/secret?ref=hidden', 'product'], ['/collections/secret', 'collection'],
    ['/collections/secret/products/hidden', 'product'], ['/blog/secret', 'article'],
    ['/search?q=secret', 'search'], ['/basket', 'cart'], ['/checkout/secret', 'checkout'],
    ['/api/orders/secret', 'api'], ['/products/secret.jpg', 'resource'], ['/secret/products', 'other'],
    ['/products-private/secret', 'other'], ['/constructor', 'other']
  ];
  for (const [path] of paths) await get(path);
  const log = await parseLog(paths.map(([path]) =>
    `192.0.2.1 - - [12/Dec/2025:10:02:00 +0000] "GET ${path} HTTP/1.1" 200 1 "-" "Mozilla/5.0"`));
  for (const { events } of [observer.read(), log]) {
    assert.deepEqual(events.map(e => e.destination), paths.map(([, area]) => area));
    assert.ok(events.every(e => e.route === '/' || e.route === 'unmapped'));
    assert.doesNotMatch(JSON.stringify(events), /secret|hidden|products-private|constructor|192\.0\.2/);
    assert.ok(events.every(e => !e.session && !e.outcome));
  }
});

test('crawl traffic keeps the response, evidence and route template without raw paths or headers', async t => {
  const { get, observer } = await shop(t, { routes: ['/catalog/:file'] }, (req, res) => {
    res.writeHead(206, { 'x-shop': 'ok' });
    res.end('partial content');
  });
  const cases = [
    ['/robots.txt', 'robots'], ['/sitemap.xml', 'sitemap'], ['/sitemap_index.xml.gz', 'sitemap'],
    ['/news-sitemap2.xml', 'sitemap'], ['/sitemaps/products.xml', 'sitemap'],
    ['/feed/', 'feed'], ['/blog/feed/', 'feed'], ['/blog/atom.xml', 'feed'], ['/news.rss', 'feed'], ['/feed.json', 'feed'],
    ['/catalog/private.PDF?token=hidden', 'document'], ['/catalog/private.webp', 'image'],
    ['/video.mp4', 'media'], ['/audio.ogg', 'media']
  ];
  for (const [path] of cases) {
    const response = await get(path, { headers: { 'user-agent': 'GPTBot/1.0 private-marker' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('x-shop'), 'ok');
    assert.equal(await response.text(), 'partial content');
  }
  const { events } = observer.read();
  assert.deepEqual(events.map(e => [e.kind, e.resource, e.route, e.status, e.actor, e.confidence]),
    cases.map(([path, kind]) => ['resource', kind, path.startsWith('/catalog/') ? '/catalog/:file' : 'unmapped',
      206, 'crawler', 'declared']));
  assert.doesNotMatch(JSON.stringify(events), /private|hidden|token|user-agent|robots\.txt|video\.mp4/);
});

test('background traffic cannot link to a session or produce a shopping outcome', async t => {
  const { get, observer } = await shop(t, {
    actions: ['order'], goal: 'order', consent: () => true, session: () => 'shop-session'
  }, (req, res, observe) => {
    observe.link(req, 'linked-session');
    const accepted = observe.outcome(req, { action: 'order', attempt: 'one', outcome: 'completed', receipt: 'sale' });
    res.end(String(accepted));
  });
  const cases = [
    ['/shop.css', {}, 'asset'], ['/shop.mjs', {}, 'asset'], ['/type.woff2', {}, 'asset'],
    ['/bundle', { 'sec-fetch-dest': 'script' }, 'asset'], ['/photo', { 'sec-fetch-dest': 'image' }, 'image'],
    ['/play', { 'sec-fetch-dest': 'video' }, 'media'], ['/embed', { 'sec-fetch-dest': 'object' }, 'other'],
    ['/checkout', { 'sec-purpose': 'prefetch;prerender' }, 'prefetch'],
    ['/checkout', { purpose: 'prefetch' }, 'prefetch'], ['/checkout', { 'x-moz': 'prefetch' }, 'prefetch']
  ];
  for (const [path, headers] of cases) assert.equal(await (await get(path, { headers })).text(), 'false');
  const data = observer.read();
  assert.deepEqual(data.events.map(e => e.resource), cases.map(([, , kind]) => kind));
  for (const e of data.events) {
    assert.equal(e.kind, 'resource');
    for (const key of ['session', 'action', 'attempt', 'outcome', 'receipt']) assert.equal(key in e, false);
  }
  assert.equal(await (await get('/checkout', { method: 'POST' })).text(), 'true');
  const report = buildReport(observer.read());
  assert.equal(report.requests.length, 1);
  assert.equal(report.visits.length, 1);
  assert.equal(report.visits[0].events.length, 2);
  assert.equal(report.attempts.length, 1);
  assert.equal(report.completions.length, 1);
});

test('articles and products with health-check slugs are not operational endpoints', async t => {
  const { get, observer } = await shop(t, { routes: ['/articles/:slug', '/products/:slug'] });
  for (const path of ['/health', '/api/ready', '/metrics', '/articles/health', '/articles/metrics', '/products/ready']) {
    await get(path, { headers: { 'user-agent': 'GPTBot/1.0' } });
  }
  assert.deepEqual(buildReport(observer.read(), { machine: 'signals' }).requests.map(e => e.route),
    ['/articles/:slug', '/articles/:slug', '/products/:slug']);
});

test('exclusions apply before identification, and an ordinary API feed stays a request', async t => {
  const { get, observer } = await shop(t, {
    include: req => !req.url.startsWith('/staff/'),
    identify: req => {
      if (!['/manual.pdf', '/api/feed', '/feed'].includes(req.url)) throw new Error('excluded');
      return { actor: 'automation', via: 'infrastructure' };
    },
    consent: () => false, session: () => 'unpermitted'
  });
  for (const path of ['/staff/list.pdf', '/health', '/api/healthz', '/ready', '/readyz', '/metrics', '/livez',
    '/favicon.ico', '/favicon.svg']) assert.equal(await (await get(path)).text(), 'shop');
  assert.equal((await get('/_observe/dashboard.js')).status, 403);
  await get('/robots.txt', { method: 'OPTIONS' });
  await get('/manual.pdf', { method: 'HEAD' });
  await get('/api/feed', { headers: { 'sec-fetch-dest': 'empty' } });
  await get('/feed', { method: 'POST' });
  const { events, health } = observer.read();
  assert.equal(health.rejected, 0);
  assert.equal(health.dropped, 0);
  assert.deepEqual(events.map(e => [e.kind, e.resource, e.method, e.confidence, e.session]), [
    ['resource', 'document', 'HEAD', 'verified', undefined],
    ['request', undefined, 'GET', 'verified', undefined],
    ['request', undefined, 'POST', 'verified', undefined]
  ]);
});

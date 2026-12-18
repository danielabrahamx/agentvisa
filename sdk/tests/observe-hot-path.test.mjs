import assert from 'node:assert/strict';
import test from 'node:test';
import { compileRoutes, pathname, resourceKind } from '../observe-resources.mjs';

// Deterministic generator so a failure names a reproducible input.
function random(seed) {
  let state = seed >>> 0;
  return () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}
const pick = (next, items) => items[Math.floor(next() * items.length)];
const pieces = ['/', '//', '.', '..', '/.', '/..', '%2e', '%2E', '%', '?', '#', '\\', ' ', '\t', '\n', '\r', '\0', '"', '<', '>', '`',
  '{', '}', '|', '^', '[', ']', 'é', '\u212a', '\ud800', '😀', 'a', 'Z', '0', '-', '_', '~', '!', '$', '&', "'", '(', ')', '*', '+', ',',
  ';', '=', ':', '@', 'api', 'products', 'favicon.ico', 'robots.txt', 'feed', 'sitemap.xml', 'index.html', 'x.js', 'q=1', '.well-known'];

test('pathname matches WHATWG URL parsing for request targets', () => {
  const origin = 'https://shop.example';
  const next = random(20261217);
  const targets = ['/', '/a', '/a?b', '/a#b', '/?x', '/#x', '//evil.example/x', '/\\evil.example', '/a/./b', '/a/../b', '/.', '/..',
    '/a/.b', '/a.b/c', '/a%2e%2e/b', '/a b', '/a\tb', '/a\nb', '/é', '*', '', 'http://other.example/x', 'https://shop.example/a?b',
    '/a?b c\t#d', '/a ', '/a?b ', ' /a', '/A/B:C@D', "/!$&'()*+,;=", undefined, null, 42];
  for (let i = 0; i < 20000; i++) {
    let target = next() < 0.95 ? '/' : '';
    const length = Math.floor(next() * 8);
    for (let j = 0; j < length; j++) target += pick(next, pieces);
    targets.push(target);
  }
  for (const target of targets) {
    let expected;
    try { expected = new URL(target, origin).pathname; } catch (error) { expected = error.constructor; }
    let actual;
    try { actual = pathname(target, origin); } catch (error) { actual = error.constructor; }
    assert.equal(actual, expected, JSON.stringify(target));
  }
});

function routeFor(routes, path) {
  if (path === '/') return '/';
  if (!routes.length) return 'unmapped';
  const sections = path.split('/');
  const match = template => {
    const parts = template.split('/');
    return parts.length === sections.length && parts.every((p, i) => p.startsWith(':') ? sections[i] : sections[i] === p);
  };
  const exact = routes.find(match);
  if (exact) return exact;
  if (sections.at(-1) === '') sections.pop();
  else sections.push('');
  return routes.find(match) ?? 'unmapped';
}

test('compiled routes return the same template as matching each template per request', () => {
  const sets = [[], [''], ['/'], ['/articles/:slug', '/products/:sku', '/api/orders'], ['/a/:x/', '/a/:x', '/:y', '/a//b'],
    ['/products/:sku', '/products/new', '/:a/:b/:c', '/api/orders/'], ['/', '/:id', 'relative/:x', ':x']];
  const paths = ['/', '//', '/a', '/a/', '/a/b', '/a//b', '/a/b/', '/a/b/c', '/a/b/c/', '/products/x', '/products/new', '/products/',
    '/api/orders', '/api/orders/', '/articles/health', '/articles/', '/articles//', '', 'relative/x', '/x/y/z/w'];
  for (const routes of sets) {
    const route = compileRoutes(routes);
    for (const path of paths) assert.equal(route(path), routeFor(routes, path), `${JSON.stringify(routes)} ${path}`);
  }
  // Malformed route options keep failing per request, as before.
  for (const routes of ['abc', [1], null]) {
    const route = compileRoutes(routes);
    for (const path of ['/', '/a']) {
      let expected, actual;
      try { expected = routeFor(routes, path); } catch (error) { expected = error.constructor; }
      try { actual = route(path); } catch (error) { actual = error.constructor; }
      assert.equal(actual, expected, `${JSON.stringify(routes)} ${path}`);
    }
  }
});

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const resourcePaths = [
  ['robots', /\/robots\.txt\/?$/i],
  ['feed', /^\/(?:feed|rss2?|atom)\/?$|\/feed\/(?:(?:rss2?|atom)\/?)?$/i],
  ['feed', /\/(?:feed|rss2?|atom)\.(?:xml|json)$|\.(?:rss|atom)$/i],
  ['document', /\.(?:pdf|epub|docx?|pptx?|xlsx?|odt|rtf)$/i],
  ['image', /\.(?:avif|webp|ico|png|svgz?|jpe?g|gif|bmp|tiff?|heic)$/i],
  ['media', /\.(?:mp[34]|webm|m4[av]|mov|avi|ogg|og[av]|wav|flac|aac|opus|m3u8)$/i],
  ['asset', /\.(?:[cm]?js|map|css|woff2?|ttf|otf|eot|wasm|webmanifest)$/i]
];
function referenceKind(method, path, headers = {}, favicon = false) {
  if (!methods.has(method) || path === '/_observe' || path.startsWith('/_observe/') ||
    /^\/(?:api\/)?(?:healthz?|readyz?|metrics|livez)\/?$/i.test(path)) return null;
  if (/^\/favicon(?:-\d+x\d+)?\.(?:ico|png|svg)\/?$/i.test(path)) return favicon && (method === 'GET' || method === 'HEAD') ? 'favicon' : null;
  const hints = [headers.purpose, headers['sec-purpose'], headers['x-moz']];
  if (hints.some(h => h && /prefetch|prerender/i.test(h))) return 'prefetch';
  if (method === 'GET' || method === 'HEAD') {
    if (/\.(?:xml|txt)(?:\.gz)?$/i.test(path) && /[./_-]sitemaps?[\d./_-]/i.test(path)) return 'sitemap';
    for (const [kind, pattern] of resourcePaths) if (pattern.test(path)) return kind;
  }
  const dest = headers['sec-fetch-dest'];
  if (!dest || ['document', 'iframe', 'empty'].includes(dest)) return undefined;
  if (dest === 'image') return 'image';
  if (['audio', 'video', 'track'].includes(dest)) return 'media';
  if (['font', 'script', 'style', 'manifest', 'worker', 'sharedworker', 'serviceworker'].includes(dest)) return 'asset';
  return 'other';
}

test('resource classes are unchanged by the dotless fast path', () => {
  const next = random(17);
  const segments = ['feed', 'rss', 'rss2', 'atom', 'FEED', 'api', 'healthz', 'favicon.ico', 'favicon-32x32.png', 'robots.txt', 'sitemap.xml',
    'sitemaps', 'sitemap_1.xml.gz', 'a.pdf', 'b.PNG', 'c.mp4', 'd.js', 'e.css', 'f.rss', 'feed.json', 'products', 'x', '', '_observe', 'K.\u212aS'];
  const dests = [undefined, 'document', 'iframe', 'empty', 'image', 'audio', 'font', 'script', 'unknown'];
  const hints = [undefined, 'prefetch', 'PRERENDER', 'other', ['prefetch']];
  for (let i = 0; i < 20000; i++) {
    let path = '';
    const length = 1 + Math.floor(next() * 4);
    for (let j = 0; j < length; j++) path += '/' + pick(next, segments);
    if (next() < 0.2) path += '/';
    const method = pick(next, ['GET', 'HEAD', 'POST', 'OPTIONS']);
    const headers = { 'sec-fetch-dest': pick(next, dests), purpose: pick(next, hints), 'sec-purpose': pick(next, hints) };
    const favicon = next() < 0.5;
    assert.equal(resourceKind(method, path, headers, favicon), referenceKind(method, path, headers, favicon), `${method} ${path}`);
  }
});

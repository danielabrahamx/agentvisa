const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const ignored = /^\/(?:api\/)?(?:healthz?|readyz?|metrics|livez)\/?$/i;
const favicons = /^\/favicon(?:-\d+x\d+)?\.(?:ico|png|svg)\/?$/i;
const feedPath = /^\/(?:feed|rss2?|atom)\/?$|\/feed\/(?:(?:rss2?|atom)\/?)?$/i;
const resourcePaths = [
  ['robots', /\/robots\.txt\/?$/i],
  ['feed', feedPath],
  ['feed', /\/(?:feed|rss2?|atom)\.(?:xml|json)$|\.(?:rss|atom)$/i],
  ['document', /\.(?:pdf|epub|docx?|pptx?|xlsx?|odt|rtf)$/i],
  ['image', /\.(?:avif|webp|ico|png|svgz?|jpe?g|gif|bmp|tiff?|heic)$/i],
  ['media', /\.(?:mp[34]|webm|m4[av]|mov|avi|ogg|og[av]|wav|flac|aac|opus|m3u8)$/i],
  ['asset', /\.(?:[cm]?js|map|css|woff2?|ttf|otf|eot|wasm|webmanifest)$/i]
];

export const prefix = '/_observe';
export const internal = path => path === prefix || path.startsWith(prefix + '/');

// Only the category crosses the capture boundary. Never use a path segment as a label.
const destinations = [
  ['home', /^\/(?:index\.html?)?$/i],
  ['product', /^\/(?:collections\/[^/]+\/)?products?(?:\/|$)/i],
  ['collection', /^\/(?:collections?|categor(?:y|ies)|catalog(?:ue)?|shop)(?:\/|$)/i],
  ['article', /^\/(?:articles?|blogs?|journal|news|posts?|stories)(?:\/|$)/i],
  ['search', /^\/search(?:\/|$)/i],
  ['cart', /^\/(?:cart|basket|bag)(?:\/|$)/i],
  ['checkout', /^\/checkouts?(?:\/|$)/i],
  ['api', /^\/(?:api|graphql|wp-json)(?:\/|$)/i]
];

export function destination(path, resource) {
  if (resource) return 'resource';
  for (const [area, pattern] of destinations) if (pattern.test(path)) return area;
  return 'other';
}

const hinted = h => h && /prefetch|prerender/i.test(h);
const pages = new Set(['document', 'iframe', 'empty']);
const media = new Set(['audio', 'video', 'track']);
const assets = new Set(['font', 'script', 'style', 'manifest', 'worker', 'sharedworker', 'serviceworker']);

// null excludes the row. An undefined class keeps an ordinary page or API request.
// Root favicons stay excluded unless the operator opts in to the aggregate class.
export function resourceKind(method, path, headers = {}, favicon = false) {
  if (!methods.has(method) || internal(path) || ignored.test(path)) return null;
  // Every file pattern below needs a dot, so most page and API paths skip them.
  const dotted = path.includes('.');
  if (dotted && favicons.test(path)) return favicon && (method === 'GET' || method === 'HEAD') ? 'favicon' : null;
  if (hinted(headers.purpose) || hinted(headers['sec-purpose']) || hinted(headers['x-moz'])) return 'prefetch';
  if (method === 'GET' || method === 'HEAD') {
    if (dotted) {
      if (/\.(?:xml|txt)(?:\.gz)?$/i.test(path) && /[./_-]sitemaps?[\d./_-]/i.test(path)) return 'sitemap';
      for (const [kind, pattern] of resourcePaths) if (pattern.test(path)) return kind;
    } else if (feedPath.test(path)) return 'feed';
  }
  const dest = headers['sec-fetch-dest'];
  if (!dest || pages.has(dest)) return undefined;
  if (dest === 'image') return 'image';
  if (media.has(dest)) return 'media';
  if (assets.has(dest)) return 'asset';
  return 'other';
}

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
// Same result as routeFor, with each template split once. A null part is a parameter.
export function compileRoutes(routes) {
  if (!Array.isArray(routes) || !routes.every(route => typeof route === 'string')) return path => routeFor(routes, path);
  const compiled = routes.map(route => [route, route.split('/').map(p => p.startsWith(':') ? null : p)]);
  const find = sections => {
    for (const [route, parts] of compiled) {
      if (parts.length !== sections.length) continue;
      let i = 0;
      while (i < parts.length && (parts[i] === null ? sections[i] : sections[i] === parts[i])) i++;
      if (i === parts.length) return route;
    }
  };
  return path => {
    if (path === '/') return '/';
    if (!compiled.length) return 'unmapped';
    const sections = path.split('/');
    const exact = find(sections);
    if (exact) return exact;
    if (sections.at(-1) === '') sections.pop();
    else sections.push('');
    return find(sections) ?? 'unmapped';
  };
}
// An origin-form target with only these characters, no dot segment and no
// authority prefix has a WHATWG pathname equal to its text before ? or #.
const plainTarget = /^(\/(?![/\\])[\w\-.~!$&'()*+,;=:@/]*)(?:[?#]|$)/;
export function pathname(url, origin) {
  const plain = typeof url === 'string' && plainTarget.exec(url);
  return plain && !plain[1].includes('/.') ? plain[1] : new URL(url, origin).pathname;
}

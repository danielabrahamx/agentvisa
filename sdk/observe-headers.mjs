// Opt-in header coherence. Selected headers and their order are read in memory
// and reduced to the fixed codes below. Raw names, values and order are never
// returned or stored. A code is a hint about the client software, never an
// identity, and ordinary people can trigger one with extensions or proxies.
const sites = new Set(['cross-site', 'same-origin', 'same-site', 'none']);
const modes = new Set(['cors', 'navigate', 'no-cors', 'same-origin', 'websocket']);
const navigations = new Set(['document', 'iframe', 'frame', 'fencedframe', 'embed', 'object']);
// Any of these suggests an intermediary that may rewrite or reorder headers.
const forwarded = ['forwarded', 'via', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip',
  'cf-connecting-ip', 'true-client-ip', 'fastly-client-ip', 'cdn-loop'];
// First releases sending Fetch Metadata to secure origins, with a margin.
const fetchMetadata = { chromium: 80, firefox: 90, webkit: 17 };

function browser(ua) {
  if (!ua.startsWith('Mozilla/5.0 (')) return;
  const chromium = / Chrome\/(\d{2,4})\.[\d.]+(?: |$)/.exec(ua);
  if (chromium) return { engine: 'chromium', major: Number(chromium[1]) };
  const firefox = /\) Gecko\/[\d.]+ Firefox\/(\d{2,4})\.\d/.exec(ua);
  if (firefox) return { engine: 'firefox', major: Number(firefox[1]) };
  const webkit = /\) AppleWebKit\/[\d.]+ \(KHTML, like Gecko\) Version\/(\d{2})[\d.]* (?:Mobile\/\w+ )?Safari\/[\d.]+$/.exec(ua);
  if (webkit) return { engine: 'webkit', major: Number(webkit[1]) };
}

// Only a Chromium brand can contradict a Chrome product token. Other brands,
// GREASE entries, mobile and platform hints vary too much to compare.
function clientHints(header, claim) {
  if (!claim || typeof header !== 'string' || header.length > 512) return false;
  const chromium = /(?:^|,)\s*"Chromium";v="(\d{1,4})"/.exec(header);
  if (!chromium) return false;
  return claim.engine !== 'chromium' || claim.major !== Number(chromium[1]);
}

function fetchSite(headers, claim, secure) {
  const { 'sec-fetch-site': site, 'sec-fetch-mode': mode, 'sec-fetch-dest': dest, 'sec-fetch-user': user } = headers;
  const present = (site !== undefined) + (mode !== undefined) + (dest !== undefined);
  if (!present && user === undefined) return Boolean(secure && claim && claim.major >= fetchMetadata[claim.engine]);
  return present !== 3 || !sites.has(site) || !modes.has(mode) ||
    user !== undefined && (user !== '?1' || mode !== 'navigate') ||
    mode === 'navigate' && !navigations.has(dest) || dest === 'document' && mode !== 'navigate';
}

// Chromium and Firefox send Host first over HTTP/1. Never compare order on
// HTTP/2 or when a forwarding header shows that a proxy rewrote the request.
function profile(req, claim) {
  const { headers } = req;
  if (!claim) return false;
  // Browsers send Pragma only together with Cache-Control, for example on a hard reload.
  if (!headers.accept || !headers['accept-language'] || headers.pragma !== undefined && headers['cache-control'] === undefined) return true;
  if (req.httpVersionMajor !== 1 || claim.engine === 'webkit') return false;
  for (const name of forwarded) if (headers[name] !== undefined) return false;
  const first = Array.isArray(req.rawHeaders) && req.rawHeaders[0];
  return typeof first === 'string' && first.length <= 64 && first.toLowerCase() !== 'host';
}

export function headerAnomalies(req, secure) {
  const headers = req.headers ?? {};
  const ua = typeof headers['user-agent'] === 'string' ? headers['user-agent'] : '';
  const claim = ua.length <= 1024 ? browser(ua) : undefined;
  const codes = [];
  if (clientHints(headers['sec-ch-ua'], claim)) codes.push('ua_ch_mismatch');
  if (fetchSite(headers, claim, secure)) codes.push('sec_fetch_inconsistent');
  if (profile(req, claim)) codes.push('header_profile_anomalous');
  return codes;
}

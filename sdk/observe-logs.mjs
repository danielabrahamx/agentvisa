import { destination, resourceKind } from './observe-resources.mjs';
import { classify } from './observe-signals.mjs';

export const maxEvents = 10000;
export const maxMiB = 32;
export const maxBytes = maxMiB * 1024 * 1024;
const maxLine = 64 * 1024;
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const caches = new Set(['hit', 'miss', 'expired', 'updating', 'stale', 'dynamic', 'bypass', 'revalidated', 'ignored', 'deferred', 'none']);

// Only these messages, never file or decoder exceptions, are shown to the merchant.
export class LogError extends Error {}

export const isGzip = bytes => bytes[0] === 0x1f && bytes[1] === 0x8b;

async function gunzip(bytes) {
  if (typeof DecompressionStream !== 'function') throw new LogError('Gzip is unavailable here. Decompress the file first.');
  // Limit each inflate step as well as the total. Some browsers inflate a whole input chunk before yielding.
  let offset = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset, offset + 8192));
      offset += 8192;
    }
  });
  try {
    const reader = stream.pipeThrough(new DecompressionStream('gzip')).getReader();
    const decoder = new TextDecoder();
    let size = 0, text = '';
    // Check the complete stream (including its trailer) even when the report will stop at maxEvents.
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new LogError(`Split the log into files of at most ${maxMiB} MiB after decompression.`);
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (error instanceof LogError) throw error;
    throw new LogError('Cannot read gzip. Check that the .gz file is complete or decompress it first.');
  }
}

export async function parseLogBytes(bytes, gzip = false, options = {}) {
  if (bytes.byteLength > maxBytes) throw new LogError(`Split the log into files of at most ${maxMiB} MiB each.`);
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4) {
    throw new LogError('Extract the ZIP archive first, then open one log file.');
  }
  const text = gzip || isGzip(bytes) ? await gunzip(bytes) : new TextDecoder().decode(bytes);
  function* lines() {
    for (const line of text.matchAll(/[^\r\n]+/g)) yield line[0];
  }
  return parseLog(lines(), { trustedEdge: options.trustedEdge === true });
}

function timestamp(text) {
  const match = /^(\d{4}-\d\d-(\d\d))T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/.exec(text);
  // Date.parse rolls e.g. 31 April into May. Check the local day before applying its offset.
  if (!match || new Date(match[1]).getUTCDate() !== Number(match[2])) return;
  return Date.parse(text);
}

function combined(line) {
  // Common ends at the byte count. Combined adds referrer and agent; nginx may append X-Forwarded-For.
  const fields = /^\S+ \S+ \S+ \[(\d\d)\/(\w{3})\/(\d{4}):(\d\d:\d\d:\d\d) ([+-]\d{4})\] "(\w+) (\/[^\s"]*) HTTP\/\d(?:\.\d)?" (\d{3}) (?:\d+|-)(?: "(?:[^"\\]|\\.)*" "((?:[^"\\]|\\.)*)"(?: "(?:[^"\\]|\\.)*")?)?$/.exec(line);
  if (!fields) return;
  const [, day, name, year, time, zone, method, path, status, ua] = fields;
  const month = String(months.indexOf(name) + 1).padStart(2, '0');
  return { method, path, status: Number(status), ua, at: timestamp(`${year}-${month}-${day}T${time}${zone}`) };
}

const validPath = value => typeof value === 'string' && value.startsWith('/') && !/[\s\x00-\x1f\x7f]/.test(value);

// Cloudflare's documented verified bot categories. Any other value becomes "other".
const categories = new Set(['Search Engine Crawler', 'Search Engine Optimization', 'Monitoring & Analytics',
  'Advertising & Marketing', 'Page Preview', 'Academic Research', 'Security', 'Accessibility', 'Webhooks',
  'Feed Fetcher', 'AI Crawler', 'Aggregator', 'AI Assistant', 'AI Search', 'Archiver', 'Other']);
const transports = { t: 'tcp', q: 'quic', d: 'dtls' };

// Trusted edge fields reduce to fixed codes. The raw JA4, score and category are
// discarded, and no code changes the actor, provider or confidence.
function edgeEvidence(row) {
  const codes = [];
  // Optional operator-normalized field, not assumed present in Cloudflare exports.
  const decision = row.BotManagementDecision;
  if (['allow', 'block', 'challenge'].includes(decision)) codes.push('edge_' + decision);
  const score = row.BotScore;
  if (Number.isInteger(score) && score >= 1 && score <= 99) {
    codes.push(score === 1 ? 'bot_score_automated' : score < 30 ? 'bot_score_likely_automated' : 'bot_score_likely_human');
  }
  const category = row.VerifiedBotCategory;
  if (typeof category === 'string' && category) {
    codes.push('verified_bot_' + (categories.has(category) ? category.toLowerCase().replace(/[^a-z]+/g, '_') : 'other'));
  }
  const ja4 = typeof row.JA4 === 'string' && /^([tqd])(\w\w)[di]\d{4}(\w\w)_[0-9a-f]{12}_[0-9a-f]{12}$/.exec(row.JA4);
  if (ja4) {
    const tls = ['13', '12'].includes(ja4[2]) ? 'tls' + ja4[2] : 'tls_other';
    codes.push(`ja4_${transports[ja4[1]]}_${tls}_${['h1', 'h2', 'h3'].includes(ja4[3]) ? ja4[3] : 'alpn_other'}`);
  }
  return codes.length ? codes : undefined;
}

function cloudflare(line, trustedEdge) {
  let row;
  try { row = JSON.parse(line); } catch { return; }
  const time = row.EdgeStartTimestamp;
  let at;
  if ((typeof time === 'number' || typeof time === 'string') && /^(?:\d{10}|\d{13}|\d{16}|\d{19})$/.test(time)) {
    // Cloudflare exports Unix seconds, milliseconds, microseconds or nanoseconds.
    at = Number(String(time).padEnd(13, '0').slice(0, 13));
  } else if (typeof time === 'string') at = timestamp(time);
  let host = row.ClientRequestHost;
  if (host !== undefined) {
    if (typeof host !== 'string' || host.length > 260 || !/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)) return;
    host = host.toLowerCase().replace(/\.(?=:|$)/, '');
    const [name, port] = host.split(':');
    if (Number(port) > 65535 || name.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
  }
  if (row.ClientRequestURI != null && !validPath(row.ClientRequestURI)) return;
  if (row.CacheCacheStatus != null && typeof row.CacheCacheStatus !== 'string') return;
  const cache = row.CacheCacheStatus?.toLowerCase();
  return {
    at, host, method: row.ClientRequestMethod, path: row.ClientRequestPath ?? row.ClientRequestURI,
    status: row.EdgeResponseStatus, ua: row.ClientRequestUserAgent, cache: caches.has(cache) ? cache : undefined,
    edge: trustedEdge ? edgeEvidence(row) : undefined
  };
}

function observation(row, index) {
  if (!row) return;
  const { at, method, path, status, ua, cache, edge } = row;
  if (!Number.isSafeInteger(at) || at < 0 || at > Date.now() + 60000 ||
    typeof method !== 'string' || !/^[A-Z]+$/.test(method) || !validPath(path) ||
    !Number.isInteger(status) || status < 100 || status > 599 ||
    (ua != null && (typeof ua !== 'string' || /[\x00-\x08\x0a-\x1f\x7f]/.test(ua)))) return;
  const pathname = path.split(/[?#]/, 1)[0];
  const headers = { 'user-agent': ua ?? '' };
  const resource = resourceKind(method, pathname, headers);
  if (resource === null) return null;
  return {
    v: 1, id: String(index), source: 'log', channel: 'http', at, received: at, method, status, cache,
    kind: resource ? 'resource' : 'request', resource, destination: destination(pathname, resource),
    route: pathname === '/' ? '/' : 'unmapped',
    ...classify(undefined, headers), ...edge && { edgeEvidence: edge }
  };
}

export async function parseLog(lines, { follow = false, partial = false, trustedEdge: trust } = {}) {
  const trustedEdge = trust === true;
  const events = [];
  const formats = new Set();
  const encoder = new TextEncoder();
  const omissions = { invalid: 0, excluded: 0, oversized: 0 };
  let missingAgent = 0, truncated = partial, host, hint;
  for await (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (events.length === maxEvents) { truncated = true; break; }
    if (raw.length > maxLine || raw.length > maxLine / 3 && encoder.encode(raw).length > maxLine) { omissions.oversized++; continue; }
    const json = line.startsWith('{');
    const row = json ? cloudflare(line, trustedEdge) : combined(line);
    const event = observation(row, events.length + 1);
    if (!event) {
      omissions[event === null ? 'excluded' : 'invalid']++;
      if (json) hint ??= 'Check EdgeStartTimestamp (valid date with time zone or Unix time), ClientRequestMethod, ClientRequestPath or ClientRequestURI and numeric EdgeResponseStatus.';
      if (line.startsWith('[')) hint ??= 'Use one JSON object per line, not an array.';
      continue;
    }
    if (row.host !== undefined) {
      host ??= row.host;
      if (row.host !== host) throw new LogError('Multiple Cloudflare hosts. Export one host at a time using ClientRequestHost.');
    }
    if (!row.ua?.trim() || row.ua.trim() === '-') missingAgent++;
    events.push(event);
    formats.add(json ? 'cloudflare' : row.ua === undefined ? 'common' : 'combined');
  }
  const skipped = omissions.invalid + omissions.excluded + omissions.oversized;
  if (!events.length && !follow) {
    if (!skipped) throw new LogError('The file is empty. Choose a log with requests.');
    const counts = `${omissions.invalid} invalid, ${omissions.excluded} excluded, ${omissions.oversized} over 64 KiB`;
    throw new LogError(`No usable entries (${counts}). Supply combined or common access logs or Cloudflare HTTP JSONL. ${hint ?? ''}`.trim());
  }
  if (follow) events.reverse();
  events.sort((a, b) => a.at - b.at);
  const format = formats.size > 1 ? 'mixed' : [...formats][0] ?? 'No valid entries yet';
  const imported = { format, skipped, omissions, truncated };
  if (missingAgent) imported.missingAgent = missingAgent;
  if (follow) imported.follow = true;
  if (trustedEdge) imported.trustedEdge = true;
  return { events, imported };
}

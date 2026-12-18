import { BlockList, isIP } from 'node:net';

const refreshInterval = 30 * 60 * 1000;
const maxAge = 60 * 60 * 1000;
const maxBytes = 128 * 1024;
const maxPrefixes = 2048;
const maxNames = 256;
const sailSchema = 'draft-kelley-webbotauth-sail-00';
const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
const invalid = () => { throw new Error('Invalid network feed document'); };

// Both provider lists and signing keys may expire sooner than our local hour.
export function feedExpiry(headers, received) {
  const age = headers.get('age') ?? '0';
  const date = headers.has('date') ? Date.parse(headers.get('date')) : received;
  if (!/^\d{1,10}$/.test(age) || !Number.isFinite(date)) invalid();
  const elapsed = Math.max(Number(age) * 1000, received - date);
  const directives = (headers.get('cache-control') ?? '').toLowerCase().split(',').map(d => d.trim());
  if (directives.some(d => d === 'no-store' || d.startsWith('no-cache'))) return received;
  const ages = directives.filter(d => /^max-age\b/.test(d)).map(d => /^max-age=(\d{1,10})$/.exec(d)?.[1] ?? invalid());
  if (ages.length > 1) invalid();
  let lifetime = maxAge;
  if (ages.length) lifetime = Number(ages[0]) * 1000;
  else if (headers.has('expires')) {
    const expires = Date.parse(headers.get('expires'));
    lifetime = Number.isFinite(expires) ? expires - date : 0;
  }
  return received + Math.max(0, Math.min(maxAge, lifetime) - elapsed);
}

// JAFAR -01: entries carry exactly one address family and optional
// case-sensitive service labels. An unlabeled entry covers the feed's service.
function parseJafar(text, service) {
  const document = JSON.parse(text);
  const created = document?.creationTime;
  if (typeof created !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)?$/.test(created) ||
      !Number.isFinite(Date.parse(created.endsWith('Z') || created.includes('+') ? created : created + 'Z')) ||
      !Array.isArray(document.prefixes) || document.prefixes.length > maxPrefixes) invalid();
  const prefixes = [];
  for (const entry of document.prefixes) {
    const v4 = entry?.ipv4Prefix, v6 = entry?.ipv6Prefix;
    if ((v4 === undefined) === (v6 === undefined)) continue;
    let services = [service];
    if (entry.services !== undefined) {
      if (!Array.isArray(entry.services) || !entry.services.length || entry.services.length > 32 ||
          !entry.services.every(s => typeof s === 'string' && s.length > 0 && s.length <= 64)) invalid();
      services = entry.services;
    }
    // Preserve the fixed dedicated-feed policy only for legacy unlabelled ranges.
    prefixes.push({ cidr: v4 ?? v6, services: new Set(services), exclusive: entry.services === undefined,
      labelled: entry.services !== undefined, family: v4 === undefined ? 6 : 4 });
  }
  return { prefixes, service, exhaustive: true };
}

// A bounded subset of TOML for SAIL -00: comments, bare keys, quoted strings
// without escapes, integers, booleans, RFC 3339 times and string arrays in the
// root, [[services]] and [[prefix_sets]] tables only.
function readToml(text) {
  const root = new Map();
  const tables = { services: [], prefix_sets: [] };
  const fields = {
    root: ['schema', 'modified', 'expires', 'expires_after'],
    services: ['name', 'prefix_sets', 'exhaustive'],
    prefix_sets: ['name', 'exclusive', 'ipv4_prefixes', 'ipv6_prefixes']
  };
  let current = root;
  let allowed = fields.root;
  const lines = text.replace(/#[^\r\n]*/g, '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const table = /^\[\[\s*(services|prefix_sets)\s*\]\]$/.exec(lines[i]);
    if (table) {
      if (tables[table[1]].length >= maxNames) invalid();
      tables[table[1]].push(current = new Map());
      allowed = fields[table[1]];
      continue;
    }
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(lines[i]);
    if (!pair || !allowed.includes(pair[1]) || current.has(pair[1])) invalid();
    let raw = pair[2], value;
    if (raw.startsWith('[')) {
      while (!raw.endsWith(']') && i + 1 < lines.length) raw += lines[++i];
      value = JSON.parse(raw.replace(/,\s*\]$/, ']'));
      if (!Array.isArray(value) || !value.every(s => typeof s === 'string')) invalid();
    } else if (/^"[^"\\]*"$/.test(raw) || /^'[^']*'$/.test(raw)) value = raw.slice(1, -1);
    else if (raw === 'true' || raw === 'false') value = raw === 'true';
    else if (/^\d{1,10}$/.test(raw)) value = Number(raw);
    else if (/^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.test(raw) &&
      Number.isFinite(Date.parse(raw.replace(' ', 'T')))) value = { time: Date.parse(raw.replace(' ', 'T')) };
    else invalid();
    current.set(pair[1], value);
  }
  return { root, ...tables };
}

// SAIL -00: exclusivity belongs to a prefix set and exhaustiveness to a
// service, both false by default. Names are case-insensitive tokens.
function parseSail(text, service) {
  const { root, services, prefix_sets: sets } = readToml(text);
  const has = (map, k, test) => !map.has(k) || test(map.get(k));
  const isName = v => typeof v === 'string' && token.test(v);
  const isTime = v => typeof v?.time === 'number';
  const isFlag = v => typeof v === 'boolean';
  const isList = v => Array.isArray(v);
  if (root.get('schema') !== sailSchema || !isTime(root.get('modified')) ||
      root.has('expires') === root.has('expires_after') ||
      !has(root, 'expires', isTime) || !has(root, 'expires_after', Number.isInteger)) invalid();
  const named = new Map();
  for (const set of sets) {
    const name = set.get('name');
    if (!isName(name) || named.has(name.toLowerCase()) || !has(set, 'exclusive', isFlag) ||
        !has(set, 'ipv4_prefixes', isList) || !has(set, 'ipv6_prefixes', isList)) invalid();
    named.set(name.toLowerCase(), { set, users: new Set() });
  }
  const seen = new Set();
  let scope;
  for (const entry of services) {
    const name = entry.get('name');
    const refs = entry.get('prefix_sets') ?? [];
    if (!isName(name) || seen.has(name.toLowerCase()) || !has(entry, 'exhaustive', isFlag) ||
        !isList(refs) || refs.length > maxNames || !refs.every(r => named.has(String(r).toLowerCase()))) invalid();
    seen.add(name.toLowerCase());
    for (const ref of refs) named.get(ref.toLowerCase()).users.add(name.toLowerCase());
    if (name.toLowerCase() === service.toLowerCase()) scope = entry;
  }
  if (!scope) invalid();
  const prefixes = [];
  for (const { set, users } of named.values()) {
    for (const [key, bits] of [['ipv4_prefixes', 32], ['ipv6_prefixes', 128]]) {
      for (const ip of set.get(key) ?? []) {
        prefixes.push({ cidr: ip.includes('/') ? ip : `${ip}/${bits}`, services: users,
          exclusive: set.get('exclusive') === true, family: bits === 32 ? 4 : 6 });
      }
    }
  }
  const expires = root.has('expires') ? root.get('expires').time : undefined;
  const after = root.get('expires_after');
  return { prefixes, service: service.toLowerCase(), exhaustive: scope.get('exhaustive') === true,
    expires: checkedAt => expires ?? checkedAt + after * 1000 };
}

function addressBits(address, family) {
  if (family === 4) return address.split('.').reduce((value, octet) => value * 256n + BigInt(octet), 0n);
  let text = address;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const n = addressBits(dotted[1], 4);
    text = text.slice(0, -dotted[1].length) + (n >> 16n).toString(16) + ':' + (n & 0xffffn).toString(16);
  }
  const [head, tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return groups.reduce((value, group) => value * 65536n + BigInt('0x' + group), 0n);
}

// Prefixes are bounded to /16-/32 for IPv4 and /32-/128 outside ::/32 for
// IPv6, which keeps mapped and special IPv6 space out. Host bits are refused.
function parsePrefix(cidr, family) {
  const match = typeof cidr === 'string' && /^([^/]+)\/(\d{1,3})$/.exec(cidr);
  const kind = match && isIP(match[1]);
  if (!kind || (family && kind !== family) || match[1].includes('%')) throw new Error('Invalid network prefix');
  const bits = Number(match[2]);
  const width = kind === 4 ? 32 : 128;
  if (kind === 4 ? bits < 16 || bits > 32 : bits < 32 || bits > 128) throw new Error('Invalid network prefix length');
  const value = addressBits(match[1], kind);
  if (value % (1n << BigInt(width - bits)) !== 0n) throw new Error('Network prefix has host bits');
  if (kind === 6 && value >> 96n === 0n) throw new Error('Unsupported IPv6 prefix');
  return { address: match[1], bits, kind, key: `${kind}:${value}/${bits}`, rank: kind === 4 ? bits + 96 : bits };
}

// Equal prefixes merge by service union and logical OR of exclusivity, except
// that any JAFAR label withdraws it. Only the longest matching prefix governs,
// across both families.
function compile(document) {
  const { prefixes } = document;
  if (!Array.isArray(prefixes) || !prefixes.length || prefixes.length > maxPrefixes) {
    throw new Error('Invalid network prefix list');
  }
  const merged = new Map();
  for (const { cidr, services, exclusive, labelled = false, family } of prefixes) {
    const prefix = parsePrefix(cidr, family);
    const known = merged.get(prefix.key);
    if (known) {
      known.services = new Set([...known.services, ...services]);
      known.exclusive ||= exclusive;
      known.labelled ||= labelled;
    } else merged.set(prefix.key, { ...prefix, services: new Set(services), exclusive, labelled });
  }
  // Resolve service membership once per merged subnet. Lookup cost must not
  // scale with the number of distinct service labels in the publisher's list.
  const ranks = new Map();
  for (const prefix of merged.values()) {
    const groups = ranks.get(prefix.rank) ?? ranks.set(prefix.rank, new Map()).get(prefix.rank);
    const result = scoped(document, prefix);
    if (!groups.has(result)) groups.set(result, new BlockList());
    groups.get(result).addSubnet(prefix.address, prefix.bits, prefix.kind === 4 ? 'ipv4' : 'ipv6');
  }
  const ordered = Array.from(ranks).sort((a, b) => b[0] - a[0]).flatMap(([, groups]) => Array.from(groups));
  const outside = document.exhaustive ? 'mismatch' : 'unlisted';
  return (ip, type) => {
    for (const [result, list] of ordered) if (list.check(ip, type)) return result;
    return outside;
  };
}

function scoped(document, match) {
  if (match.services.has(document.service)) {
    return match.exclusive && !match.labelled && match.services.size === 1 ? 'matched' : 'shared';
  }
  return match.exclusive || document.exhaustive ? 'mismatch' : 'unlisted';
}

async function readBody(body) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error('Network feed exceeds byte limit');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
}

export function createNetworks(feeds, now = Date.now) {
  const services = new Map(Object.entries(feeds).map(([id, { url, format, service = id }]) =>
    [id, { url: String(url), parse: format === 'sail' ? parseSail : parseJafar, service: String(service) }]));
  const lifecycle = new AbortController();
  let pending;

  async function load(feed) {
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(5000)]);
    try {
      signal.throwIfAborted();
      const url = new URL(feed.url);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid network feed URL');
      const response = await fetch(url.href, { redirect: 'error', signal });
      if (!response.ok) {
        response.body?.cancel().catch(() => {});
        throw new Error('Network feed request failed');
      }
      const checkedAt = now();
      const httpExpiry = feedExpiry(response.headers, checkedAt);
      const text = await readBody(response.body);
      const document = feed.parse(text, feed.service);
      const lookup = compile(document);
      signal.throwIfAborted();
      const expiresAt = Math.min(httpExpiry, document.expires?.(checkedAt) ?? Infinity);
      feed.snapshot = { checkedAt, expiresAt, check: expiresAt <= checkedAt ? undefined : lookup };
      feed.failed = false;
    } catch {
      if (!lifecycle.signal.aborted) feed.failed = true;
    }
  }

  function refresh() {
    if (!pending && !lifecycle.signal.aborted) {
      pending = Promise.resolve().then(async () => {
        await Promise.all(Array.from(services.values(), load));
      }).finally(() => { pending = undefined; });
    }
    return pending ?? Promise.resolve();
  }

  function stateOf(feed) {
    if (!feed) return 'unavailable';
    if (!feed.snapshot) return feed.failed || lifecycle.signal.aborted ? 'unavailable' : 'loading';
    if (now() >= feed.snapshot.expiresAt) return 'stale';
    return feed.failed ? 'degraded' : 'ready';
  }

  const timer = setInterval(refresh, refreshInterval).unref();
  refresh();
  return {
    refresh,
    status() {
      return Object.fromEntries(Array.from(services, ([id, feed]) => {
        const status = { state: stateOf(feed) };
        if (feed.snapshot) status.checkedAt = feed.snapshot.checkedAt;
        if (feeds[id].shared) status.shared = true;
        return [id, status];
      }));
    },
    check(id, ip) {
      const family = typeof ip === 'string' && !ip.includes('%') && isIP(ip);
      if (!family) return 'no_address';
      const feed = services.get(id);
      const state = stateOf(feed);
      if (state === 'loading') return 'unavailable';
      if (state === 'unavailable' || state === 'stale') return state;
      return feed.snapshot.check(ip, family === 4 ? 'ipv4' : 'ipv6');
    },
    close() {
      clearInterval(timer);
      lifecycle.abort();
    }
  };
}

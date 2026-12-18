import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { maxBytes, parseLog, parseLogBytes } from '../observe-logs.mjs';

const cli = fileURLToPath(new URL('../observe-cli.mjs', import.meta.url));
const combined = '192.0.2.7 - private-user [10/Oct/2000:13:55:36 -0700] "GET /private-name?private-key=1 HTTP/1.1" 200 42 "https://example.org/private" "ChatGPT-User/1.0 private-header"';
const cloudflare = {
  EdgeStartTimestamp: '2025-06-13T12:00:00Z', ClientRequestMethod: 'GET', EdgeResponseStatus: 403,
  ClientRequestURI: '/private-name/private.jpg?private-key=1', ClientRequestUserAgent: 'GPTBot/1.2 private-header',
  CacheCacheStatus: 'HIT', ClientIP: '192.0.2.7', BotScore: 1, VerifiedBotCategory: 'private-category'
};

test('both log formats reject calendar rollovers before applying the timezone', async () => {
  const rows = [];
  for (const [local, iso] of [['31/Feb/2025', '2025-02-31'], ['31/Apr/2025', '2025-04-31'],
    ['29/Feb/2025', '2025-02-29'], ['29/Feb/2024', '2024-02-29']]) {
    rows.push(combined.replace('10/Oct/2000:13:55:36 -0700', `${local}:00:05:00 +0530`),
      JSON.stringify({ ...cloudflare, EdgeStartTimestamp: `${iso}T00:05:00.123456789+05:30` }));
  }
  rows.push(combined.replace('13:55:36', '24:00:00'),
    JSON.stringify({ ...cloudflare, EdgeStartTimestamp: '2025-04-30T24:00:00Z' }));
  const { imported, events } = await parseLog(rows);
  assert.deepEqual(events.map(e => new Date(e.at).toISOString()), ['2024-02-28T18:35:00.000Z', '2024-02-28T18:35:00.123Z']);
  assert.equal(imported.omissions.invalid, 8);
});

test('Cloudflare validates recognized fields and rejects mixed sites without echoing names', async () => {
  const row = overrides => JSON.stringify({ ...cloudflare, ClientRequestHost: 'private.example', ...overrides });
  const lines = [row({}), row({ ClientRequestHost: 'PRIVATE.EXAMPLE.' }), row({ ClientRequestHost: [] }),
    row({ ClientRequestHost: 'private.example/path' }), row({ ClientRequestPath: '/private\npath' }),
    row({ ClientRequestMethod: 'GET ' }), row({ ClientRequestUserAgent: 'GPTBot\r\nprivate' }),
    row({ EdgeResponseStatus: '200' }), row({ CacheCacheStatus: {} })];
  const result = await parseLog(lines);
  assert.equal(result.imported.omissions.invalid, 7);
  assert.deepEqual(result.events.map(e => e.destination), ['resource', 'resource']);
  assert.doesNotMatch(JSON.stringify(result), /private|192\.0\.2\.7/);
  for (const follow of [false, true]) {
    await assert.rejects(parseLog([...lines, row({ ClientRequestHost: 'other.private.example' })], { follow }),
      error => /one host/.test(error.message) && !/private/.test(error.message));
  }
});

test('common logs retain counts without inventing clients, and nginx combined may append forwarded addresses', async () => {
  const common = combined.split(' "https:')[0];
  const { events, imported } = await parseLog([common, combined + ' "192.0.2.7, 192.0.2.8"']);
  assert.deepEqual(events.map(e => [e.route, e.confidence]), [['unmapped', 'unknown'], ['unmapped', 'declared']]);
  assert.equal(imported.missingAgent, 1);
  assert.doesNotMatch(JSON.stringify(events), /private|192\.0\.2/);
});

function logFile(t, contents) {
  const dir = mkdtempSync(join(tmpdir(), 'observe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'private-file.log');
  writeFileSync(path, contents);
  return path;
}

async function dashboard(t, path, ...flags) {
  const child = spawn(process.execPath, [cli, path, '--port', '0', ...flags], { timeout: 15000 });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode) return;
    const closed = once(child, 'close');
    child.kill();
    await closed;
  });
  let out = '', errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    out += chunk;
    if (out.includes('Password:')) break;
  }
  assert.match(out, /Dashboard: http:\/\/127\.0\.0\.1:\d+\/_observe/, errors);
  assert.doesNotMatch(out + errors, /private|192\.0\.2\.7/);
  const url = out.match(/Dashboard: (\S+)/)[1];
  const username = out.match(/Username: (\S+)/)[1];
  const password = out.match(/Password: (\S+)/)[1];
  const authorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
  const get = (suffix, headers = {}, method = 'GET') => fetch(url + suffix, { headers: { authorization, ...headers }, method });
  return { get, url, password, out };
}

test('combined log opens a private, immutable report with no site or stored visitor data', async t => {
  const lines = [combined, 'private junk', combined.replace('/private-name', '/robots.txt'),
    combined.replace('/private-name', '/_observe/data'), 'x'.repeat(65537)].join('\r\n');
  const path = logFile(t, lines);
  const { url, get, password } = await dashboard(t, path);
  assert.equal(readFileSync(path, 'utf8'), lines);
  for (const suffix of ['', '/data', '/dashboard.css', '/dashboard.js', '/report.js']) {
    const denied = await fetch(url + suffix);
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get('www-authenticate'), /^Basic /);
    const allowed = await get(suffix);
    assert.equal(allowed.status, 200);
    assert.match(allowed.headers.get('cache-control'), /no-store/);
    assert.ok(!(await allowed.text()).includes(password));
  }
  assert.equal((await get('/data', { authorization: 'Basic wrong' })).status, 401);
  assert.equal((await get('/data', { origin: 'https://example.org' })).status, 403);
  const [foreignHost] = await once(httpGet(url + '/data', { headers: { host: 'example.org' } }), 'response');
  foreignHost.resume();
  assert.equal(foreignHost.statusCode, 403);
  assert.equal((await get('/test', { origin: new URL(url).origin }, 'POST')).status, 405);
  assert.equal((await get('/events', {}, 'POST')).status, 405);
  const data = await (await get('/data')).json();
  assert.deepEqual(data.config.imported, { format: 'combined', skipped: 3, truncated: false,
    omissions: { invalid: 1, excluded: 1, oversized: 1 } });
  assert.equal(data.now, Date.parse('2000-10-10T20:55:36Z'));
  assert.deepEqual(data.events.map(e => [e.source, e.kind, e.route, e.resource, e.confidence, e.status]), [
    ['log', 'request', 'unmapped', undefined, 'declared', 200],
    ['log', 'resource', 'unmapped', 'robots', 'declared', 200]
  ]);
  assert.equal(data.config.session, false);
  assert.doesNotMatch(JSON.stringify(data.events), /session/);
  assert.doesNotMatch(JSON.stringify(data), /private|192\.0\.2\.7|ChatGPT-User\/1\.0|receipt/);
  appendFileSync(path, '\n' + combined);
  assert.deepEqual(await (await get('/data')).json(), data);
  const busy = spawnSync(process.execPath, [cli, path, '--port', new URL(url).port], { encoding: 'utf8', timeout: 5000 });
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /Port in use/);
  assert.doesNotMatch(busy.stdout, /Password:/);
});

test('following an access log sees appends and rotation without summing snapshots or persisting raw data', async t => {
  const path = logFile(t, '');
  const { get, out } = await dashboard(t, path, '--follow');
  assert.match(out, /Waiting for log entries/);
  const read = async () => (await get('/data')).json();
  assert.equal((await read()).events.length, 0);
  appendFileSync(path, combined + '\n');
  const first = await read();
  assert.equal(first.config.imported.follow, true);
  assert.deepEqual(first.events.map(e => e.service), ['openai_user']);
  appendFileSync(path, combined.replace('ChatGPT-User', 'GPTBot') + '\n');
  assert.deepEqual((await read()).events.map(e => e.service), ['openai_user', 'openai_training']);
  assert.equal((await read()).events.length, 2);
  renameSync(path, path + '.1');
  assert.equal((await get('/data')).status, 503);
  writeFileSync(path, gzipSync(combined));
  const compressed = await get('/data');
  assert.equal(compressed.status, 503);
  assert.match(await compressed.text(), /Omit --follow/);
  writeFileSync(path, ['one', 'two'].map(id => JSON.stringify({ ...cloudflare, ClientRequestHost: `${id}.private` })).join('\n'));
  const mixed = await get('/data');
  assert.equal(mixed.status, 503);
  assert.doesNotMatch(await mixed.text(), /private|192\.0\.2\.7/);
  writeFileSync(path, JSON.stringify(cloudflare));
  const rotated = await read();
  assert.deepEqual(rotated.events.map(e => e.resource), ['image']);
  assert.doesNotMatch(JSON.stringify(rotated), /private|192\.0\.2\.7/);
});

test('follow keeps complete boundary lines, skips partial rows and resets on truncation', async t => {
  const path = logFile(t, '\n' + combined + '\n');
  truncateSync(path, maxBytes + 1);
  const { get } = await dashboard(t, path, '--follow');
  const read = async () => (await get('/data')).json();
  const aligned = await read();
  assert.equal(aligned.config.imported.truncated, true);
  assert.equal(aligned.config.imported.omissions.oversized, 1);
  assert.equal(aligned.events.length, 1);
  writeFileSync(path, 'X' + combined + '\n');
  truncateSync(path, maxBytes + 1);
  assert.equal((await read()).events.length, 0);
  truncateSync(path, 0);
  assert.equal((await read()).config.imported.truncated, false);
  appendFileSync(path, combined + '\r\n' + combined.replace('ChatGPT-User', 'GPTBot'));
  assert.deepEqual((await read()).events.map(e => e.service), ['openai_user', 'openai_training']);
});

test('gzip snapshots use the same private parser in the CLI and offline', async t => {
  const bytes = gzipSync(combined + '\r\n' + JSON.stringify(cloudflare));
  const path = logFile(t, bytes);
  renameSync(path, path + '.gz');
  const { get } = await dashboard(t, path + '.gz');
  const data = await (await get('/data')).json();
  const offline = await parseLogBytes(new Uint8Array(bytes));
  assert.deepEqual(data.events, JSON.parse(JSON.stringify(offline.events)));
  assert.deepEqual(data.events.map(e => e.service), ['openai_user', 'openai_training']);
  assert.doesNotMatch(JSON.stringify(data), /private|192\.0\.2\.7/);
});

test('gzip checks the full decompressed size and trailer even beyond the snapshot limit', async () => {
  const log = Buffer.alloc(maxBytes + 1, 32);
  log.write((combined + '\n').repeat(10001));
  const compressed = gzipSync(log, { level: 1 });
  await assert.rejects(parseLogBytes(log), /Split the log/);
  await assert.rejects(parseLogBytes(compressed), /32 MiB after decompression/);
  const incomplete = gzipSync(log.subarray(0, 2000000)).subarray(0, -3);
  await assert.rejects(parseLogBytes(incomplete), /Cannot read gzip/);
});

test('Cloudflare HTTP JSONL keeps cache codes and resource classes without trusting IP or bot fields', async t => {
  const rows = [cloudflare, { ...cloudflare, EdgeStartTimestamp: 1700000000123000000, ClientRequestPath: '/',
    ClientRequestUserAgent: '', CacheCacheStatus: 'private-cache' },
  { ...cloudflare, EdgeStartTimestamp: 'bad' }, { ...cloudflare, ClientRequestMethod: ['GET'] },
  { ...cloudflare, EdgeResponseStatus: 999 }, { ...cloudflare, ClientRequestUserAgent: {} }];
  const path = logFile(t, rows.map(row => JSON.stringify(row)).join('\n') + '\n{broken');
  const { get } = await dashboard(t, path);
  const data = await (await get('/data')).json();
  assert.deepEqual(data.config.imported, { format: 'cloudflare', skipped: 5, truncated: false, missingAgent: 1,
    omissions: { invalid: 5, excluded: 0, oversized: 0 } });
  assert.deepEqual(data.events.map(e => [e.at, e.status, e.resource, e.cache, e.actor, e.confidence]), [
    [1700000000123, 403, undefined, undefined, 'unknown', 'unknown'],
    [Date.parse(cloudflare.EdgeStartTimestamp), 403, 'image', 'hit', 'crawler', 'declared']
  ]);
  assert.equal(data.config.session, false);
  assert.doesNotMatch(JSON.stringify(data.events), /session/);
  assert.doesNotMatch(JSON.stringify(data), /private|192\.0\.2\.7|GPTBot\/1\.2|receipt|BotScore/);
});

test('content named health survives import while the actual health endpoint is excluded', async t => {
  const path = logFile(t, ['/health', '/articles/health', '/products/ready', '/articles/metrics'].map(
    route => combined.replace('/private-name', route)).join('\n'));
  const { get } = await dashboard(t, path);
  const data = await (await get('/data')).json();
  assert.equal(data.events.length, 3);
  assert.equal(data.config.imported.omissions.excluded, 1);
  assert.doesNotMatch(JSON.stringify(data), /articles|products/);
});

test('reports a partial snapshot when the entry limit is reached', async t => {
  const path = logFile(t, (combined + '\n').repeat(10001));
  const { get, out } = await dashboard(t, path);
  assert.match(out, /Truncated/);
  const data = await (await get('/data')).json();
  assert.equal(data.events.length, 10000);
  assert.equal(data.config.imported.truncated, true);
});

test('help, bad input and size limits give actionable messages without disclosing paths or log contents', t => {
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 5000 });
  const help = run('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /agentvisa-observe <file>/);
  const path = logFile(t, 'private data');
  function rejects(message, ...args) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr + result.stdout, /private|Password:|at file:/);
  }
  rejects(/one log file/);
  rejects(/--port/, path, '--port', '65536');
  rejects(/not found/, path + '.missing');
  rejects(/Cloudflare HTTP JSONL/, path);
  rejects(/regular log file/, join(path, '..'));
  writeFileSync(path, '');
  rejects(/empty/, path);
  writeFileSync(path, JSON.stringify([cloudflare]));
  rejects(/one JSON object per line/, path);
  writeFileSync(path, JSON.stringify({ ...cloudflare, EdgeStartTimestamp: '2025-02-31T00:00:00Z' }));
  rejects(/EdgeStartTimestamp/, path);
  writeFileSync(path, gzipSync(combined));
  rejects(/Omit --follow/, path, '--follow');
  writeFileSync(path + '.gz', 'private data');
  rejects(/Cannot read gzip/, path + '.gz');
  rejects(/Omit --follow/, path + '.gz', '--follow');
  truncateSync(path, 32 * 1024 * 1024 + 1);
  rejects(/Split the log/, path);
});

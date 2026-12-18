#!/usr/bin/env node
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { createObserver } from './observe.mjs';
import { isGzip, LogError, maxBytes, maxEvents, maxMiB, parseLog, parseLogBytes } from './observe-logs.mjs';

const help = `Usage: agentvisa-observe <file> [--follow] [--trusted-edge] [--port <number>]

Open a read-only snapshot at 127.0.0.1 with a new password. Nothing is
uploaded or saved. Stop with Ctrl+C to discard the snapshot.

  agentvisa-observe access.log
  agentvisa-observe access.log --follow
  agentvisa-observe cloudflare.jsonl.gz --port 8080

Use one site's Apache/nginx combined or common logs, or Cloudflare HTTP JSONL with
EdgeStartTimestamp, ClientRequestMethod, ClientRequestPath or ClientRequestURI,
numeric EdgeResponseStatus and optional ClientRequestUserAgent, ClientRequestHost
and CacheCacheStatus. Include user agents to see client names.
Plain text or gzip (.gz), up to ${maxMiB} MiB before and after decompression.
The first ${maxEvents} valid entries are shown.
Malformed or excluded lines and lines over 64 KiB are skipped.
IP addresses never verify a claim. No visits are inferred.

  --follow         Plain text only. Refresh reads the last ${maxMiB} MiB,
                   up to ${maxEvents} recent entries. The file can start empty.
                   A rotated file replaces the previous report.
  --trusted-edge   Only for Cloudflare exports you control. Keep coarse codes
                   for BotScore, VerifiedBotCategory, JA4 and an optional
                   operator-normalized BotManagementDecision.
                   Raw values are discarded. Codes never verify an identity.
  --port 0-65535   Choose a loopback port (default 0 picks a free port)
  -h, --help       Show this help`;

function options() {
  let args;
  try {
    args = parseArgs({ allowPositionals: true, options: {
      help: { type: 'boolean', short: 'h' }, port: { type: 'string', default: '0' }, follow: { type: 'boolean' },
      'trusted-edge': { type: 'boolean' }
    } });
  } catch { throw new LogError('Invalid arguments. See agentvisa-observe --help.'); }
  if (args.values.help) return;
  if (args.positionals.length !== 1) throw new LogError('Supply one log file. See agentvisa-observe --help.');
  const { port } = args.values;
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new LogError('Use --port with an integer from 0 to 65535.');
  return { path: args.positionals[0], port: Number(port), follow: args.values.follow, trustedEdge: args.values['trusted-edge'] === true };
}

// Follow reads a bounded window backwards. Never append overlapping snapshots
// or treat the partial first line of a large file as a complete request.
function* recentLines(bytes, partial) {
  let end = bytes.length;
  for (let start = end - 1; start >= 0; start--) {
    if (bytes[start] !== 10 && bytes[start] !== 13) continue;
    if (end > start + 1) yield bytes.toString('utf8', start + 1, end);
    end = start;
  }
  if (!partial && end) yield bytes.toString('utf8', 0, end);
}

async function importLog({ path, follow, trustedEdge }) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new LogError('Choose a regular log file.');
    const partial = stat.size > maxBytes;
    if (partial && !follow) throw new LogError(`Split the log into files of at most ${maxMiB} MiB each.`);
    const gzip = /\.gz$/i.test(path);
    if (follow) {
      const header = Buffer.alloc(2);
      await file.read(header, 0, 2, 0);
      if (gzip || isGzip(header)) {
        throw new LogError('Gzip is for snapshots only. Omit --follow or follow a plain text log.');
      }
    }
    // Inspect one preceding byte to keep a complete line starting exactly at the window boundary.
    const offset = partial ? stat.size - maxBytes - 1 : 0;
    const bytes = Buffer.alloc(stat.size - offset);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, offset + length);
      if (!bytesRead) throw new LogError('The log changed while reading. Try again after rotation.');
      length += bytesRead;
    }
    if (follow) return await parseLog(recentLines(bytes, partial), { follow, partial, trustedEdge });
    return await parseLogBytes(bytes, gzip, { trustedEdge });
  } finally { await file.close(); }
}

function feedback(error) {
  if (error instanceof LogError) return error.message;
  return {
    EADDRINUSE: 'Port in use. Omit --port to pick a free port.',
    ENOENT: 'Log file not found. Check the file path.',
    EACCES: 'Permission denied. Check file access and try an unprivileged port.'
  }[error.code] ?? 'Cannot open the file or dashboard. See --help.';
}

async function main() {
  const args = options();
  if (!args) return console.log(help);
  const { events, imported } = await importLog(args);
  const server = createServer();
  server.listen(args.port, '127.0.0.1');
  await once(server, 'listening');
  const { origin, host } = new URL(`http://127.0.0.1:${server.address().port}`);
  const password = randomBytes(18).toString('base64url');
  const expected = Buffer.from('Basic ' + Buffer.from('observe:' + password).toString('base64'));
  // The HTTP handler authenticates both the snapshot and the observer's assets.
  // Never let dashboard requests become observations or reach the setup test.
  const observer = createObserver({
    site: args.follow ? 'Access log' : 'Log snapshot', origin, database: ':memory:', maxEvents,
    include: () => false, authorize: () => true
  });
  function report({ events, imported }) {
    const data = observer.read();
    data.config.imported = imported;
    data.now = events.at(-1)?.at ?? Date.now();
    data.events = events;
    return Buffer.from(JSON.stringify(data));
  }
  const snapshot = args.follow ? null : report({ events, imported });
  let pending, warning;
  server.on('request', (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin) ||
      ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) return res.writeHead(403).end();
    const credentials = Buffer.from(req.headers.authorization ?? '');
    if (credentials.length !== expected.length || !timingSafeEqual(credentials, expected)) {
      return res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="AgentVisa Observe"' }).end();
    }
    if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end();
    if (URL.canParse(req.url, origin) && new URL(req.url, origin).pathname === '/_observe/data') {
      const send = bytes => res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(bytes);
      if (snapshot) return send(snapshot);
      pending ??= importLog(args).then(report).finally(() => { pending = undefined; });
      return pending.then(bytes => {
        warning = undefined;
        send(bytes);
      }, error => {
        const reason = feedback(error);
        if (warning !== reason) console.error(`agentvisa-observe: ${reason} Refresh to retry.`);
        warning = reason;
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }).end(reason);
      });
    }
    if (!observer.handle(req, res)) res.writeHead(404).end();
  });
  console.log(`Imported ${events.length} entries (${imported.format}), skipped ${imported.skipped}.`);
  if (imported.skipped) {
    const { invalid, excluded, oversized } = imported.omissions;
    console.log(`Skipped: ${invalid} invalid, ${excluded} excluded, ${oversized} over 64 KiB.`);
  }
  if (args.trustedEdge) console.log(`Trusted edge codes on ${events.filter(e => e.edgeEvidence).length} entries. They never verify an identity.`);
  if (imported.missingAgent) console.log(`Missing user agent on ${imported.missingAgent} requests. Include it for client names.`);
  if (!events.length) console.log('Waiting for log entries. Check the format with --help if requests are missing.');
  if (args.follow) console.log(`Following the current file. Refresh shows up to ${maxEvents} recent entries from the last ${maxMiB} MiB.`);
  else if (imported.truncated) console.log(`Truncated at ${maxEvents} entries. Split the file to see the rest.`);
  console.log(`Dashboard: ${origin}/_observe\nUsername: observe\nPassword: ${password}\nStop with Ctrl+C to discard the snapshot.`);
}

main().catch(error => {
  console.error('agentvisa-observe: ' + feedback(error));
  process.exitCode = 1;
});

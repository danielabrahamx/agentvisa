import { createHmac, createSecretKey, randomBytes } from 'node:crypto';

const hour = 3_600_000;
export const validSession = id => typeof id === 'string' && id.length <= 256 && id.trim().length > 0;

export function openStore({ database, site, origin, retentionDays, maxEvents, now }) {
  const health = { dropped: 0, rejected: 0, evicted: 0, duplicates: 0, storage: 'unavailable' };
  let db, existsStmt, expireStmt, countStmt, evictStmt, insertStmt, selectStmt, arrays, key, scheduled, soon = false;
  const queue = new Map();
  // Share a revocable handle only while requests use the same rotating digest.
  const active = new Map();
  const digest = (...parts) => createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex').slice(0, 32);
  // A shopper's requests in one rotation share a digest, and an HMAC per request dominated capture time.
  // The bounded cache lives in process memory only and is emptied by forget() and close().
  const sessions = new Map();
  function session(id, at) {
    if (!key || !validSession(id)) return undefined;
    const rotation = Math.floor(at / (8 * hour)), cached = rotation + ' ' + id;
    let hash = sessions.get(cached);
    if (hash === undefined) {
      if (sessions.size >= 1024) sessions.clear();
      sessions.set(cached, hash = digest('visit', rotation, id));
    }
    return hash;
  }
  const cutoff = () => now() - retentionDays * 24 * hour;
  function trim() {
    const excess = countStmt.get().n - maxEvents;
    if (excess > 0) health.evicted += evictStmt.run(excess).changes;
  }
  function prune() {
    expireStmt.run(cutoff());
    trim();
  }
  function flush() {
    clearTimeout(scheduled);
    scheduled = undefined;
    soon = false;
    if (!db || !queue.size) return;
    try {
      db.exec('BEGIN IMMEDIATE');
      const minAt = cutoff();
      expireStmt.run(minAt);
      let attempted = 0, inserted = 0;
      for (const row of queue.values()) {
        if (row[1] < minAt) continue;
        attempted++;
        inserted += insertStmt.run(...row).changes;
      }
      trim();
      db.exec('COMMIT');
      health.duplicates += attempted - inserted;
      health.storage = 'ready';
    } catch {
      try { db.exec('ROLLBACK'); } catch { /* No transaction on a busy writer. */ }
      health.dropped += queue.size;
      health.storage = 'write failed';
    } finally { queue.clear(); }
  }
  function cleanup() {
    if (!db) return;
    try { prune(); } catch { health.storage = 'cleanup failed'; }
  }
  function stored(event) {
    if (!existsStmt) return false;
    try { return Boolean(existsStmt.get(event.id, cutoff())); }
    catch { return false; }
  }
  const capacity = event => event.source === 'server' || event.receipt ? 1024 : 510;
  const queued = event => {
    const existing = queue.get(event.id);
    return Boolean(existing && existing[1] >= cutoff());
  };
  // Server rows carry a fresh random UUID, so only imported and browser rows need the database lookup.
  const duplicate = event => queued(event) || event.source !== 'server' && stored(event);
  // One transaction per batch, not per request: a commit and its WAL checkpoints cost far more than an insert.
  // Rows reach SQLite within one second or at 256 queued rows, below both queue caps.
  // read(), forget() and close() write queued rows first. Rows are encoded here, so a batch costs little.
  function enqueue(event) {
    queue.set(event.id, [event.id, event.at, event.session ?? null, event.receipt ?? null, JSON.stringify(event)]);
    if (queue.size >= 256 && !soon) {
      clearTimeout(scheduled);
      scheduled = setTimeout(flush, 0);
      soon = true;
    } else scheduled ??= setTimeout(flush, 1000);
  }
  function append(event) {
    if (!db) { health.dropped++; return false; }
    if (duplicate(event)) { health.duplicates++; return true; }
    if (!queue.has(event.id) && queue.size >= capacity(event)) { health.dropped++; return false; }
    enqueue(event);
    return true;
  }
  function appendBatch(events) {
    if (!events.length) return true;
    if (!db) { health.dropped += events.length; return false; }
    const additions = new Map();
    const batchReceipts = new Set();
    for (const event of events) {
      if (duplicate(event) || additions.has(event.id) || batchReceipts.has(event.receipt)) continue;
      additions.set(event.id, event);
      if (event.receipt) batchReceipts.add(event.receipt);
    }
    if (!additions.size) {
      health.duplicates += events.length;
      return true;
    }
    if (queue.size + additions.size > capacity(events[0])) {
      health.dropped += additions.size;
      return false;
    }
    health.duplicates += events.length - additions.size;
    for (const event of additions.values()) enqueue(event);
    return true;
  }
  let timer;
  try {
    const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
    if (!DatabaseSync) {
      health.sqliteUnavailable = true;
      throw new Error('Built-in SQLite unavailable');
    }
    db = new DatabaseSync(database);
    db.exec(`CREATE TABLE IF NOT EXISTS observation_site (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), site TEXT, origin TEXT, secret BLOB)`);
    db.prepare('INSERT OR IGNORE INTO observation_site VALUES(1,?,?,?)').run(site, origin, randomBytes(32));
    const binding = db.prepare('SELECT * FROM observation_site').get();
    if (binding.site !== site || binding.origin !== origin) {
      health.bindingMismatch = true;
      throw new Error('site mismatch');
    }
    // A native key object avoids re-importing the secret on every digest.
    try { key = createSecretKey(binding.secret); } catch { key = binding.secret; }
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;
      PRAGMA journal_size_limit=4194304;
      CREATE TABLE IF NOT EXISTS observations (
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, session TEXT, receipt TEXT UNIQUE, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS observed_at ON observations(at);
      CREATE INDEX IF NOT EXISTS observed_session ON observations(session) WHERE session IS NOT NULL`);
    existsStmt = db.prepare('SELECT 1 FROM observations WHERE id = ? AND at >= ?');
    expireStmt = db.prepare('DELETE FROM observations WHERE at < ?');
    countStmt = db.prepare('SELECT count(*) AS n FROM observations');
    evictStmt = db.prepare(`DELETE FROM observations WHERE rowid IN
      (SELECT rowid FROM observations ORDER BY at, rowid LIMIT ?)`);
    insertStmt = db.prepare('INSERT OR IGNORE INTO observations(id, at, session, receipt, payload) VALUES (?,?,?,?,?)');
    selectStmt = db.prepare('SELECT payload FROM observations WHERE at >= ? ORDER BY at, rowid');
    // Array rows skip an object per event on a full read (Node 22.16 and later).
    arrays = typeof selectStmt.setReturnArrays === 'function';
    if (arrays) selectStmt.setReturnArrays(true);
    prune();
    timer = setInterval(cleanup, hour).unref();
    health.storage = 'ready';
  } catch {
    existsStmt = undefined;
    db?.close();
    db = undefined;
  }
  return {
    health, digest, session,
    // Called after a browser batch's response: write a partial batch there, off shop requests' path.
    settle() { if (queue.size >= 64) flush(); },
    hold(hash) {
      if (!hash) return;
      const link = active.get(hash) ?? { session: hash, count: 0 };
      link.count++;
      active.set(hash, link);
      return link;
    },
    release(link) {
      if (link && !link.forgotten && --link.count === 0) active.delete(link.session);
    },
    append, appendBatch,
    read() {
      flush();
      cleanup();
      if (!db) return [];
      try {
        return selectStmt.all(cutoff()).map(row => JSON.parse(arrays ? row[0] : row.payload));
      } catch { health.storage = 'read failed'; return []; }
    },
    forget(id) {
      if (!db || !validSession(id)) return false;
      flush();
      sessions.clear();
      try {
        db.exec('BEGIN IMMEDIATE');
        const remove = db.prepare('DELETE FROM observations WHERE session=?');
        const at = now();
        // An imported timestamp may be up to one minute into the next rotation.
        for (let i = -1; i <= retentionDays * 3 + 1; i++) {
          const hash = digest('visit', Math.floor((at - i * 8 * hour) / (8 * hour)), id);
          const link = active.get(hash);
          if (link) {
            link.forgotten = true;
            active.delete(hash);
          }
          remove.run(hash);
        }
        db.exec('COMMIT');
        return true;
      } catch {
        try { db.exec('ROLLBACK'); } catch { /* No transaction. */ }
        return false;
      }
    },
    close() { clearInterval(timer); active.clear(); sessions.clear(); flush(); existsStmt = undefined; db?.close(); db = undefined; }
  };
}

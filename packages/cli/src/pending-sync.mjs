// Stop hooks may run in different processes. A single durable row coalesces turns;
// acknowledging its revision can never delete a turn queued during an upload.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readJsonSafe, writeJsonAtomic } from '../../core/src/fs-json.mjs';
import { loadSqliteSync } from '../../core/src/quiet-sqlite-warning.mjs';
import { withSqliteFileLock } from '../../core/src/quota.mjs';
import { claimAutoSyncSlot, resolveSyncIntervalSeconds } from '../../core/src/sync-interval.mjs';
import { AGY_FAMILY_VERSION } from '../../core/src/version.mjs';
import { compareSemver, safeVersion } from '../../core/src/version-recovery.mjs';

const resolveStateDir = (home, stateDir = '') => stateDir || join(home, '.config', 'agy-family');

export function hasHttpProxyEnv(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  return [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy].some(
    (v) => typeof v === 'string' && v.trim() !== '',
  );
}

export function supportsNodeUseEnvProxy() {
  return Boolean(process.allowedNodeEnvironmentFlags?.has?.('--use-env-proxy'));
}

export function withNodeEnvProxy(env = process.env) {
  if (!env || typeof env !== 'object') return env;
  if (env.NODE_USE_ENV_PROXY !== undefined) return env;
  if (!hasHttpProxyEnv(env) || !supportsNodeUseEnvProxy()) return env;
  return { ...env, NODE_USE_ENV_PROXY: '1' };
}

function lastSyncErrorPath(home, stateDir = '') {
  return join(resolveStateDir(home, stateDir), 'last-sync-error.json');
}

function sanitizeSyncErrorMessage(raw) {
  return String(raw || '')
    .replace(/\b(?:https?|socks\d*):\/\/\S+/gi, '[URL]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:agf|adm|agt|ags)_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

// Node fetch may wrap a socket or TLS error in both a cause and an
// AggregateError. Never copy their messages (private hosts, proxy URLs).
function syncErrorCode(error, depth = 0) {
  if (!error || typeof error !== 'object' || depth > 4) return '';
  if (typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(error.code)) return error.code;
  if (/^[1-5]\d\d$/.test(error.status)) return 'HTTP_' + error.status;
  const cause = syncErrorCode(error.cause, depth + 1);
  if (cause) return cause;
  if (Array.isArray(error.errors)) {
    for (const entry of error.errors.slice(0, 4)) {
      const code = syncErrorCode(entry, depth + 1);
      if (code) return code;
    }
  }
  return '';
}

export function recordLastSyncError({ home = homedir(), stateDir = '', error = '', code = '', now = Date.now() } = {}) {
  code = syncErrorCode({ code }) || syncErrorCode(error);
  let message = sanitizeSyncErrorMessage(error?.message || error);
  if (!message) return;
  if (code && !message.includes(code)) message = (code + ': ' + message).slice(0, 240);
  try {
    writeJsonAtomic(
      lastSyncErrorPath(home, stateDir),
      {
        message,
        ...(code ? { code: String(code).slice(0, 48) } : {}),
        at: now,
      },
      { mode: 0o600, pretty: false },
    );
  } catch {
    // Non-fatal on read-only filesystem.
  }
}

export function clearLastSyncError({ home = homedir(), stateDir = '' } = {}) {
  try {
    const fp = lastSyncErrorPath(home, stateDir);
    if (existsSync(fp)) rmSync(fp, { force: true });
  } catch {
    // Non-fatal.
  }
}

export function readLastSyncError({ home = homedir(), stateDir = '' } = {}) {
  const data = readJsonSafe(lastSyncErrorPath(home, stateDir));
  if (!data || typeof data !== 'object' || !data.message) return null;
  return {
    message: sanitizeSyncErrorMessage(data.message),
    code: typeof data.code === 'string' ? data.code : '',
    at: Number(data.at) || 0,
  };
}

export function openLocalDb(home, name, stateDir = '', { readOnly = false } = {}) {
  const { DatabaseSync } = loadSqliteSync();
  const dir = resolveStateDir(home, stateDir);
  if (!readOnly) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const path = join(dir, name);
  const db = readOnly ? new DatabaseSync(path, { readOnly: true, timeout: 1000 }) : new DatabaseSync(path);
  if (!readOnly) {
    try {
      chmodSync(path, 0o600);
    } catch {
      // Ignore chmod failures on non-POSIX systems.
    }
  }
  return db;
}

// No network or asynchronous work inside a queue transaction.
function queue(home, create, fn, stateDir = '') {
  const dir = resolveStateDir(home, stateDir);
  if (!create && !existsSync(join(dir, 'pending-sync.db'))) return;
  const db = openLocalDb(home, 'pending-sync.db', dir);
  try {
    db.exec(`PRAGMA busy_timeout=2000; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY CHECK (id = 1), scope TEXT,
        revision TEXT, worker TEXT, pid INTEGER, lease_until INTEGER DEFAULT 0, failures INTEGER DEFAULT 0, retry_at INTEGER DEFAULT 0)`);
    const result = fn(db, db.prepare('SELECT * FROM pending WHERE id = 1').get());
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

export function inspectPendingSyncQueue({ home = homedir(), stateDir = '', now = Date.now() } = {}) {
  const dir = resolveStateDir(home, stateDir);
  const dbPath = join(dir, 'pending-sync.db');
  if (!existsSync(dbPath)) return null;
  let db;
  try {
    db = openLocalDb(home, 'pending-sync.db', dir, { readOnly: true });
    const row = db.prepare('SELECT * FROM pending WHERE id = 1').get();
    if (!row) return null;
    const workerAlive = Boolean(row.lease_until > now && alive(row.pid));
    return {
      queued: true,
      failures: Number(row.failures) || 0,
      retryAt: Number(row.retry_at) || 0,
      workerAlive,
      pid: row.pid ? Number(row.pid) : null,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function cancelPendingSync(home = homedir(), { stateDir = '' } = {}) {
  clearLastSyncError({ home, stateDir });
  queue(home, false, (db) => db.exec('DELETE FROM pending'), stateDir);
}

export function pendingScope(cfg) {
  if (!cfg?.url || !cfg.token) return null;
  return cfg.syncScope || createHash('sha256').update(JSON.stringify([cfg.url.replace(/\/+$/, ''), cfg.token])).digest('hex');
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Keep proxy URLs, credentials and bypass lists out of the process arguments and queue.
function proxyFingerprint(env, salt) {
  const config = env.NODE_USE_ENV_PROXY === '0' ? ['0'] : [
    env.NODE_USE_ENV_PROXY, env.HTTP_PROXY, env.http_proxy, env.HTTPS_PROXY, env.https_proxy, env.NO_PROXY, env.no_proxy,
  ];
  return createHash('sha256').update(salt).update(JSON.stringify(config)).digest('hex').slice(0, 32);
}

// The opaque worker token fences every renewal, upload and ACK. Rotate old
// UUID-only workers once and never steal a live newer installation's lease.
function shouldWake(row, scope, replaceOnly, env, enqueue) {
  if (!row || row.scope !== scope) return false;
  if (!(row.lease_until > Date.now()) || !alive(row.pid)) return !replaceOnly;
  const [rawVersion, salt, fingerprint] = (row.worker || '').split(':');
  const version = safeVersion(rawVersion);
  if (!version) return true;
  const order = compareSemver(version, AGY_FAMILY_VERSION);
  if (order !== 0) return order < 0;
  // Stop is authoritative for its launcher. An unrelated CLI invocation
  // should only interrupt the current version if it is already failing.
  return (enqueue || row.failures > 0) && (!salt || fingerprint !== proxyFingerprint(env, salt));
}

// npm may temporarily expose only part of an update. Check the release
// generated by bump-version.mjs against the manifest without importing it.
// Otherwise each new process could start another copy of the old runtime.
export function installedCliVersion() {
  const version = safeVersion(readJsonSafe(new URL('../../../package.json', import.meta.url))?.version);
  if (!version) return '';
  try {
    const source = readFileSync(new URL('../../core/src/version.mjs', import.meta.url), 'utf8');
    const runtime = source.match(/^export\s+const\s+AGY_FAMILY_VERSION\s*=\s*['"]([^'"]+)['"]/m);
    return runtime?.[1] === version ? version : '';
  } catch {
    return '';
  }
}

function startWorker(db, { cliPath, membershipId, executable = process.execPath, spawnFn = spawn, env = withNodeEnvProxy(),
  version = AGY_FAMILY_VERSION, enqueue, noProbe }) {
  const salt = randomUUID();
  const worker = [version, salt, proxyFingerprint(env, salt)].join(':');
  const args = [cliPath, 'drain-pending', worker];
  if (membershipId) args.push(membershipId);
  if (noProbe) args.push('--no-probe');
  try {
    const child = spawnFn(executable, args, {
      detached: true, stdio: 'ignore', windowsHide: true,
      env: { ...env, AGY_FAMILY_WAKE_REASON: enqueue ? 'stop' : 'retry' },
    });
    child.on?.('error', () => {});
    child.unref();
    db.prepare('UPDATE pending SET worker=?, pid=?, lease_until=? WHERE id=1').run(
      worker, child.pid || null, Date.now() + 120_000,
    );
  } catch {
    // Revoke stale ownership even if the replacement could not start.
    db.exec('UPDATE pending SET worker=NULL, pid=NULL, lease_until=0 WHERE id=1');
  }
}

export function wakePendingSync({
  home = homedir(),
  cfg,
  cliPath,
  stateDir = '',
  membershipId = '',
  executable = process.execPath,
  spawnFn = spawn,
  env = process.env,
  enqueue = false,
  replaceOnly = false,
  noProbe = false,
}) {
  const scope = pendingScope(cfg);
  if (!scope || !cliPath) return;
  const workerEnv = withNodeEnvProxy(env);
  const dir = stateDir || (cfg?.stateDir && /^memberships\/[a-zA-Z0-9_-]{1,64}$/.test(cfg.stateDir)
    ? join(home, '.config', 'agy-family', cfg.stateDir)
    : '');
  const resolvedDir = resolveStateDir(home, dir);

  // Avoid a write transaction if there is no work or the live owner is up to date.
  if (!enqueue) {
    const dbPath = join(resolvedDir, 'pending-sync.db');
    if (!existsSync(dbPath)) return;
    let roDb;
    try {
      roDb = openLocalDb(home, 'pending-sync.db', resolvedDir, { readOnly: true });
      const snap = roDb.prepare('SELECT scope, worker, pid, lease_until, failures FROM pending WHERE id = 1').get();
      if (!shouldWake(snap, scope, replaceOnly, workerEnv, enqueue)) return;
    } catch {
      // Fall through to transactional recovery if table is mid-init.
    } finally {
      try {
        roDb?.close();
      } catch {}
    }
  }

  const targetMembershipId = membershipId || (cfg?.id ? String(cfg.id) : '');
  // Single atomic transaction for enqueue + worker lease check/spawn (halves SQLite lock round-trips on Stop hook).
  queue(home, enqueue, (db, existingRow) => {
    let row = existingRow;
    if (enqueue) {
      if (row && row.scope !== scope) {
        db.exec('DELETE FROM pending');
        row = null;
      }
      const nextRev = randomUUID();
      db.prepare(`INSERT INTO pending (id, scope, revision) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, retry_at=0`).run(scope, nextRev);
      row = row ? { ...row, scope, revision: nextRev, retry_at: 0 } : { id: 1, scope, revision: nextRev, lease_until: 0, pid: null };
    }
    if (!shouldWake(row, scope, replaceOnly, workerEnv, enqueue)) return;
    startWorker(db, { cliPath, membershipId: targetMembershipId, executable, spawnFn, enqueue, noProbe, env: workerEnv });
  }, dir);
}

function hasPendingQueueChanged(home, dir, expectedRow) {
  if (!existsSync(join(dir, 'pending-sync.db'))) return true;
  let roDb;
  try {
    roDb = openLocalDb(home, 'pending-sync.db', dir, { readOnly: true });
    const snap = roDb.prepare('SELECT scope, revision, worker FROM pending WHERE id = 1').get();
    if (!snap) return true;
    return (
      snap.worker !== expectedRow.worker ||
      snap.revision !== expectedRow.revision ||
      snap.scope !== expectedRow.scope
    );
  } catch {
    return false;
  } finally {
    try {
      roDb?.close();
    } catch {}
  }
}

function waitForPendingWakeOrDelay(home, dir, waitMs, expectedRow) {
  if (!(waitMs > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let watcher = null;
    let debounceTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (debounceTimer) clearTimeout(debounceTimer);
      try {
        watcher?.close();
      } catch {}
      resolve();
    };
    const timer = setTimeout(finish, waitMs);
    try {
      watcher = watch(dir, (_event, filename) => {
        if (!filename || !String(filename).startsWith('pending-sync.db')) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          if (hasPendingQueueChanged(home, dir, expectedRow)) {
            finish();
          }
        }, 40);
      });
      watcher.on?.('error', () => {
        try {
          watcher?.close();
        } catch {}
        watcher = null;
      });
    } catch {
      // Directory watch unavailable; fall back to timer.
    }
  });
}

class PendingSyncCancelled extends Error {
  constructor() {
    super('Pending sync was cancelled.');
  }
}

export async function drainPendingSync({
  home = homedir(),
  stateDir = '',
  worker,
  cliPath = '',
  noProbe = false,
  spawnFn = spawn,
  getConfig,
  sync,
  stage = null,
  now = Date.now,
  wait = sleep,
}) {
  if (!worker) return;
  const dir = resolveStateDir(home, stateDir);
  let lastStagedRevision = '';
  let lastStageCheckAt = 0;
  let installRetries = 0;
  const readOwn = () =>
    queue(
      home,
      false,
      (db, row) => {
        if (row?.worker !== worker) return null;
        db.prepare('UPDATE pending SET lease_until=? WHERE worker=?').run(Date.now() + 120_000, worker);
        return row;
      },
      dir,
    );
  for (;;) {
    const row = readOwn();
    if (!row) return;
    const cfg = getConfig();
    if (pendingScope(cfg) !== row.scope) {
      queue(home, false, (db) => db.prepare('DELETE FROM pending WHERE worker=?').run(worker), dir);
      return;
    }
    const installed = cliPath ? installedCliVersion() : AGY_FAMILY_VERSION;
    if (installed !== AGY_FAMILY_VERSION) {
      if (!installed) {
        // Leave the durable revision for the next CLI entry on uninstall.
        if (++installRetries > 15) return;
        await wait(1000);
        continue;
      }
      queue(home, false, (db, current) => {
        if (current?.worker !== worker || current.scope !== row.scope) return;
        startWorker(db, { cliPath, membershipId: cfg.id, version: installed, noProbe, spawnFn });
      }, dir);
      return;
    }
    installRetries = 0;
    const assertCurrent = () => {
      if (!readOwn() || pendingScope(getConfig()) !== row.scope ||
          (cliPath && installedCliVersion() !== AGY_FAMILY_VERSION)) {
        throw new PendingSyncCancelled();
      }
    };
    const curNow = now();
    let delay = row.retry_at - curNow;
    const waitingBackoff = delay > 0;
    if (!waitingBackoff) {
      const slot = claimAutoSyncSlot({ home, stateDir: dir, now: curNow });
      if (!slot.claimed) {
        delay = slot.lastAutoSyncAt + slot.intervalSeconds * 1000 - curNow;
        if (
          typeof stage === 'function' &&
          delay > 0 &&
          (row.revision !== lastStagedRevision || curNow < lastStageCheckAt || curNow - lastStageCheckAt >= 30_000)
        ) {
          lastStagedRevision = row.revision;
          lastStageCheckAt = curNow;
          try {
            const staged = await stage(cfg, assertCurrent);
            if (staged?.forceImmediate && !(Number(row.failures) > 0)) {
              claimAutoSyncSlot({ home, stateDir: dir, now: now(), alreadyClaimed: true });
              delay = 0;
            }
          } catch (err) {
            if (err instanceof PendingSyncCancelled) continue;
            // Best-effort local staging; normal sync still runs when the throttle window ends.
          }
        }
      }
    }
    if (delay > 0) {
      const sliceMs = Math.min(delay, waitingBackoff ? 5_000 : 30_000);
      if (wait === sleep && !waitingBackoff && typeof stage === 'function') {
        await waitForPendingWakeOrDelay(home, dir, sliceMs, row);
      } else {
        await wait(sliceMs);
      }
      continue;
    }
    let complete = false;
    let failure;
    const renew = setInterval(() => {
      try {
        readOwn();
      } catch {
        /* Next checkpoint verifies ownership. */
      }
    }, 30_000);
    try {
      const syncOut = await sync(cfg, assertCurrent);
      complete = syncOut?.usageSyncComplete === true;
      if (!complete) {
        failure = 'Partial usage sync (remaining buckets queued for retry)';
      }
    } catch (err) {
      if (err instanceof PendingSyncCancelled) continue;
      /* Network interruption: keep both the marker and acknowledged bucket hashes. */
      failure = err || 'Background sync failed';
    } finally {
      clearInterval(renew);
    }
    queue(
      home,
      false,
      (db, current) => {
        // Ownership may have moved while the network request was in flight.
        if (current?.worker !== worker) return;
        if (complete) {
          clearLastSyncError({ home, stateDir: dir });
          db.prepare('DELETE FROM pending WHERE worker=? AND revision=?').run(worker, row.revision);
          db.prepare('UPDATE pending SET failures=0, retry_at=0 WHERE worker=?').run(worker);
        } else {
          if (failure) recordLastSyncError({ home, stateDir: dir, error: failure, now: now() });
          const base = resolveSyncIntervalSeconds({ home, stateDir: dir }) * 1000;
          const backoff = Math.max(base, Math.min(15 * 60_000, base * 2 ** Math.min(row.failures, 8)));
          db.prepare('UPDATE pending SET failures=failures+1, retry_at=? WHERE worker=?').run(now() + backoff, worker);
        }
      },
      dir,
    );
  }
}

// Manual, watch, slash and background sync share the account ledger and checkpoints.
// SQLite releases this separate writer lock automatically if the uploader exits.
export async function withClientSyncLock(home, run, { stateDir = '' } = {}) {
  const db = openLocalDb(home, 'upload-lock.db', stateDir);
  try {
    for (;;) {
      try {
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (err) {
        if (err.errcode !== 5) throw err;
        await sleep(150);
      }
    }
    return await run();
  } finally {
    db.close();
  }
}

// Cross-process mutex serializing read-modify-write mutations on ~/.config/agy-family/
// so parallel multi-group workers and foreground join/leave never clobber each other.
export function withClientConfigLock(home = homedir(), run) {
  return withSqliteFileLock(join(home, '.config', 'agy-family', 'client-config.lock.db'), run);
}

// Suppress Node.js 22.x ExperimentalWarning specifically for built-in node:sqlite
// without hiding any other warnings. Must run before lazily loading node:sqlite.

import { AsyncLocalStorage } from 'node:async_hooks';
import { chmodSync, mkdirSync, renameSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

let cachedSqlite = null;

export function suppressSqliteExperimentalWarning(proc = globalThis.process) {
  if (!proc || typeof proc.emitWarning !== 'function') return false;
  if (proc.emitWarning.__agfSqliteQuiet) return true;
  const origEmitWarning = proc.emitWarning;
  const wrapped = function agfQuietSqliteEmitWarning(warning, ...args) {
    const msg = typeof warning === 'string' ? warning : String(warning?.message || '');
    const opt = args[0];
    const type = typeof opt === 'string'
      ? opt
      : String((opt && typeof opt === 'object' ? opt.type : '') || warning?.name || '');
    if (type === 'ExperimentalWarning' && /sqlite/i.test(msg)) return;
    return origEmitWarning.call(this, warning, ...args);
  };
  wrapped.__agfSqliteQuiet = true;
  proc.emitWarning = wrapped;
  return true;
}

suppressSqliteExperimentalWarning();

export function loadSqliteSync() {
  suppressSqliteExperimentalWarning();
  if (!cachedSqlite) {
    const req = createRequire(import.meta.url);
    cachedSqlite = req('node:sqlite');
  }
  return cachedSqlite;
}

export async function loadSqliteAsync() {
  suppressSqliteExperimentalWarning();
  if (!cachedSqlite) {
    cachedSqlite = await import('node:sqlite');
  }
  return cachedSqlite;
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
export function sleepSyncMs(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

const WIN32_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
export function renameFileAtomic(
  src,
  dest,
  { platform = process.platform, renameFn = renameSync, sleepFn = sleepSyncMs, maxRetries = 5, baseDelayMs = 20 } = {},
) {
  let attempt = 0;
  for (;;) {
    try {
      renameFn(src, dest);
      return;
    } catch (err) {
      if (platform !== 'win32' || !WIN32_RENAME_RETRY_CODES.has(err?.code) || attempt >= maxRetries) {
        throw err;
      }
      sleepFn(baseDelayMs * (1 << attempt));
      attempt += 1;
    }
  }
}

const lockContext = new AsyncLocalStorage();
const heldLocks = new Map(); // key -> { promise, token }

function isMissingSqliteModuleError(err) {
  const code = String(err?.code || '');
  return code === 'ERR_UNKNOWN_BUILTIN_MODULE' || code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND';
}

export function isSqliteBusyError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return err?.errcode === 5 || err?.errcode === 6 || err?.code === 'SQLITE_BUSY' || msg.includes('database is locked') || msg.includes('database is busy');
}

// Re-entrant (per AsyncLocalStorage call context) cross-process SQLite file lock.
// Unrelated concurrent async callers in the same process wait on the holder instead of interleaving.
// Only falls back to unlocked execution when `node:sqlite` is unavailable; retries SQLITE_BUSY briefly and throws instead of failing open.
export function withSqliteFileLock(lockPath, run, { busyTimeoutMs, busyRetries, retryDelayMs = 300 } = {}) {
  const envTimeout = Number(process.env.AGY_FAMILY_LOCK_BUSY_TIMEOUT_MS);
  const hasEnvCap = Number.isFinite(envTimeout) && envTimeout > 0;
  const baseTimeoutMs = busyTimeoutMs !== undefined ? Math.max(50, Number(busyTimeoutMs) || 5000) : 5000;
  const effectiveBusyTimeoutMs = hasEnvCap
    ? Math.max(50, Math.min(baseTimeoutMs, Math.floor(envTimeout)))
    : baseTimeoutMs;
  const effectiveBusyRetries =
    busyRetries !== undefined
      ? (hasEnvCap && envTimeout <= 500 ? 0 : busyRetries)
      : hasEnvCap && envTimeout <= 500
        ? 0
        : 1;
  const rawPath = String(lockPath || '');
  const resolvedPath = rawPath ? resolve(rawPath) : '';
  const key = process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
  const activeMap = lockContext.getStore();
  const held = heldLocks.get(key);
  if (held && activeMap?.get(key) === held.token) return run();
  if (held) {
    return held.promise.then(() =>
      withSqliteFileLock(resolvedPath, run, {
        busyTimeoutMs: effectiveBusyTimeoutMs,
        busyRetries: effectiveBusyRetries,
        retryDelayMs,
      }),
    );
  }
  let DatabaseSync;
  try {
    ({ DatabaseSync } = loadSqliteSync());
  } catch (err) {
    if (isMissingSqliteModuleError(err)) return run();
    throw err;
  }
  const dir = dirname(resolvedPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let db = null;
  for (let attempt = 0; ; attempt += 1) {
    try {
      db = new DatabaseSync(resolvedPath);
      try {
        chmodSync(resolvedPath, 0o600);
      } catch {
        // Ignore chmod failures on non-POSIX systems.
      }
      db.exec(`PRAGMA busy_timeout=${effectiveBusyTimeoutMs}; BEGIN IMMEDIATE;`);
      break;
    } catch (err) {
      if (db) {
        try { db.close(); } catch {}
        db = null;
      }
      if (isSqliteBusyError(err) && attempt < effectiveBusyRetries) {
        sleepSyncMs(retryDelayMs * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  const token = Symbol(key);
  let resolveHeld;
  const heldPromise = new Promise((r) => { resolveHeld = r; });
  heldLocks.set(key, { promise: heldPromise, token });
  const nextMap = new Map(activeMap || []);
  nextMap.set(key, token);
  const release = (commit) => {
    if (heldLocks.get(key)?.token === token) heldLocks.delete(key);
    try {
      db.exec(commit ? 'COMMIT' : 'ROLLBACK');
    } catch {
      try { db.exec('ROLLBACK'); } catch {}
    }
    try { db.close(); } catch {}
    resolveHeld();
  };
  try {
    const result = lockContext.run(nextMap, run);
    if (result && typeof result.then === 'function') {
      return result.then(
        (val) => {
          release(true);
          return val;
        },
        (err) => {
          release(false);
          throw err;
        },
      );
    }
    release(true);
    return result;
  } catch (err) {
    release(false);
    throw err;
  }
}

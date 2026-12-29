// Privacy-preserving Google Family account verification & non-family usage exclusion engine.
//
// Design guarantees:
// 1. Plaintext email addresses NEVER leave the client or appear on public board endpoints;
//    only normalized lowercase SHA-256 hex digests (`expectedEmailHash` / `activeEmailHash`) are compared.
// 2. Reads local active account email strictly read-only (zero OS Keychain prompts, zero network calls).
// 3. When a member switches to a non-family Google account (`activeEmailHash !== expectedEmailHash`),
//    deltas accrued during that session are recorded in local `excluded` offsets and omitted from sync,
//    so even switching accounts mid-hour never pollutes family group usage or share percentages.

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { toHourBucketMs } from './buckets.mjs';
import { estimateUsageUsd } from './pricing.mjs';
import { writeJsonAtomic } from './fs-json.mjs';
import { loadSqliteAsync, loadSqliteSync } from './quiet-sqlite-warning.mjs';
import { decodeCredentialJson, readAntigravitySystemCredentialSecret } from './system-credential.mjs';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const EMAIL_BASIC_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LEDGER_RETENTION_MS = 35 * 24 * 60 * 60 * 1000;
const ACTIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const SYSTEM_CRED_CACHE_TTL_MS = 5 * 60 * 1000;
const CLI_SESSION_TTL_MS = 5 * 60 * 1000;

export function normalizeEmail(rawEmail) {
  const s = String(rawEmail || '').trim().toLowerCase();
  if (!s || !EMAIL_BASIC_RE.test(s)) return '';
  return s;
}

export function isSha256Hex(val) {
  return SHA256_HEX_RE.test(String(val || '').trim());
}

export function normalizeSha256Hex(val) {
  const s = String(val || '').trim().toLowerCase();
  return SHA256_HEX_RE.test(s) ? s : '';
}

export function hashEmailSha256(rawEmail) {
  const clean = normalizeEmail(rawEmail);
  if (!clean) return null;
  return createHash('sha256').update(clean).digest('hex');
}

export function maskEmailHint(rawEmail) {
  const clean = normalizeEmail(rawEmail);
  if (!clean) return '';
  const at = clean.indexOf('@');
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  if (local.length <= 1) return `***@${domain}`;
  if (local.length === 2) return `${local[0]}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

function decodeJwtEmailUnsafe(jwt) {
  if (typeof jwt !== 'string' || !jwt.includes('.')) return '';
  const parts = jwt.trim().split('.');
  if (parts.length < 2 || !parts[1]) return '';
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return normalizeEmail(claims?.email || '');
  } catch {
    return '';
  }
}

export function extractEmailFromHookPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const candidate =
    payload.email ||
    payload.user_email ||
    payload.userEmail ||
    payload.account?.email ||
    payload.user?.email ||
    '';
  return normalizeEmail(candidate);
}

function writeAccountCacheAtomic(cacheFile, data) {
  writeJsonAtomic(cacheFile, data, 0o600);
}

export function writeActiveAccountCache(
  emailHash,
  { home = homedir(), slot = 'any', source = 'detected', now = Date.now(), busy = false, minRewriteMs = 0 } = {},
) {
  const cleanHash = normalizeSha256Hex(emailHash);
  if (!cleanHash) return false;
  const cacheFile = join(home, '.config', 'agy-family', 'active-account.json');
  try {
    let existing = {};
    if (existsSync(cacheFile)) {
      try {
        existing = JSON.parse(readFileSync(cacheFile, 'utf8')) || {};
      } catch {
        existing = {};
      }
    }
    const cleanSource = String(source || 'detected').slice(0, 24);
    const wantBusy = Boolean(busy && slot === 'cli');
    const slotKey = slot === 'desktop' || slot === 'ide' || slot === 'cli' ? slot : '';
    if (minRewriteMs > 0 && existing.emailHash === cleanHash && existing.source === cleanSource) {
      const prevObs = Number(slotKey ? existing[slotKey]?.observedAt : existing.observedAt) || 0;
      const sameSlot =
        !slotKey ||
        (existing[slotKey]?.emailHash === cleanHash &&
          existing[slotKey]?.source === cleanSource &&
          Boolean(existing[slotKey]?.busy) === wantBusy);
      if (sameSlot && prevObs > 0 && now >= prevObs && now - prevObs < minRewriteMs) {
        return true;
      }
    }
    const entry = { emailHash: cleanHash, source: cleanSource, observedAt: now };
    if (wantBusy) entry.busy = true;
    const next = {
      ...existing,
      emailHash: cleanHash,
      source: entry.source,
      observedAt: now,
      ...(slotKey ? { [slotKey]: entry } : {}),
    };
    writeAccountCacheAtomic(cacheFile, next);
    return true;
  } catch {
    return false;
  }
}

function readActiveAccountCache(home, now, maxAgeMs = ACTIVE_CACHE_TTL_MS) {
  try {
    const cacheFile = join(home, '.config', 'agy-family', 'active-account.json');
    if (!existsSync(cacheFile)) return { any: '', desktop: '', ide: '', cli: '', systemCred: null };
    const cached = JSON.parse(readFileSync(cacheFile, 'utf8')) || {};
    const ttl = Math.max(0, Number(maxAgeMs) || ACTIVE_CACHE_TTL_MS);
    const fresh = (entry) =>
      entry &&
      normalizeSha256Hex(entry.emailHash) &&
      now >= Number(entry.observedAt || 0) &&
      now - Number(entry.observedAt || 0) <= ttl
        ? normalizeSha256Hex(entry.emailHash)
        : '';
    const sysRaw = cached.systemCred && typeof cached.systemCred === 'object' ? cached.systemCred : null;
    const systemCred =
      sysRaw && Number.isFinite(Number(sysRaw.observedAt))
        ? {
            emailHash: normalizeSha256Hex(sysRaw.emailHash || ''),
            scopeFp: String(sysRaw.scopeFp || ''),
            observedAt: Number(sysRaw.observedAt),
          }
        : null;
    const cli = fresh(cached.cli);
    const cliEvidence = cli && ['hook', 'statusline', 'agy-login'].includes(cached.cli.source)
      ? { emailHash: cli, observedAt: cached.cli.observedAt, source: cached.cli.source, busy: cached.cli.busy === true }
      : null;
    return {
      any: fresh(cached),
      desktop: fresh(cached.desktop),
      ide: fresh(cached.ide),
      cli,
      cliEvidence,
      cliSession: cliEvidence && now - cliEvidence.observedAt <= CLI_SESSION_TTL_MS ? cliEvidence : null,
      systemCred,
    };
  } catch {
    return { any: '', desktop: '', ide: '', cli: '', systemCred: null };
  }
}

// A live CLI observation belongs to this surface. A saved quota account or the
// modification time of a refreshed legacy credential cannot establish that.
export function readRecentCliSession({ home = homedir(), now = Date.now(), allowSaved = false } = {}) {
  const cache = readActiveAccountCache(home, now);
  return (allowSaved ? cache.cliEvidence : cache.cliSession) || null;
}

function writeSystemCredentialAccountCache(emailHash, { home = homedir(), scopeFp = '', now = Date.now() } = {}) {
  const cacheFile = join(home, '.config', 'agy-family', 'active-account.json');
  try {
    let existing = {};
    if (existsSync(cacheFile)) {
      try {
        existing = JSON.parse(readFileSync(cacheFile, 'utf8')) || {};
      } catch {
        existing = {};
      }
    }
    const cleanHash = normalizeSha256Hex(emailHash);
    const next = {
      ...existing,
      systemCred: {
        emailHash: cleanHash,
        scopeFp: String(scopeFp || ''),
        observedAt: now,
      },
    };
    writeAccountCacheAtomic(cacheFile, next);
    return true;
  } catch {
    return false;
  }
}

function fingerprintCredentialUserScope({ home = homedir(), platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return '';
  const useEnvDirs = home === homedir() || env !== process.env;
  const appData = (useEnvDirs && env.APPDATA) || join(home, 'AppData', 'Roaming');
  const candidates = [
    join(appData, 'Antigravity', 'credential-user-scope'),
    join(appData, 'antigravity', 'credential-user-scope'),
  ];
  for (const fp of candidates) {
    try {
      if (!existsSync(fp)) continue;
      const st = statSync(fp);
      return `${Math.round(st.mtimeMs || 0)}:${Number(st.size) || 0}`;
    } catch {
      // Ignore inaccessible scope marker.
    }
  }
  return '';
}

export function extractEmailFromSystemCredentialSecret(secret) {
  const parsed = decodeCredentialJson(secret);
  if (!parsed || typeof parsed !== 'object') return '';
  const token = parsed.token && typeof parsed.token === 'object' ? parsed.token : parsed;
  return (
    normalizeEmail(parsed.id_token_email || parsed.email || parsed.account?.email || token.email || token.id_token_email || '') ||
    decodeJwtEmailUnsafe(parsed.id_token || parsed.idToken || token.id_token || token.idToken || '')
  );
}

function readEmailHashFromSystemCredential({
  home = homedir(),
  platform = process.platform,
  env = process.env,
  now = Date.now(),
  cachedSystemCred = null,
  freshSystemCredential = false,
  persistCache = true,
  execFileSyncFn = undefined,
} = {}) {
  const scopeFp = fingerprintCredentialUserScope({ home, platform, env });
  if (
    !freshSystemCredential &&
    cachedSystemCred &&
    cachedSystemCred.scopeFp === scopeFp &&
    now - cachedSystemCred.observedAt >= 0 &&
    now - cachedSystemCred.observedAt <= SYSTEM_CRED_CACHE_TTL_MS
  ) {
    return cachedSystemCred.emailHash || '';
  }
  const secret = readAntigravitySystemCredentialSecret({
    platform,
    env,
    ...(typeof execFileSyncFn === 'function' ? { execFileSyncFn } : {}),
  });
  const email = secret ? extractEmailFromSystemCredentialSecret(secret) : '';
  const emailHash = email ? hashEmailSha256(email) || '' : '';
  if (persistCache !== false) {
    writeSystemCredentialAccountCache(emailHash, { home, scopeFp, now });
  }
  return emailHash;
}

export function defaultDesktopAppStoragePaths({
  home = homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const useEnvDirs = home === homedir() || env !== process.env;
  if (platform === 'darwin') {
    return [join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json')];
  }
  if (platform === 'win32') {
    const appData = (useEnvDirs && env.APPDATA) || join(home, 'AppData', 'Roaming');
    const localAppData = (useEnvDirs && env.LOCALAPPDATA) || join(home, 'AppData', 'Local');
    return [
      join(appData, 'Antigravity', 'app_storage.json'),
      join(localAppData, 'Antigravity', 'app_storage.json'),
    ];
  }
  const xdg = (useEnvDirs && env.XDG_CONFIG_HOME) || join(home, '.config');
  return [join(xdg, 'Antigravity', 'app_storage.json')];
}

const IDE_USER_DATA_DIR_NAMES = ['Antigravity IDE', 'Antigravity'];

export function defaultIdeStateDbPaths({ home = homedir(), platform = process.platform, env = process.env } = {}) {
  const useEnvDirs = home === homedir() || env !== process.env;
  if (platform === 'darwin') {
    return IDE_USER_DATA_DIR_NAMES.map((dir) =>
      join(home, 'Library', 'Application Support', dir, 'User', 'globalStorage', 'state.vscdb'),
    );
  }
  if (platform === 'win32') {
    const appData = (useEnvDirs && env.APPDATA) || join(home, 'AppData', 'Roaming');
    return IDE_USER_DATA_DIR_NAMES.map((dir) =>
      join(appData, dir, 'User', 'globalStorage', 'state.vscdb'),
    );
  }
  const xdg = (useEnvDirs && env.XDG_CONFIG_HOME) || join(home, '.config');
  return IDE_USER_DATA_DIR_NAMES.map((dir) =>
    join(xdg, dir, 'User', 'globalStorage', 'state.vscdb'),
  );
}

function safeMtimeMs(filePath) {
  try {
    return statSync(filePath).mtimeMs || 0;
  } catch {
    return 0;
  }
}

function readEmailFromDesktopAppStorage(filePath) {
  if (!filePath || !existsSync(filePath)) return { email: '', mtimeMs: 0 };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return { email: '', mtimeMs: 0 };
    const email = normalizeEmail(
      parsed['agy.onboarding.lastLoginUsername'] ||
        parsed['agy.auth.email'] ||
        parsed.email ||
        parsed.userEmail ||
        parsed.account?.email ||
        '',
    );
    return { email, mtimeMs: email ? safeMtimeMs(filePath) : 0 };
  } catch {
    return { email: '', mtimeMs: 0 };
  }
}

const NON_OAUTH_HOSTED_AUTH_TYPES = new Set([
  'gemini-api-key',
  'agent-platform',
  'vertex-ai',
  'api-key',
]);

export function readEmailFromOAuthTokenFile(tokPath) {
  if (!tokPath || !existsSync(tokPath)) return { email: '', mtimeMs: 0 };
  try {
    let raw = readFileSync(tokPath, 'utf8').trim();
    if (raw.startsWith('go-keyring-base64:')) {
      raw = Buffer.from(raw.slice('go-keyring-base64:'.length), 'base64').toString('utf8').trim();
    } else if (raw.startsWith('go-keyring-encoded:')) {
      const hex = raw.slice('go-keyring-encoded:'.length);
      if (/^(?:[\da-f]{2})+$/i.test(hex)) {
        raw = Buffer.from(hex, 'hex').toString('utf8').trim();
      }
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { email: '', mtimeMs: 0 };
    const token = parsed.token && typeof parsed.token === 'object' ? parsed.token : parsed;
    const email =
      normalizeEmail(
        parsed.id_token_email ||
          parsed.email ||
          parsed.account?.email ||
          token.email ||
          token.id_token_email ||
          '',
      ) ||
      decodeJwtEmailUnsafe(parsed.id_token || parsed.idToken || token.id_token || token.idToken || '');
    return { email, mtimeMs: email ? safeMtimeMs(tokPath) : 0 };
  } catch {
    return { email: '', mtimeMs: 0 };
  }
}

export function readEmailFromCliTokenFile(home) {
  const candidates = [
    join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
    join(home, '.gemini', 'jetski-standalone-oauth-token'),
    join(home, '.gemini', 'jetski-standalone-oauth-token-unified'),
  ];
  let best = { email: '', mtimeMs: 0 };
  for (const tokPath of candidates) {
    const res = readEmailFromOAuthTokenFile(tokPath);
    if (res.email && res.mtimeMs >= best.mtimeMs) {
      best = res;
    }
  }
  return best;
}

/**
 * Inspects a hosted frontend's app-data directory (`dirname(conversationsDir)`) strictly read-only
 * to determine whether its conversations use non-subscription API keys or a locally verifiable
 * Google OAuth token (e.g. T3 Code per-instance `antigravity-oauth-token`/`acp_token.json`,
 * Orca file-storage slot copies, or standalone ACP profiles). Never invokes OS Keychain prompts.
 */
export function inspectHostedRootAuth(conversationsDir) {
  if (!conversationsDir) return { kind: 'unverified', authType: '', emailHash: null };
  const appDataDir = dirname(conversationsDir);
  function localFile(path) {
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      return stat?.isFile() && stat.size <= 1024 * 1024;
    } catch {
      return false;
    }
  }
  function readConfig(filename, folder = '') {
    try {
      const dir = join(appDataDir, folder);
      if (folder && !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
      const path = join(dir, filename);
      return localFile(path) ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) : null;
    } catch {
      // Invalid JSON errors can contain secrets. Check the other independent signals.
      return null;
    }
  }
  const normalize = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
  // ACP authenticate can persist a billing override without clearing the OAuth
  // token. Only recognize documented selectors, never infer billing from a key's presence.
  const method = normalize(readConfig('acp-auth-state.json', 'cache')?.methodId);
  const settings = readConfig('settings.json');
  const type = normalize(settings?.auth?.type);
  const provider = normalize(settings?.modelProvider);
  const excluded = [method, type, provider === 'gemini' ? 'gemini-api-key' : provider]
    .find(value => NON_OAUTH_HOSTED_AUTH_TYPES.has(value));
  if (excluded) return { kind: 'non-oauth', authType: excluded, emailHash: null };
  const authType = [method, type].find(value => value === 'oauth-personal' || value === 'oauth-business') || '';

  let best = { email: '', mtimeMs: 0 };
  for (const filename of ['antigravity-oauth-token', 'antigravity-oauth-token-unified', 'acp_token.json']) {
    const tokenPath = join(appDataDir, filename);
    if (!localFile(tokenPath)) continue;
    const res = readEmailFromOAuthTokenFile(tokenPath);
    if (res.email && res.mtimeMs >= best.mtimeMs) {
      best = res;
    }
  }
  if (best.email) {
    const emailHash = hashEmailSha256(best.email) || null;
    if (emailHash) {
      return { kind: 'oauth', authType: authType || 'oauth', emailHash };
    }
  }
  return { kind: 'unverified', authType, emailHash: null };
}

// A personal/API profile is never scanned. Remember the time range between
// the last matching observation and the last conflicting one, so switching
// back cannot retroactively charge those steps to the family. These keys
// and timestamps are per membership and stay in the local account ledger.
export function hostedAccountHistory(ledger, expected, now) {
  if (!expected) return null;
  const previous = ledger?.expectedEmailHash === expected ? ledger.hosted || {} : {};
  const records = {};
  for (const [id, row] of Object.entries(previous)) {
    // Keep exclusions even beyond the default lookback: full rescans and
    // all-time odometers must never reclaim past personal usage.
    if (isSha256Hex(id) && (row?.ranges?.length || row?.at >= now - LEDGER_RETENTION_MS)) records[id] = row;
  }
  function observe(dir, auth) {
    const id = createHash('sha256').update(dir).digest('hex');
    const last = records[id];
    const ranges = Array.isArray(last?.ranges) ? [...last.ranges] : [];
    if (auth.kind === 'unverified') return ranges;
    const at = Math.max(last?.at || 0, now);
    const conflict = auth.kind === 'non-oauth' || auth.emailHash !== expected;
    if (conflict) {
      const start = last?.at || 0;
      if (ranges.at(-1)?.[1] === start) ranges[ranges.length - 1] = [ranges.at(-1)[0], at];
      else ranges.push([start, at]);
    }
    records[id] = ranges.length ? { at, ranges } : { at };
    return ranges;
  }
  return { observe, records };
}

function decodeSqliteItemValue(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    return Buffer.from(raw).toString('utf8');
  }
  return String(raw);
}

const IDE_STATE_AUTH_QUERY =
  "SELECT key, value FROM ItemTable WHERE key IN ('google.google-antigravity', 'antigravityAuthStatus')";

export function extractEmailFromIdeStateValues(readValue) {
  if (typeof readValue !== 'function') return '';
  const parseJsonValue = (key) => {
    const raw = decodeSqliteItemValue(readValue(key));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  };

  // Antigravity 2.x standalone IDE extension global state (`google.google-antigravity`)
  const extState = parseJsonValue('google.google-antigravity');
  if (extState) {
    let storage = extState['antigravity-storage'];
    if (typeof storage === 'string') {
      try {
        storage = JSON.parse(storage);
      } catch {
        storage = null;
      }
    }
    const email = normalizeEmail(
      storage?.['agy.onboarding.lastLoginUsername'] ||
        storage?.['agy.auth.email'] ||
        storage?.email ||
        storage?.userEmail ||
        storage?.account?.email ||
        extState['agy.onboarding.lastLoginUsername'] ||
        extState['agy.auth.email'] ||
        extState.email ||
        extState.account?.email ||
        '',
    );
    if (email) return email;
  }

  // Antigravity 1.x VS Code fork (`antigravityAuthStatus`)
  const authStatus = parseJsonValue('antigravityAuthStatus');
  if (authStatus) {
    const email = normalizeEmail(authStatus.email || authStatus.account?.email || '');
    if (email) return email;
  }

  return '';
}

const ideStateMemo = new Map();

function readIdeStateFingerprint(dbPath) {
  try {
    const st = statSync(dbPath);
    let walMtimeMs = 0;
    let walSize = 0;
    try {
      const wst = statSync(`${dbPath}-wal`);
      walMtimeMs = wst.mtimeMs;
      walSize = wst.size;
    } catch {}
    return `${st.mtimeMs}:${st.size}:${walMtimeMs}:${walSize}`;
  } catch {
    return '';
  }
}

export function readEmailFromIdeStateDbSync(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return '';
  const fp = readIdeStateFingerprint(dbPath);
  if (fp) {
    const hit = ideStateMemo.get(dbPath);
    if (hit && hit.fp === fp) return hit.email;
  }
  let db;
  try {
    const { DatabaseSync } = loadSqliteSync();
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const rows = db.prepare(IDE_STATE_AUTH_QUERY).all();
    const byKey = new Map(rows.map((r) => [String(r?.key || ''), r?.value]));
    const email = extractEmailFromIdeStateValues((key) => byKey.get(key));
    if (fp) {
      if (ideStateMemo.size >= 32) ideStateMemo.clear();
      ideStateMemo.set(dbPath, { fp, email });
    }
    return email;
  } catch {
    return '';
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export async function readEmailFromIdeStateDb(dbPath, sqlJsModule = null) {
  if (!dbPath || !existsSync(dbPath)) return '';
  const fp = !sqlJsModule ? readIdeStateFingerprint(dbPath) : '';
  if (fp) {
    const hit = ideStateMemo.get(dbPath);
    if (hit && hit.fp === fp) return hit.email;
  }
  try {
    const { DatabaseSync } = await loadSqliteAsync();
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    try {
      const rows = db.prepare(IDE_STATE_AUTH_QUERY).all();
      const byKey = new Map(rows.map((r) => [String(r?.key || ''), r?.value]));
      const email = extractEmailFromIdeStateValues((key) => byKey.get(key));
      if (fp) {
        if (ideStateMemo.size >= 32) ideStateMemo.clear();
        ideStateMemo.set(dbPath, { fp, email });
      }
      if (email) return email;
    } finally {
      try {
        db.close();
      } catch {}
    }
  } catch {
    // Fall through to optional sql.js reader if running inside an Electron extension host or TCC-restricted shell.
  }

  if (sqlJsModule && typeof sqlJsModule.Database === 'function') {
    let db;
    try {
      const { readSqliteFileWithWal } = await import('./wal.mjs');
      const bytes = readSqliteFileWithWal(dbPath);
      db = new sqlJsModule.Database(bytes);
      const res = db.exec(IDE_STATE_AUTH_QUERY);
      const byKey = new Map((res?.[0]?.values || []).map((row) => [String(row?.[0] || ''), row?.[1]]));
      return extractEmailFromIdeStateValues((key) => byKey.get(key));
    } catch {
      return '';
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  return '';
}

export async function detectLocalActiveAccountHash({
  home = homedir(),
  clientKind = 'cli',
  expectedEmailHash = '',
  hintEmail = '',
  hintEmailHash = '',
  ideStateDbPath = '',
  sqlJsModule = null,
  platform = process.platform,
  env = process.env,
  now,
  readSystemCredential = undefined,
  freshSystemCredential = false,
  persistCache = true,
  execFileSyncFn = undefined,
  maxCacheAgeMs = ACTIVE_CACHE_TTL_MS,
} = {}) {
  const hasExplicitNow = now !== undefined;
  const startNow = hasExplicitNow ? now : Date.now();
  const cleanExpected = normalizeSha256Hex(expectedEmailHash);
  const explicitHint = normalizeSha256Hex(hintEmailHash) || hashEmailSha256(hintEmail) || '';

  const guiSurfaces = [];
  let desktopAppHash = '';

  // 1. Antigravity 2.0 Desktop App (`app_storage.json` -> `agy.onboarding.lastLoginUsername`)
  for (const appStoragePath of defaultDesktopAppStoragePaths({ home, platform, env })) {
    const res = readEmailFromDesktopAppStorage(appStoragePath);
    const h = hashEmailSha256(res.email) || '';
    if (h) {
      desktopAppHash = h;
      guiSurfaces.push({
        hash: h,
        source: 'desktop-app-storage',
        mtimeMs: res.mtimeMs,
        kind: 'desktop-app',
      });
      break;
    }
  }

  // 2. Antigravity 2.x standalone IDE & 1.x VS Code fork (`state.vscdb`)
  // Always inspect alongside Desktop App storage so a stale Desktop App login never shadows
  // an active Antigravity 2.x IDE family login (and multi-group hooks can route per surface).
  const idePaths = defaultIdeStateDbPaths({ home, platform, env });
  const legacyIdePath = idePaths[IDE_USER_DATA_DIR_NAMES.indexOf('Antigravity')];
  let legacyIdeHash = '';
  const ideDbCandidates = [
    ...(ideStateDbPath ? [ideStateDbPath] : []),
    ...idePaths,
  ];
  const seenIdePaths = new Set();
  const ideDbMatches = [];
  for (const candidate of ideDbCandidates) {
    if (!candidate || seenIdePaths.has(candidate)) continue;
    seenIdePaths.add(candidate);
    // The original IDE owns ~/.gemini/antigravity, the same store used by
    // the Desktop App. A live app login wins over leftover IDE state (#73).
    const legacy = candidate === legacyIdePath;
    if (legacy && desktopAppHash) continue;
    const h = hashEmailSha256(await readEmailFromIdeStateDb(candidate, sqlJsModule)) || '';
    if (!h) continue;
    if (legacy) legacyIdeHash = h;
    const mtimeMs = safeMtimeMs(candidate);
    const entry = {
      hash: h,
      source: 'ide-state',
      mtimeMs,
      kind: 'ide',
    };
    guiSurfaces.push(entry);
    if (!legacy) ideDbMatches.push(entry);
  }
  let ideStateHash = '';
  if (ideDbMatches.length > 0) {
    const matchedIde = cleanExpected ? ideDbMatches.find((s) => s.hash === cleanExpected) : null;
    const newestIde =
      matchedIde || ideDbMatches.reduce((best, cur) => (cur.mtimeMs > best.mtimeMs ? cur : best), ideDbMatches[0]);
    ideStateHash = newestIde.hash;
  }

  let ideHash = '';
  let ideSource = '';
  let ideMtimeMs = 0;
  if (guiSurfaces.length > 0) {
    const matchedGui = cleanExpected ? guiSurfaces.find((s) => s.hash === cleanExpected) : null;
    const chosen =
      matchedGui ||
      guiSurfaces.reduce((best, cur) => (cur.mtimeMs > best.mtimeMs ? cur : best), guiSurfaces[0]);
    ideHash = chosen.hash;
    ideSource = chosen.source;
    ideMtimeMs = chosen.mtimeMs;
  }

  const effectiveNow = hasExplicitNow ? now : Math.max(startNow, Date.now());
  const cached = readActiveAccountCache(home, effectiveNow, maxCacheAgeMs);
  // The legacy Windows slot may still identify the previous account long
  // after a switch (#33). Until the next official login check, prefer the
  // last direct observation within the normal, bounded account-cache TTL.
  const cliInfo = (platform === 'win32' ? cached.cliEvidence : cached.cliSession) || readEmailFromCliTokenFile(home);
  let cliHash = cliInfo.emailHash || hashEmailSha256(cliInfo.email) || '';
  let cliSource = cliInfo.source || (cliHash ? 'cli-token' : '');
  const cliMtimeMs = cliInfo.observedAt || cliInfo.mtimeMs;

  // Windows agy CLI (1.5+) stores its OAuth credential in Windows Credential Manager (`gemini:antigravity`)
  // instead of `~/.gemini/*oauth-token`. Fall back strictly to the live OS credential (never the saved
  // family vault) when no CLI token file exists, cached by hash + `credential-user-scope` fingerprint.
  const shouldReadSystemCred =
    !explicitHint &&
    !cliHash &&
    (readSystemCredential === true ||
      (readSystemCredential !== false &&
        platform === 'win32' &&
        (typeof execFileSyncFn === 'function' || home === homedir())));
  if (shouldReadSystemCred) {
    const sysHash = readEmailHashFromSystemCredential({
      home,
      platform,
      env,
      now: effectiveNow,
      cachedSystemCred: cached.systemCred,
      freshSystemCredential,
      persistCache,
      execFileSyncFn,
    });
    if (sysHash) {
      cliHash = sysHash;
      cliSource = platform === 'win32' ? 'windows-credential' : 'system-credential';
    }
  }

  const resolvedDesktop = ideHash || cached.desktop || cached.ide || explicitHint || cliHash || cached.any || null;
  const resolvedDesktopApp = desktopAppHash || legacyIdeHash || (ideStateHash ? null : cached.desktop || null);
  const resolvedIde = ideStateHash || cached.ide || null;
  const resolvedCli = explicitHint || cliHash || cached.cli || null;
  // Surface-strict hashes with zero cross-surface fallback (used by PreInvocation lock & version-gate
  // checks so a personal login on IDE/Desktop can never exempt a locked CLI session, or vice versa).
  const strictBySource = {
    desktop: ideHash || cached.desktop || cached.ide || explicitHint || null,
    desktopApp: resolvedDesktopApp,
    ide: resolvedIde,
    cli: explicitHint || cliHash || cached.cli || null,
  };

  let primaryHash = null;
  let primarySource = 'none';
  if (explicitHint) {
    primaryHash = explicitHint;
    primarySource = 'hint';
  } else if (clientKind === 'extension') {
    if (ideHash) {
      primaryHash = ideHash;
      primarySource = ideSource;
    } else if (cached.ide || cached.desktop) {
      primaryHash = cached.ide || cached.desktop;
      primarySource = 'ide-cache';
    } else if (cliHash) {
      primaryHash = cliHash;
      primarySource = cliSource || 'cli-token';
    } else if (cached.any) {
      primaryHash = cached.any;
      primarySource = 'hook-cache';
    }
  } else if (cliHash && ideHash) {
    // Unified CLI covers BOTH Desktop IDE and agy CLI:
    // If either surface is logged into the bound family email, report verified as primary
    // (while bySource still excludes the non-family surface's buckets independently!).
    if (cleanExpected && ideHash === cleanExpected && cliHash !== cleanExpected) {
      primaryHash = ideHash;
      primarySource = ideSource;
    } else if (cleanExpected && cliHash === cleanExpected && ideHash !== cleanExpected) {
      primaryHash = cliHash;
      primarySource = cliSource || 'cli-token';
    } else if (ideMtimeMs > cliMtimeMs) {
      primaryHash = ideHash;
      primarySource = ideSource;
    } else {
      primaryHash = cliHash;
      primarySource = cliSource || 'cli-token';
    }
  } else if (cliHash) {
    primaryHash = cliHash;
    primarySource = cliSource || 'cli-token';
  } else if (ideHash) {
    primaryHash = ideHash;
    primarySource = ideSource;
  } else if (cached.desktop || cached.ide || cached.cli || cached.any) {
    primaryHash = cached.cli || cached.ide || cached.desktop || cached.any;
    primarySource = 'hook-cache';
  }

  return {
    emailHash: primaryHash,
    source: primarySource,
    legacyIde: Boolean(legacyIdeHash),
    cliSource,
    cliStatusAt: cliSource === 'statusline' && resolvedCli === cliHash ? cliInfo.observedAt : null,
    bySource: {
      desktop: resolvedDesktop,
      desktopApp: resolvedDesktopApp,
      ide: resolvedIde,
      cli: resolvedCli,
    },
    strictBySource,
  };
}

function makeRawSnap(b) {
  return {
    in: Math.max(0, Math.round(Number(b.inputTokens) || 0)),
    out: Math.max(0, Math.round(Number(b.outputTokens) || 0)),
    cache: Math.max(0, Math.round(Number(b.cacheReadTokens) || 0)),
    think: Math.max(0, Math.round(Number(b.thinkingTokens) || 0)),
    steps: Math.max(0, Math.round(Number(b.steps) || 0)),
  };
}

const usageCounters = ['in', 'out', 'cache', 'think', 'steps'];
const emptySnap = { in: 0, out: 0, cache: 0, think: 0, steps: 0 };

function excludeGrowth(excluded, previous, observed) {
  const result = {};
  for (const field of usageCounters) {
    result[field] = (excluded?.[field] || 0) + Math.max(0, observed[field] - previous[field]);
  }
  return result;
}

function parseFingerprintSnap(fp) {
  if (typeof fp !== 'string' || !fp) return { in: 0, out: 0, cache: 0, think: 0, steps: 0 };
  const parts = fp.split(':');
  return {
    in: Math.max(0, Math.round(Number(parts[0]) || 0)),
    out: Math.max(0, Math.round(Number(parts[1]) || 0)),
    cache: Math.max(0, Math.round(Number(parts[2]) || 0)),
    think: Math.max(0, Math.round(Number(parts[3]) || 0)),
    steps: Math.max(0, Math.round(Number(parts[4]) || 0)),
  };
}

function pruneMapByHour(obj, minHourMs) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    const hourMs = Number(String(k).split('|')[0]);
    if (Number.isFinite(hourMs) && hourMs >= minHourMs && v && typeof v === 'object') {
      out[k] = {
        in: Math.max(0, Number(v.in) || 0),
        out: Math.max(0, Number(v.out) || 0),
        cache: Math.max(0, Number(v.cache) || 0),
        think: Math.max(0, Number(v.think) || 0),
        steps: Math.max(0, Number(v.steps) || 0),
      };
    }
  }
  return out;
}

export function pendingLegacyIdeSteps(ledger, expectedEmailHash, now = Date.now()) {
  if (!expectedEmailHash || ledger?.expectedEmailHash !== expectedEmailHash) return 0;
  const held = pruneMapByHour(ledger.legacyIdeHeld, now - LEDGER_RETENTION_MS);
  return Object.values(held).reduce((sum, row) => sum + row.steps, 0);
}

function mergeAttributedBuckets(list) {
  const map = new Map();
  for (const b of list || []) {
    const key = `${b.hourMs}|${b.source}|${b.model}`;
    const prev = map.get(key);
    if (!prev) {
      const { surface: _surface, ...clean } = b;
      map.set(key, { ...clean });
    } else {
      prev.inputTokens += b.inputTokens;
      prev.outputTokens += b.outputTokens;
      prev.cacheReadTokens += b.cacheReadTokens;
      prev.thinkingTokens += b.thinkingTokens;
      prev.steps += b.steps;
      prev.estUsd = estimateUsageUsd({
        model: prev.model,
        input: prev.inputTokens,
        output: prev.outputTokens,
        cacheRead: prev.cacheReadTokens,
      });
    }
  }
  return [...map.values()].sort(
    (a, b) => a.hourMs - b.hourMs || a.source.localeCompare(b.source) || a.model.localeCompare(b.model),
  );
}

/**
 * Filters aggregated hourly buckets against the member's bound Google Family email SHA-256 hash.
 * - `unbound` (no `expectedEmailHash`): passes all buckets through untouched (merging surface-tagged desktop buckets).
 * - `mismatch` (`activeEmailHash` present and != `expectedEmailHash`): accumulates any token/step growth
 *   since the last verified snapshot into persistent `excluded` offsets, and omits non-family buckets
 *   so non-family account usage is never uploaded.
 * - `verified` (`activeEmailHash === expectedEmailHash`): subtracts accumulated `excluded` offsets per bucket
 *   and updates `lastRaw` watermarks, so switching away and switching back within the same hour preserves
 *   exact family-only attribution.
 * - Desktop App (`surface: 'desktopApp'`) and Antigravity 2.x IDE (`surface: 'ide'`) are attributed
 *   independently against their own `activeBySource` slot before merging back into `source: 'desktop'`.
 */
export function applyAccountAttributionFilter(
  rawBuckets = [],
  {
    expectedEmailHash = '',
    activeEmailHash = '',
    activeBySource = null,
    syncedHashes = null,
    ledger = null,
    multiGroup = false,
    legacyIde = false,
    recoverLegacyIdeSince = null,
    cliStatusAt = null,
    entries = [],
    now = Date.now(),
  } = {},
) {
  const expected = normalizeSha256Hex(expectedEmailHash);
  const primaryActive = normalizeSha256Hex(activeEmailHash);
  const hasAnySurfaceTag = (rawBuckets || []).some(
    (b) => b && b.source === 'desktop' && (b.surface === 'desktopApp' || b.surface === 'ide'),
  );

  if (!expected) {
    return {
      buckets: hasAnySurfaceTag ? mergeAttributedBuckets(rawBuckets || []) : rawBuckets || [],
      accountStatus: 'unbound',
      pausedByMismatch: false,
      hasMismatchSource: false,
      hasDeferredUnknown: false,
      verifiedBucketKeys: new Set(),
      nextLedger: ledger || null,
    };
  }

  const minHourMs = now - LEDGER_RETENTION_MS;
  const validPrev =
    ledger &&
    typeof ledger === 'object' &&
    normalizeSha256Hex(ledger.expectedEmailHash) === expected &&
    Boolean(ledger.initialized);

  const nextLastRaw = validPrev ? pruneMapByHour(ledger.lastRaw, minHourMs) : {};
  const nextExcluded = validPrev ? pruneMapByHour(ledger.excluded, minHourMs) : {};
  const unknown = validPrev ? pruneMapByHour(ledger.unknown, minHourMs) : {};
  const prevSynced = syncedHashes && typeof syncedHashes === 'object' ? syncedHashes : {};
  // Pre-0.7.31 ledgers could hold a confirmed 1.x IDE store as "unknown".
  // Keep the withheld subset of excluded counters separately identifiable.
  // Even an empty map marks the upgrade, so later gaps cannot be reclaimed.
  const upgrading = validPrev && !Object.hasOwn(ledger, 'legacyIdeHeld');
  const legacyIdeHeld = validPrev ? pruneMapByHour(ledger.legacyIdeHeld, minHourMs) : {};
  let legacyIdeRecoveredSteps = 0;

  // A delayed statusLine can identify a recent CLI turn (#43). Check actual
  // step times because re-scanning an old DB also advances ledger.updatedAt.
  const recentCliSteps = new Map();
  if (validPrev && ledger.unknown && cliStatusAt && cliStatusAt >= ledger.updatedAt &&
      cliStatusAt <= now && now - cliStatusAt <= CLI_SESSION_TTL_MS) {
    for (const e of entries) {
      if (e.source !== 'cli' || e.ts > cliStatusAt || cliStatusAt - e.ts > CLI_SESSION_TTL_MS) continue;
      const key = `${toHourBucketMs(e.ts)}|cli|${e.model}`;
      recentCliSteps.set(key, (recentCliSteps.get(key) || 0) + 1);
    }
  }

  // Track whether both Desktop App and 2.x IDE contributed to the same (hourMs, model) so
  // single-surface upgrades inherit legacy `hour|desktop|model` ledger state cleanly while
  // coexisting dual-surface hours stay strictly isolated per surface.
  const desktopSurfaceCountByLegacyKey = new Map();
  if (hasAnySurfaceTag) {
    for (const b of rawBuckets || []) {
      if (b && b.source === 'desktop' && (b.surface === 'desktopApp' || b.surface === 'ide')) {
        const legacyKey = `${b.hourMs}|desktop|${b.model}`;
        let sSet = desktopSurfaceCountByLegacyKey.get(legacyKey);
        if (!sSet) {
          sSet = new Set();
          desktopSurfaceCountByLegacyKey.set(legacyKey, sSet);
        }
        sSet.add(b.surface);
      }
    }
  }

  let hasMismatchSource = Boolean(primaryActive && primaryActive !== expected);
  let hasDeferredUnknown = false;
  const verifiedBucketKeys = new Set();
  const adjusted = [];

  for (const b of rawBuckets || []) {
    const hasSurface = Boolean(b.source === 'desktop' && (b.surface === 'desktopApp' || b.surface === 'ide'));
    const legacyKey = `${b.hourMs}|${b.source}|${b.model}`;
    const key = hasSurface ? `${b.hourMs}|${b.source}:${b.surface}|${b.model}` : legacyKey;
    const isSingleDesktopSurface = !hasSurface || (desktopSurfaceCountByLegacyKey.get(legacyKey)?.size || 0) <= 1;

    // One-time seamless migration of legacy combined `hour|desktop|model` ledger entry when only 1 surface exists.
    if (hasSurface && isSingleDesktopSurface && validPrev && !nextLastRaw[key] && nextLastRaw[legacyKey]) {
      nextLastRaw[key] = nextLastRaw[legacyKey];
      if (nextExcluded[legacyKey] && !nextExcluded[key]) {
        nextExcluded[key] = nextExcluded[legacyKey];
      }
      delete nextLastRaw[legacyKey];
      delete nextExcluded[legacyKey];
    }

    // Do not substitute a sibling GUI's account when a specific source is
    // missing. A lone legacy Desktop install may still rely on its CLI login.
    const sibling = hasSurface && activeBySource?.[b.surface === 'ide' ? 'desktopApp' : 'ide'];
    const pending = unknown[key];
    const requireSourceIdentity = multiGroup || b.surface === 'ide' || !isSingleDesktopSurface || Boolean(sibling || pending);
    let rawSourceActive = primaryActive;
    if (activeBySource && typeof activeBySource === 'object') {
      if (hasSurface) {
        const surfaceHash = normalizeSha256Hex(activeBySource[b.surface]);
        const desktopFallback = normalizeSha256Hex(activeBySource.desktop);
        rawSourceActive = requireSourceIdentity ? surfaceHash : surfaceHash || desktopFallback || primaryActive;
      } else if (b.source in activeBySource) {
        rawSourceActive = activeBySource[b.source];
      }
    }
    const sourceActive = normalizeSha256Hex(rawSourceActive);
    const deferred = !sourceActive && requireSourceIdentity;
    const mismatch = sourceActive && sourceActive !== expected;
    const verifiedSibling = !isSingleDesktopSurface && normalizeSha256Hex(sibling) === expected;
    let cur = makeRawSnap(b);
    const legacyMatch = legacyIde && hasSurface && b.surface === 'desktopApp' && sourceActive === expected;
    const canRecover = legacyMatch && recoverLegacyIdeSince != null && b.hourMs >= recoverLegacyIdeSince &&
      usageCounters.every(k => cur[k] >= (pending?.[k] || 0) && cur[k] >= (nextLastRaw[key]?.[k] || 0));
    if (deferred || mismatch || pending) {
      const prev = nextLastRaw[key] || (isSingleDesktopSurface ? parseFingerprintSnap(prevSynced[legacyKey]) : emptySnap);
      const unchanged = pending && usageCounters.every(k => cur[k] === pending[k]);
      // A temporarily shortened scan cannot erase the earlier unknown high water.
      if (pending) {
        for (const k of usageCounters) cur[k] = Math.max(cur[k], pending[k]);
      }
      if (deferred) {
        // Preserve the last confirmed totals while holding unknown growth locally.
        if (pending || usageCounters.some(k => cur[k] > prev[k])) {
          hasDeferredUnknown = true;
          unknown[key] = cur;
        }
        if (!nextLastRaw[key]) continue;
        cur = prev;
      } else {
        // A later login or a growing counter does not identify old turns.
        const lateStatus = unchanged && cur.steps > prev.steps &&
          (recentCliSteps.get(key) || 0) >= cur.steps - prev.steps;
        if (mismatch || !lateStatus) {
          const observed = mismatch ? cur : pending;
          // Older hooks only read excluded, so always preserve that offset.
          if (upgrading && legacyMatch && pending && isSingleDesktopSurface && pending.steps > prev.steps) {
            legacyIdeHeld[key] = excludeGrowth(null, prev, pending);
          }
          nextExcluded[key] = excludeGrowth(nextExcluded[key], prev, observed);
        }
        delete unknown[key];
        if (mismatch) {
          hasMismatchSource = true;
          // Both GUIs share one server bucket. When its sibling is still
          // verified, retain this surface's already confirmed contribution.
          if (!verifiedSibling) {
            nextLastRaw[key] = cur;
            continue;
          }
        }
      }
    }

    nextLastRaw[key] = cur;
    const ex = nextExcluded[key] || emptySnap;
    const held = legacyIdeHeld[key];
    if (canRecover && held && usageCounters.every(k => held[k] <= ex[k] && ex[k] <= cur[k])) {
      for (const field of usageCounters) ex[field] -= held[field];
      if (!usageCounters.some(field => ex[field])) delete nextExcluded[key];
      legacyIdeRecoveredSteps += held.steps;
      delete legacyIdeHeld[key];
    }
    const inputTokens = Math.max(0, cur.in - ex.in);
    const outputTokens = Math.max(0, cur.out - ex.out);
    const cacheReadTokens = Math.max(0, cur.cache - ex.cache);
    const thinkingTokens = Math.max(0, cur.think - ex.think);
    const steps = Math.max(0, cur.steps - ex.steps);

    if (inputTokens + outputTokens + cacheReadTokens === 0 && steps === 0) continue;

    if (sourceActive === expected || deferred || verifiedSibling) {
      verifiedBucketKeys.add(legacyKey);
    }

    adjusted.push({
      hourMs: b.hourMs,
      source: b.source,
      model: b.model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      thinkingTokens,
      steps: Math.max(1, steps),
      estUsd: estimateUsageUsd({
        model: b.model,
        input: inputTokens,
        output: outputTokens,
        cacheRead: cacheReadTokens,
      }),
    });
  }

  const finalBuckets = hasAnySurfaceTag ? mergeAttributedBuckets(adjusted) : adjusted;

  let accountStatus = 'unknown';
  let pausedByMismatch = false;
  if (primaryActive) {
    if (primaryActive === expected) {
      accountStatus = 'verified';
    } else {
      accountStatus = 'mismatch';
      pausedByMismatch = true;
    }
  }

  return {
    buckets: finalBuckets,
    accountStatus,
    pausedByMismatch,
    hasMismatchSource,
    hasDeferredUnknown,
    legacyIdeRecoveredSteps,
    legacyIdePendingSteps: Object.values(legacyIdeHeld).reduce((sum, row) => sum + row.steps, 0),
    verifiedBucketKeys,
    nextLedger: {
      expectedEmailHash: expected,
      initialized: true,
      lastRaw: nextLastRaw,
      excluded: nextExcluded,
      legacyIdeHeld,
      ...(Object.keys(unknown).length ? { unknown } : {}),
      updatedAt: now,
    },
  };
}

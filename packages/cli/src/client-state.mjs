// State shared by terminal and slash-command joins and syncs (supports multi-group memberships).
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readJsonSafe, writeJsonAtomic as writeCoreJsonAtomic } from '../../core/src/fs-json.mjs';
import {
  AGY_FAMILY_VERSION, bucketFingerprint, bucketKey, buildSyncPayload, decodeInviteInput, fetchMemberIdentity, getOrCreateSharedDeviceId,
  hasLocalHostedConversationDbs, listMasterConfigs, normalizeSha256Hex, pruneQuotaCacheAccounts, pushSyncPayload, readRecentCliSession, removeQuotaProfile, sameBoardUrl, toHourBucketMs,
} from '../../core/src/index.mjs';

import { isHostedUsageSource } from '../../core/src/usage-sources.mjs';
import { signalTime, syncTrigger } from '../../core/src/device-activity.mjs';
import { captureUnconfirmed, pruneReplayRecords, reconcileReplayTotals } from './replay-totals.mjs';
import { cancelPendingSync, openLocalDb, pendingScope, withClientConfigLock } from './pending-sync.mjs';

const MEMBERSHIP_STATE_REL_RE = /^memberships\/[a-zA-Z0-9_-]{1,64}$/;

const MEMBERSHIP_RESET_FILES = [
  'sync-schedule.json',
  'account-ledger.json',
  'synced-hashes.json',
  'pending-buckets.json',
  'replay-totals.json',
  'local-odometer-baseline.json',
  'expired-buckets.json',
  'last-payload.json',
  'last-result.json',
  'last-reminder.json',
  'last-version-reminder.json',
  'lock-state.json',
  'lock-notices.db',
  'hook-check.json',
  'last-sync-error.json',
  'last-member-quota-push.json',
  'last-idle-coverage-push.json',
];

export function clientConfigDir(home = homedir()) {
  return join(home, '.config', 'agy-family');
}

export function resolveMembershipStateDir(home = homedir(), membership = null) {
  const base = clientConfigDir(home);
  const rel = typeof membership?.stateDir === 'string' ? membership.stateDir.trim() : '';
  if (!rel || !MEMBERSHIP_STATE_REL_RE.test(rel)) return base;
  return join(base, rel);
}

export function writeJsonAtomic(filePath, data, mode = undefined) {
  writeCoreJsonAtomic(filePath, data, mode === undefined ? null : mode);
}

export { readJsonSafe };

function normalizeUsageSince(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function normalizeMembershipEntry(raw, { fallbackDeviceId = '', defaultId = 'primary', defaultStateDir = '' } = {}) {
  if (!raw || typeof raw !== 'object' || !raw.url) return null;
  const relStateDir =
    typeof raw.stateDir === 'string' && MEMBERSHIP_STATE_REL_RE.test(raw.stateDir.trim())
      ? raw.stateDir.trim()
      : defaultStateDir;
  const entry = {
    id: String(raw.id || defaultId).trim() || defaultId,
    stateDir: relStateDir,
    deviceId: String(raw.deviceId || fallbackDeviceId || '').trim(),
    url: String(raw.url).trim(),
    token: String(raw.token || '').trim(),
    expectedEmailHash: normalizeSha256Hex(raw.expectedEmailHash || ''),
    viewKey: String(raw.viewKey || ''),
    boardTitle: String(raw.boardTitle || ''),
  };
  if (raw.memberId !== undefined && raw.memberId !== null && String(raw.memberId).trim()) {
    entry.memberId = String(raw.memberId).trim();
  }
  if (raw.memberName !== undefined) {
    entry.memberName = String(raw.memberName || '');
  }
  if (raw.usageSince !== undefined) {
    entry.usageSince = normalizeUsageSince(raw.usageSince);
  }
  if (raw.joinedAt !== undefined) {
    entry.joinedAt = raw.joinedAt;
  }
  if (raw.syncScope) {
    entry.syncScope = String(raw.syncScope);
  }
  if (raw.trustVerifiedOrca === true) entry.trustVerifiedOrca = true;
  if (raw.trustHostedSources !== undefined) {
    entry.trustHostedSources = Boolean(raw.trustHostedSources);
  }
  if (raw.role) {
    entry.role = String(raw.role);
  }
  return entry;
}

export function readClientMemberships(home = homedir()) {
  const cfgPath = join(clientConfigDir(home), 'client.json');
  const raw = readJsonSafe(cfgPath);
  if (!raw || typeof raw !== 'object') {
    return { version: 2, deviceId: '', activeId: '', memberships: [], trustHostedSources: false };
  }
  if (Array.isArray(raw.memberships)) {
    const memberships = [];
    const seenIds = new Set();
    for (let i = 0; i < raw.memberships.length; i++) {
      const m = raw.memberships[i];
      const norm = normalizeMembershipEntry(m, {
        fallbackDeviceId: raw.deviceId || '',
        defaultId: i === 0 ? 'primary' : `grp_${i + 1}`,
        defaultStateDir: '',
      });
      if (!norm) continue;
      if (seenIds.has(norm.id)) continue;
      seenIds.add(norm.id);
      memberships.push(norm);
    }
    const activeId = memberships.some((m) => m.id === raw.activeId) ? raw.activeId : memberships[0]?.id || '';
    return {
      version: 2,
      deviceId: String(raw.deviceId || memberships[0]?.deviceId || '').trim(),
      activeId,
      memberships,
      trustHostedSources: Boolean(raw.trustHostedSources ?? memberships[0]?.trustHostedSources),
    };
  }
  const single = normalizeMembershipEntry(raw, {
    fallbackDeviceId: raw.deviceId || '',
    defaultId: 'primary',
    defaultStateDir: '',
  });
  return {
    version: 2,
    deviceId: String(raw.deviceId || '').trim(),
    activeId: single ? single.id : '',
    memberships: single ? [single] : [],
    trustHostedSources: Boolean(raw.trustHostedSources),
  };
}

export function writeClientMemberships(home = homedir(), state) {
  const cfgPath = join(clientConfigDir(home), 'client.json');
  const list = Array.isArray(state?.memberships) ? state.memberships.filter((m) => m && m.url) : [];
  if (list.length === 0) {
    rmSync(cfgPath, { force: true });
    return null;
  }
  const active = list.find((m) => m.id === state.activeId) || list[0];
  const deviceId = String(state.deviceId || active.deviceId || '').trim();
  const normalizedList = list.map((m) => ({
    ...m,
    ...(deviceId ? { deviceId } : {}),
  }));
  const activeEntry = normalizedList.find((m) => m.id === active.id) || normalizedList[0];
  const out = {
    ...activeEntry,
    version: 2,
    ...(deviceId ? { deviceId } : {}),
    activeId: activeEntry.id,
    ...(state.trustHostedSources !== undefined
      ? { trustHostedSources: Boolean(state.trustHostedSources) }
      : activeEntry.trustHostedSources !== undefined
        ? { trustHostedSources: Boolean(activeEntry.trustHostedSources) }
        : {}),
    memberships: normalizedList,
  };
  writeJsonAtomic(cfgPath, out, 0o600);
  return out;
}

export function getMembershipById(home = homedir(), id = '') {
  const state = readClientMemberships(home);
  if (state.memberships.length === 0) return null;
  if (id) {
    return state.memberships.find((m) => m.id === id) || null;
  }
  return state.memberships.find((m) => m.id === state.activeId) || state.memberships[0] || null;
}

export function getRootMembership(home = homedir()) {
  const state = readClientMemberships(home);
  return state.memberships.find((m) => !m.stateDir) || null;
}

export function findMatchingMemberships(memberships, selector = '') {
  const list = Array.isArray(memberships) ? memberships : [];
  const q = String(selector || '').trim();
  if (!q || list.length === 0) return [];
  if (/^\d+$/.test(q)) {
    const idx = Number(q) - 1;
    return idx >= 0 && idx < list.length ? [list[idx]] : [];
  }
  if (/^https?:\/\//i.test(q)) {
    return list.filter((m) => sameBoardUrl(m.url, q));
  }
  const low = q.toLowerCase().replace(/\/+$/, '');
  const exact = list.filter(
    (m) =>
      String(m.id || '').toLowerCase() === low ||
      String(m.memberId || '').toLowerCase() === low ||
      String(m.boardTitle || '').trim().toLowerCase() === low ||
      String(m.memberName || '').trim().toLowerCase() === low ||
      String(m.url || '').trim().toLowerCase().replace(/\/+$/, '') === low,
  );
  if (exact.length > 0) return exact;
  return list.filter(
    (m) =>
      String(m.id || '').toLowerCase().includes(low) ||
      String(m.boardTitle || '').toLowerCase().includes(low) ||
      String(m.memberName || '').toLowerCase().includes(low) ||
      String(m.url || '').toLowerCase().includes(low),
  );
}

export function findMembershipBySelector(memberships, selector = '') {
  const list = Array.isArray(memberships) ? memberships : [];
  if (list.length === 0) return null;
  const q = String(selector || '').trim();
  if (!q) return null;
  if (/^\d+$/.test(q)) {
    const idx = Number(q) - 1;
    return idx >= 0 && idx < list.length ? list[idx] : null;
  }
  if (/^https?:\/\//i.test(q)) {
    return list.find((m) => sameBoardUrl(m.url, q)) || null;
  }
  const low = q.toLowerCase().replace(/\/+$/, '');
  const exact = list.find(
    (m) =>
      String(m.id || '').toLowerCase() === low ||
      String(m.memberId || '').toLowerCase() === low ||
      String(m.boardTitle || '').trim().toLowerCase() === low ||
      String(m.memberName || '').trim().toLowerCase() === low ||
      String(m.url || '').trim().toLowerCase().replace(/\/+$/, '') === low,
  );
  if (exact) return exact;

  const partial = list.filter(
    (m) =>
      String(m.id || '').toLowerCase().includes(low) ||
      String(m.boardTitle || '').toLowerCase().includes(low) ||
      String(m.memberName || '').toLowerCase().includes(low) ||
      String(m.url || '').toLowerCase().includes(low),
  );
  return partial.length === 1 ? partial[0] : null;
}

export function resolveMembershipForAccount(
  memberships,
  { activeHash = '', activeBySource = null, surface = '', strictSurface = false } = {},
) {
  const list = Array.isArray(memberships) ? memberships.filter((m) => m && m.url) : [];
  if (list.length === 0) return { membership: null, matched: false, reason: 'empty', activeHash: '' };
  const surfaceRaw = strictSurface
    ? surface === 'ide'
      ? activeBySource?.ide || ''
      : surface === 'desktop'
        ? activeBySource?.desktopApp || activeBySource?.desktop || ''
        : surface === 'cli'
          ? activeBySource?.cli || ''
          : activeHash || activeBySource?.cli || activeBySource?.desktop || activeBySource?.ide
    : surface === 'ide'
      ? activeBySource?.ide || activeBySource?.desktop || activeHash
      : surface === 'desktop'
        ? activeBySource?.desktopApp || activeBySource?.desktop || activeHash
        : surface === 'cli'
          ? activeBySource?.cli || activeHash
          : activeHash || activeBySource?.cli || activeBySource?.desktop || activeBySource?.ide;
  const slotHash = normalizeSha256Hex(surfaceRaw || '');
  if (slotHash) {
    const exact = list.find((m) => normalizeSha256Hex(m.expectedEmailHash) === slotHash);
    if (exact) return { membership: exact, matched: true, reason: 'exact', activeHash: slotHash };
    const unbound = list.find((m) => !normalizeSha256Hex(m.expectedEmailHash));
    if (unbound) return { membership: unbound, matched: true, reason: 'unbound', activeHash: slotHash };
    return { membership: null, matched: false, reason: 'personal', activeHash: slotHash };
  }
  if (list.length === 1) {
    return { membership: list[0], matched: false, reason: 'fallback-single', activeHash: '' };
  }
  return { membership: null, matched: false, reason: 'ambiguous', activeHash: '' };
}

function deriveMembershipId(url, memberId, existingMemberships = []) {
  const used = new Set((existingMemberships || []).map((m) => m.id));
  let slug = 'grp';
  try {
    const u = new URL(url);
    const hostPart = u.hostname.split('.')[0] || 'grp';
    slug = hostPart.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'grp';
  } catch {
    slug = 'grp';
  }
  const digest = createHash('sha256').update(`${url}|${memberId || ''}`).digest('hex').slice(0, 8);
  let candidate = `${slug}_${digest}`;
  let salt = 1;
  while (used.has(candidate) || candidate === 'primary') {
    candidate = `${slug}_${digest}_${salt++}`;
  }
  return candidate.slice(0, 48);
}

export function reconcileUsageSinceState(stateDir, prevUsageSince, nextUsageSince) {
  if (!stateDir) return;
  const prevNorm = normalizeUsageSince(prevUsageSince);
  const nextNorm = normalizeUsageSince(nextUsageSince);
  const prevFloor = prevNorm !== null ? toHourBucketMs(prevNorm) : null;
  const nextFloor = nextNorm !== null ? toHourBucketMs(nextNorm) : null;
  if (prevFloor === nextFloor) return;

  // Cutoff moved earlier or cleared to null -> drop pre-cutoff entries from synced-hashes.json
  // so the next delta sync backfills the newly exposed hours automatically.
  if (prevFloor !== null && (nextFloor === null || nextFloor < prevFloor)) {
    const hashesPath = join(stateDir, 'synced-hashes.json');
    const saved = readJsonSafe(hashesPath);
    if (saved && typeof saved === 'object') {
      let changed = false;
      const pruned = {};
      for (const [k, v] of Object.entries(saved)) {
        const hourMs = Number(k.split('|')[0]);
        const newlyExposed = Number.isFinite(hourMs) && hourMs < prevFloor && (nextFloor === null || hourMs >= nextFloor);
        if (newlyExposed) {
          changed = true;
          continue;
        }
        pruned[k] = v;
      }
      if (changed) {
        if (Object.keys(pruned).length > 0) writeJsonAtomic(hashesPath, pruned, 0o600);
        else rmSync(hashesPath, { force: true });
      }
    }
  }

  // Cutoff moved later -> drop now-ineligible pre-cutoff buckets from pending-buckets.json and replay-totals.json.
  if (nextFloor !== null && (prevFloor === null || nextFloor > prevFloor)) {
    const pendingPath = join(stateDir, 'pending-buckets.json');
    const savedPending = readJsonSafe(pendingPath);
    if (savedPending && Array.isArray(savedPending.buckets)) {
      const kept = savedPending.buckets.filter((b) => !Number.isFinite(Number(b?.hourMs)) || Number(b.hourMs) >= nextFloor);
      if (kept.length !== savedPending.buckets.length) {
        if (kept.length > 0) writeJsonAtomic(pendingPath, { ...savedPending, buckets: kept }, 0o600);
        else rmSync(pendingPath, { force: true });
      }
    }
    const basisPath = join(stateDir, 'replay-totals.json');
    const savedBasis = readJsonSafe(basisPath);
    if (savedBasis?.buckets && typeof savedBasis.buckets === 'object') {
      let changed = false;
      const kept = {};
      for (const [k, v] of Object.entries(savedBasis.buckets)) {
        const hourMs = Number(k.split('|')[0]);
        if (Number.isFinite(hourMs) && hourMs < nextFloor) {
          changed = true;
          continue;
        }
        kept[k] = v;
      }
      if (changed) {
        if (Object.keys(kept).length > 0) writeJsonAtomic(basisPath, { ...savedBasis, buckets: kept }, 0o600);
        else rmSync(basisPath, { force: true });
      }
    }
  }
}

function pruneDepartedQuotaAuth(home, departedHashes = []) {
  const cleanDeparted = new Set(departedHashes.map((h) => normalizeSha256Hex(h)).filter(Boolean));
  if (cleanDeparted.size === 0) return;
  withClientConfigLock(home, () => {
    const liveMemberships = readClientMemberships(home).memberships;
    const keep = new Set(liveMemberships.map((m) => normalizeSha256Hex(m?.expectedEmailHash)).filter(Boolean));
    try {
      for (const m of listMasterConfigs({ home })) {
        const masterHash = normalizeSha256Hex(m?.emailHash || '');
        if (masterHash) keep.add(masterHash);
      }
    } catch {
      // Ignore unreadable master config.
    }
    const toRemove = [...cleanDeparted].filter((emailHash) => !keep.has(emailHash));
    for (const emailHash of toRemove) {
      try {
        removeQuotaProfile({ home, emailHash });
      } catch {
        // Best-effort cleanup when quota-profiles lock is busy; never clobber an active reference or fail leave.
      }
    }
    if (toRemove.length > 0) {
      try {
        pruneQuotaCacheAccounts({ home, emailHashes: toRemove });
      } catch {
        // Best-effort cleanup of departed quota-cache entries.
      }
    }
    const authPath = join(clientConfigDir(home), 'family-quota-auth.json');
    const saved = readJsonSafe(authPath);
    if (!saved || typeof saved !== 'object' || !saved.accounts || typeof saved.accounts !== 'object') return;
    let changed = false;
    const nextAccounts = { ...saved.accounts };
    for (const h of cleanDeparted) {
      if (keep.has(h)) continue;
      if (Object.prototype.hasOwnProperty.call(nextAccounts, h)) {
        delete nextAccounts[h];
        changed = true;
      }
    }
    if (!changed) return;
    if (Object.keys(nextAccounts).length === 0) {
      rmSync(authPath, { force: true });
    } else {
      writeJsonAtomic(authPath, { ...saved, accounts: nextAccounts }, 0o600);
    }
  });
}

export function wipeMembershipState(home = homedir(), membership = null, { includeDir = true } = {}) {
  const dir = resolveMembershipStateDir(home, membership);
  try {
    cancelPendingSync(home, { stateDir: dir });
  } catch {
    // Best-effort cancellation (e.g. if directory is already gone or locked on Windows).
  }
  const wipeJsonFiles = () => {
    for (const file of MEMBERSHIP_RESET_FILES) {
      try {
        rmSync(join(dir, file), { force: true });
      } catch {
        // Ignore transient Windows EBUSY lock on individual state files.
      }
    }
  };
  if (membership?.stateDir && MEMBERSHIP_STATE_REL_RE.test(membership.stateDir)) {
    if (includeDir) {
      try {
        rmSync(dir, { recursive: true, force: true });
        return;
      } catch {
        // Windows EBUSY when a detached drain-pending worker still holds upload-lock.db open:
        // remove JSON credentials/checkpoints gracefully so leave/join never aborts.
        wipeJsonFiles();
        try {
          rmSync(join(dir, 'scan-cache.json'), { force: true });
        } catch {}
        return;
      }
    }
    wipeJsonFiles();
    return;
  }
  wipeJsonFiles();
}

export function cancelAllPendingSyncs(home = homedir()) {
  const base = clientConfigDir(home);
  try {
    cancelPendingSync(home, { stateDir: base });
  } catch {
    // Best-effort cancellation.
  }
  const { memberships } = readClientMemberships(home);
  const visited = new Set([base]);
  for (const m of memberships) {
    const dir = resolveMembershipStateDir(home, m);
    if (visited.has(dir)) continue;
    visited.add(dir);
    try {
      cancelPendingSync(home, { stateDir: dir });
    } catch {
      // Best-effort cancellation.
    }
  }
  const subRoot = join(base, 'memberships');
  try {
    if (existsSync(subRoot)) {
      for (const entry of readdirSync(subRoot)) {
        const dir = join(subRoot, entry);
        if (visited.has(dir)) continue;
        visited.add(dir);
        try {
          cancelPendingSync(home, { stateDir: dir });
        } catch {
          // Best-effort cancellation.
        }
      }
    }
  } catch {
    // Ignore read errors.
  }
}

export function updateMembershipRecord(home = homedir(), cfg, patch = {}) {
  return withClientConfigLock(home, () => {
    const state = readClientMemberships(home);
    const idx = state.memberships.findIndex(
      (m) =>
        (cfg?.id && m.id === cfg.id) ||
        (sameBoardUrl(m.url, cfg?.url) && m.token === cfg?.token),
    );
    if (idx < 0) return null;
    const updated = { ...state.memberships[idx], ...patch };
    state.memberships[idx] = updated;
    writeClientMemberships(home, state);
    if (cfg && typeof cfg === 'object') Object.assign(cfg, patch);
    return updated;
  });
}

export function removeClientMembership(home = homedir(), selector = '', { all = false } = {}) {
  const outcome = withClientConfigLock(home, () => {
    const state = readClientMemberships(home);
    if (all) {
      rmSync(join(clientConfigDir(home), 'client.json'), { force: true });
      return { removed: state.memberships, remaining: [], ambiguous: false, wipeAll: true };
    }
    if (state.memberships.length === 0) {
      rmSync(join(clientConfigDir(home), 'client.json'), { force: true });
      return { removed: [], remaining: [], ambiguous: false, wipeAll: true };
    }
    if (!selector) {
      if (state.memberships.length > 1) {
        return { removed: [], remaining: state.memberships, ambiguous: true, wipeAll: false };
      }
      const target = state.memberships[0];
      rmSync(join(clientConfigDir(home), 'client.json'), { force: true });
      pruneDepartedQuotaAuth(home, [target.expectedEmailHash]);
      return { removed: [target], remaining: [], ambiguous: false, wipeAll: false };
    }
    const target = findMembershipBySelector(state.memberships, selector);
    if (!target) {
      return { removed: [], remaining: state.memberships, ambiguous: false, notFound: true, wipeAll: false };
    }
    const remaining = state.memberships.filter((m) => m.id !== target.id);
    const nextActiveId = state.activeId === target.id ? remaining[0]?.id || '' : state.activeId;
    writeClientMemberships(home, { ...state, activeId: nextActiveId, memberships: remaining });
    pruneDepartedQuotaAuth(home, [target.expectedEmailHash]);
    return { removed: [target], remaining, ambiguous: false, wipeAll: false };
  });

  if (outcome.ambiguous || outcome.notFound) {
    return outcome;
  }
  // Wipe membership directories AFTER updating client.json so in-flight workers fail
  // assertCurrentClient immediately and Windows EBUSY on open SQLite files cannot abort leave.
  if (outcome.wipeAll) {
    cancelAllPendingSyncs(home);
    for (const m of outcome.removed) {
      wipeMembershipState(home, m);
    }
    try {
      rmSync(join(clientConfigDir(home), 'memberships'), { recursive: true, force: true });
    } catch {
      // Ignore Windows EBUSY if a worker is exiting.
    }
  } else {
    for (const m of outcome.removed) {
      wipeMembershipState(home, m);
    }
  }
  if (outcome.wipeAll) {
    pruneDepartedQuotaAuth(
      home,
      outcome.removed.map((m) => m.expectedEmailHash),
    );
  }
  return outcome;
}

export function noteHookCheck(stateDir, now) {
  // Never let diagnostic I/O interrupt the real check, including when the
  // policy is read from cache. Do not persist any part of the hook payload.
  try { writeJsonAtomic(join(stateDir, 'hook-check.json'), { at: now }, 0o600); } catch {}
}

const LOCK_NOTICE_COOLDOWN_MS = 60_000;

// Each hook runs in a fresh process. Keep the notice claim independent of the
// lock snapshot, which can be replaced by a concurrent sync or status check.
export function claimLockNotice(home, cfg, key, now) {
  let db;
  try {
    db = openLocalDb(home, 'lock-notices.db', resolveMembershipStateDir(home, cfg));
    db.exec(`PRAGMA busy_timeout=150;
      CREATE TABLE IF NOT EXISTS notices (key TEXT PRIMARY KEY, shown_at INTEGER NOT NULL)`);
    const first = db.prepare(`INSERT INTO notices VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET shown_at = excluded.shown_at
      WHERE abs(excluded.shown_at - shown_at) >= ?`).run(key, now, LOCK_NOTICE_COOLDOWN_MS);
    if (!first.changes) return false;
    db.prepare('DELETE FROM notices WHERE abs(? - shown_at) >= ?').run(now, LOCK_NOTICE_COOLDOWN_MS);
    return true;
  } catch {
    // A broken/read-only cache may repeat a warning, never allow a blocked turn.
    return true;
  } finally {
    try { db?.close(); } catch {}
  }
}

export function syncDiagnostics(stateDir, cfg, trigger, now) {
  const policy = readJsonSafe(join(stateDir, 'lock-state.json'));
  const matches = policy?.lock && policy.url === cfg.url && (!cfg.memberId || policy.memberId === cfg.memberId);
  return {
    trigger: syncTrigger(trigger),
    preInvocationAt: signalTime(readJsonSafe(join(stateDir, 'hook-check.json'))?.at, now),
    policyReceivedAt: matches ? signalTime(policy.checkedAt, now) : null,
  };
}

// Keep `lock-state.json` fresh whenever ANY sync succeeds (CLI, Stop drain-pending, or /family sync),
// recording local clock (`checkedAt`) and server clock (`serverSyncedAt`) separately so PC clock skew
// can never let an older lock snapshot override a newer unlock from the server.
export function writeLockStateFromSyncResult(res, { cfg, home = homedir(), now = Date.now() } = {}) {
  if (!cfg?.url || !res?.member?.lock || typeof res.member.lock !== 'object') return false;
  try {
    const dir = resolveMembershipStateDir(home, cfg);
    const lockPath = join(dir, 'lock-state.json');
    const prev = readJsonSafe(lockPath);
    const prevSame =
      prev &&
      prev.url === cfg.url &&
      (!cfg.memberId || !prev.memberId || prev.memberId === cfg.memberId);
    const serverSyncedAt = Number(res.syncedAt) || 0;
    const snap = {
      url: cfg.url,
      memberId: res.member.id || cfg.memberId || (prevSame ? prev.memberId : null) || null,
      role: res.member.role || (prevSame ? prev.role : null) || null,
      checkedAt: now,
      syncedAt: now,
      serverSyncedAt,
      lock: res.member.lock,
      lastUnlockedCheckAt: res.member.lock.locked ? (prevSame ? prev.lastUnlockedCheckAt : undefined) : now,
      serverVersion: typeof res.serverVersion === 'string' ? res.serverVersion : (prevSame ? prev.serverVersion || '' : ''),
      minClientVersion: typeof res.minClientVersion === 'string' ? res.minClientVersion : (prevSame ? prev.minClientVersion || '' : ''),
      quotaMode: res.member.quotaMode,
      quotaStatus: res.member.quotaStatus,
      quotaUsedPct: res.member.quotaUsedPct,
      poolUsedPct: res.member.poolUsedPct,
      quotaPct: res.member.quotaPct,
      limitingQuotaPool: res.member.limitingQuotaPool || null,
      resetAt: res.member.resetAt || res.member.lock?.until || null,
      capStatus: res.member.capStatus,
      capReason: res.member.capReason,
    };
    writeJsonAtomic(lockPath, snap, 0o600);
    return true;
  } catch {
    return false;
  }
}

function buildMembershipConflictError({ conflicts, incomingHash }) {
  const names = conflicts
    .map((c) => `${c.boardTitle || c.url} (${c.url})`)
    .join('、');
  const hasUnbound = !incomingHash || conflicts.some((c) => !normalizeSha256Hex(c.expectedEmailHash));
  const message = hasUnbound
    ? `当前设备已加入家庭组 ${names}，且其中至少一个组未绑定 Google 邮箱，无法在同一台设备上自动区分多组账号归属。如需同时加入多个家庭组，请先在各看板后台为成员绑定各自对应的 Google 邮箱后再重新加入；如确认要覆盖替换现有家庭组，请追加 --force。`
    : `当前设备已使用同一个绑定 Google 邮箱加入了家庭组 ${names}（同一 Google 账号不能同时归属两个家庭组）。若要替换为新看板，请追加 --force；若要加入第二个家庭组，请使用另一组对应邮箱的邀请码。`;
  const err = new Error(message);
  err.code = 'MEMBERSHIP_CONFLICT';
  err.conflicts = conflicts.map((c) => ({
    id: c.id,
    url: c.url,
    boardTitle: c.boardTitle || '',
    memberName: c.memberName || '',
    bound: Boolean(normalizeSha256Hex(c.expectedEmailHash)),
  }));
  return err;
}

// Resolve the invite against the board before changing credentials or sending usage.
// Supports multiple distinct-email family group memberships on the same device without silent overwrite.
export async function joinFamilyBoard(
  rawInvite,
  { home = homedir(), now = Date.now(), fetchFn = globalThis.fetch, forceReplace = false } = {},
) {
  const invite = decodeInviteInput(rawInvite);
  const initialState = readClientMemberships(home);
  const deviceId = getOrCreateSharedDeviceId({ home, fallbackId: initialState.deviceId });
  const identity = await fetchMemberIdentity({ ...invite, deviceId, fetchFn });
  const incomingHash = normalizeSha256Hex(identity.expectedEmailHash);

  // Pre-resolve legacy memberId for any same-board membership missing memberId BEFORE taking the config lock.
  const resolvedLegacyIds = new Map();
  for (const prev of initialState.memberships) {
    if (!sameBoardUrl(prev.url, invite.url) || prev.memberId) continue;
    const prevDir = resolveMembershipStateDir(home, prev);
    const ledgerPath = join(prevDir, 'account-ledger.json');
    if (existsSync(ledgerPath)) {
      const resolvedId =
        prev.token === invite.token
          ? identity.memberId
          : (await fetchMemberIdentity({ url: prev.url, token: prev.token, deviceId, fetchFn })).memberId;
      resolvedLegacyIds.set(prev.id, resolvedId);
    }
  }

  // Commit client.json atomically under client-config.lock.db BEFORE wiping old state directories
  // so concurrent workers cannot clobber client.json or block removal with Windows EBUSY locks.
  const commit = withClientConfigLock(home, () => {
    const state = readClientMemberships(home);
    const sameBoardEntries = state.memberships.filter((m) => sameBoardUrl(m.url, invite.url));
    let sameMemberTarget = null;
    let sameBoardReplaceTarget = null;

    for (const prev of sameBoardEntries) {
      const prevDir = resolveMembershipStateDir(home, prev);
      const ledgerPath = join(prevDir, 'account-ledger.json');
      const previousId = prev.memberId || resolvedLegacyIds.get(prev.id);
      if (previousId === identity.memberId) {
        sameMemberTarget = prev;
        break;
      }
      const prevBinding = normalizeSha256Hex(prev.expectedEmailHash || readJsonSafe(ledgerPath)?.expectedEmailHash);
      if (!incomingHash || !prevBinding || prevBinding === incomingHash) {
        sameBoardReplaceTarget = prev;
      }
    }

    if (sameMemberTarget || sameBoardReplaceTarget) {
      const target = sameMemberTarget || sameBoardReplaceTarget;
      const isSameMember = Boolean(sameMemberTarget);
      const targetDir = resolveMembershipStateDir(home, target);
      const ledgerPath = join(targetDir, 'account-ledger.json');
      const previousBinding = normalizeSha256Hex(target.expectedEmailHash || readJsonSafe(ledgerPath)?.expectedEmailHash);
      const keepState = isSameMember && previousBinding === incomingHash;

      const crossBoardConflicts = state.memberships.filter((m) => {
        if (m.id === target.id) return false;
        const mHash = normalizeSha256Hex(m.expectedEmailHash);
        if (!incomingHash || !mHash) return true;
        return mHash === incomingHash;
      });
      if (crossBoardConflicts.length > 0 && !forceReplace) {
        throw buildMembershipConflictError({ conflicts: crossBoardConflicts, incomingHash });
      }

      const conflictIds = new Set(crossBoardConflicts.map((c) => c.id));
      const nextUsageSince =
        identity.usageSince !== undefined ? normalizeUsageSince(identity.usageSince) : normalizeUsageSince(target.usageSince);
      const inheritedTrust =
        target.trustHostedSources !== undefined
          ? Boolean(target.trustHostedSources)
          : state.trustHostedSources
            ? true
            : undefined;

      const updated = {
        id: target.id,
        stateDir: target.stateDir || '',
        deviceId,
        url: invite.url,
        token: invite.token,
        memberId: identity.memberId,
        memberName: identity.memberName || invite.memberName || target.memberName || '',
        expectedEmailHash: incomingHash,
        usageSince: nextUsageSince,
        viewKey: invite.viewKey || (isSameMember ? target.viewKey : '') || '',
        boardTitle: invite.boardTitle || target.boardTitle || '',
        joinedAt: now,
        syncScope: keepState ? pendingScope(target) : randomBytes(16).toString('hex'),
        ...(inheritedTrust !== undefined ? { trustHostedSources: inheritedTrust } : {}),
        ...(keepState && target.trustVerifiedOrca ? { trustVerifiedOrca: true } : {}),
      };

      const nextMemberships = state.memberships
        .filter((m) => !conflictIds.has(m.id))
        .map((m) => (m.id === target.id ? updated : m));

      writeClientMemberships(home, {
        ...state,
        deviceId,
        activeId: updated.id,
        memberships: nextMemberships,
      });
      const departedHashes = [
        ...crossBoardConflicts.map((c) => c.expectedEmailHash),
        ...(!keepState && target.expectedEmailHash ? [target.expectedEmailHash] : []),
      ];
      if (departedHashes.length > 0) {
        pruneDepartedQuotaAuth(home, departedHashes);
      }
      return {
        result: {
          ...updated,
          joinAction: isSameMember ? 'updated' : 'replaced',
          totalMemberships: nextMemberships.length,
        },
        resetTarget: keepState ? null : target,
        reconcileTarget: keepState ? { dir: targetDir, prev: target.usageSince, next: nextUsageSince } : null,
        wipeConflicts: crossBoardConflicts,
        nextMemberships,
        wipeFreshPrimary: false,
      };
    }

    const conflicts = state.memberships.filter((m) => {
      const mHash = normalizeSha256Hex(m.expectedEmailHash);
      if (!incomingHash || !mHash) return true;
      return mHash === incomingHash;
    });

    if (conflicts.length > 0 && !forceReplace) {
      throw buildMembershipConflictError({ conflicts, incomingHash });
    }

    const conflictIds = new Set(conflicts.map((c) => c.id));
    const surviving = state.memberships.filter((m) => !conflictIds.has(m.id));
    const primaryInUse = surviving.some((m) => !m.stateDir);

    let nextId;
    let nextStateDir;
    let wipeFreshPrimary = false;
    if (surviving.length === 0 && !primaryInUse) {
      nextId = 'primary';
      nextStateDir = '';
      wipeFreshPrimary = true;
    } else {
      nextId = deriveMembershipId(invite.url, identity.memberId, surviving);
      nextStateDir = `memberships/${nextId}`;
    }

    const added = {
      id: nextId,
      stateDir: nextStateDir,
      deviceId,
      url: invite.url,
      token: invite.token,
      memberId: identity.memberId,
      memberName: identity.memberName || invite.memberName || '',
      expectedEmailHash: incomingHash,
      usageSince: identity.usageSince !== undefined ? normalizeUsageSince(identity.usageSince) : null,
      viewKey: invite.viewKey || '',
      boardTitle: invite.boardTitle || '',
      joinedAt: now,
      syncScope: randomBytes(16).toString('hex'),
      ...(state.trustHostedSources ? { trustHostedSources: true } : {}),
    };
    const nextMemberships = [...surviving, added];
    writeClientMemberships(home, {
      ...state,
      deviceId,
      activeId: added.id,
      memberships: nextMemberships,
    });
    if (conflicts.length > 0) {
      pruneDepartedQuotaAuth(
        home,
        conflicts.map((c) => c.expectedEmailHash),
      );
    }
    return {
      result: {
        ...added,
        joinAction: conflicts.length > 0 ? 'replaced' : surviving.length > 0 ? 'added' : 'joined',
        totalMemberships: nextMemberships.length,
      },
      resetTarget: null,
      reconcileTarget: null,
      wipeConflicts: conflicts,
      nextMemberships,
      wipeFreshPrimary,
    };
  });

  if (commit.resetTarget) {
    wipeMembershipState(home, commit.resetTarget, { includeDir: false });
  }
  if (commit.reconcileTarget) {
    reconcileUsageSinceState(commit.reconcileTarget.dir, commit.reconcileTarget.prev, commit.reconcileTarget.next);
  }
  for (const c of commit.wipeConflicts) {
    wipeMembershipState(home, c);
  }
  if (commit.wipeFreshPrimary) {
    wipeMembershipState(home, { id: 'primary', stateDir: '' });
  }
  return commit.result;
}

export function assertCurrentClient(cfg, home) {
  const state = readClientMemberships(home);
  const current =
    (cfg?.id ? state.memberships.find((m) => m.id === cfg.id) : null) ||
    state.memberships.find((m) => m.url === cfg?.url && m.token === cfg?.token) ||
    null;
  if (!current || current.url !== cfg.url || current.token !== cfg.token || current.joinedAt !== cfg.joinedAt) {
    throw new Error('Family membership changed during sync.');
  }
  return current;
}

// Resolve the binding before reading usage. A response to an upload is too late
// to keep another account's counters and session watermarks on the device.
export async function refreshSyncBinding(cfg, home, deviceId, fetchFn) {
  const identity = await fetchMemberIdentity({ url: cfg.url, token: cfg.token, deviceId, fetchFn });
  const current = assertCurrentClient(cfg, home);
  if (current.memberId && current.memberId !== identity.memberId) throw new Error('Family membership changed during sync.');
  const previous = normalizeSha256Hex(current.expectedEmailHash || cfg.expectedEmailHash);
  const expected = identity.expectedEmailHash || previous;
  const nextUsageSince =
    identity.usageSince !== undefined ? normalizeUsageSince(identity.usageSince) : current.usageSince;
  const usageSinceChanged =
    identity.usageSince !== undefined && normalizeUsageSince(current.usageSince) !== nextUsageSince;
  if (expected !== previous || !current.memberId || usageSinceChanged) {
    const dir = resolveMembershipStateDir(home, current);
    if (expected !== previous) rmSync(join(dir, 'replay-totals.json'), { force: true });
    if (previous && expected !== previous) {
      rmSync(join(dir, 'account-ledger.json'), { force: true });
      rmSync(join(dir, 'synced-hashes.json'), { force: true });
    }
    if (usageSinceChanged) {
      reconcileUsageSinceState(dir, current.usageSince, nextUsageSince);
    }
    const patch = {
      memberId: identity.memberId,
      expectedEmailHash: expected,
      ...(identity.usageSince !== undefined ? { usageSince: nextUsageSince } : {}),
    };
    updateMembershipRecord(home, current, patch);
  }
  Object.assign(cfg, {
    memberId: identity.memberId,
    expectedEmailHash: expected,
    ...(identity.usageSince !== undefined ? { usageSince: nextUsageSince } : {}),
  });
}

function hasUnconfirmedReplayPending(dir) {
  if (readJsonSafe(join(dir, 'last-result.json'))?.blockedByMinVersion) return true;
  const savedPending = readJsonSafe(join(dir, 'pending-buckets.json'));
  if (savedPending && !savedPending.stagedOnly) return true;
  const savedBasis = readJsonSafe(join(dir, 'replay-totals.json'));
  if (savedBasis) {
    if (!savedBasis.stagedOnly) return true;
    const buckets = savedBasis.buckets && typeof savedBasis.buckets === 'object' ? Object.values(savedBasis.buckets) : [];
    if (buckets.some((entry) => entry?.retain)) return true;
  }
  return false;
}

// Avoid doubling request volume on every periodic sync: only preflight /api/auth/me when the
// client has no memberId yet, has an unconfirmed retry/diverged journal, or believes it is unbound while local hosted DBs exist.
export async function maybeRefreshSyncBinding(cfg, home, deviceId, fetchFn) {
  if (!cfg?.url || !cfg?.token) return;
  const hasBinding = Boolean(normalizeSha256Hex(cfg.expectedEmailHash));
  const dir = resolveMembershipStateDir(home, cfg);
  const replayPending = hasUnconfirmedReplayPending(dir);
  if (!replayPending && cfg.memberId && (hasBinding || !hasLocalHostedConversationDbs(home))) return;
  await refreshSyncBinding(cfg, home, deviceId, fetchFn);
}

const LOCAL_TAMPER_DAY_MS = 24 * 3_600_000;
const LOCAL_TAMPER_MAX_INCOMING_SESSIONS = 64;
const LOCAL_TAMPER_MAX_STORED_SESSIONS = 96;
export const MIN_REGRESSION_FORCE_SYNC_COOLDOWN_MS = 15_000;

export function evaluateLocalTamperBaseline({
  prevBaseline = null,
  baselineScope = '',
  odometer = null,
  sessionWatermarks = null,
  now = Date.now(),
} = {}) {
  if (!odometer || typeof odometer !== 'object' || !baselineScope) {
    return { nextBaseline: prevBaseline, regressionDetected: false, forceImmediate: false };
  }
  const curOdo = {
    dbFiles: Math.max(0, Math.floor(Number(odometer.dbFiles) || 0)),
    allTimeSteps: Math.max(0, Math.floor(Number(odometer.allTimeSteps) || 0)),
    allTimeTokens: Math.max(0, Math.floor(Number(odometer.allTimeTokens) || 0)),
  };

  const incomingList = [];
  const incomingMap = new Map();
  if (Array.isArray(sessionWatermarks)) {
    for (const raw of sessionWatermarks) {
      if (incomingList.length >= LOCAL_TAMPER_MAX_INCOMING_SESSIONS) break;
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id || '').trim().toLowerCase();
      if (!/^[a-f0-9]{8,16}$/.test(id) || incomingMap.has(id)) continue;
      const item = {
        id,
        steps: Math.max(0, Math.min(500_000, Math.floor(Number(raw.steps) || 0))),
        tokens: Math.max(0, Math.floor(Number(raw.tokens) || 0)),
        lastTsMs: Math.max(0, Math.floor(Number(raw.lastTsMs) || 0)),
      };
      incomingList.push(item);
      incomingMap.set(id, item);
    }
  }

  const sameScope = Boolean(prevBaseline && typeof prevBaseline === 'object' && prevBaseline.scope === baselineScope);
  const prevOdo = sameScope && prevBaseline.odometer && typeof prevBaseline.odometer === 'object' ? prevBaseline.odometer : null;
  let odometerRegressed = false;
  if (prevOdo) {
    odometerRegressed =
      curOdo.dbFiles < (Number(prevOdo.dbFiles) || 0) ||
      curOdo.allTimeSteps < (Number(prevOdo.allTimeSteps) || 0) ||
      curOdo.allTimeTokens < (Number(prevOdo.allTimeTokens) || 0);
  }

  let sessionRegressed = false;
  const recentWindowStart = now - 25 * LOCAL_TAMPER_DAY_MS;
  const hitCap = incomingList.length >= LOCAL_TAMPER_MAX_INCOMING_SESSIONS;
  const minIncomingTs = hitCap
    ? incomingList.reduce((min, x) => (x.lastTsMs > 0 && x.lastTsMs < min ? x.lastTsMs : min), Infinity)
    : 0;

  const prevSessions = sameScope && prevBaseline.sessions && typeof prevBaseline.sessions === 'object' ? prevBaseline.sessions : {};
  const nextSessions = {};
  for (const cur of incomingList) {
    nextSessions[cur.id] = { s: cur.steps, t: cur.tokens, ts: cur.lastTsMs };
  }
  for (const [id, rawPrev] of Object.entries(prevSessions)) {
    if (!/^[a-f0-9]{8,16}$/.test(id) || !rawPrev || typeof rawPrev !== 'object') continue;
    const prevS = Math.max(0, Math.floor(Number(rawPrev.s) || 0));
    const prevT = Math.max(0, Math.floor(Number(rawPrev.t) || 0));
    const prevTs = Math.max(0, Math.floor(Number(rawPrev.ts) || 0));
    const cur = incomingMap.get(id);
    if (cur) {
      if (prevS >= 8 && cur.steps <= prevS - 5 && cur.steps < prevS * 0.75) {
        sessionRegressed = true;
      }
    } else {
      const withinSafeWindow = prevTs >= recentWindowStart && (!hitCap || prevTs > minIncomingTs);
      if (withinSafeWindow && prevS >= 8) {
        sessionRegressed = true;
      } else if (hitCap && prevTs <= minIncomingTs && prevTs >= now - 35 * LOCAL_TAMPER_DAY_MS) {
        // Carry forward older sessions displaced only by the 64-item top-N cap so rotation back in never false-flags.
        nextSessions[id] = { s: prevS, t: prevT, ts: prevTs };
      }
    }
  }

  const prunedSessions = Object.fromEntries(
    Object.entries(nextSessions)
      .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0) || (b[1].s || 0) - (a[1].s || 0))
      .slice(0, LOCAL_TAMPER_MAX_STORED_SESSIONS),
  );

  const regressionDetected = Boolean(sameScope && (odometerRegressed || sessionRegressed));
  const lastForcedAt = sameScope ? Math.max(0, Number(prevBaseline.lastForcedAt) || 0) : 0;
  const pendingForceSync = Boolean(regressionDetected || (sameScope && prevBaseline.pendingForceSync));
  const cooldownElapsed =
    !lastForcedAt || now < lastForcedAt || now - lastForcedAt >= MIN_REGRESSION_FORCE_SYNC_COOLDOWN_MS;
  const forceImmediate = Boolean(pendingForceSync && cooldownElapsed);

  return {
    nextBaseline: {
      scope: baselineScope,
      odometer: curOdo,
      sessions: prunedSessions,
      pendingForceSync,
      lastForcedAt,
      updatedAt: now,
    },
    regressionDetected,
    forceImmediate,
  };
}

export function recoveryLimitNotice(count) {
  return count > 0 ? `有 ${count} 个历史小时桶缺少可核实的逐步记录，只能确认累计用量下限，无法确定重叠部分。` : '';
}

export function expiredUsageNotice(count, membership = null) {
  const rel = membership?.stateDir ? `~/.config/agy-family/${membership.stateDir}/expired-buckets.json` : '~/.config/agy-family/expired-buckets.json';
  return count > 0 ? `有 ${count} 个小时桶超出服务端 400 天接收期限，未能补传。已保存在本机 ${rel}。` : '';
}

// A broad opt-in may have combined verified and unverified stores in one
// hourly total. After narrowing trust, rebuild those totals from eligible
// files before merging retries. Old 426 payloads have no verification marker.
function filterHostedRetries(pending, bases, saved, savedBasis, verifiedHostedOnly, excludeOrca) {
  if (!verifiedHostedOnly) return false;
  const discard = (source, journal) => isHostedUsageSource(source) &&
    ((source === 'orca' && excludeOrca) || journal?.verifiedHostedOnly !== true);
  for (const [key, bucket] of pending) {
    if (discard(bucket.source, saved)) pending.delete(key);
  }
  let dirty = false;
  for (const key of Object.keys(bases)) {
    if (!discard(key.split('|', 2)[1], savedBasis)) continue;
    delete bases[key];
    dirty = true;
  }
  return dirty;
}

export async function pushClientSync({ cfg, payload, nextSyncedHashes, attributedHashes = nextSyncedHashes, scan, home, fetchFn, assertCurrent, trustHostedSources }) {
  const dir = resolveMembershipStateDir(home, cfg);
  const path = join(dir, 'synced-hashes.json');
  const pendingPath = join(dir, 'pending-buckets.json');
  const binding = normalizeSha256Hex(cfg.expectedEmailHash);
  const effectiveTrustHosted = trustHostedSources !== undefined ? Boolean(trustHostedSources) : Boolean(cfg?.trustHostedSources);
  const verifiedOrca = cfg.trustVerifiedOrca && scan?.verifiedHostedSources?.includes('orca');
  const verifiedHostedOnly = Boolean(binding && !effectiveTrustHosted);
  const excludeOrca = verifiedHostedOnly && !verifiedOrca;
  const scope = JSON.stringify([pendingScope(cfg), cfg.memberId || '', payload.deviceId, binding]);
  const saved = readJsonSafe(pendingPath);
  const payloadPath = join(dir, 'last-payload.json');
  const archivePath = join(dir, 'expired-buckets.json');
  const archive = readJsonSafe(archivePath);
  const expired = new Map((archive?.scope === scope ? archive.buckets : []).map(b => [bucketKey(b), b]));
  const pending = new Map();
  if (!saved) {
    // Upgrade from a CLI that retained its last payload and individual ACK hashes.
    const last = readJsonSafe(join(dir, 'last-result.json'));
    if (last?.blockedByMinVersion && cfg.memberId && (!last.member?.id || last.member.id === cfg.memberId)) {
      const previous = readJsonSafe(payloadPath);
      const sameBinding = binding ? previous?.account?.status === 'verified' && previous.account.emailHash === binding
        : previous?.account?.status === 'unbound';
      if (previous?.deviceId === payload.deviceId && sameBinding && previous.syncedAt >= cfg.joinedAt &&
          previous.syncedAt <= last.versionBlockedAt && Array.isArray(previous.buckets)) {
        const ack = readJsonSafe(path) || {};
        for (const bucket of previous.buckets) {
          if (ack[bucketKey(bucket)] !== bucketFingerprint(bucket)) pending.set(bucketKey(bucket), bucket);
        }
      }
    }
  }
  if (saved?.scope === scope) {
    for (const bucket of saved.buckets) pending.set(bucketKey(bucket), bucket);
  }
  // Only verified local scans may extend a prior device/account observation.
  const canReplay = !binding || (payload.account?.status === 'verified' && payload.account.emailHash === binding);
  const fresh = payload.buckets.filter(bucket => !expired.has(bucketKey(bucket)) && !(excludeOrca && bucket.source === 'orca'));
  for (const key of expired.keys()) pending.delete(key);
  const basisPath = join(dir, 'replay-totals.json');
  const savedBasis = readJsonSafe(basisPath);
  const bases = savedBasis?.scope === scope ? savedBasis.buckets : {};
  const saveBasis = () => {
    if (Object.keys(bases).length) writeJsonAtomic(basisPath, { scope, verifiedHostedOnly, buckets: bases }, 0o600);
    else rmSync(basisPath, { force: true });
  };
  assertCurrent?.();
  const pruned = filterHostedRetries(pending, bases, saved, savedBasis, verifiedHostedOnly, excludeOrca);
  const expiredBases = pruneReplayRecords(bases);
  if (reconcileReplayTotals(fresh, pending, bases, scan, attributedHashes, canReplay) || pruned || expiredBases || (savedBasis && savedBasis.scope !== scope)) saveBasis();
  const checkpoint = () => {
    if (pending.size) writeJsonAtomic(pendingPath, { scope, verifiedHostedOnly, buckets: [...pending.values()] }, 0o600);
    else rmSync(pendingPath, { force: true });
  };
  assertCurrent?.();
  if (pending.size || saved) checkpoint();

  const deferred = !canReplay && pending.size > 0;
  const outgoing = { ...payload, buckets: canReplay ? [...pending.values()] : fresh };
  if (deferred) {
    delete outgoing.usageThroughAt;
    outgoing.incompleteSync = true;
  }
  writeJsonAtomic(payloadPath, outgoing, 0o600);
  const confirmed = { ...nextSyncedHashes };
  for (const key of pending.keys()) delete confirmed[key];
  for (const b of fresh) delete confirmed[bucketKey(b)];
  for (const key of expired.keys()) delete confirmed[key];
  const baselinePath = join(dir, 'local-odometer-baseline.json');
  const baselineScope = JSON.stringify([scope, effectiveTrustHosted || (cfg.trustVerifiedOrca ? 'orca' : false)]);
  const prevBaseline = readJsonSafe(baselinePath);
  const syncEvalNow = Number(payload.syncedAt) || Date.now();
  const tamperEval =
    canReplay && scan?.complete && !scan?.readFailed && payload.odometer
      ? evaluateLocalTamperBaseline({
          prevBaseline,
          baselineScope,
          odometer: payload.odometer,
          sessionWatermarks: payload.sessionWatermarks,
          now: syncEvalNow,
        })
      : null;
  if (tamperEval?.nextBaseline && tamperEval.nextBaseline.pendingForceSync) {
    writeJsonAtomic(
      baselinePath,
      {
        ...tamperEval.nextBaseline,
        // Stamp attempt time before network I/O so failed/426/429/500 uploads still honor the 15s anti-flood cooldown.
        lastForcedAt: tamperEval.forceImmediate ? syncEvalNow : tamperEval.nextBaseline.lastForcedAt,
      },
      0o600,
    );
  }

  let result;
  try {
    result = await pushSyncPayload({
      url: cfg.url, token: cfg.token, payload: outgoing, fetchFn, assertCurrent,
      onBatchAccepted(batch, terminal) {
        let receiptChanged = false;
        for (const bucket of batch) {
          const key = bucketKey(bucket);
          // The ACK covers the current scan as well when we uploaded larger journaled totals.
          const acknowledged = bucketFingerprint(bucket);
          const pendingBucket = pending.get(key);
          if (bases[key] && !bases[key].retain && pendingBucket && bucketFingerprint(pendingBucket) === acknowledged) {
            delete bases[key];
            receiptChanged = true;
          }
          confirmed[key] = nextSyncedHashes[key] ?? acknowledged;
          if (pendingBucket && bucketFingerprint(pendingBucket) === acknowledged) pending.delete(key);
        }
        if (terminal.length) {
          for (const b of terminal) {
            const key = bucketKey(b);
            expired.set(key, pending.get(key) || b);
            if (bases[key]) { delete bases[key]; receiptChanged = true; }
            pending.delete(key);
          }
          // Archive before removing from the retry journal. A crash can only replay an idempotent checkpoint.
          writeJsonAtomic(archivePath, { scope, buckets: [...expired.values()] }, 0o600);
        }
        if (receiptChanged) saveBasis();
        writeJsonAtomic(path, confirmed, 0o600);
        checkpoint();
      },
    });
  } finally {
    if (pending.size) {
      assertCurrent?.();
      if (captureUnconfirmed(bases, pending, scan, attributedHashes, canReplay)) saveBasis();
    }
  }
  const coverageSatisfied = Boolean(
    (outgoing.usageThroughAt && (result.usageThroughAt === undefined || result.usageThroughAt !== null)) ||
      (!deferred &&
        !result.resendNativeForks &&
        scan?.complete &&
        (Number(outgoing.lookbackDays) || 0) >= 7 &&
        !payload.usageThroughAt),
  );
  const usageSyncComplete = Boolean(
    coverageSatisfied && !pending.size && result.acceptedBuckets === outgoing.buckets.length,
  );
  if (tamperEval?.nextBaseline && !pending.size && !result?.pausedByAccountMismatch) {
    const completedNow = Date.now();
    const wasForced = Boolean(tamperEval.regressionDetected || prevBaseline?.pendingForceSync);
    writeJsonAtomic(
      baselinePath,
      {
        ...tamperEval.nextBaseline,
        pendingForceSync: false,
        lastForcedAt: wasForced ? completedNow : tamperEval.nextBaseline.lastForcedAt,
        updatedAt: completedNow,
      },
      0o600,
    );
  }
  return {
    ...result,
    expiredBucketCount: expired.size,
    lowerBoundBucketCount: Object.values(bases).filter(b => !b.rows).length,
    usageSyncComplete,
  };
}

// Local-only throttled turn staging (#52): runs inside detached `drain-pending` while waiting
// for `syncIntervalSeconds` to elapse so newly completed turns are locked into the step-digest
// journal (`pending-buckets.json` + `replay-totals.json`) before a user can delete local chats,
// and detects local deletion / step shrinkage to immediately bypass the remaining throttle delay.
export async function stageLocalTurnSnapshot({
  cfg,
  home = homedir(),
  trustHostedSources,
  lookbackDays = 31,
  assertCurrent,
  now,
} = {}) {
  if (!cfg?.url || !cfg?.token || !cfg?.memberId) {
    return { staged: false, regressionDetected: false, forceImmediate: false };
  }
  const dir = resolveMembershipStateDir(home, cfg);
  const scanCachePath = join(dir, 'scan-cache.json');
  const syncedHashesPath = join(dir, 'synced-hashes.json');
  const accountLedgerPath = join(dir, 'account-ledger.json');
  const pendingPath = join(dir, 'pending-buckets.json');
  const basisPath = join(dir, 'replay-totals.json');
  const archivePath = join(dir, 'expired-buckets.json');
  const baselinePath = join(dir, 'local-odometer-baseline.json');
  const lastResPath = join(dir, 'last-result.json');

  assertCurrent?.();
  const deviceId = getOrCreateSharedDeviceId({ home, fallbackId: cfg.deviceId || '', persist: true });
  const cache = readJsonSafe(scanCachePath);
  const prevHashes = readJsonSafe(syncedHashesPath);
  const prevLedger = readJsonSafe(accountLedgerPath);
  const prevResult = readJsonSafe(lastResPath);
  const effectiveTrustHosted =
    trustHostedSources !== undefined ? Boolean(trustHostedSources) : Boolean(cfg.trustHostedSources);

  const {
    payload,
    scan,
    attributedHashes,
    nextAccountLedger,
    verifiedBucketKeys,
    detectedAccount,
  } = await buildSyncPayload({
    deviceId,
    clientKind: 'cli',
    clientVersion: AGY_FAMILY_VERSION,
    home,
    fileCache: cache,
    syncedHashes: prevHashes,
    expectedEmailHash: cfg.expectedEmailHash || '',
    accountLedger: prevLedger,
    trustHostedSources: effectiveTrustHosted,
    trustVerifiedOrca: cfg.trustVerifiedOrca === true,
    fullSync: false,
    resendNativeForks: prevResult?.resendNativeForks === true,
    lookbackDays,
    usageSince: cfg.usageSince ?? null,
    stateDir: dir,
    ...(now !== undefined ? { now } : {}),
    refreshPersonalQuota: false,
    freshSystemCredential: false,
    persistCache: false,
  });

  if (!scan?.supported || scan.readFailed) {
    return { staged: false, regressionDetected: false, forceImmediate: false };
  }
  assertCurrent?.();

  if (scan.cacheDirty !== false || !existsSync(scanCachePath)) {
    writeJsonAtomic(scanCachePath, scan.nextCache, 0o600);
  }

  const binding = normalizeSha256Hex(cfg.expectedEmailHash);
  const canReplay = !binding || (payload.account?.status === 'verified' && payload.account.emailHash === binding);
  if (!canReplay) {
    // Never mutate `account-ledger.json` or stage buckets during throttled non-replayable scans:
    // if `active-account.json` held stale CLI evidence (`agy-login` / `windows-credential`), writing
    // `excluded` prematurely before `runSyncOnce` refreshes live CLI login would permanently zero out family turns.
    return { staged: false, regressionDetected: false, forceImmediate: false };
  }

  const verifiedOrca = cfg.trustVerifiedOrca && scan?.verifiedHostedSources?.includes('orca');
  const verifiedHostedOnly = Boolean(binding && !effectiveTrustHosted);
  const excludeOrca = verifiedHostedOnly && !verifiedOrca;
  const scope = JSON.stringify([pendingScope(cfg), cfg.memberId || '', payload.deviceId, binding]);
  const archive = readJsonSafe(archivePath);
  const expired = new Map((archive?.scope === scope ? archive.buckets : []).map((b) => [bucketKey(b), b]));
  const fresh = payload.buckets.filter(
    (bucket) => !expired.has(bucketKey(bucket)) && !(excludeOrca && bucket.source === 'orca'),
  );

  // Under bound mode, every newly staged bucket must be surface-verified (`verifiedBucketKeys`), and any
  // changed `cli` bucket must come from live hook/statusLine or direct CLI token file evidence (never a
  // cached `agy-login` / `windows-credential` entry that could lag behind an `agy login` switch).
  if (binding) {
    const allFreshVerified = fresh.every((b) => Boolean(verifiedBucketKeys?.has(bucketKey(b))));
    if (!allFreshVerified) {
      return { staged: false, regressionDetected: false, forceImmediate: false };
    }
    const cliSource = String(detectedAccount?.cliSource || '');
    const liveCliSession = readRecentCliSession({ home, ...(now !== undefined ? { now } : {}) });
    const hasLiveVerifiedCli =
      detectedAccount?.bySource?.cli === binding &&
      (cliSource === 'cli-token' ||
        (liveCliSession?.emailHash === binding &&
          (liveCliSession.source === 'statusline' || liveCliSession.source === 'hook')));
    const hasCliDelta =
      fresh.some((b) => b.source === 'cli') ||
      Object.entries(nextAccountLedger?.lastRaw || {}).some(([k, v]) => {
        if (k.split('|', 2)[1] !== 'cli') return false;
        const prev = prevLedger?.lastRaw?.[k];
        return (
          !prev ||
          v.in !== prev.in ||
          v.out !== prev.out ||
          v.cache !== prev.cache ||
          v.think !== prev.think ||
          v.steps !== prev.steps
        );
      });
    if (hasCliDelta && !hasLiveVerifiedCli) {
      return { staged: false, regressionDetected: false, forceImmediate: false };
    }
  }

  if (nextAccountLedger) {
    writeJsonAtomic(accountLedgerPath, nextAccountLedger, 0o600);
  }

  const savedPending = readJsonSafe(pendingPath);
  const hadUnconfirmedPending = Boolean(savedPending?.scope === scope && !savedPending.stagedOnly);
  const pending = new Map();
  if (savedPending?.scope === scope && Array.isArray(savedPending.buckets)) {
    for (const bucket of savedPending.buckets) pending.set(bucketKey(bucket), bucket);
  }
  for (const key of expired.keys()) pending.delete(key);

  const savedBasis = readJsonSafe(basisPath);
  const hadUnconfirmedBasis = Boolean(savedBasis?.scope === scope && !savedBasis.stagedOnly);
  const bases = savedBasis?.scope === scope && savedBasis.buckets ? { ...savedBasis.buckets } : {};
  let basisDirty = filterHostedRetries(pending, bases, savedPending, savedBasis, verifiedHostedOnly, excludeOrca);
  if (pruneReplayRecords(bases)) basisDirty = true;

  if (reconcileReplayTotals(fresh, pending, bases, scan, attributedHashes, true)) {
    basisDirty = true;
  }
  if (pending.size > 0 && captureUnconfirmed(bases, pending, scan, attributedHashes, true)) {
    basisDirty = true;
  }

  const hasRetainedDivergence = Object.values(bases).some((entry) => Boolean(entry?.retain));
  const stagedOnly = !hadUnconfirmedPending && !hadUnconfirmedBasis && !hasRetainedDivergence;

  if (basisDirty || (savedBasis && savedBasis.scope !== scope)) {
    if (Object.keys(bases).length > 0) {
      writeJsonAtomic(basisPath, { scope, verifiedHostedOnly, stagedOnly, buckets: bases }, 0o600);
    } else if (existsSync(basisPath)) {
      rmSync(basisPath, { force: true });
    }
  }
  if (pending.size > 0) {
    writeJsonAtomic(pendingPath, { scope, verifiedHostedOnly, stagedOnly, buckets: [...pending.values()] }, 0o600);
  } else if (savedPending) {
    rmSync(pendingPath, { force: true });
  }

  let regressionDetected = false;
  let forceImmediate = false;
  if (scan.complete && payload.odometer) {
    const baselineScope = JSON.stringify([scope, effectiveTrustHosted || (cfg.trustVerifiedOrca ? 'orca' : false)]);
    const prevBaseline = readJsonSafe(baselinePath);
    const evalNow = now !== undefined ? now : Number(payload.syncedAt) || Date.now();
    const tamper = evaluateLocalTamperBaseline({
      prevBaseline,
      baselineScope,
      odometer: payload.odometer,
      sessionWatermarks: payload.sessionWatermarks,
      now: evalNow,
    });
    regressionDetected = tamper.regressionDetected;
    forceImmediate = Boolean(tamper.forceImmediate && !prevResult?.blockedByMinVersion);
    if (tamper.nextBaseline) {
      writeJsonAtomic(
        baselinePath,
        {
          ...tamper.nextBaseline,
          // Stamp `lastForcedAt` when issuing `forceImmediate` so repeated Stop turns during a server
          // outage / 429 / 500 cannot spam unthrottled requests within the 15s cooldown window.
          lastForcedAt: forceImmediate ? evalNow : tamper.nextBaseline.lastForcedAt,
        },
        0o600,
      );
    }
  }

  return {
    staged: pending.size > 0,
    pendingBuckets: pending.size,
    regressionDetected,
    forceImmediate,
  };
}

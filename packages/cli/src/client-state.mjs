// State shared by terminal and slash-command joins and syncs (supports multi-group memberships).
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readJsonSafe, writeJsonAtomic as writeCoreJsonAtomic } from '../../core/src/fs-json.mjs';
import {
  bucketFingerprint, bucketKey, decodeInviteInput, fetchMemberIdentity, getOrCreateSharedDeviceId,
  hasLocalHostedConversationDbs, listMasterConfigs, normalizeSha256Hex, pruneQuotaCacheAccounts, pushSyncPayload, removeQuotaProfile, sameBoardUrl, toHourBucketMs,
} from '../../core/src/index.mjs';

import { captureUnconfirmed, pruneReplayRecords, reconcileReplayTotals } from './replay-totals.mjs';
import { cancelPendingSync, pendingScope, withClientConfigLock } from './pending-sync.mjs';

const MEMBERSHIP_STATE_REL_RE = /^memberships\/[a-zA-Z0-9_-]{1,64}$/;

const MEMBERSHIP_RESET_FILES = [
  'sync-schedule.json',
  'account-ledger.json',
  'synced-hashes.json',
  'pending-buckets.json',
  'replay-totals.json',
  'expired-buckets.json',
  'last-payload.json',
  'last-result.json',
  'last-reminder.json',
  'last-version-reminder.json',
  'lock-state.json',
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

// Avoid doubling request volume on every periodic sync: only preflight /api/auth/me when the
// client has no memberId yet or believes it is unbound while local hosted DBs exist.
export async function maybeRefreshSyncBinding(cfg, home, deviceId, fetchFn) {
  if (!cfg?.url || !cfg?.token) return;
  const hasBinding = Boolean(normalizeSha256Hex(cfg.expectedEmailHash));
  const dir = resolveMembershipStateDir(home, cfg);
  const replayPending = existsSync(join(dir, 'pending-buckets.json')) || existsSync(join(dir, 'replay-totals.json')) ||
    readJsonSafe(join(dir, 'last-result.json'))?.blockedByMinVersion;
  if (!replayPending && cfg.memberId && (hasBinding || !hasLocalHostedConversationDbs(home))) return;
  await refreshSyncBinding(cfg, home, deviceId, fetchFn);
}

export function recoveryLimitNotice(count) {
  return count > 0 ? `有 ${count} 个历史小时桶缺少可核实的逐步记录，只能确认累计用量下限，无法确定重叠部分。` : '';
}

export function expiredUsageNotice(count, membership = null) {
  const rel = membership?.stateDir ? `~/.config/agy-family/${membership.stateDir}/expired-buckets.json` : '~/.config/agy-family/expired-buckets.json';
  return count > 0 ? `有 ${count} 个小时桶超出服务端 400 天接收期限，未能补传。已保存在本机 ${rel}。` : '';
}

export async function pushClientSync({ cfg, payload, nextSyncedHashes, attributedHashes = nextSyncedHashes, scan, home, fetchFn, assertCurrent, trustHostedSources }) {
  const dir = resolveMembershipStateDir(home, cfg);
  const path = join(dir, 'synced-hashes.json');
  const pendingPath = join(dir, 'pending-buckets.json');
  const binding = normalizeSha256Hex(cfg.expectedEmailHash);
  const effectiveTrustHosted = trustHostedSources !== undefined ? Boolean(trustHostedSources) : Boolean(cfg?.trustHostedSources);
  const excludeOrca = Boolean(binding && !effectiveTrustHosted);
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
    if (Object.keys(bases).length) writeJsonAtomic(basisPath, { scope, buckets: bases }, 0o600);
    else rmSync(basisPath, { force: true });
  };
  assertCurrent?.();
  let pruned = pruneReplayRecords(bases);
  // When Orca is excluded (bound mode default or after turning trust-hosted off), purge any
  // old pending/426/replay Orca entries so mixed totals never flush alongside native buckets.
  if (excludeOrca) {
    for (const [key, bucket] of pending) if (bucket.source === 'orca') pending.delete(key);
    for (const key of Object.keys(bases)) {
      if (key.split('|', 2)[1] !== 'orca') continue;
      delete bases[key];
      pruned = true;
    }
  }
  if (reconcileReplayTotals(fresh, pending, bases, scan, attributedHashes, canReplay) || pruned || (savedBasis && savedBasis.scope !== scope)) saveBasis();
  const checkpoint = () => {
    if (pending.size) writeJsonAtomic(pendingPath, { scope, buckets: [...pending.values()] }, 0o600);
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
  return {
    ...result,
    expiredBucketCount: expired.size,
    lowerBoundBucketCount: Object.values(bases).filter(b => !b.rows).length,
    usageSyncComplete: Boolean(
      coverageSatisfied && !pending.size && result.acceptedBuckets === outgoing.buckets.length,
    ),
  };
}

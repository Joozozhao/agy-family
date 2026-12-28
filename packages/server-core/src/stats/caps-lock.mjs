// Billing cycle/period windows, settings loader, per-member USD caps, client lock policy evaluation,
// and shared AI Credits reconciliation.

import { clampSyncIntervalSeconds } from '../../../core/src/sync-interval-policy.mjs';
import { DEFAULT_SETTINGS, INTERNAL_SETTING_KEYS } from '../schema.mjs';
import { computeBucketUsdServer, DAY_MS, HOUR_MS, roundPct, roundUsd } from './pricing-format.mjs';

function clampBillingDayInMonth(year, month0, targetDay) {
  const maxD = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
  return Math.min(Math.max(1, targetDay), maxD);
}

export function computeCycleInfo({ now = Date.now(), timezoneOffsetMin = 480, cycleResetDay = 1 } = {}) {
  const offsetMs = (Number(timezoneOffsetMin) || 0) * 60 * 1000;
  const localNow = new Date(now + offsetMs);
  const y = localNow.getUTCFullYear();
  const m = localNow.getUTCMonth();
  const d = localNow.getUTCDate();
  const resetDay = Math.max(1, Math.min(31, Math.floor(Number(cycleResetDay) || 1)));
  const thisMonthDay = clampBillingDayInMonth(y, m, resetDay);

  let cy = y;
  let cm = m;
  if (d < thisMonthDay) {
    cm -= 1;
    if (cm < 0) {
      cm = 11;
      cy -= 1;
    }
  }
  let ny = cy;
  let nm = cm + 1;
  if (nm > 11) {
    nm = 0;
    ny += 1;
  }

  const startDay = clampBillingDayInMonth(cy, cm, resetDay);
  const nextDay = clampBillingDayInMonth(ny, nm, resetDay);
  const cycleStartMs = Date.UTC(cy, cm, startDay, 0, 0, 0) - offsetMs;
  const nextResetMs = Date.UTC(ny, nm, nextDay, 0, 0, 0) - offsetMs;
  const daysTotal = Math.max(28, Math.round((nextResetMs - cycleStartMs) / DAY_MS));
  const daysElapsedExact = Math.max(0.05, (now - cycleStartMs) / DAY_MS);
  const daysRemainingExact = Math.max(0, (nextResetMs - now) / DAY_MS);
  const daysRemaining = Math.max(0, Math.ceil(daysRemainingExact));
  const nextResetLabel = `${nm + 1}/${nextDay}`;

  return {
    resetDay,
    cycleStartMs,
    nextResetMs,
    nextResetLabel,
    daysTotal,
    daysElapsed: Math.max(1, Math.floor(daysElapsedExact) + 1),
    daysElapsedExact: Math.round(daysElapsedExact * 100) / 100,
    daysRemaining,
    daysRemainingExact: Math.round(daysRemainingExact * 10) / 10,
  };
}

function parseIsoDateParts(raw) {
  const m = String(raw || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 2020 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return { y, mo, d, key: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` };
}

function formatLocalDateKey(utcMs, offsetMs) {
  const dt = new Date(utcMs + offsetMs);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export function getPeriodWindow(
  period,
  { now = Date.now(), timezoneOffsetMin = 480, cycleResetDay = 1, from = '', to = '' } = {},
) {
  const offsetMs = (Number(timezoneOffsetMin) || 0) * 60 * 1000;
  const localNow = new Date(now + offsetMs);
  const y = localNow.getUTCFullYear();
  const m = localNow.getUTCMonth();
  const d = localNow.getUTCDate();

  const localDayStartUtc = Date.UTC(y, m, d, 0, 0, 0) - offsetMs;
  const dateKey = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

  if (period === 'custom' || (from && parseIsoDateParts(from))) {
    const pFrom = parseIsoDateParts(from);
    const pTo = parseIsoDateParts(to) || pFrom;
    if (pFrom && pTo) {
      let startDayUtc = Date.UTC(pFrom.y, pFrom.mo - 1, pFrom.d, 0, 0, 0) - offsetMs;
      let endDayUtc = Date.UTC(pTo.y, pTo.mo - 1, pTo.d, 0, 0, 0) - offsetMs;
      if (startDayUtc > endDayUtc) {
        const tmp = startDayUtc;
        startDayUtc = endDayUtc;
        endDayUtc = tmp;
      }
      // Cap custom window at 366 days
      if (endDayUtc - startDayUtc > 365 * DAY_MS) {
        startDayUtc = endDayUtc - 365 * DAY_MS;
      }
      const endMs = endDayUtc + DAY_MS - 1;
      const fromDate = formatLocalDateKey(startDayUtc, offsetMs);
      const toDate = formatLocalDateKey(endDayUtc, offsetMs);
      const days = Math.max(1, Math.round((endDayUtc - startDayUtc) / DAY_MS) + 1);
      return {
        period: 'custom',
        startMs: startDayUtc,
        endMs,
        fromDate,
        toDate,
        days,
        dateKey,
        windowKey: `custom:${fromDate}..${toDate}`,
      };
    }
  }

  if (period === 'yesterday') {
    const startMs = localDayStartUtc - DAY_MS;
    const endMs = localDayStartUtc - 1;
    const yKey = formatLocalDateKey(startMs, offsetMs);
    return {
      period: 'yesterday',
      startMs,
      endMs,
      fromDate: yKey,
      toDate: yKey,
      days: 1,
      dateKey,
      windowKey: `yesterday:${yKey}`,
    };
  }

  if (period === '7d') {
    // ISO week key for alert deduplication (Monday-start local week)
    const dow = (localNow.getUTCDay() + 6) % 7;
    const weekStartDate = new Date(Date.UTC(y, m, d - dow, 0, 0, 0));
    const weekKey = `${weekStartDate.getUTCFullYear()}-${String(weekStartDate.getUTCMonth() + 1).padStart(2, '0')}-${String(weekStartDate.getUTCDate()).padStart(2, '0')}`;
    const startMs = localDayStartUtc - 6 * DAY_MS;
    return {
      period: '7d',
      startMs,
      endMs: now,
      fromDate: formatLocalDateKey(startMs, offsetMs),
      toDate: dateKey,
      days: 7,
      dateKey,
      weekKey,
      windowKey: `7d:${weekKey}`,
    };
  }

  if (period === '30d') {
    const startMs = localDayStartUtc - 29 * DAY_MS;
    return {
      period: '30d',
      startMs,
      endMs: now,
      fromDate: formatLocalDateKey(startMs, offsetMs),
      toDate: dateKey,
      days: 30,
      dateKey,
      windowKey: `30d:${dateKey}`,
    };
  }

  if (period === 'cycle') {
    const resetDay = Math.max(1, Math.min(31, Math.floor(Number(cycleResetDay) || 1)));
    const thisMonthDay = clampBillingDayInMonth(y, m, resetDay);
    let cy = y;
    let cm = m;
    if (d < thisMonthDay) {
      cm -= 1;
      if (cm < 0) {
        cm = 11;
        cy -= 1;
      }
    }
    const startDay = clampBillingDayInMonth(cy, cm, resetDay);
    const startMs = Date.UTC(cy, cm, startDay, 0, 0, 0) - offsetMs;
    const cycleKey = `${cy}-${String(cm + 1).padStart(2, '0')}-${String(startDay).padStart(2, '0')}`;
    const days = Math.max(1, Math.floor((localDayStartUtc - startMs) / DAY_MS) + 1);
    return {
      period: 'cycle',
      startMs,
      endMs: now,
      fromDate: cycleKey,
      toDate: dateKey,
      days,
      dateKey,
      windowKey: `cycle:${cycleKey}`,
    };
  }

  return {
    period: 'today',
    startMs: localDayStartUtc,
    endMs: now,
    fromDate: dateKey,
    toDate: dateKey,
    days: 1,
    dateKey,
    windowKey: `today:${dateKey}`,
  };
}

export async function loadSettings(db, envDefaults = {}, { includePricing = true } = {}) {
  const rows = await db.all(
    includePricing
      ? 'SELECT key, value FROM settings'
      : "SELECT key, value FROM settings WHERE key NOT IN ('pricingCache', 'customPricing', 'quotaMultipliers')",
  );
  const merged = { ...DEFAULT_SETTINGS, ...envDefaults };
  for (const row of rows || []) {
    if (!row || !row.key || INTERNAL_SETTING_KEYS.has(row.key)) continue;
    try {
      merged[row.key] = JSON.parse(row.value);
    } catch {
      merged[row.key] = row.value;
    }
  }
  merged.syncIntervalSeconds = clampSyncIntervalSeconds(merged.syncIntervalSeconds);
  return merged;
}

export function resolveMemberCap(member, period, settings) {
  if (period === 'today') {
    return member.daily_cap_usd !== null && member.daily_cap_usd !== undefined
      ? Number(member.daily_cap_usd)
      : Number(settings.defaultDailyCapUsd || 0);
  }
  if (period === '7d') {
    return member.weekly_cap_usd !== null && member.weekly_cap_usd !== undefined
      ? Number(member.weekly_cap_usd)
      : Number(settings.defaultWeeklyCapUsd || 0);
  }
  return member.cycle_cap_usd !== null && member.cycle_cap_usd !== undefined
    ? Number(member.cycle_cap_usd)
    : Number(settings.defaultCycleCapUsd || 0);
}

export function normalizeOverQuotaAction(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'auto-lock' || s === 'manual-lock' || s === 'notify') return s;
  return 'notify';
}

const QUOTA_POOL_KEYS = ['gemini', 'thirdParty'];

/** Subscription weekly pools the family marked unlimited (usage still shown, never over / alerted / auto-locked). */
export function normalizeUnlimitedQuotaPools(raw) {
  if (!Array.isArray(raw)) return [];
  return QUOTA_POOL_KEYS.filter((pool) => raw.includes(pool));
}

export function normalizeMemberLockMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'locked' || s === 'unlocked' || s === 'auto') return s;
  return 'auto';
}

export function sanitizeLockReason(raw) {
  return String(raw ?? '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, 160);
}

// Minimum member-reported usage inside a provisionally exceeded pool before auto-lock
// activates without waiting for idle/offline peers to sync.
// Prevents falsely locking a member who only sent 1-2 short prompts while an unsynced peer
// burned quota offline, while ensuring active heavy consumers cannot bypass auto-lock simply
// because another family member's laptop is asleep. If unsynced peers later sync and dilute
// the member's share back below 100%, the stateless lock automatically releases.
export const PROVISIONAL_AUTOLOCK_THRESHOLDS = Object.freeze({
  gemini: Object.freeze({ minUsd: 5, minSteps: 15, highUsd: 10, altMinUsd: 2, altMinSteps: 50 }),
  thirdParty: Object.freeze({ minUsd: 3, minSteps: 8, highUsd: 6, altMinUsd: 1.5, altMinSteps: 30 }),
  zeroQuota: Object.freeze({ minUsd: 0.5, minSteps: 3 }),
});

export function isSubstantialProvisionalPoolUsage(pool, { isZeroQuota = false } = {}) {
  if (!pool || !pool.available) return false;
  const usd = Math.max(0, Number(pool.memberUsd) || 0);
  const steps = Math.max(0, Number(pool.memberSteps) || 0);
  if (isZeroQuota) {
    return (
      usd >= PROVISIONAL_AUTOLOCK_THRESHOLDS.zeroQuota.minUsd ||
      steps >= PROVISIONAL_AUTOLOCK_THRESHOLDS.zeroQuota.minSteps
    );
  }
  const cfg =
    pool.poolKey === 'thirdParty'
      ? PROVISIONAL_AUTOLOCK_THRESHOLDS.thirdParty
      : PROVISIONAL_AUTOLOCK_THRESHOLDS.gemini;
  return (
    (usd >= cfg.minUsd && steps >= cfg.minSteps) ||
    usd >= cfg.highUsd ||
    (usd >= cfg.altMinUsd && steps >= cfg.altMinSteps)
  );
}

function collectUniquePendingNames(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const name = String(raw || '').trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
  }
  return out;
}

/**
 * Evaluate effective client lock state for a member.
 * - A manual lock adds a restriction. It never lifts an automatic lock on the other pool.
 * - Manual `unlocked` explicitly exempts the member from `auto-lock` until cleared or `lock_until` expires.
 * - Under global `overQuotaAction === 'auto-lock'`, non-manager members reaching confirmed `over` quota,
 *   or an explicit USD cap are automatically locked. By default substantial provisional usage also locks
 *   until peers sync and dilute the member's share or the pool resets.
 * - `autoLockRequireFullSync` defers all provisional subscription overages, not just low-usage ones.
 *   Each pool is evaluated independently so a pending pool cannot delay a confirmed lock in another.
 */
export function evaluateMemberLockState(options = {}) {
  const lock = evaluateLock(options);
  if (!lock.manualPool || lock.policy !== 'auto-lock') return lock;
  const automatic = evaluateLock({ ...options, member: { ...options.member, lock_mode: 'auto' } });
  if (!automatic.locked) return lock;
  const both = !automatic.lockedPools || automatic.lockedPools.some(pool => pool !== lock.manualPool);
  // Older clients can enforce the combined scope. Newer clients can also
  // expire the two restrictions separately before the next status refresh.
  return { ...lock, lockedPools: both ? [...QUOTA_POOL_KEYS] : lock.lockedPools, automaticLock: automatic };
}

function evaluateLock({
  member = {},
  settings = {},
  quotaMode = 'relative',
  quotaStatus = 'ok',
  quotaProvisional = false,
  quotaPct = null,
  subscriptionUsage = null,
  pendingMembers = [],
  capStatus = 'ok',
  capReason = '',
  resetAt = null,
  now = Date.now(),
} = {}) {
  const policy = normalizeOverQuotaAction(settings?.overQuotaAction);
  const rawMode = normalizeMemberLockMode(member?.lock_mode ?? member?.lockMode);
  const rawUntil = member?.lock_until ?? member?.lockUntil;
  const parsedUntil = rawUntil !== null && rawUntil !== undefined && rawUntil !== '' ? Number(rawUntil) : NaN;
  const lockUntil = Number.isFinite(parsedUntil) && parsedUntil > 0 ? Math.round(parsedUntil) : null;
  const lockExpired = Boolean(lockUntil && lockUntil <= now);
  const mode = lockExpired ? 'auto' : rawMode;
  const reason = sanitizeLockReason(member?.lock_reason ?? member?.lockReason ?? '');
  const rawLockedAt = member?.locked_at ?? member?.lockedAt;
  const parsedLockedAt = rawLockedAt !== null && rawLockedAt !== undefined && rawLockedAt !== '' ? Number(rawLockedAt) : NaN;
  const lockedAt = Number.isFinite(parsedLockedAt) && parsedLockedAt > 0 ? Math.round(parsedLockedAt) : null;

  if (mode === 'locked') {
    const pool = member?.lock_pool ?? member?.lockPool;
    return {
      locked: true,
      source: 'manual',
      ...(pool === 'gemini' || pool === 'thirdParty' ? { manualPool: pool, lockedPools: [pool] } : {}),
      mode: 'locked',
      rawMode,
      reason,
      until: lockUntil,
      lockedAt,
      policy,
    };
  }

  if (mode === 'unlocked') {
    return {
      locked: false,
      source: 'exempt',
      mode: 'unlocked',
      rawMode,
      reason,
      until: lockUntil,
      lockedAt: null,
      policy,
    };
  }

  const isManager = member?.role === 'manager';
  if (policy === 'auto-lock' && !isManager) {
    const hasExplicitMemberCap = Boolean(
      (Number(member?.daily_cap_usd) || 0) > 0 ||
        (Number(member?.weekly_cap_usd) || 0) > 0 ||
        (Number(member?.cycle_cap_usd) || 0) > 0,
    );
    // In subscription/pool quota modes, ignore legacy defaultDailyCapUsd ($10) unless the admin set an explicit per-member cap.
    const confirmedCapOver =
      capStatus === 'over' && (quotaMode === 'relative' || hasExplicitMemberCap);
    const isZeroQuota = quotaPct !== null && quotaPct !== undefined && Number(quotaPct) === 0;
    const fallbackPending = collectUniquePendingNames(pendingMembers, subscriptionUsage?.pendingMembers);

    const hasSubPools = Boolean(
      quotaMode === 'subscription' &&
        subscriptionUsage &&
        (subscriptionUsage.gemini?.available || subscriptionUsage.thirdParty?.available),
    );
    if (hasSubPools) {
      const gPool = subscriptionUsage.gemini;
      const tpPool = subscriptionUsage.thirdParty;
      const gAvail = Boolean(gPool?.available);
      const cAvail = Boolean(tpPool?.available);
      const awaitingReading = p => p?.quotaStale || p?.quotaVerified === false;
      const gOver = gAvail && !awaitingReading(gPool) && gPool.status === 'over';
      const cOver = cAvail && !awaitingReading(tpPool) && tpPool.status === 'over';
      const gProvisional = Boolean(gPool?.provisional);
      const cProvisional = Boolean(tpPool?.provisional);
      // Pools may carry their own share (`quota_pct_gemini` / `quota_pct_3p`); older payloads fall back to the member share.
      // An unlimited pool is never a reason to lock, so it never counts as a 0% share either.
      const poolIsZero = (pool) =>
        pool?.unlimited
          ? false
          : pool?.quotaPct !== null && pool?.quotaPct !== undefined
            ? Number(pool.quotaPct) === 0
            : isZeroQuota;
      const gZero = poolIsZero(gPool);
      const cZero = poolIsZero(tpPool);
      const allowProvisional = settings.autoLockRequireFullSync !== true;
      const isPoolUnattributed = (pool) =>
        Boolean(pool?.unattributedSuspected || pool?.pendingReason === 'no-matching-usage' || pool?.pendingReason === 'unattributed');
      // Never force-lock an honest member while the pool has unattributed consumption (#29):
      // substantial-usage provisional locking only applies when waiting strictly on offline peer sync (`coverage`),
      // or when a 0%-share member directly reported usage on a disallowed pool.
      const canProvisionalLock = (pool, poolZero) => {
        if (poolZero) return allowProvisional && isSubstantialProvisionalPoolUsage(pool, { isZeroQuota: true });
        if (isPoolUnattributed(pool)) return false;
        return allowProvisional && isSubstantialProvisionalPoolUsage(pool, { isZeroQuota: false });
      };
      const gLockable = gOver && (!gProvisional || canProvisionalLock(gPool, gZero));
      const cLockable = cOver && (!cProvisional || canProvisionalLock(tpPool, cZero));
      const gDeferred = gOver && !gLockable;
      const cDeferred = cOver && !cLockable;
      const deferredPools = [];
      if (gDeferred) deferredPools.push('gemini');
      if (cDeferred) deferredPools.push('thirdParty');

      const scopedPending = (...pools) => {
        const activePools = pools.filter(Boolean);
        const explicit = collectUniquePendingNames(...activePools.map((p) => p.pendingMembers));
        if (explicit.length > 0) return explicit;
        const hasExplicitArrays = activePools.some((p) => Array.isArray(p.pendingMembers));
        return hasExplicitArrays ? [] : fallbackPending;
      };

      if (gLockable || cLockable || confirmedCapOver) {
        const quotaTriggered = gLockable || cLockable;
        let lockedPools = null;
        let effectiveResetAt = resetAt;
        let lockProvisional = false;
        let lockPendingMembers = [];

        if (quotaTriggered && !confirmedCapOver) {
          // Scope the lock to the exceeded pool unless the other pool is also a 0% share (nothing left to keep open).
          // Treat an explicitly unlimited other pool as open even if its gauge has not been reported yet.
          if ((!gZero || awaitingReading(gPool)) && cLockable && !gLockable && (gAvail || gPool?.unlimited)) {
            lockedPools = ['thirdParty'];
            effectiveResetAt = tpPool.resetAt || resetAt;
            lockProvisional = cProvisional;
            lockPendingMembers = cProvisional ? scopedPending(tpPool) : [];
          } else if ((!cZero || awaitingReading(tpPool)) && gLockable && !cLockable && (cAvail || tpPool?.unlimited)) {
            lockedPools = ['gemini'];
            effectiveResetAt = gPool.resetAt || resetAt;
            lockProvisional = gProvisional;
            lockPendingMembers = gProvisional ? scopedPending(gPool) : [];
          } else {
            effectiveResetAt =
              (gLockable && !cLockable ? gPool.resetAt : cLockable && !gLockable ? tpPool.resetAt : resetAt) ||
              gPool?.resetAt ||
              tpPool?.resetAt ||
              resetAt;
            lockProvisional = Boolean((gLockable && gProvisional) || (cLockable && cProvisional));
            lockPendingMembers = lockProvisional
              ? scopedPending(gLockable && gProvisional ? gPool : null, cLockable && cProvisional ? tpPool : null)
              : [];
          }
        }

        const lockedPoolKey = lockedPools?.length === 1 ? lockedPools[0] : null;
        const lockedPoolObj = lockedPoolKey === 'gemini' ? gPool : lockedPoolKey === 'thirdParty' ? tpPool : null;
        const poolQuota = lockedPoolObj
          ? {
              poolKey: lockedPoolKey,
              quotaPct: lockedPoolObj.quotaPct ?? quotaPct ?? null,
              poolUsedPct: lockedPoolObj.memberPoolPct ?? null,
              quotaUsedPct: lockedPoolObj.quotaUsedPct ?? null,
            }
          : null;

        return {
          locked: true,
          source: quotaTriggered ? 'auto-quota' : 'auto-cap',
          mode: 'auto',
          rawMode,
          reason: '',
          until: quotaTriggered && effectiveResetAt && Number(effectiveResetAt) > now ? Number(effectiveResetAt) : null,
          lockedAt: null,
          capReason: confirmedCapOver ? String(capReason || '') : '',
          ...(lockedPools ? { lockedPools } : {}),
          ...(poolQuota ? { poolQuota } : {}),
          ...(lockProvisional ? { provisional: true } : {}),
          ...(lockProvisional && lockPendingMembers.length ? { pendingMembers: lockPendingMembers } : {}),
          ...(deferredPools.length ? { deferredPools } : {}),
          policy,
        };
      }

      if (gDeferred || cDeferred) {
        const deferPending = scopedPending(gDeferred ? gPool : null, cDeferred ? tpPool : null);
        const suspectPools = [gDeferred && gPool, cDeferred && tpPool].filter(isPoolUnattributed);
        const deferReason = !suspectPools.length ? 'provisional'
          : suspectPools.every(p => p.pendingReason === 'low-report-rate') ? 'low-report-rate' : 'unattributed';
        const maxUnattributedPct = Math.max(
          gDeferred ? Number(gPool?.unattributedPct) || 0 : 0,
          cDeferred ? Number(tpPool?.unattributedPct) || 0 : 0,
        );
        return {
          locked: false,
          source: 'none',
          mode: 'auto',
          rawMode,
          reason: '',
          until: null,
          lockedAt: null,
          deferred: true,
          deferReason,
          deferredPools,
          ...(maxUnattributedPct > 0 ? { unattributedPct: maxUnattributedPct } : {}),
          pendingMembers: deferPending,
          policy,
        };
      }
    } else {
      const confirmedQuotaOver = quotaStatus === 'over' && !quotaProvisional;
      if (confirmedQuotaOver || confirmedCapOver) {
        return {
          locked: true,
          source: confirmedQuotaOver ? 'auto-quota' : 'auto-cap',
          mode: 'auto',
          rawMode,
          reason: '',
          until: confirmedQuotaOver && resetAt && Number(resetAt) > now ? Number(resetAt) : null,
          lockedAt: null,
          capReason: confirmedCapOver ? String(capReason || '') : '',
          policy,
        };
      }
      if (quotaStatus === 'over' && quotaProvisional) {
        return {
          locked: false,
          source: 'none',
          mode: 'auto',
          rawMode,
          reason: '',
          until: null,
          lockedAt: null,
          deferred: true,
          deferReason: 'provisional',
          pendingMembers: fallbackPending,
          policy,
        };
      }
    }
  }

  return {
    locked: false,
    source: 'none',
    mode: 'auto',
    rawMode,
    reason: '',
    until: null,
    lockedAt: null,
    policy,
  };
}

export function evaluateCapStatus(usedUsd, capUsd, warnPct = 80) {
  if (!capUsd || capUsd <= 0) return { pct: 0, status: 'ok' };
  const pct = Math.round((usedUsd / capUsd) * 1000) / 10;
  if (pct >= 100) return { pct, status: 'over' };
  if (pct >= warnPct) return { pct, status: 'warn' };
  return { pct, status: 'ok' };
}

export function computeMemberCapsFromBuckets(rows, member, settings, now = Date.now()) {
  const dailyWin = getPeriodWindow('today', {
    now,
    timezoneOffsetMin: settings.timezoneOffsetMin,
    cycleResetDay: settings.cycleResetDay,
  });
  const weeklyWin = getPeriodWindow('7d', {
    now,
    timezoneOffsetMin: settings.timezoneOffsetMin,
    cycleResetDay: settings.cycleResetDay,
  });
  const cycleWin = getPeriodWindow('cycle', {
    now,
    timezoneOffsetMin: settings.timezoneOffsetMin,
    cycleResetDay: settings.cycleResetDay,
  });

  let dailyUsedUsd = 0;
  let weeklyUsedUsd = 0;
  let cycleUsedUsd = 0;
  for (const r of rows || []) {
    if (r.member_id !== undefined && r.member_id !== member.id) continue;
    const usd = computeBucketUsdServer(r, settings);
    if (r.bucket_hour_ms >= dailyWin.startMs) dailyUsedUsd += usd;
    if (r.bucket_hour_ms >= weeklyWin.startMs) weeklyUsedUsd += usd;
    if (r.bucket_hour_ms >= cycleWin.startMs) cycleUsedUsd += usd;
  }

  dailyUsedUsd = roundUsd(dailyUsedUsd);
  weeklyUsedUsd = roundUsd(weeklyUsedUsd);
  cycleUsedUsd = roundUsd(cycleUsedUsd);

  const dailyCapUsd = resolveMemberCap(member, 'today', settings);
  const weeklyCapUsd = resolveMemberCap(member, '7d', settings);
  const cycleCapUsd = resolveMemberCap(member, 'cycle', settings);

  const dailyEval = evaluateCapStatus(dailyUsedUsd, dailyCapUsd, settings.warnPct);
  const weeklyEval = evaluateCapStatus(weeklyUsedUsd, weeklyCapUsd, settings.warnPct);
  const cycleEval = evaluateCapStatus(cycleUsedUsd, cycleCapUsd, settings.warnPct);

  const statusOrder = { ok: 0, warn: 1, over: 2 };
  const candidates = [
    { scope: 'daily', status: dailyEval.status, pct: dailyEval.pct },
    { scope: 'weekly', status: weeklyEval.status, pct: weeklyEval.pct },
    { scope: 'cycle', status: cycleEval.status, pct: cycleEval.pct },
  ].sort((a, b) => statusOrder[b.status] - statusOrder[a.status] || b.pct - a.pct);

  const worst = candidates[0] || { scope: null, status: 'ok' };
  const worstStatus = worst.status;
  const capReason = worstStatus === 'ok' ? null : worst.scope;

  return {
    dateKey: dailyWin.dateKey,
    weekKey: weeklyWin.windowKey,
    cycleKey: cycleWin.windowKey,
    dailyUsedUsd,
    dailyCapUsd,
    dailyPct: dailyEval.pct,
    dailyStatus: dailyEval.status,
    weeklyUsedUsd,
    weeklyCapUsd,
    weeklyPct: weeklyEval.pct,
    weeklyStatus: weeklyEval.status,
    cycleUsedUsd,
    cycleCapUsd,
    cyclePct: cycleEval.pct,
    cycleStatus: cycleEval.status,
    capStatus: worstStatus,
    capReason,
  };
}

export async function computeMemberCapsSnapshot(db, member, settings, now = Date.now()) {
  const dailyWin = getPeriodWindow('today', {
    now,
    timezoneOffsetMin: settings.timezoneOffsetMin,
    cycleResetDay: settings.cycleResetDay,
  });
  const weeklyWin = getPeriodWindow('7d', {
    now,
    timezoneOffsetMin: settings.timezoneOffsetMin,
    cycleResetDay: settings.cycleResetDay,
  });
  const cycleWin = getPeriodWindow('cycle', {
    now,
    timezoneOffsetMin: settings.timezoneOffsetMin,
    cycleResetDay: settings.cycleResetDay,
  });

  const earliest = Math.min(dailyWin.startMs, weeklyWin.startMs, cycleWin.startMs);
  const rows = await db.all(
    'SELECT bucket_hour_ms, model, est_usd, input_tokens, output_tokens, cache_read_tokens FROM usage_buckets WHERE member_id = ? AND bucket_hour_ms >= ?',
    [member.id, earliest],
  );
  return computeMemberCapsFromBuckets(rows, member, settings, now);
}

export async function computeCreditsReconciliation(
  db,
  members,
  settings,
  cycleInfo = null,
  preloadedSnapshots = null,
) {
  const snapshots = Array.isArray(preloadedSnapshots)
    ? preloadedSnapshots
    : await db.all('SELECT id, balance, note, recorded_at FROM credit_snapshots ORDER BY recorded_at DESC LIMIT 12');
  if (!snapshots || snapshots.length === 0) {
    return {
      hasSnapshots: false,
      latest: null,
      previous: null,
      snapshots: [],
      deltaCredits: null,
      reportedUsd: null,
      reportedSteps: null,
      expectedUsdFromDrop: null,
      dailyBurnCredits: null,
      estimatedDaysLeft: null,
      runsOutBeforeReset: false,
      unattributedWarning: false,
      offlineDuringWindow: [],
      zeroReportedOnlineDuringWindow: [],
      mismatchDuringWindow: [],
    };
  }

  const latest = snapshots[0];
  const previous = snapshots[1] || null;
  if (!previous) {
    return {
      hasSnapshots: true,
      latest,
      previous: null,
      snapshots,
      deltaCredits: 0,
      reportedUsd: 0,
      reportedSteps: 0,
      expectedUsdFromDrop: 0,
      dailyBurnCredits: null,
      estimatedDaysLeft: null,
      runsOutBeforeReset: false,
      unattributedWarning: false,
      offlineDuringWindow: [],
      zeroReportedOnlineDuringWindow: [],
      mismatchDuringWindow: [],
    };
  }

  const winStartHour = Math.floor(previous.recorded_at / HOUR_MS) * HOUR_MS;
  const winEndHour = Math.floor(latest.recorded_at / HOUR_MS) * HOUR_MS + HOUR_MS;
  const rawWinBuckets = await db.all(
    'SELECT member_id, model, input_tokens, output_tokens, cache_read_tokens, steps, est_usd FROM usage_buckets WHERE bucket_hour_ms >= ? AND bucket_hour_ms < ?',
    [winStartHour, winEndHour],
  );

  let reportedUsd = 0;
  let reportedSteps = 0;
  const reportedByMember = new Map();
  for (const r of rawWinBuckets || []) {
    const usd = computeBucketUsdServer(r, settings);
    const steps = Number(r.steps) || 0;
    reportedUsd += usd;
    reportedSteps += steps;
    const prev = reportedByMember.get(r.member_id) || { usd: 0, steps: 0 };
    reportedByMember.set(r.member_id, { usd: prev.usd + usd, steps: prev.steps + steps });
  }
  reportedUsd = roundUsd(reportedUsd);

  const deltaCredits = Math.round((Number(previous.balance) - Number(latest.balance)) * 100) / 100;
  const creditsPerUsd = Math.max(1, Number(settings.creditsPerUsd) || 100);
  const expectedUsdFromDrop = deltaCredits > 0 ? roundUsd(deltaCredits / creditsPerUsd) : 0;

  const windowDays = Math.max(0.05, (Number(latest.recorded_at) - Number(previous.recorded_at)) / DAY_MS);
  const dailyBurnCredits = deltaCredits > 0 ? Math.round(deltaCredits / windowDays) : null;
  const latestBalance = Math.max(0, Number(latest.balance) || 0);
  const estimatedDaysLeft =
    dailyBurnCredits && dailyBurnCredits > 0
      ? Math.round((latestBalance / dailyBurnCredits) * 10) / 10
      : null;
  const runsOutBeforeReset = Boolean(
    estimatedDaysLeft !== null &&
      cycleInfo &&
      Number.isFinite(cycleInfo.daysRemainingExact) &&
      estimatedDaysLeft < cycleInfo.daysRemainingExact,
  );

  // Flag unattributed drop when credits clearly decreased (>= 50 credits) yet almost no usage was reported.
  const unattributedWarning =
    deltaCredits >= 50 && (reportedSteps === 0 || (expectedUsdFromDrop >= 0.5 && reportedUsd < expectedUsdFromDrop * 0.25));

  const offlineDuringWindow = (members || [])
    .filter((m) => m.active && (!m.last_seen_at || m.last_seen_at < previous.recorded_at))
    .map((m) => ({ id: m.id, name: m.name, lastSeenAt: m.last_seen_at || null }));

  // Also surface "Ghost Online" members: sent heartbeats during the window yet reported 0 steps / $0
  // (excluding members known to be paused on a non-family Google account, who are surfaced separately).
  const mismatchDuringWindow = (members || [])
    .filter(
      (m) =>
        m.active &&
        m.expected_email_hash &&
        m.last_account_status === 'mismatch' &&
        m.last_seen_at &&
        m.last_seen_at >= previous.recorded_at,
    )
    .map((m) => ({ id: m.id, name: m.name, lastSeenAt: m.last_seen_at || null }));

  const zeroReportedOnlineDuringWindow = (members || [])
    .filter((m) => {
      if (!m.active || !m.last_seen_at || m.last_seen_at < previous.recorded_at) return false;
      if (m.expected_email_hash && m.last_account_status === 'mismatch') return false;
      const rep = reportedByMember.get(m.id);
      return !rep || (rep.steps === 0 && rep.usd === 0);
    })
    .map((m) => ({ id: m.id, name: m.name, lastSeenAt: m.last_seen_at || null }));

  return {
    hasSnapshots: true,
    latest,
    previous,
    snapshots,
    deltaCredits,
    reportedUsd,
    reportedSteps,
    expectedUsdFromDrop,
    dailyBurnCredits,
    estimatedDaysLeft,
    runsOutBeforeReset,
    unattributedWarning,
    offlineDuringWindow,
    zeroReportedOnlineDuringWindow,
    mismatchDuringWindow,
  };
}

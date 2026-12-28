// Shared subscription quota normalization, collaborative anti-rollback reconciliation,
// family percentage share resolution, and pricing-weighted weekly pool attribution.

import { normalizeModelName } from '../../../core/src/protobuf.mjs';
import { QUOTA_JITTER_PCT, QUOTA_STALE_MS, QUOTA_WINDOWS, normalizeQuotaSource } from '../../../core/src/quota-windows.mjs';
import { usageAfterFloor, weeklyUsageFloor } from '../quota-boundary.mjs';
import { runBatchRead } from '../http-utils.mjs';
import { assessQuotaWindows, previousWeeklyRate } from '../usage-coverage.mjs';
import { memberWeeklyBudget, weeklyForecast } from './weekly-forecast.mjs';
import { normalizeUnlimitedQuotaPools } from './caps-lock.mjs';
import { createBucketPricer, DAY_MS, HOUR_MS, roundPct, roundQuotaDisplayPct, roundUsd } from './pricing-format.mjs';

const QUOTA_EPOCH_SENTINEL_MS = 86_400_000;

export function normalizePlanTierLabel(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const up = s.toUpperCase();
  if (up === 'ULTRA' || up.includes('ULTRA')) return 'Google AI Ultra';
  if (up === 'PRO' || up.includes('PRO')) return 'Google AI Pro';
  if (up === 'FREE') return 'Free';
  return s.slice(0, 40);
}

function parseQuotaPct(bucket, directPct) {
  if (bucket?.disabled) return null;
  const pct = directPct ?? bucket?.remainingPct;
  const fraction = bucket?.remainingFraction ?? bucket?.remaining_fraction;
  const value = pct ?? fraction ?? bucket?.remaining;
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100 || (pct == null && fraction != null && n > 1)) return null;
  // Only the legacy "remaining" field accepts either a fraction or a percentage.
  return Math.round((pct != null || n > 1 ? n : n * 100) * 10) / 10;
}

function parseQuotaResetAt(bucket, directReset) {
  const raw = directReset ?? bucket?.resetAt ?? bucket?.reset_ts ?? bucket?.resetTime ?? bucket?.reset_time ?? null;
  if (raw === null || raw === undefined || raw === '') return null;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  if (!Number.isFinite(ms) || ms <= QUOTA_EPOCH_SENTINEL_MS || ms > 8.64e15) return null;
  return Math.round(ms);
}

export function normalizeSubscriptionQuotaPayload(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw.buckets && typeof raw.buckets === 'object' ? raw.buckets : raw;
  const g5Obj = b['gemini-5h'] || b.gemini5h || null;
  const gwObj = b['gemini-weekly'] || b.geminiWeekly || null;
  const tp5Obj = b['3p-5h'] || b.thirdParty5h || b.claude5h || null;
  const tpwObj = b['3p-weekly'] || b.thirdPartyWeekly || b.claudeWeekly || null;

  const gemini5hPct = parseQuotaPct(g5Obj, raw.gemini5hPct ?? raw.gemini_5h_pct);
  const gemini5hResetAt = parseQuotaResetAt(g5Obj, raw.gemini5hResetAt ?? raw.gemini_5h_reset_at);
  const geminiWeeklyPct = parseQuotaPct(gwObj, raw.geminiWeeklyPct ?? raw.gemini_weekly_pct);
  const geminiWeeklyResetAt = parseQuotaResetAt(gwObj, raw.geminiWeeklyResetAt ?? raw.gemini_weekly_reset_at);
  const thirdParty5hPct = parseQuotaPct(tp5Obj, raw.thirdParty5hPct ?? raw.third_party_5h_pct ?? raw.claude5hPct);
  const thirdParty5hResetAt = parseQuotaResetAt(tp5Obj, raw.thirdParty5hResetAt ?? raw.third_party_5h_reset_at ?? raw.claude5hResetAt);
  const thirdPartyWeeklyPct = parseQuotaPct(tpwObj, raw.thirdPartyWeeklyPct ?? raw.third_party_weekly_pct ?? raw.claudeWeeklyPct);
  const thirdPartyWeeklyResetAt = parseQuotaResetAt(tpwObj, raw.thirdPartyWeeklyResetAt ?? raw.third_party_weekly_reset_at ?? raw.claudeWeeklyResetAt);

  if (
    gemini5hPct === null &&
    geminiWeeklyPct === null &&
    thirdParty5hPct === null &&
    thirdPartyWeeklyPct === null
  ) {
    return null;
  }

  const rawObs = Number(raw.observedAt ?? raw.updatedAt ?? now);
  const maxFutureObs = now + 60_000;
  const observedAt = Number.isFinite(rawObs) && rawObs > QUOTA_EPOCH_SENTINEL_MS
    ? Math.min(Math.round(rawObs), maxFutureObs)
    : now;
  const planTier = normalizePlanTierLabel(raw.planTier ?? raw.plan_tier ?? raw.tier ?? '');
  const accountLabel = String(raw.accountLabel ?? raw.account_label ?? raw.maskedEmail ?? '').trim().slice(0, 48);
  const source = raw.source === 'manual' ? 'manual' : normalizeQuotaSource(raw.source);
  const result = {
    planTier,
    accountLabel,
    source,
    observedAt,
    gemini5hPct,
    gemini5hResetAt,
    geminiWeeklyPct,
    geminiWeeklyResetAt,
    thirdParty5hPct,
    thirdParty5hResetAt,
    thirdPartyWeeklyPct,
    thirdPartyWeeklyResetAt,
    windowObservedAt: {},
    windowSource: {},
  };
  for (const { id, field } of QUOTA_WINDOWS) {
    if (result[field + 'Pct'] == null) continue;
    const bucket = b[id] || b[field];
    const at = Number(bucket?.observedAt);
    result.windowObservedAt[id] = Number.isFinite(at) && at > QUOTA_EPOCH_SENTINEL_MS
      ? Math.min(observedAt, Math.round(at)) : observedAt;
    result.windowSource[id] = normalizeQuotaSource(bucket?.source || source);
  }
  result.observedAt = Math.max(...Object.values(result.windowObservedAt));
  return result;
}

function evalQuotaFamily(pct5hRaw, reset5hRaw, pctWkRaw, resetWkRaw, now) {
  const wkNum = pctWkRaw !== null && pctWkRaw !== undefined ? Number(pctWkRaw) : null;
  const h5Num = pct5hRaw !== null && pct5hRaw !== undefined ? Number(pct5hRaw) : null;
  const wkResetAt = resetWkRaw && Number(resetWkRaw) > QUOTA_EPOCH_SENTINEL_MS ? Number(resetWkRaw) : null;
  const h5ResetAt = reset5hRaw && Number(reset5hRaw) > QUOTA_EPOCH_SENTINEL_MS ? Number(reset5hRaw) : null;

  const wkResetDue = Boolean(wkResetAt && wkResetAt <= now);
  const weeklyPct = wkNum !== null && Number.isFinite(wkNum) ? (wkResetDue ? 100 : roundPct(wkNum)) : null;
  const weeklyBlocking = weeklyPct !== null && weeklyPct <= 0.5 && !wkResetDue;

  const h5ResetDue = Boolean(h5ResetAt && h5ResetAt <= now && !weeklyBlocking);
  const fiveHourPct = h5Num !== null && Number.isFinite(h5Num) ? (h5ResetDue ? 100 : roundPct(h5Num)) : null;

  let status = 'unknown';
  if (weeklyBlocking || (weeklyPct !== null && weeklyPct <= 0.5) || (fiveHourPct !== null && fiveHourPct <= 0.5)) {
    status = 'limited';
  } else if ((weeklyPct !== null && weeklyPct <= 20) || (fiveHourPct !== null && fiveHourPct <= 20)) {
    status = 'low';
  } else if (weeklyPct !== null || fiveHourPct !== null) {
    status = 'ok';
  }

  return {
    status,
    fiveHourPct,
    fiveHourResetAt: h5ResetAt && h5ResetAt > now ? h5ResetAt : null,
    fiveHourResetInMs: h5ResetAt && h5ResetAt > now ? h5ResetAt - now : null,
    weeklyPct,
    weeklyResetAt: wkResetAt && wkResetAt > now ? wkResetAt : null,
    weeklyResetInMs: wkResetAt && wkResetAt > now ? wkResetAt - now : null,
  };
}

export function evaluateSubscriptionQuotaRow(row, now = Date.now()) {
  if (!row) {
    return {
      configured: false,
      status: 'unconfigured',
      planTier: '',
      accountLabel: '',
      source: '',
      observedAt: null,
      updatedAt: null,
      stale: false,
      gemini: evalQuotaFamily(null, null, null, null, now),
      thirdParty: evalQuotaFamily(null, null, null, null, now),
    };
  }

  const gemini = evalQuotaFamily(
    row.gemini_5h_pct,
    row.gemini_5h_reset_at,
    row.gemini_weekly_pct,
    row.gemini_weekly_reset_at,
    now,
  );
  const thirdParty = evalQuotaFamily(
    row.third_party_5h_pct,
    row.third_party_5h_reset_at,
    row.third_party_weekly_pct,
    row.third_party_weekly_reset_at,
    now,
  );

  const observedAt = Number(row.observed_at) || Number(row.updated_at) || null;
  const updatedAt = Number(row.updated_at) || observedAt;
  const stale = Boolean(observedAt && now - observedAt > QUOTA_STALE_MS);

  const statuses = [gemini.status, thirdParty.status];
  let status = 'ok';
  if (statuses.includes('limited')) status = 'limited';
  else if (statuses.includes('low')) status = 'low';
  else if (statuses.every((s) => s === 'unknown')) status = 'unknown';

  const windowExpiredResetAt = {};
  const recordExpired = (id, rawReset, pct, activeReset) => {
    const numReset = Number(rawReset);
    if (pct === 100 && activeReset === null && numReset > QUOTA_EPOCH_SENTINEL_MS && numReset <= now) {
      windowExpiredResetAt[id] = numReset;
    }
  };
  recordExpired('gemini-5h', row.gemini_5h_reset_at, gemini.fiveHourPct, gemini.fiveHourResetAt);
  recordExpired('gemini-weekly', row.gemini_weekly_reset_at, gemini.weeklyPct, gemini.weeklyResetAt);
  recordExpired('3p-5h', row.third_party_5h_reset_at, thirdParty.fiveHourPct, thirdParty.fiveHourResetAt);
  recordExpired('3p-weekly', row.third_party_weekly_reset_at, thirdParty.weeklyPct, thirdParty.weeklyResetAt);

  return {
    configured: true,
    status,
    memberId: row.member_id || null,
    planTier: row.plan_tier || '',
    accountLabel: row.account_label || '',
    source: row.source || 'sync',
    observedAt,
    updatedAt,
    stale,
    ...(Object.keys(windowExpiredResetAt).length ? { windowExpiredResetAt } : {}),
    gemini,
    thirdParty,
  };
}

const TIER_RANK = Object.freeze({
  'Google AI Ultra': 3,
  'Google AI Pro': 2,
  Free: 1,
});

function pickConsensusPlanTier(masterRow, memberEntries) {
  const masterTier = normalizePlanTierLabel(masterRow?.plan_tier);
  if (masterTier) return { tier: masterTier };
  const votes = new Map();
  for (const e of memberEntries) {
    const tier = normalizePlanTierLabel(e.row?.plan_tier || '');
    if (!tier) continue;
    const prev = votes.get(tier) || { count: 0, latestObserved: 0 };
    prev.count += 1;
    prev.latestObserved = Math.max(prev.latestObserved, e.observedAt);
    votes.set(tier, prev);
  }
  let best = '';
  let bestScore = null;
  for (const [tier, info] of votes.entries()) {
    const rank = TIER_RANK[tier] || 0;
    if (
      !bestScore ||
      info.count > bestScore.count ||
      (info.count === bestScore.count && rank > bestScore.rank) ||
      (info.count === bestScore.count && rank === bestScore.rank && info.latestObserved > bestScore.latestObserved)
    ) {
      best = tier;
      bestScore = { count: info.count, rank, latestObserved: info.latestObserved };
    }
  }
  // Keep the consensus for rate selection, but don't present a peer's tier as the manager's.
  return best ? { tier: best, reference: { source: 'member', observedAt: bestScore.latestObserved || null } } : { tier: '' };
}

function filterOutlierCandidates(list, { now, poolKey = '', rawFullResets = [] }) {
  const outliers = [];
  const hasFullResets = Array.isArray(rawFullResets) && rawFullResets.length > 0;
  if (!Array.isArray(list) || (list.length < 2 && !hasFullResets)) {
    return { kept: list || [], outliers, allRejectedByFullReset: false, fullResetRef: null };
  }
  const freshMasters = list.filter((c) => c.isMaster && c.observedAt > 0 && now - c.observedAt <= 60 * 60_000);
  const freshFullMasters = hasFullResets
    ? rawFullResets.filter((m) => m.isMaster && m.observedAt > 0 && now - m.observedAt <= 60 * 60_000)
    : [];
  const kept = [];
  let fullResetRef = null;
  for (const c of list) {
    if (c.isMaster) {
      kept.push(c);
      continue;
    }
    // 1. Authoritative master guard: if master observed the SAME reset window within 60m AND at/after
    //    (or within 10m of) this member's observation, weekly/5h remaining % cannot jump back UP by >= 25%.
    const conflictingMaster = freshMasters.find(
      (m) => c.observedAt <= m.observedAt + 10 * 60_000 && m.effPct - c.effPct >= 25,
    );
    if (conflictingMaster) {
      outliers.push({
        poolKey,
        memberId: c.memberId,
        memberName: c.memberName,
        claimedPct: roundPct(c.effPct),
        referencePct: roundPct(conflictingMaster.effPct),
        referenceSource: 'master',
        observedAt: c.observedAt,
      });
      continue;
    }
    // 2. Peer consensus guard: if 2+ other distinct members observed within 15m and agree >= 25% higher
    const corroboratingPeers = list.filter(
      (p) =>
        p !== c &&
        p.memberId !== c.memberId &&
        Math.abs(p.observedAt - c.observedAt) <= 15 * 60_000 &&
        p.effPct - c.effPct >= 25,
    );
    const distinctCorrPeers = new Set(corroboratingPeers.map((p) => p.memberId || p.memberName || ''));
    if (distinctCorrPeers.size >= 2) {
      const medianRef = corroboratingPeers.map((p) => p.effPct).sort((a, b) => a - b)[Math.floor(corroboratingPeers.length / 2)];
      outliers.push({
        poolKey,
        memberId: c.memberId,
        memberName: c.memberName,
        claimedPct: roundPct(c.effPct),
        referencePct: roundPct(medianRef),
        referenceSource: 'peers',
        observedAt: c.observedAt,
      });
      continue;
    }
    // 3. Fresh resetless-100% guard: after Google resets a pool, Master / peers observe
    //    `{ pct: 100, resetAt: null }` (so they are NOT in `activeFuture`). A non-manager
    //    observing AT OR AFTER that resetless 100% cannot hijack it straight down by >= 25% within
    //    10m/15m — even if an honest peer already activated the new resetAt window (making the
    //    cluster authoritative). Strictly older member drops still preserve the <=5m race guard.
    if (hasFullResets && c.effPct <= 75) {
      const conflictingMasterFull = freshFullMasters.find(
        (m) =>
          c.observedAt >= m.observedAt &&
          c.observedAt <= m.observedAt + 10 * 60_000 &&
          m.effPct - c.effPct >= 25,
      );
      if (conflictingMasterFull) {
        outliers.push({
          poolKey,
          memberId: c.memberId,
          memberName: c.memberName,
          claimedPct: roundPct(c.effPct),
          referencePct: roundPct(conflictingMasterFull.effPct),
          referenceSource: 'master',
          reason: 'post-reset-drop-spoof',
          observedAt: c.observedAt,
        });
        if (!fullResetRef || (!fullResetRef.isMaster && conflictingMasterFull.isMaster) || conflictingMasterFull.observedAt > fullResetRef.observedAt) {
          fullResetRef = conflictingMasterFull;
        }
        continue;
      }
      const corroboratingPeersFull = rawFullResets.filter(
        (p) =>
          p.memberId !== c.memberId &&
          c.observedAt >= p.observedAt &&
          c.observedAt <= p.observedAt + 15 * 60_000 &&
          p.effPct - c.effPct >= 25,
      );
      const distinctFullPeerKeys = new Set(corroboratingPeersFull.map((p) => p.memberId || p.memberName || ''));
      if (distinctFullPeerKeys.size >= 2) {
        corroboratingPeersFull.sort((a, b) => b.observedAt - a.observedAt);
        const refPeer = corroboratingPeersFull[0];
        outliers.push({
          poolKey,
          memberId: c.memberId,
          memberName: c.memberName,
          claimedPct: roundPct(c.effPct),
          referencePct: roundPct(refPeer.effPct),
          referenceSource: 'peers',
          reason: 'post-reset-drop-spoof',
          observedAt: c.observedAt,
        });
        if (!fullResetRef || (!fullResetRef.isMaster && refPeer.observedAt > fullResetRef.observedAt)) {
          fullResetRef = refPeer;
        }
        continue;
      }
    }
    kept.push(c);
  }
  return {
    kept: kept.length > 0 ? kept : list,
    allRejectedByFullReset: kept.length === 0 && Boolean(fullResetRef),
    fullResetRef,
    outliers,
  };
}

function reconcileQuotaBucket(candidates, { now, maxAgeMs, poolKey = '', cycleFloor = null }) {
  const valid = candidates.filter((c) => c.pct !== null && c.pct !== undefined && Number.isFinite(Number(c.pct)));
  if (valid.length === 0) return { pct: null, resetAt: null, winner: null, outliers: [] };

  // Age can break ties within a reset window, but cannot make a single device
  // authoritative for a different reset time.
  const confirmed = valid.filter(c => c.verified);
  const preferred = confirmed.length ? confirmed : valid;
  const history = preferred.filter(c => c.observedAt > 0 && now - c.observedAt <= maxAgeMs);
  const pool = history.length ? history : preferred;
  const currentOrHistory = entries => {
    const current = entries.filter(c => c.observedAt > 0 && now - c.observedAt <= QUOTA_STALE_MS);
    return current.length ? current : entries;
  };

  const annotated = pool.map((c) => {
    const rawReset = c.resetAt && Number(c.resetAt) > QUOTA_EPOCH_SENTINEL_MS ? Number(c.resetAt) : null;
    const isActiveFuture = Boolean(rawReset && rawReset > now);
    const isExpired = Boolean(rawReset && rawReset <= now);
    return {
      ...c,
      rawReset,
      isActiveFuture,
      isExpired,
      effPct: isExpired ? 100 : Math.max(0, Math.min(100, Number(c.pct))),
    };
  });

  const activeFuture = annotated.filter((c) => c.isActiveFuture);
  if (activeFuture.length > 0) {
    // Cluster unexpired observations by reset window (±10 min), seeding clusters with master / most-recent
    // entries first so a solitary non-manager cannot hijack the active window by shifting resetAt > 10m.
    const sortedForClusters = [...activeFuture].sort((a, b) => {
      if (a.isMaster !== b.isMaster) return a.isMaster ? -1 : 1;
      if (b.observedAt !== a.observedAt) return b.observedAt - a.observedAt;
      return b.rawReset - a.rawReset;
    });
    const clusters = [];
    for (const c of sortedForClusters) {
      let match = null;
      for (const cl of clusters) {
        if (Math.abs(c.rawReset - cl.anchorReset) <= 10 * 60_000) {
          match = cl;
          break;
        }
      }
      if (match) {
        match.items.push(c);
      } else {
        clusters.push({ anchorReset: c.rawReset, items: [c] });
      }
    }
    const annotatedClusters = clusters.map((cl) => {
      const memberKeys = new Set(cl.items.map((x) => x.memberId || (x.isMaster ? '__master__' : x.memberName || '')));
      const masters = cl.items.filter((x) => x.isMaster);
      const hasMaster = masters.length > 0;
      const latestMasterObservedAt = hasMaster ? Math.max(...masters.map((x) => x.observedAt || 0)) : 0;
      const hasFreshMaster = hasMaster && latestMasterObservedAt > 0 && now - latestMasterObservedAt <= 60 * 60_000;
      const latestObservedAt = Math.max(...cl.items.map((x) => x.observedAt || 0));
      const latestReset = Math.max(...cl.items.map((x) => x.rawReset || 0));
      const distinctMembers = memberKeys.size;
      return {
        ...cl,
        hasMaster,
        hasFreshMaster,
        latestMasterObservedAt,
        latestObservedAt,
        latestReset,
        distinctMembers,
        authoritative: hasMaster || distinctMembers >= 2,
      };
    });

    const authoritativeClusters = annotatedClusters.filter((cl) => cl.authoritative);
    const eligibleClusters = authoritativeClusters.length > 0 ? authoritativeClusters : annotatedClusters;
    const masterClusters = eligibleClusters
      .filter((cl) => cl.hasMaster)
      .sort((a, b) => {
        if (a.hasFreshMaster !== b.hasFreshMaster) return a.hasFreshMaster ? -1 : 1;
        if (b.latestMasterObservedAt !== a.latestMasterObservedAt) return b.latestMasterObservedAt - a.latestMasterObservedAt;
        if (b.latestObservedAt !== a.latestObservedAt) return b.latestObservedAt - a.latestObservedAt;
        return b.latestReset - a.latestReset;
      });
    const peerClusters = eligibleClusters
      .filter((cl) => !cl.hasMaster)
      .sort((a, b) => {
        if (b.latestObservedAt !== a.latestObservedAt) return b.latestObservedAt - a.latestObservedAt;
        if (b.distinctMembers !== a.distinctMembers) return b.distinctMembers - a.distinctMembers;
        return b.latestReset - a.latestReset;
      });
    let winningCluster;
    if (masterClusters.length === 0) {
      winningCluster = peerClusters[0];
    } else {
      const bestMaster = masterClusters[0];
      // 2+ distinct corroborating peers observed >15m strictly AFTER master's latest observation
      // may supersede master (consistent with rawFullResets so a real early reset never snaps back).
      const supersedingPeerCluster = peerClusters.find((pCl) => {
        const newerPeerKeys = new Set(
          pCl.items
            .filter((x) => !x.isMaster && x.observedAt > bestMaster.latestMasterObservedAt + 15 * 60_000)
            .map((x) => x.memberId || x.memberName || ''),
        );
        return newerPeerKeys.size >= 2;
      });
      winningCluster = supersedingPeerCluster || bestMaster;
    }
    const rawFullResets = annotated.filter((c) => !c.rawReset && c.effPct >= 99.5);
    const sameWindowRaw = currentOrHistory(winningCluster.items);
    const {
      kept: sameWindow,
      outliers,
      allRejectedByFullReset,
      fullResetRef,
    } = filterOutlierCandidates(sameWindowRaw, {
      now,
      poolKey,
      rawFullResets: winningCluster.hasMaster ? [] : rawFullResets,
    });
    if (allRejectedByFullReset && fullResetRef) {
      return { pct: fullResetRef.effPct, resetAt: null, winner: fullResetRef, outliers };
    }
    // Respect persisted mid-cycle reset floor (`cycle_floor_at`, #60): once a verified post-floor
    // observation exists in this reset window, pre-floor peer rows cannot resurrect and snap the pool back down.
    let floorFilteredWindow = sameWindow;
    if (
      cycleFloor &&
      Number(cycleFloor.floorAt) > 0 &&
      Number(cycleFloor.floorAt) <= now &&
      (!cycleFloor.resetAt || Math.abs(winningCluster.anchorReset - Number(cycleFloor.resetAt)) <= 10 * 60_000)
    ) {
      const floorTs = Number(cycleFloor.floorAt);
      const isPostFloor = (c) => c.observedAt > floorTs || (c.observedAt === floorTs && c.effPct >= 99.5);
      if (sameWindow.some((c) => c.verified && isPostFloor(c))) {
        floorFilteredWindow = sameWindow.filter(isPostFloor);
      }
    }
    // Same-window mid-cycle official reset guard (#60): when Google resets a pool back up mid-cycle
    // while keeping the same `resetAt`, let an authoritative master (>5m newer) or >=2 corroborating
    // verified peers (>15m newer and uncontradicted by master) supersede older pre-rebound low-water rows.
    const isAuthoritativeReboundJump = (newerPct, olderPct) =>
      newerPct - olderPct >= 20 ||
      (newerPct >= 90 && newerPct - olderPct >= 15) ||
      (newerPct >= 99.5 && olderPct <= 95);
    const verifiedMastersInWin = floorFilteredWindow.filter((c) => c.isMaster && c.verified);
    const latestVerifiedMaster = verifiedMastersInWin.length
      ? [...verifiedMastersInWin].sort((a, b) => b.observedAt - a.observedAt)[0]
      : null;
    const postReboundWindow = floorFilteredWindow.filter((c) => {
      if (
        latestVerifiedMaster &&
        c !== latestVerifiedMaster &&
        latestVerifiedMaster.observedAt > c.observedAt + 5 * 60_000 &&
        isAuthoritativeReboundJump(latestVerifiedMaster.effPct, c.effPct)
      ) {
        return false;
      }
      const uncontradictedPeers = floorFilteredWindow.filter(
        (p) =>
          p !== c &&
          !p.isMaster &&
          p.verified &&
          p.observedAt > c.observedAt + 15 * 60_000 &&
          isAuthoritativeReboundJump(p.effPct, c.effPct) &&
          !verifiedMastersInWin.some(
            (m) => m.observedAt >= p.observedAt - 15 * 60_000 && m.effPct <= c.effPct + 5,
          ),
      );
      if (uncontradictedPeers.length >= 2) {
        const distinctPeers = new Set(uncontradictedPeers.map((p) => p.memberId || p.memberName || ''));
        if (distinctPeers.size >= 2) return false;
      }
      return true;
    });
    const effectiveSameWindow = postReboundWindow.length > 0 ? postReboundWindow : floorFilteredWindow;
    const newest = [...effectiveSameWindow].sort((a, b) => {
      if (b.observedAt !== a.observedAt) return b.observedAt - a.observedAt;
      if (a.isMaster !== b.isMaster) return a.isMaster ? -1 : 1;
      return b.rawReset - a.rawReset;
    })[0];
    effectiveSameWindow.sort((a, b) => {
      if (Math.abs(a.effPct - b.effPct) > 0.5) return a.effPct - b.effPct;
      if (b.observedAt !== a.observedAt) return b.observedAt - a.observedAt;
      if (a.isMaster !== b.isMaster) return a.isMaster ? -1 : 1;
      return b.rawReset - a.rawReset;
    });
    const windowWinner = effectiveSameWindow[0];

    // Record high-severity outlier ONLY when a solitary non-manager submits a shifted resetAt with
    // materially different remaining % against a FRESH & proximate master or peer-consensus window
    // (never firing false tamper alarms against a hours-old stale master or stale cached member row).
    if (winningCluster.authoritative) {
      const refSource = winningCluster.hasMaster ? 'master' : 'peers';
      const refPct = windowWinner.effPct;
      for (const cl of annotatedClusters) {
        if (cl === winningCluster || cl.authoritative) continue;
        for (const c of cl.items) {
          if (c.isMaster) continue;
          if (Math.abs(c.effPct - refPct) < 15) continue;
          const isProximateConflict = winningCluster.hasMaster
            ? winningCluster.hasFreshMaster && Math.abs(c.observedAt - winningCluster.latestMasterObservedAt) <= 10 * 60_000
            : new Set(
                winningCluster.items
                  .filter((p) => p.memberId !== c.memberId && Math.abs(p.observedAt - c.observedAt) <= 15 * 60_000)
                  .map((p) => p.memberId || p.memberName || ''),
              ).size >= 2;
          if (isProximateConflict) {
            outliers.push({
              poolKey,
              memberId: c.memberId,
              memberName: c.memberName,
              claimedPct: roundPct(c.effPct),
              referencePct: roundPct(refPct),
              referenceSource: refSource,
              reason: 'reset-window-mismatch',
              observedAt: c.observedAt,
            });
          }
        }
      }
    }

    // Early-reset guard: when Google resets a pool ahead of an older cached `resetAt` and returns
    // 100% without a `resetTime`, accept only from master (>5m), 2+ corroborating peers (>15m and
    // not contradicted by a fresh master), or the sole member of a non-authoritative 1-member cluster.
    if (rawFullResets.length > 0) {
      const masterFullResets = rawFullResets.filter(
        (c) => c.isMaster && c.observedAt > newest.observedAt + 5 * 60_000,
      );
      if (masterFullResets.length > 0) {
        masterFullResets.sort((a, b) => b.observedAt - a.observedAt);
        return { pct: masterFullResets[0].effPct, resetAt: null, winner: masterFullResets[0], outliers };
      }

      const peerFullResets = rawFullResets.filter(
        (c) => !c.isMaster && c.observedAt > newest.observedAt + 15 * 60_000,
      );
      const distinctPeerFull = new Set(peerFullResets.map((c) => c.memberId || c.memberName || ''));
      const freshMasterBlocksEarlyReset =
        winningCluster.hasFreshMaster &&
        peerFullResets.every((c) => c.observedAt <= winningCluster.latestMasterObservedAt + 15 * 60_000);
      if (distinctPeerFull.size >= 2 && !freshMasterBlocksEarlyReset) {
        peerFullResets.sort((a, b) => b.observedAt - a.observedAt);
        return { pct: peerFullResets[0].effPct, resetAt: null, winner: peerFullResets[0], outliers };
      }

      if (!winningCluster.authoritative && winningCluster.distinctMembers === 1) {
        const soleFullResets = rawFullResets.filter(
          (c) => c.memberId && c.memberId === newest.memberId && c.observedAt > newest.observedAt + 5 * 60_000,
        );
        if (soleFullResets.length > 0) {
          soleFullResets.sort((a, b) => b.observedAt - a.observedAt);
          return { pct: soleFullResets[0].effPct, resetAt: null, winner: soleFullResets[0], outliers };
        }
      }

      if (winningCluster.hasFreshMaster) {
        for (const c of rawFullResets) {
          if (c.isMaster) continue;
          if (
            Math.abs(c.observedAt - winningCluster.latestMasterObservedAt) <= 10 * 60_000 &&
            c.effPct - windowWinner.effPct >= 25
          ) {
            outliers.push({
              poolKey,
              memberId: c.memberId,
              memberName: c.memberName,
              claimedPct: roundPct(c.effPct),
              referencePct: roundPct(windowWinner.effPct),
              referenceSource: 'master',
              reason: 'early-reset-spoof',
              observedAt: c.observedAt,
            });
          }
        }
      }
    }

    // Preserve monotonic low-water pct against rollback while letting the freshest
    // verified automated same-window observation within minor backend jitter (<= 2%) refresh staleness.
    const freshJitterRef =
      windowWinner.provider === 'manual'
        ? null
        : effectiveSameWindow.reduce(
            (best, c) =>
              c.verified &&
              c.provider !== 'manual' &&
              c.observedAt > (best ? best.observedAt : windowWinner.observedAt) &&
              c.effPct - windowWinner.effPct <= QUOTA_JITTER_PCT + 1e-9
                ? c
                : best,
            null,
          );
    const effectiveWinner = freshJitterRef
      ? {
          ...windowWinner,
          observedAt: freshJitterRef.observedAt,
          updatedAt: Math.max(
            windowWinner.updatedAt || 0,
            freshJitterRef.updatedAt || 0,
            freshJitterRef.observedAt || 0,
          ),
        }
      : windowWinner;

    return { pct: windowWinner.effPct, resetAt: windowWinner.rawReset, winner: effectiveWinner, outliers };
  }

  const { kept: filtered, outliers } = filterOutlierCandidates(currentOrHistory(annotated), { now, poolKey });
  filtered.sort((a, b) => {
    const dt = Math.abs(b.observedAt - a.observedAt);
    if (dt <= 15 * 60_000 && Math.abs(a.effPct - b.effPct) > 0.5) return a.effPct - b.effPct;
    if (b.observedAt !== a.observedAt) return b.observedAt - a.observedAt;
    if (a.isMaster !== b.isMaster) return a.isMaster ? -1 : 1;
    return a.effPct - b.effPct;
  });
  const winner = filtered[0];
  return { pct: winner.effPct, resetAt: winner.rawReset, winner, outliers };
}

export function reconcileFamilySubscriptionQuota(allRows = [], membersRaw = [], now = Date.now(), { poolChanges = null } = {}) {
  const rows = Array.isArray(allRows) ? allRows : [];
  const activeMembers = (membersRaw || []).filter((m) => m && (m.active === undefined || Boolean(m.active)));
  const memberById = new Map(activeMembers.map((m) => [m.id, m]));
  const mgrRow = activeMembers.find((m) => m.role === 'manager') || null;

  const masterRow = rows.find((r) => r && r.scope === 'master') || null;
  const memberQuotasById = new Map();
  const eligibleMembers = [];

  for (const r of rows) {
    if (!r || typeof r.scope !== 'string' || !r.scope.startsWith('member:')) continue;
    const mid = r.scope.slice(7);
    const m = memberById.get(mid);
    if (!m) continue;
    const ev = evaluateSubscriptionQuotaRow(r, now);
    if (!ev.configured) continue;
    const isMismatch = m.last_account_status === 'mismatch';
    if (!isMismatch) {
      memberQuotasById.set(mid, ev);
    }

    // Preserve a previously verified family-pool snapshot even if the member later
    // temporarily switches to a non-family account (`mismatch`) or signs out (`unknown`):
    // mismatch/unverified syncs never overwrite `subscription_quotas`, and changing a
    // member's bound email purges their `member:<id>` row.
    const rowSource = String(r.source || 'sync');
    const isVerifiedMemberRow =
      rowSource === 'sync-verified' ||
      (rowSource !== 'sync-unbound' && (m.last_account_status === 'verified' || isMismatch));
    const isEligible =
      (m.role === 'manager' && rowSource !== 'sync-unbound') ||
      (Boolean(m.expected_email_hash) && isVerifiedMemberRow);
    if (isEligible) {
      eligibleMembers.push({
        row: r,
        member: m,
        observedAt: Number(r.observed_at || r.updated_at) || 0,
        updatedAt: Number(r.updated_at || r.observed_at) || 0,
        isMaster: m.role === 'manager',
      });
    }
  }

  const { tier: authPlanTier, reference: planTierReference } = pickConsensusPlanTier(masterRow, eligibleMembers);
  const tierAlignedMembers = authPlanTier
    ? eligibleMembers.filter((e) => {
        if (e.isMaster) return true;
        const mt = normalizePlanTierLabel(e.row?.plan_tier || '');
        return !mt || mt === authPlanTier;
      })
    : eligibleMembers;

  const allSources = [];
  if (masterRow) {
    allSources.push({
      row: masterRow,
      isMaster: true,
      memberId: masterRow.member_id || mgrRow?.id || null,
      memberName: mgrRow?.name || 'Master',
      role: 'manager',
      observedAt: Number(masterRow.observed_at || masterRow.updated_at) || 0,
      updatedAt: Number(masterRow.updated_at || masterRow.observed_at) || 0,
      source: masterRow.source || 'sync',
    });
  }
  for (const e of tierAlignedMembers) {
    allSources.push({
      row: e.row,
      isMaster: e.isMaster,
      memberId: e.member.id,
      memberName: e.member.name,
      role: e.member.role === 'manager' ? 'manager' : 'member',
      observedAt: e.observedAt,
      updatedAt: e.updatedAt,
      source: e.row.source || 'sync',
    });
  }

  if (allSources.length === 0) {
    return {
      masterSubscriptionQuota: evaluateSubscriptionQuotaRow(null, now),
      memberQuotasById,
    };
  }

  const buildCands = (column) => {
    const candidates = allSources.map((s) => ({
      pct: s.row[column + '_pct'],
      resetAt: s.row[column + '_reset_at'],
      observedAt: Number(s.row[column + '_observed_at']) || s.observedAt,
      provider: s.row[column + '_provider'] || (s.source === 'manual' ? 'manual' : normalizeQuotaSource(s.source)),
      verified: s.row[column + '_verified'] == null ? s.source !== 'sync-unbound' : Boolean(s.row[column + '_verified']),
      updatedAt: s.updatedAt,
      isMaster: s.isMaster,
      memberId: s.memberId,
      memberName: s.memberName,
      role: s.role,
      source: s.source,
    }));
    // A partial manual correction or duplicate manager upload applies to this
    // window only. A newer Gemini timestamp must never hide a member's Claude data.
    const master = masterRow && candidates[0];
    if (master?.pct == null) return candidates;
    return candidates.filter(c =>
      c === master || c.observedAt > master.observedAt ||
      (master.provider !== 'manual' && !c.isMaster && c.memberId !== master.memberId));
  };

  const floorByPool = new Map();
  for (const r of Array.isArray(poolChanges) ? poolChanges : []) {
    if (r && r.pool && Number(r.cycle_floor_at) > 0) {
      floorByPool.set(r.pool, {
        floorAt: Number(r.cycle_floor_at),
        resetAt: r.reset_at ? Number(r.reset_at) : null,
      });
    }
  }
  const byWindow = Object.fromEntries(QUOTA_WINDOWS.map(({id, column}) => [
    id,
    reconcileQuotaBucket(buildCands(column), {
      now,
      maxAgeMs: id.endsWith('5h') ? 12 * HOUR_MS : 7 * DAY_MS,
      poolKey: id,
      cycleFloor: floorByPool.get(id) || null,
    }),
  ]));
  const { 'gemini-5h': g5, 'gemini-weekly': gw, '3p-5h': c5, '3p-weekly': cw } = byWindow;
  const windowInfo = get => Object.fromEntries(Object.entries(byWindow)
    .filter(([, result]) => result.winner)
    .map(([id, result]) => [id, get(result.winner)]));
  const outliers = [...(g5.outliers || []), ...(gw.outliers || []), ...(c5.outliers || []), ...(cw.outliers || [])];

  const winners = [g5.winner, gw.winner, c5.winner, cw.winner].filter(Boolean);
  const latestObservedAt = winners.length > 0
    ? Math.max(...winners.map((w) => w.observedAt || 0))
    : Math.max(...allSources.map((s) => s.observedAt || 0));
  const latestUpdatedAt = winners.length > 0
    ? Math.max(...winners.map((w) => w.updatedAt || 0))
    : Math.max(...allSources.map((s) => s.updatedAt || 0));

  const freshContributorsMap = new Map();
  for (const s of allSources) {
    const isFresh = s.observedAt > 0 && now - s.observedAt <= 12 * HOUR_MS;
    if (!isFresh && !winners.some((w) => w.memberId === s.memberId && w.isMaster === s.isMaster)) continue;
    const key = s.memberId || (s.isMaster ? '__master__' : s.memberName);
    const prev = freshContributorsMap.get(key);
    if (!prev || s.observedAt > prev.observedAt) {
      freshContributorsMap.set(key, {
        id: s.memberId || null,
        name: s.memberName,
        role: s.role,
        isMaster: s.isMaster,
        observedAt: s.observedAt,
      });
    }
  }
  const contributors = Array.from(freshContributorsMap.values()).sort((a, b) => b.observedAt - a.observedAt);
  const hasMasterContrib = Boolean(masterRow) || contributors.some((c) => c.isMaster);
  const hasMemberContrib = contributors.some((c) => !c.isMaster);
  const syncMode = hasMemberContrib ? (hasMasterContrib ? 'reconciled' : 'collaborative') : 'master';
  const primaryWinner = g5.winner || gw.winner || c5.winner || cw.winner || allSources[0];

  const mergedRow = {
    scope: 'master',
    member_id: masterRow?.member_id || mgrRow?.id || primaryWinner?.memberId || null,
    account_label: masterRow?.account_label || mgrRow?.email_address || mgrRow?.email_hint || mgrRow?.name || '',
    plan_tier: authPlanTier || masterRow?.plan_tier || '',
    gemini_5h_pct: g5.pct,
    gemini_5h_reset_at: g5.resetAt,
    gemini_weekly_pct: gw.pct,
    gemini_weekly_reset_at: gw.resetAt,
    third_party_5h_pct: c5.pct,
    third_party_5h_reset_at: c5.resetAt,
    third_party_weekly_pct: cw.pct,
    third_party_weekly_reset_at: cw.resetAt,
    source: syncMode === 'master' ? (masterRow?.source || primaryWinner?.source || 'sync') : `family-${syncMode}`,
    observed_at: latestObservedAt || now,
    updated_at: latestUpdatedAt || now,
  };

  const evaluated = evaluateSubscriptionQuotaRow(mergedRow, now);
  return {
    masterSubscriptionQuota: {
      ...evaluated,
      ...(planTierReference ? { planTierReference } : {}),
      syncMode,
      windowObservedAt: windowInfo(w => w.observedAt),
      windowSource: windowInfo(w => w.provider),
      windowVerified: windowInfo(w => w.verified),
      windowStale: windowInfo(w => now - w.observedAt > QUOTA_STALE_MS),
      contributorCount: contributors.length,
      contributors: contributors.map((c) => ({ name: c.name, role: c.role, observedAt: c.observedAt })),
      latestContributorName: contributors[0]?.name || '',
    },
    memberQuotasById,
    outliers,
  };
}

export async function loadMasterSubscriptionQuota(db, now = Date.now(), membersRaw = null, poolChanges = null) {
  try {
    if (Array.isArray(membersRaw)) {
      if (Array.isArray(poolChanges)) {
        const rows = await db.all('SELECT * FROM subscription_quotas');
        return reconcileFamilySubscriptionQuota(rows || [], membersRaw, now, { poolChanges }).masterSubscriptionQuota;
      }
      const [rows, changes] = await runBatchRead(db, [
        { sql: 'SELECT * FROM subscription_quotas', optional: true },
        { sql: 'SELECT pool, reset_at, cycle_floor_at FROM quota_pool_changes', optional: true },
      ]);
      return reconcileFamilySubscriptionQuota(rows || [], membersRaw, now, { poolChanges: changes || [] }).masterSubscriptionQuota;
    }
    const [rows, members, changes] = await runBatchRead(db, [
      { sql: 'SELECT * FROM subscription_quotas', optional: true },
      {
        sql: 'SELECT id, name, role, expected_email_hash, email_address, email_hint, last_account_status, active FROM members WHERE active = 1',
      },
      { sql: 'SELECT pool, reset_at, cycle_floor_at FROM quota_pool_changes', optional: true },
    ]);
    return reconcileFamilySubscriptionQuota(rows || [], members || [], now, {
      poolChanges: Array.isArray(poolChanges) ? poolChanges : changes || [],
    }).masterSubscriptionQuota;
  } catch {
    return evaluateSubscriptionQuotaRow(null, now);
  }
}

export async function loadAllSubscriptionQuotas(db, now = Date.now(), membersRaw = null, poolChanges = null) {
  try {
    if (Array.isArray(membersRaw)) {
      if (Array.isArray(poolChanges)) {
        const rows = await db.all('SELECT * FROM subscription_quotas');
        return reconcileFamilySubscriptionQuota(rows || [], membersRaw, now, { poolChanges });
      }
      const [rows, changes] = await runBatchRead(db, [
        { sql: 'SELECT * FROM subscription_quotas', optional: true },
        { sql: 'SELECT pool, reset_at, cycle_floor_at FROM quota_pool_changes', optional: true },
      ]);
      return reconcileFamilySubscriptionQuota(rows || [], membersRaw, now, { poolChanges: changes || [] });
    }
    const [rows, members, changes] = await runBatchRead(db, [
      { sql: 'SELECT * FROM subscription_quotas', optional: true },
      {
        sql: 'SELECT id, name, role, expected_email_hash, email_address, email_hint, last_account_status, active FROM members WHERE active = 1',
      },
      { sql: 'SELECT pool, reset_at, cycle_floor_at FROM quota_pool_changes', optional: true },
    ]);
    return reconcileFamilySubscriptionQuota(rows || [], members || [], now, {
      poolChanges: Array.isArray(poolChanges) ? poolChanges : changes || [],
    });
  } catch {
    return {
      masterSubscriptionQuota: evaluateSubscriptionQuotaRow(null, now),
      memberQuotasById: new Map(),
      outliers: [],
    };
  }
}

/** Member columns holding the optional per-pool share override (`NULL` = inherit `quota_pct`). */
export const MEMBER_POOL_QUOTA_COLUMNS = Object.freeze({ gemini: 'quota_pct_gemini', thirdParty: 'quota_pct_3p' });
const MEMBER_POOL_QUOTA_FIELDS = Object.freeze({ gemini: 'quotaPctGemini', thirdParty: 'quotaPct3p' });

/** Parse a stored share percentage: `null` when unset / invalid, otherwise a number `>= 0`. */
export function parsePinnedQuotaPct(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return null;
  const num = Number(rawVal);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function memberPoolQuotaOverride(m, pool) {
  const column = MEMBER_POOL_QUOTA_COLUMNS[pool];
  if (!column) return null;
  return m[column] !== undefined ? m[column] : m[MEMBER_POOL_QUOTA_FIELDS[pool]];
}

/**
 * Resolve a member row's manually pinned share for one scope: `null` scope = total `quota_pct`,
 * `'gemini'` / `'thirdParty'` = that pool's override falling back to `quota_pct`. Returns `null` for auto.
 */
export function memberPinnedQuotaPct(m, pool = null) {
  if (!m) return null;
  return parsePinnedQuotaPct(memberPoolQuotaOverride(m, pool)) ?? parsePinnedQuotaPct(m.quota_pct !== undefined ? m.quota_pct : m.quotaPct);
}

/** Per-pool share allocation for subscription mode; each pool independently sums to 100%. */
export function resolveFamilyPoolQuotas(membersRaw = []) {
  return {
    gemini: resolveFamilyQuotas(membersRaw, { pool: 'gemini' }),
    thirdParty: resolveFamilyQuotas(membersRaw, { pool: 'thirdParty' }),
  };
}

/**
 * Resolve per-member percentage quota allocation across active family members.
 * - Members with explicit `quota_pct > 0` keep their pinned percentage.
 * - Members with explicit `quota_pct === 0` keep `0%` (e.g. web-only members with no Antigravity pool share)
 *   and are excluded from automatic remainder splitting.
 * - Members with `quota_pct == null` (default) automatically split the remaining `(100 - pinnedSum)%` equally.
 * - If pinned percentages exceed 100%, positive shares are normalized proportionally to 100% while `0%` stays `0%`.
 * - `pool` (`'gemini'` / `'thirdParty'`, subscription mode only) resolves that weekly pool on its own: a member's
 *   `quota_pct_gemini` / `quota_pct_3p` override wins when set (`0` disables the pool), otherwise `quota_pct` applies.
 */
export function resolveFamilyQuotas(membersRaw = [], { pool = null } = {}) {
  const active = (membersRaw || []).filter((m) => m && (m.active === undefined || Boolean(m.active)));
  const result = new Map();
  if (active.length === 0) return result;

  const entries = active.map((m) => {
    const num = memberPinnedQuotaPct(m, pool);
    const hasCustom = num !== null;
    return {
      id: m.id,
      pinnedPct: hasCustom ? Math.min(100, Math.max(0, num)) : null,
      isAutoQuota: !hasCustom,
    };
  });

  const pinned = entries.filter((e) => !e.isAutoQuota);
  const auto = entries.filter((e) => e.isAutoQuota);
  const pinnedSum = pinned.reduce((sum, e) => sum + e.pinnedPct, 0);
  // Eliminate IEEE-754 addition residue before the <= 100 check so exact 100% splits (e.g. 33.2 + 33.6 + 33.2)
  // never slip into over-allocation normalization depending on member ordering.
  const cleanPinnedSum = Math.round(pinnedSum * 1e6) / 1e6;

  if (pinned.length === 0) {
    const equalShare = 100 / entries.length;
    for (const e of entries) {
      result.set(e.id, { quotaPct: equalShare, isAutoQuota: true });
    }
    return result;
  }

  if (cleanPinnedSum <= 100) {
    const remaining = Math.max(0, Math.round((100 - cleanPinnedSum) * 1e6) / 1e6);
    const autoShare = auto.length > 0 ? remaining / auto.length : 0;
    for (const e of entries) {
      result.set(e.id, {
        quotaPct: e.isAutoQuota ? autoShare : e.pinnedPct,
        isAutoQuota: e.isAutoQuota,
      });
    }
    return result;
  }

  // Pinned sum > 100%: assign auto members a nominal equal weight before normalizing positive shares to 100%.
  const shareableCount = Math.max(1, entries.filter((e) => e.isAutoQuota || e.pinnedPct > 0).length);
  const autoNominal = auto.length > 0 ? Math.max(5, 100 / shareableCount) : 0;
  const weightSum = pinnedSum + auto.length * autoNominal;
  for (const e of entries) {
    const w = e.isAutoQuota ? autoNominal : e.pinnedPct;
    result.set(e.id, {
      quotaPct: (w / weightSum) * 100,
      isAutoQuota: e.isAutoQuota,
    });
  }
  return result;
}

export function classifyQuotaPoolForModel(rawModel) {
  const s = String(rawModel || '').toLowerCase();
  if (
    s.includes('claude') ||
    s.includes('opus') ||
    s.includes('sonnet') ||
    s.includes('haiku') ||
    s.includes('fable') ||
    s.includes('gpt')
  ) {
    return 'thirdParty';
  }
  return s.includes('gemini') ? 'gemini' : null;
}

/**
 * Conservative minimum reported USD expected to explain an acute weekly drop (`>= 15%`)
 * or a cycle-level cumulative drain (`>= 20%`) for a given plan tier and model pool.
 * Used jointly by unattributed-drop alerting and subscription auto-lock safety guards (#29).
 */
export function resolveMinUnattributedAcuteUsd(planTier, poolKey, dropPct) {
  const pct = Math.max(0, Number(dropPct) || 0);
  const tier = String(planTier || '');
  const isUltra = /\bultra\b/i.test(tier);
  if (isUltra && pct >= 10) {
    return poolKey === 'thirdParty'
      ? Math.max(1.5, pct * 0.15)
      : Math.max(2.0, pct * 0.4);
  }
  if (pct < 15) return 0.05;
  const isProThirdParty = /\bpro\b/i.test(tier) && !isUltra && poolKey === 'thirdParty';
  return isProThirdParty ? Math.max(0.25, pct * 0.015) : Math.max(0.5, pct * 0.08);
}

export function resolveMinUnattributedCycleUsd(planTier, poolKey, consumedPct) {
  const pct = Math.max(0, Number(consumedPct) || 0);
  const tier = String(planTier || '');
  const isUltra = /\bultra\b/i.test(tier);
  if (isUltra) {
    return poolKey === 'thirdParty'
      ? Math.max(2.0, pct * 0.18)
      : Math.max(5.0, pct * 0.7);
  }
  const isProThirdParty = /\bpro\b/i.test(tier) && !isUltra && poolKey === 'thirdParty';
  return isProThirdParty ? Math.max(0.3, pct * 0.015) : Math.max(1.0, pct * 0.06);
}

// Self-calibrating USD-per-1% baseline for a weekly pool: prefers the family's own
// confirmed full-coverage watermark (`coveredUsd / (100 - coveredPct)`) when >= 5%
// was verified this cycle. Only pending coverage can supply a prior rate before the tier floor.
function resolvePoolBaselineUsdPerPct({ info, planTier, poolKey, refPct = 20, previousRate = null }) {
  if (info?.coveredPct != null && info.coveredUsd != null) {
    const coveredConsumed = roundPct(100 - Number(info.coveredPct));
    const coveredUsd = Math.max(0, Number(info.coveredUsd) || 0);
    if (coveredConsumed >= 5 && coveredUsd > 0) {
      return coveredUsd / coveredConsumed;
    }
  }
  if (previousRate) return previousRate;
  const safeRef = Math.max(20, Number(refPct) || 20);
  return resolveMinUnattributedCycleUsd(planTier, poolKey, safeRef) / safeRef;
}

function parseSnapshotWindowMs(snap) {
  const id = String(snap?.id || '');
  const m = id.match(/^(?:unattr|acute):(?:gemini|thirdParty):(\d+):(\d+)$/);
  if (m) {
    const startAt = Number(m[1]);
    const endAt = Number(m[2]);
    if (Number.isFinite(startAt) && Number.isFinite(endAt) && endAt >= startAt) {
      return { startAt, startHour: Math.floor(startAt / HOUR_MS) * HOUR_MS, endAt };
    }
  }
  const detectedAt = Number(snap?.detected_at) || 0;
  const startAt = Math.max(0, detectedAt - 2 * HOUR_MS);
  return {
    startAt,
    startHour: Math.floor(startAt / HOUR_MS) * HOUR_MS,
    endAt: detectedAt,
  };
}

function computePoolUnattributedPct({
  poolKey, info, buckets, dropSnapshots, memberIdSet, classify, costOf, planTier, now, effectiveCoveredPct = null,
}) {
  const consumed = roundPct(100 - info.remainingPct);
  if (consumed <= 0) return { pct: 0, intervals: [] };
  const intervals = [];
  const usageFloor = weeklyUsageFloor(info.resetAt, info.cycleFloorAt, now);
  if (info.reason === 'no-matching-usage' && Number(info.dropPct) > 0) {
    const lo = Math.max(0, info.remainingPct);
    const hi = Math.min(100, info.remainingPct + Number(info.dropPct));
    if (hi > lo) intervals.push([lo, hi]);
  }
  const hasEmpiricalRate =
    info?.coveredPct != null &&
    info.coveredUsd != null &&
    roundPct(100 - Number(info.coveredPct)) >= 5 &&
    Number(info.coveredUsd) > 0;
  const isUltra = /\bultra\b/i.test(String(planTier || ''));
  for (const snap of dropSnapshots || []) {
    if (!snap || snap.pool !== poolKey) continue;
    const isVerifiedUnattr = snap.mode === 'unattributed';
    const isAcute = snap.mode === 'acute';
    if (!isVerifiedUnattr && !isAcute) continue;
    const detectedAt = Number(snap.detected_at) || 0;
    const dropPct = Number(snap.drop_pct) || 0;
    const remPct = Number(snap.remaining_pct);
    if (!(dropPct > 0) || !Number.isFinite(remPct)) continue;
    if (
      detectedAt < info.cycleStartMs ||
      (info.cycleFloorAt && detectedAt <= info.cycleFloorAt) ||
      detectedAt > info.observedAt + 60_000
    ) {
      continue;
    }
    // Ignore snapshots from an earlier cycle before a reset back to 100%.
    if (remPct < info.remainingPct - 0.5) continue;
    // During `coverage` lag, suppress `acute` snapshots ONLY if they sit inside the uncovered
    // post-watermark band `[remainingPct, coveredPct)` (which `computePoolPendingCoveragePct` handles),
    // including a synthetic 100% start backed by a prior rate or an explicit reset.
    const covPct = effectiveCoveredPct != null && Number.isFinite(Number(effectiveCoveredPct))
      ? Number(effectiveCoveredPct)
      : info.coveredPct != null && Number.isFinite(Number(info.coveredPct))
        ? Number(info.coveredPct)
        : null;
    if (
      isAcute &&
      info.reason === 'coverage' &&
      covPct != null &&
      remPct < covPct - 0.5
    ) {
      continue;
    }
    // Re-check live buckets inside `(startAt, endAt]` so late peer backfills automatically clear unattributed drops.
    const { startAt, startHour, endAt } = parseSnapshotWindowMs(snap);
    let windowHasActivity = false;
    let windowUsd = 0;
    for (const row of buckets || []) {
      if (!memberIdSet.has(row.member_id)) continue;
      if (row.bucket_hour_ms < startHour || row.bucket_hour_ms > endAt) continue;
      const b = usageAfterFloor(row, usageFloor);
      if (!b) continue;
      if (
        b.bucket_hour_ms === startHour &&
        b.updated_at != null &&
        Number.isFinite(Number(b.updated_at)) &&
        Number(b.updated_at) <= startAt
      ) {
        continue;
      }
      if (classify(b.model) !== poolKey) continue;
      const u = Math.max(0, Number(costOf(b)) || 0);
      const t = (b.input_tokens || 0) + (b.output_tokens || 0) + (b.cache_read_tokens || 0);
      const s = b.steps || 0;
      if (u > 0 || t > 0 || s > 0) {
        windowHasActivity = true;
        windowUsd += u;
      }
    }
    const snapReportedUsd = Math.max(0, Number(snap.reported_usd) || 0);
    if (isVerifiedUnattr) {
      if (windowHasActivity) continue;
      const lo = Math.max(info.remainingPct, remPct);
      const hi = Math.min(100, remPct + dropPct);
      if (hi > lo) intervals.push([lo, hi]);
      continue;
    }
    if (snapReportedUsd === 0 && !windowHasActivity) {
      const lo = Math.max(info.remainingPct, remPct);
      const hi = Math.min(100, remPct + dropPct);
      if (hi > lo) intervals.push([lo, hi]);
      continue;
    }
    // Partial-reporting (or tiny-backfill) acute drop (`reported_usd > 0` or small late activity):
    // require either an explicit Google AI Ultra floor or a verified same-cycle empirical baseline so
    // tiny synthetic/Pro pools without a baseline never false-positive; clear automatically on real backfill.
    if (!isUltra && !hasEmpiricalRate) continue;
    const minExplainUsd = resolveMinUnattributedAcuteUsd(planTier, poolKey, dropPct);
    const effectiveWindowUsd = Math.max(roundUsd(windowUsd), snapReportedUsd);
    if (effectiveWindowUsd >= minExplainUsd) continue;
    const baselineRate = resolvePoolBaselineUsdPerPct({ info, planTier, poolKey, refPct: dropPct });
    if (hasEmpiricalRate && !isUltra && effectiveWindowUsd >= dropPct * baselineRate * 0.25) continue;
    const explainRate = Math.max(minExplainUsd / dropPct, baselineRate * 0.6);
    const explainableDrop = explainRate > 0 ? Math.min(dropPct, effectiveWindowUsd / explainRate) : 0;
    const gapDrop = roundPct(Math.max(0, dropPct - explainableDrop));
    if (gapDrop >= 1) {
      const lo = Math.max(info.remainingPct, remPct);
      const hi = Math.min(100, remPct + gapDrop);
      if (hi > lo) intervals.push([lo, hi]);
    }
  }
  if (!intervals.length) return { pct: 0, intervals: [] };
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  let [curLo, curHi] = intervals[0];
  for (let i = 1; i < intervals.length; i++) {
    const [lo, hi] = intervals[i];
    if (lo <= curHi + 1e-6) {
      if (hi > curHi) curHi = hi;
    } else {
      merged.push([curLo, curHi]);
      curLo = lo;
      curHi = hi;
    }
  }
  merged.push([curLo, curHi]);
  const mergedSum = merged.reduce((sum, [lo, hi]) => sum + (hi - lo), 0);
  return { pct: roundPct(Math.min(consumed, Math.max(0, mergedSum))), intervals: merged };
}

// Isolate the unexplainable portion of a pool drop that occurred after the last full-coverage
// watermark while one or more active members are offline (`reason === 'coverage'`), subtracting any
// already-isolated `unattributedIntervals` overlapping `[remainingPct, coveredPct]` to avoid double-counting (#30).
function computePoolPendingCoveragePct({
  poolKey, info, denom, planTier, previousRate, effectiveCoveredPct: coveredPct, unattributedPct, unattributedIntervals = [],
}) {
  if (info.reason !== 'coverage' || coveredPct == null || coveredPct <= info.remainingPct) return 0;
  let overlapWithUncovered = 0;
  for (const [lo, hi] of unattributedIntervals || []) {
    const oLo = Math.max(info.remainingPct, lo);
    const oHi = Math.min(coveredPct, hi);
    if (oHi > oLo) overlapWithUncovered += oHi - oLo;
  }
  const uncoveredDropPct = roundPct(Math.max(0, coveredPct - info.remainingPct - overlapWithUncovered));
  if (!(uncoveredDropPct > 0)) return 0;
  const consumed = roundPct(100 - info.remainingPct);
  // A full reading before the first included hour can still contain last week's rolling costs.
  const firstHour = Math.floor(info.cycleStartMs / HOUR_MS) * HOUR_MS;
  const beforeStart = info.coveredPct != null && Number(info.coveredPct) >= 99.5 && info.coveredAt < firstHour;
  const coveredUsd = beforeStart ? 0 : Math.max(0, Number(info.coveredUsd) || 0);
  const deltaUsd = Math.max(0, roundUsd((Number(denom?.usd) || 0) - coveredUsd));
  const baselineRate = resolvePoolBaselineUsdPerPct({ info, planTier, poolKey, refPct: uncoveredDropPct, previousRate });
  const explainRate = baselineRate * 0.6;
  const explainablePct =
    deltaUsd <= 0 || explainRate <= 0
      ? 0
      : Math.min(uncoveredDropPct, deltaUsd / explainRate);
  const rawPending = roundPct(Math.max(0, uncoveredDropPct - explainablePct));
  const maxRemaining = Math.max(0, consumed - (Number(unattributedPct) || 0));
  return roundPct(Math.min(maxRemaining, rawPending));
}

/**
 * Derive per-member real weekly subscription quota usage directly from the master / reconciled
 * subscription quota remaining % and each pool's automatic reset window (`weeklyResetAt - 7d`..`now`).
 * - Total allocated share across active members is 100% (manual pins + auto-inherited remainder via `quotasMap`).
 * - Confirmed unattributed drop intervals (e.g. `no-matching-usage` or unresolved unattributed snapshots) are
 *   separated into `unattributedPct` rather than shifted onto honest reporting members (#29), and re-attributed
 *   automatically whenever a late device backfills usage in that window.
 * - When a weekly pool resets back to 100% (or passes `weeklyResetAt`), every member's current-cycle quota
 *   consumption resets automatically to 0% while all historical `usage_buckets` stay intact in the DB.
 */
export function computeSubscriptionQuotaAllocation({
  masterSubscriptionQuota, buckets = [], membersRaw = [], devices = [], changes = [], dropSnapshots = [], quotasMap = new Map(), quotasByPool = null, settings = {}, now = Date.now(),
} = {}) {
  const members = membersRaw.filter((m) => m && (m.active === undefined || m.active));
  const memberIdSet = new Set(members.map((m) => m.id));
  // Each weekly pool may carry its own member shares (`resolveFamilyPoolQuotas`); fall back to the shared `quotasMap`.
  const poolQuotas = { gemini: quotasByPool?.gemini || quotasMap, thirdParty: quotasByPool?.thirdParty || quotasMap };
  // Unlimited pools still report usage but never judge a member over / warn, so they never limit, alert or lock.
  const unlimitedPools = new Set(normalizeUnlimitedQuotaPools(settings.unlimitedQuotaPools));
  const poolKeyByWindow = { 'gemini-weekly': 'gemini', '3p-weekly': 'thirdParty' };
  const modelPools = new Map();
  const classifyModel = model => {
    if (!modelPools.has(model)) modelPools.set(model, classifyQuotaPoolForModel(normalizeModelName(model)));
    return modelPools.get(model);
  };
  const price = createBucketPricer(settings);
  const costOf = b => price(b).rawQuotaWeightUsd;
  const displayCostOf = b => price(b).usd;
  const planTier = masterSubscriptionQuota?.planTier || '';
  const isUltraTier = /\bultra\b/i.test(String(planTier));
  const windows = assessQuotaWindows({ quota: masterSubscriptionQuota, changes, devices, members, buckets, now, quotasByPool: poolQuotas,
    classify: classifyModel, costOf, displayCostOf });

  // Precompute per-weekly-pool unattributed consumption & sanity flags once across all members (#29).
  const poolUnattributedMeta = {};
  const forecasts = {};
  for (const [winKey, poolKey] of Object.entries(poolKeyByWindow)) {
    const w = windows[winKey];
    if (!w) continue;
    const { info, totals, usage } = w;
    const unlimited = unlimitedPools.has(poolKey);
    const consumed = roundPct(100 - info.remainingPct);
    const denom = totals || info;
    const basis = denom.usd > 0 ? 'usd' : denom.tokens > 0 ? 'tokens' : 'steps';
    const hasUsage = denom[basis] > 0;
    const reportingMemberCount = usage ? usage.size : 0;
    let positiveShareMembers = 0;
    for (const m of members) {
      if (poolQuotas[poolKey].get(m.id)?.quotaPct !== 0) positiveShareMembers++;
    }
    const canEstimate = !unlimited && info.reason === 'coverage' &&
      (masterSubscriptionQuota.windowSource?.[winKey] || masterSubscriptionQuota.source) !== 'manual';
    const previousRate = canEstimate
      ? previousWeeklyRate(changes.find((r) => r.pool === winKey), info, planTier, members)
      : null;
    // The first reading after a mid-cycle reset may already be below 100%.
    // If a peer is late, apply the same per-pool tier floor as a measured full
    // start. A sole reporter's own second device should not relax their limit.
    const resetAwaitingPeer = canEstimate && info.cycleFloorAt > 0 && info.observedAt > info.cycleFloorAt &&
      positiveShareMembers >= 2 && info.uncoveredMemberIds.some(id => reportingMemberCount !== 1 || !usage.has(id));
    // Both snapshot isolation and pending coverage must use the same boundary.
    // Only synthesize one for priced (or absent) activity, never steps alone.
    const effectiveCoveredPct = info.coveredPct ??
      ((previousRate || resetAwaitingPeer) && (denom.usd > 0 || !hasUsage) ? 100 : null);
    const unattrRes = unlimited
      ? { pct: 0, intervals: [] }
      : computePoolUnattributedPct({
          now,
          poolKey,
          info,
          buckets,
          dropSnapshots,
          memberIdSet,
          classify: classifyModel,
          costOf,
          planTier,
          effectiveCoveredPct,
        });
    const unattributedPct = unattrRes.pct;
    const pendingCoveragePct = unlimited
      ? 0
      : computePoolPendingCoveragePct({
          poolKey,
          info,
          denom,
          planTier,
          unattributedPct,
          previousRate,
          effectiveCoveredPct,
          unattributedIntervals: unattrRes.intervals,
        });
    const attributedConsumedPct = roundPct(Math.max(0, consumed - unattributedPct - pendingCoveragePct));
    const minCycleUsd = resolveMinUnattributedCycleUsd(planTier, poolKey, consumed);
    const hasActiveCycleGapSnap =
      !unlimited &&
      info.reason !== 'coverage' &&
      reportingMemberCount <= 1 &&
      consumed >= 20 &&
      (dropSnapshots || []).some(
        (s) =>
          s &&
          s.pool === poolKey &&
          s.mode === 'cycle' &&
          (Number(s.detected_at) || 0) >= info.cycleStartMs &&
          (!info.cycleFloorAt || (Number(s.detected_at) || 0) > info.cycleFloorAt) &&
          Number(s.remaining_pct) >= info.remainingPct - 0.5 &&
          (denom.usd || 0) < minCycleUsd,
      );
    // Protect the sole reporter (#29) using the same pool-specific floor as
    // the family audit. Gemini's higher floor falsely flags normal Claude usage.
    const hasSingleReporterUltraMismatch = Boolean(
      !unlimited &&
        isUltraTier &&
        info.reason !== 'coverage' &&
        hasUsage &&
        positiveShareMembers >= 2 &&
        reportingMemberCount === 1 &&
        consumed >= 20 &&
        (denom.usd || 0) < minCycleUsd,
    );
    const unattributedSuspected = Boolean(
      !unlimited &&
        consumed > 0 &&
        (info.reason === 'no-matching-usage' ||
          unattributedPct > 0 ||
          hasActiveCycleGapSnap ||
          hasSingleReporterUltraMismatch),
    );
    poolUnattributedMeta[poolKey] = {
      consumed,
      unattributedPct,
      pendingCoveragePct,
      attributedConsumedPct,
      unattributedSuspected,
    };
    forecasts[poolKey] = weeklyForecast({
      info, totals: denom, meta: poolUnattributedMeta[poolKey], quota: masterSubscriptionQuota, now,
    });
  }

  const quotaWindows = Object.values(windows).map((w) => {
    const pk = poolKeyByWindow[w.info.pool];
    const uMeta = pk ? poolUnattributedMeta[pk] : null;
    return {
      ...w.info,
      ...(unlimitedPools.has(pk) ? { unlimited: true } : {}),
      ...(uMeta && uMeta.unattributedPct > 0 ? { unattributedPct: uMeta.unattributedPct } : {}),
      ...(uMeta && uMeta.pendingCoveragePct > 0 ? { pendingCoveragePct: uMeta.pendingCoveragePct } : {}),
      ...(uMeta?.unattributedSuspected ? { unattributedSuspected: true } : {}),
    };
  });
  const weekly = ['gemini-weekly', '3p-weekly'].map((key) => windows[key]?.info).filter(Boolean);
  const active = members.length > 0 && weekly.length > 0;
  const limitedWeekly = weekly.filter((w) => !unlimitedPools.has(poolKeyByWindow[w.pool]));
  const weeklyWaitingForDevices = limitedWeekly.some((w) => w.reason === 'coverage');
  const primary = [...weekly].sort((a, b) => a.remainingPct - b.remainingPct || a.resetAt - b.resetAt)[0];
  const poolSummary = (poolKey, info) => {
    if (!info) return { available: false };
    const uMeta = poolUnattributedMeta[poolKey] || null;
    return {
      ...info,
      available: true,
      forecast: forecasts[poolKey],
      consumedPct: roundPct(100 - info.remainingPct),
      attributedConsumedPct: uMeta ? uMeta.attributedConsumedPct : roundPct(100 - info.remainingPct),
      unattributedPct: uMeta ? uMeta.unattributedPct : 0,
      pendingCoveragePct: uMeta ? uMeta.pendingCoveragePct : 0,
      unattributedSuspected: Boolean(uMeta?.unattributedSuspected),
      resetInMs: info.resetAt ? Math.max(0, info.resetAt - now) : null,
    };
  };
  const byMemberId = new Map();
  for (const m of members) {
    const evaluatePool = (poolKey, key) => {
      const alloc = poolQuotas[poolKey].get(m.id);
      const rawQuota = alloc?.quotaPct;
      const isAutoQuota = alloc ? Boolean(alloc.isAutoQuota) : true;
      const isZeroQuota = rawQuota === 0;
      const quota = isZeroQuota
        ? 0
        : Number.isFinite(rawQuota) && rawQuota > 0
          ? rawQuota
          : 100 / members.length;
      // Exact share drives the maths; the reported share is display-rounded like the top-level `quotaPct`.
      const quotaPct = roundQuotaDisplayPct(quota);
      const unlimited = unlimitedPools.has(poolKey);
      const w = windows[key];
      if (!w) return { available: false, poolKey, quotaPct, isAutoQuota, unlimited };
      const { info, totals, usage } = w;
      const uMeta = poolUnattributedMeta[poolKey] || {
        consumed: roundPct(100 - info.remainingPct),
        unattributedPct: 0,
        pendingCoveragePct: 0,
        attributedConsumedPct: roundPct(100 - info.remainingPct),
        unattributedSuspected: false,
      };
      const consumed = uMeta.consumed;
      const attributedConsumed = unlimited ? consumed : uMeta.attributedConsumedPct;
      const denom = totals || info;
      const basis = denom.usd > 0 ? 'usd' : denom.tokens > 0 ? 'tokens' : 'steps';
      const hasUsage = denom[basis] > 0;
      const unattributedEmpty = consumed > 0 && !hasUsage;
      // Age is based on the latest measurement, not the last drop used for coverage.
      const quotaStale = Boolean(masterSubscriptionQuota.windowStale?.[key] ?? masterSubscriptionQuota.stale);
      const quotaVerified = masterSubscriptionQuota.windowVerified?.[key] !== false;
      const needsReading = consumed > 0 && (quotaStale || !quotaVerified);
      const provisional = needsReading || Boolean(consumed > 0 && (info.status === 'pending' || uMeta.unattributedSuspected));
      const pendingReason = unlimited
        ? null
        : needsReading
          ? (quotaStale ? 'stale-quota' : 'unverified-quota')
        : uMeta.unattributedSuspected
          ? (info.reason === 'no-matching-usage' ? info.reason : uMeta.unattributedPct > 0 ? 'unattributed' : 'low-report-rate')
          : info.reason || null;
      const memberUsage = usage.get(m.id) || { usd: 0, displayUsd: 0, tokens: 0, steps: 0 };
      const weight = hasUsage ? (memberUsage[basis] || 0) / denom[basis] : 0;
      const rawMemberPoolPct = unattributedEmpty ? null : attributedConsumed * weight;
      const memberPoolPct = unattributedEmpty ? null : roundPct(rawMemberPoolPct);
      const rawQuotaUsedPct = unattributedEmpty
        ? null
        : isZeroQuota
          ? (rawMemberPoolPct > 0 || memberUsage.steps > 0 || memberUsage.usd > 0 ? Math.max(100.1, 100 + (rawMemberPoolPct || 0)) : 0)
          : (rawMemberPoolPct / quota) * 100;
      const quotaUsedPct = unattributedEmpty ? null : roundPct(rawQuotaUsedPct);
      const warnThreshold = Number(settings.warnPct) || 80;
      const status = unlimited
        ? 'ok'
        : needsReading || unattributedEmpty
        ? 'pending'
        : isZeroQuota
          ? (rawMemberPoolPct > 0 || memberUsage.steps > 0 || memberUsage.usd > 0 ? 'over' : 'ok')
          : rawQuotaUsedPct > 100 + 1e-9
            ? 'over'
            : rawQuotaUsedPct >= warnThreshold - 1e-9
              ? 'warn'
              : 'ok';
      const pendingMembers = !unlimited && provisional && Array.isArray(info.uncoveredMembers) ? info.uncoveredMembers : [];
      return { available: true, poolKey, quotaPct, isAutoQuota, unlimited, poolRemainingPct: info.remainingPct, poolConsumedPct: consumed,
        attributedConsumedPct: attributedConsumed, unattributedPct: uMeta.unattributedPct, pendingCoveragePct: uMeta.pendingCoveragePct,
        unattributedSuspected: uMeta.unattributedSuspected,
        quotaStale, quotaVerified, pendingReason, cycleStartMs: info.cycleStartMs, cycleFloorAt: info.cycleFloorAt || null, resetAt: info.resetAt, resetInMs: info.resetAt ? Math.max(0, info.resetAt - now) : null,
        memberPoolPct, quotaUsedPct: unlimited ? null : quotaUsedPct, status, provisional: unlimited ? false : provisional, basis,
        budget: unlimited || provisional ? null :
          memberWeeklyBudget(forecasts[poolKey], quota, rawMemberPoolPct, (info.resetAt - now) / DAY_MS),
        memberUsd: roundUsd(memberUsage.usd), memberDisplayUsd: roundUsd(memberUsage.displayUsd ?? memberUsage.usd), memberTokens: memberUsage.tokens, memberSteps: memberUsage.steps,
        pendingMembers };
    };
    const gemini = evaluatePool('gemini', 'gemini-weekly');
    const thirdParty = evaluatePool('thirdParty', '3p-weekly');
    // Ties (e.g. no usage yet) favour the pool with the larger share, so a single disabled (0%) pool never
    // makes the member look like a web-only 0% member at the top level. Strictly prioritize 'over' before
    // 'warn' so a pool at 100.04% (display-rounded to 100, status='over') is never masked by a larger 100.0% 'warn' pool.
    const ranked = [gemini, thirdParty].filter((p) => p.available && !p.unlimited)
      .sort((a, b) => (b.quotaUsedPct ?? -1) - (a.quotaUsedPct ?? -1) || b.quotaPct - a.quotaPct);
    const limiting =
      ranked.find((p) => p.status === 'over') ||
      ranked.find((p) => p.status === 'warn') ||
      ranked.find((p) => p.status === 'pending') ||
      ranked[0];
    // Every available pool unlimited: nothing to judge, the member is simply ok.
    const allUnlimited = !limiting && [gemini, thirdParty].some((p) => p.available);
    const isPending = !allUnlimited && (!limiting || limiting.status === 'pending');
    // Scope member-level provisionality to the limiting pool itself (or overall waiting when neither pool
    // has reached over/warn yet), so coverage lag on one pool never masks a confirmed over/warn on the other.
    const isProvisional = Boolean(
      isPending ||
        limiting?.provisional ||
        (!allUnlimited && limiting?.status === 'ok' && weeklyWaitingForDevices),
    );
    const pendingMemberSet = new Set();
    if (limiting?.provisional && Array.isArray(limiting.pendingMembers)) {
      for (const name of limiting.pendingMembers) pendingMemberSet.add(name);
    } else if (isProvisional) {
      for (const p of [gemini, thirdParty]) {
        if (p.available && p.provisional && Array.isArray(p.pendingMembers)) {
          for (const name of p.pendingMembers) pendingMemberSet.add(name);
        }
      }
      if (pendingMemberSet.size === 0 && weeklyWaitingForDevices) {
        for (const w of limitedWeekly) {
          if (w.reason === 'coverage' && Array.isArray(w.uncoveredMembers)) {
            for (const name of w.uncoveredMembers) pendingMemberSet.add(name);
          }
        }
      }
    }
    const pendingMembers = Array.from(pendingMemberSet);
    // Top-level share mirrors the limiting pool so older clients reading `quotaPct` stay consistent with `quotaUsedPct`.
    const sharePool = limiting || gemini;
    byMemberId.set(m.id, { gemini, thirdParty, limitingPool: limiting?.poolKey ?? null,
      quotaPct: sharePool.quotaPct, isAutoQuota: sharePool.isAutoQuota,
      poolUsedPct: isPending || allUnlimited ? null : limiting.memberPoolPct,
      quotaUsedPct: isPending ? null : allUnlimited ? 0 : limiting.quotaUsedPct,
      quotaStatus: isPending ? 'pending' : allUnlimited ? 'ok' : limiting.status, provisional: isProvisional, pendingMembers,
      resetAt: limiting?.resetAt ?? null, resetInMs: limiting?.resetInMs ?? null });
  }
  return { active, quotaWindows, pools: { gemini: poolSummary('gemini', windows['gemini-weekly']?.info), thirdParty: poolSummary('thirdParty', windows['3p-weekly']?.info) },
    primaryResetAt: primary?.resetAt ?? null, primaryResetInMs: primary?.resetAt ? Math.max(0, primary.resetAt - now) : null,
    maxPoolConsumedPct: primary ? roundPct(100 - primary.remainingPct) : null, byMemberId };
}

/**
 * Evaluate percentage-first quota status in either:
 * - `'pool'` mode (`poolTotalCredits > 0`): member owns `poolTotalCredits * (quotaPct / 100)` Credits;
 *   `quotaUsedPct` measures how much of their personal slice is consumed (`warn` >= warnPct, `over` >= 100%).
 * - `'relative'` mode (`poolTotalCredits === 0`): compares actual group usage share `sharePct` against
 *   allocated `quotaPct` (`quotaUsedPct = sharePct / quotaPct * 100`).
 *   Avoids false alarms for 1-member groups or negligible group spend (`< $1.00`), and treats `<= 105%` of
 *   allocated share as balanced (`ok`), `105%–125%` as `warn`, and `> 125%` as `over`.
 */
export function evaluateQuotaProgress({
  usedUsd = 0,
  totalUsd = 0,
  quotaPct = 100,
  memberCount = 1,
  poolTotalCredits = 0,
  creditsPerUsd = 100,
  warnPct = 80,
} = {}) {
  const parsedQuota = quotaPct === null || quotaPct === undefined || quotaPct === '' ? 100 : Number(quotaPct);
  const isZeroQuota = Number.isFinite(parsedQuota) && parsedQuota === 0;
  const safeQuota = isZeroQuota ? 0 : (Number.isFinite(parsedQuota) && parsedQuota > 0 ? parsedQuota : 100);
  const rawSharePct = totalUsd > 0 ? (usedUsd / totalUsd) * 100 : 0;
  const sharePct = roundPct(rawSharePct);
  const poolCredits = Math.max(0, Number(poolTotalCredits) || 0);
  const rate = Math.max(1, Number(creditsPerUsd) || 100);

  if (poolCredits > 0) {
    const usedCredits = Math.max(0, usedUsd * rate);
    const memberQuotaCredits = isZeroQuota ? 0 : poolCredits * (safeQuota / 100);
    const rawPoolUsedPct = (usedCredits / poolCredits) * 100;
    const poolUsedPct = roundPct(rawPoolUsedPct);
    const rawQuotaUsedPct = isZeroQuota
      ? (usedCredits > 0 ? Math.max(100.1, 100 + rawPoolUsedPct) : 0)
      : (memberQuotaCredits > 0 ? (usedCredits / memberQuotaCredits) * 100 : 0);
    const quotaUsedPct = roundPct(rawQuotaUsedPct);
    const warnThreshold = Number(warnPct) || 80;
    const status = isZeroQuota
      ? (usedCredits > 0 ? 'over' : 'ok')
      : rawQuotaUsedPct > 100 + 1e-9 ? 'over' : rawQuotaUsedPct >= warnThreshold - 1e-9 ? 'warn' : 'ok';
    return {
      quotaMode: 'pool',
      sharePct,
      poolUsedPct,
      quotaUsedPct,
      quotaStatus: status,
      usedCreditsEst: Math.round(usedCredits),
      quotaCredits: Math.round(memberQuotaCredits),
    };
  }

  if (isZeroQuota) {
    const hasUsed = Number(usedUsd) > 0;
    return {
      quotaMode: 'relative',
      sharePct,
      poolUsedPct: sharePct,
      quotaUsedPct: hasUsed ? roundPct(Math.max(100.1, 100 + rawSharePct)) : 0,
      quotaStatus: hasUsed ? 'over' : 'ok',
      usedCreditsEst: Math.round(Math.max(0, usedUsd * rate)),
      quotaCredits: null,
    };
  }

  const rawQuotaUsedPct = totalUsd > 0 ? (rawSharePct / safeQuota) * 100 : 0;
  const quotaUsedPct = roundPct(rawQuotaUsedPct);
  let status = 'ok';
  if (memberCount > 1 && totalUsd >= 1.0) {
    if (rawQuotaUsedPct > 125 + 1e-9) status = 'over';
    else if (rawQuotaUsedPct > 105 + 1e-9) status = 'warn';
  }
  return {
    quotaMode: 'relative',
    sharePct,
    poolUsedPct: sharePct,
    quotaUsedPct,
    quotaStatus: status,
    usedCreditsEst: Math.round(Math.max(0, usedUsd * rate)),
    quotaCredits: null,
  };
}

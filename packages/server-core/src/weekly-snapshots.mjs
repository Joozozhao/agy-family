// Pre-reset weekly pool usage snapshots, late-backfill reconciliation, and
// inverse fair-use quota rebalancing (mean-reversion carryover with floor).
// IMPORTANT: Keep free of `node:*` imports so Cloudflare Workers bundles cleanly.

import { normalizeModelName } from '../../core/src/protobuf.mjs';
import { runBatchedWrites } from './http-utils.mjs';
import {
  computeBucketCostParts,
  DAY_MS,
  HOUR_MS,
  roundPct,
  roundQuotaDisplayPct,
  roundUsd,
} from './stats/pricing-format.mjs';
import { classifyQuotaPoolForModel, memberPinnedQuotaPct } from './stats/quota-reconcile.mjs';

const RESET_TOLERANCE_MS = 10 * 60_000;
const POOL_CONFIGS = Object.freeze([
  ['gemini', 'gemini-weekly'],
  ['thirdParty', '3p-weekly'],
]);

function isNoSuchTableError(err) {
  return /no such table/i.test(String(err?.message || err || ''));
}

/**
 * Self-contained pure inverse quota allocator (also serialized via `.toString()` into the browser UI).
 *
 * Rule: mean-reversion carryover around equal share with a per-member floor (default 5%).
 * - Members with `excludedZero: true` (e.g. explicitly pinned `0%` web-only members) stay `0%`
 *   unless all entries are excluded.
 * - For N participating members with historical pool usage percentages `u_i >= 0`:
 *     raw_i = (100 / N) + (avg(u) - u_i)
 *   Projected onto `[floorPct, 100]` with sum `100` via iterative Euclidean water-filling so
 *   non-floored members preserve exact two-week parity (`u_i + next_i = const`).
 * - Rounded to exact `0.1%` units (`1000` tenths = `100.0%`) via Largest-Remainder rounding.
 */
export function computeInverseQuotaAllocation(entries = [], minFloorPct = 5) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && e.id) : [];
  const out = {};
  if (!list.length) return out;

  let participating = list.filter((e) => !e.excludedZero);
  if (!participating.length) participating = list;
  const partIds = new Set(participating.map((e) => e.id));
  for (const e of list) {
    if (!partIds.has(e.id)) out[e.id] = 0;
  }

  const n = participating.length;
  if (n === 1) {
    out[participating[0].id] = 100;
    return out;
  }

  const rawFloor = Number.isFinite(Number(minFloorPct)) ? Math.max(0, Number(minFloorPct)) : 5;
  const floorPct = Math.min(rawFloor, Math.floor(1000 / n) / 10);
  const cleanUsed = participating.map((e) => {
    const v = Number(e.usedPct);
    return Number.isFinite(v) && v > 0 ? v : 0;
  });
  const avgUsed = cleanUsed.reduce((s, v) => s + v, 0) / n;
  const eqBase = 100 / n;

  let free = participating.map((e, idx) => ({
    id: e.id,
    idx,
    used: cleanUsed[idx],
    r: eqBase + (avgUsed - cleanUsed[idx]),
  }));
  const fixed = new Map();
  let budget = 100;

  while (free.length > 0) {
    const sumR = free.reduce((s, x) => s + x.r, 0);
    const shift = (budget - sumR) / free.length;
    const below = free.filter((x) => x.r + shift < floorPct - 1e-9);
    if (below.length === 0) {
      for (const x of free) {
        fixed.set(x.id, Math.max(floorPct, x.r + shift));
      }
      break;
    }
    const belowSet = new Set();
    for (const x of below) {
      fixed.set(x.id, floorPct);
      budget -= floorPct;
      belowSet.add(x.id);
    }
    free = free.filter((x) => !belowSet.has(x.id));
  }

  const minUnits = Math.round(floorPct * 10);
  const parts = participating.map((e, idx) => {
    const exact = (fixed.get(e.id) ?? floorPct) * 10;
    const fl = Math.max(minUnits, Math.floor(exact + 1e-9));
    return { id: e.id, idx, used: cleanUsed[idx], fl, frac: exact - fl };
  });

  let rem = 1000 - parts.reduce((s, p) => s + p.fl, 0);
  if (rem > 0) {
    const order = parts.slice().sort((a, b) => b.frac - a.frac || a.used - b.used || a.idx - b.idx);
    for (let i = 0; i < order.length && rem > 0; i++) {
      order[i].fl += 1;
      rem -= 1;
    }
  } else if (rem < 0) {
    while (rem < 0) {
      const eligible = parts
        .filter((p) => p.fl > minUnits)
        .sort((a, b) => a.frac - b.frac || b.used - a.used || b.idx - a.idx);
      if (!eligible.length) break;
      eligible[0].fl -= 1;
      rem += 1;
    }
  }

  for (const p of parts) {
    out[p.id] = Math.round(p.fl) / 10;
  }
  return out;
}

function parseMemberSharesJson(raw) {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseBaselineUsdPerPct(poolChangeRow) {
  if (!poolChangeRow?.baseline_json) return null;
  try {
    const parsed = JSON.parse(poolChangeRow.baseline_json);
    const rate = Number(parsed?.usdPerPct);
    return Number.isFinite(rate) && rate > 0 ? rate : null;
  } catch {
    return null;
  }
}

function computeLocalWeekStartMs(now, timezoneOffsetMin = 480) {
  const offsetMs = (Number(timezoneOffsetMin) || 0) * 60_000;
  const localNow = new Date(now + offsetMs);
  const y = localNow.getUTCFullYear();
  const m = localNow.getUTCMonth();
  const d = localNow.getUTCDate();
  const dow = (localNow.getUTCDay() + 6) % 7;
  return Date.UTC(y, m, d - dow, 0, 0, 0) - offsetMs;
}

/**
 * Determine the 7-day alignment anchor (upper bound) for pre-snapshot weekly bucket rollups.
 * Prefers the earliest active subscription weekly cycle start so historical 7d slices align
 * seamlessly with Google's weekly reset boundary; falls back to local Monday 00:00.
 */
export function computeWeeklyHistoryAnchorMs({
  snapshotRows = [],
  board = null,
  settings = {},
  now = Date.now(),
} = {}) {
  const snapStarts = (snapshotRows || [])
    .map((r) => Number(r?.cycle_start_ms))
    .filter((v) => Number.isFinite(v) && v > 0);
  if (snapStarts.length > 0) {
    return Math.min(...snapStarts);
  }
  const poolStarts = ['gemini', 'thirdParty']
    .map((pk) => Number(board?.summary?.subscriptionPools?.[pk]?.cycleStartMs))
    .filter((v) => Number.isFinite(v) && v > 0);
  if (poolStarts.length > 0) {
    return Math.min(...poolStarts);
  }
  return computeLocalWeekStartMs(now, settings.timezoneOffsetMin);
}

/**
 * Seal completed weekly pool snapshots and upsert the active pre-reset cycle snapshot
 * for each weekly subscription pool (`gemini`, `thirdParty`).
 * Skips no-op writes to stay lightweight on Cloudflare D1.
 */
export async function recordWeeklyPoolSnapshots(
  db,
  board,
  { now = Date.now(), preloadedRows = null } = {},
) {
  let existingRows = Array.isArray(preloadedRows) ? preloadedRows.map((r) => ({ ...r })) : null;
  if (!existingRows) {
    try {
      existingRows =
        (await db.all(
          'SELECT * FROM weekly_pool_snapshots WHERE sealed_at IS NULL OR cycle_reset_at >= ? ORDER BY cycle_reset_at DESC LIMIT 20',
          [now - 14 * DAY_MS],
        )) || [];
    } catch (err) {
      if (isNoSuchTableError(err)) {
        return { updated: 0, sealed: 0, rows: [] };
      }
      throw err;
    }
  }

  const stmts = [];
  const justSealedKeys = new Set();
  let sealed = 0;
  let updated = 0;

  // Pass 1: seal any unsealed snapshot whose weekly cycle has ended or rolled over.
  for (const row of existingRows) {
    if (!row || row.sealed_at != null) continue;
    const poolKey = row.pool;
    const winId = poolKey === 'gemini' ? 'gemini-weekly' : '3p-weekly';
    const livePool = board?.summary?.subscriptionPools?.[poolKey] || null;
    const liveVerified = board?.masterSubscriptionQuota?.windowVerified?.[winId] !== false;
    const cycleResetAt = Number(row.cycle_reset_at) || 0;
    const liveResetAt = Number(livePool?.resetAt);
    const liveResetIsToleratedFuture = Boolean(
      livePool?.available &&
        liveVerified &&
        Number.isSafeInteger(liveResetAt) &&
        liveResetAt > now &&
        liveResetAt >= cycleResetAt &&
        liveResetAt - cycleResetAt <= RESET_TOLERANCE_MS,
    );
    const expiredByClock = cycleResetAt > 0 && cycleResetAt <= now && !liveResetIsToleratedFuture;
    const supersededByNewWindow = Boolean(
      livePool?.available &&
        liveVerified &&
        Number.isSafeInteger(livePool.resetAt) &&
        livePool.resetAt > cycleResetAt + RESET_TOLERANCE_MS,
    );
    const supersededByEarlyFullReset = Boolean(
      livePool?.available &&
        liveVerified &&
        !livePool.resetAt &&
        Number(livePool.remainingPct) >= 99.5 &&
        Number(livePool.observedAt) > Number(row.observed_at || 0) &&
        Number(row.consumed_pct || 0) > 0.5,
    );
    if (expiredByClock || supersededByNewWindow || supersededByEarlyFullReset) {
      const sealAt = expiredByClock ? cycleResetAt : Number(livePool?.observedAt) || now;
      stmts.push({
        sql: 'UPDATE weekly_pool_snapshots SET sealed_at = ?, updated_at = ? WHERE pool = ? AND cycle_reset_at = ? AND sealed_at IS NULL',
        params: [sealAt, now, poolKey, cycleResetAt],
      });
      row.sealed_at = sealAt;
      row.updated_at = now;
      justSealedKeys.add(`${poolKey}:${cycleResetAt}`);
      sealed += 1;
    }
  }

  // Pass 2: upsert active pre-reset weekly pool snapshots.
  if (board?.summary?.quotaMode === 'subscription' && board?.summary?.subscriptionPools) {
    const boardMembers = Array.isArray(board.members)
      ? [...board.members].sort((a, b) => String(a.id).localeCompare(String(b.id)))
      : [];
    const planTier = String(board?.masterSubscriptionQuota?.planTier || '');

    for (const [poolKey, winId] of POOL_CONFIGS) {
      const poolInfo = board.summary.subscriptionPools[poolKey];
      if (!poolInfo?.available) continue;
      if (board?.masterSubscriptionQuota?.windowVerified?.[winId] === false) continue;
      const rawResetAt = Number(poolInfo.resetAt);
      if (!Number.isSafeInteger(rawResetAt) || rawResetAt <= now) continue;

      const sealedMatch = existingRows.find(
        (r) =>
          r &&
          r.pool === poolKey &&
          r.sealed_at != null &&
          Math.abs(Number(r.cycle_reset_at) - rawResetAt) <= RESET_TOLERANCE_MS,
      );
      if (sealedMatch) continue;

      const match = existingRows.find(
        (r) =>
          r &&
          r.pool === poolKey &&
          r.sealed_at == null &&
          !justSealedKeys.has(`${r.pool}:${r.cycle_reset_at}`) &&
          Math.abs(Number(r.cycle_reset_at) - rawResetAt) <= RESET_TOLERANCE_MS,
      );
      const canonicalResetAt = match ? Number(match.cycle_reset_at) : Math.round(rawResetAt);
      const cycleStartMs = Number.isSafeInteger(poolInfo.cycleStartMs)
        ? poolInfo.cycleStartMs
        : Math.floor((canonicalResetAt - 168 * HOUR_MS) / HOUR_MS) * HOUR_MS;

      let totalUsd = 0;
      let totalTokens = 0;
      let totalSteps = 0;
      const perMemberRaw = boardMembers.map((m) => {
        const sp = m.subscriptionUsage?.[poolKey] || null;
        const usd = roundUsd(sp?.memberUsd || 0);
        const tokens = Math.max(0, Math.floor(Number(sp?.memberTokens) || 0));
        const steps = Math.max(0, Math.floor(Number(sp?.memberSteps) || 0));
        totalUsd += usd;
        totalTokens += tokens;
        totalSteps += steps;
        return { m, sp, usd, tokens, steps };
      });
      totalUsd = roundUsd(totalUsd);

      const basis = totalUsd > 0 ? 'usd' : totalTokens > 0 ? 'tokens' : 'steps';
      const denom = basis === 'usd' ? totalUsd : basis === 'tokens' ? totalTokens : totalSteps;
      const remainingPct = roundPct(poolInfo.remainingPct);
      const consumedPct = roundPct(
        poolInfo.consumedPct != null ? poolInfo.consumedPct : Math.max(0, 100 - remainingPct),
      );
      const attributedConsumedPct = roundPct(
        Math.max(0, Number(poolInfo.attributedConsumedPct ?? consumedPct) || 0),
      );
      const unattributedPct = roundPct(Math.max(0, Number(poolInfo.unattributedPct) || 0));
      const obsAt = Number(poolInfo.observedAt) || now;

      const memberShares = perMemberRaw.map(({ m, sp, usd, tokens, steps }) => {
        const val = basis === 'usd' ? usd : basis === 'tokens' ? tokens : steps;
        const usageSharePct = denom > 0 ? roundPct((val / denom) * 100) : 0;
        const poolUsedPct =
          sp?.memberPoolPct != null
            ? roundPct(sp.memberPoolPct)
            : denom > 0
              ? roundPct(attributedConsumedPct * (val / denom))
              : 0;
        return {
          id: m.id,
          name: m.name,
          quotaPct: roundQuotaDisplayPct(sp?.quotaPct ?? m.quotaPct ?? 0),
          isAutoQuota: Boolean(sp?.isAutoQuota ?? m.isAutoQuota),
          poolUsedPct,
          usageSharePct,
          usd,
          tokens,
          steps,
        };
      });
      const memberSharesJson = JSON.stringify(memberShares);

      if (
        match &&
        Number(match.remaining_pct) === remainingPct &&
        Number(match.consumed_pct) === consumedPct &&
        Number(match.attributed_consumed_pct) === attributedConsumedPct &&
        Number(match.unattributed_pct || 0) === unattributedPct &&
        Number(match.total_usd || 0) === totalUsd &&
        Number(match.total_tokens || 0) === totalTokens &&
        Number(match.total_steps || 0) === totalSteps &&
        String(match.plan_tier || '') === planTier &&
        String(match.member_shares_json || '') === memberSharesJson
      ) {
        continue;
      }

      // Skip overwriting a newer observation with a stale replay.
      if (match && obsAt < Number(match.observed_at || 0)) {
        continue;
      }

      stmts.push({
        sql: `INSERT INTO weekly_pool_snapshots (
                pool, cycle_reset_at, cycle_start_ms, plan_tier, remaining_pct, consumed_pct,
                attributed_consumed_pct, unattributed_pct, total_usd, total_tokens, total_steps,
                member_shares_json, observed_at, sealed_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
              ON CONFLICT (pool, cycle_reset_at) DO UPDATE SET
                cycle_start_ms = excluded.cycle_start_ms,
                plan_tier = excluded.plan_tier,
                remaining_pct = excluded.remaining_pct,
                consumed_pct = excluded.consumed_pct,
                attributed_consumed_pct = excluded.attributed_consumed_pct,
                unattributed_pct = excluded.unattributed_pct,
                total_usd = excluded.total_usd,
                total_tokens = excluded.total_tokens,
                total_steps = excluded.total_steps,
                member_shares_json = excluded.member_shares_json,
                observed_at = excluded.observed_at,
                updated_at = excluded.updated_at
              WHERE weekly_pool_snapshots.sealed_at IS NULL
                AND excluded.observed_at >= weekly_pool_snapshots.observed_at`,
        params: [
          poolKey,
          canonicalResetAt,
          cycleStartMs,
          planTier,
          remainingPct,
          consumedPct,
          attributedConsumedPct,
          unattributedPct,
          totalUsd,
          totalTokens,
          totalSteps,
          memberSharesJson,
          obsAt,
          now,
        ],
      });

      const nextRow = {
        pool: poolKey,
        cycle_reset_at: canonicalResetAt,
        cycle_start_ms: cycleStartMs,
        plan_tier: planTier,
        remaining_pct: remainingPct,
        consumed_pct: consumedPct,
        attributed_consumed_pct: attributedConsumedPct,
        unattributed_pct: unattributedPct,
        total_usd: totalUsd,
        total_tokens: totalTokens,
        total_steps: totalSteps,
        member_shares_json: memberSharesJson,
        observed_at: obsAt,
        sealed_at: null,
        updated_at: now,
      };
      if (match) {
        Object.assign(match, nextRow);
      } else {
        existingRows.push(nextRow);
      }
      updated += 1;
    }
  }

  if (stmts.length > 0) {
    try {
      await runBatchedWrites(db, stmts);
    } catch (err) {
      if (isNoSuchTableError(err)) {
        return { updated: 0, sealed: 0, rows: [] };
      }
      throw err;
    }
  }

  existingRows.sort((a, b) => Number(b.cycle_reset_at || 0) - Number(a.cycle_reset_at || 0));
  return { updated, sealed, rows: existingRows };
}

function aggregatePoolBucketsInWindow({
  buckets = [],
  activeIdSet,
  poolKey = null,
  startMs,
  endMs,
  strictResetCapMs = null,
  settings = {},
}) {
  const byMember = new Map();
  let totalUsd = 0;
  let totalTokens = 0;
  let totalSteps = 0;
  const resetHourFloor =
    strictResetCapMs != null && Number.isFinite(strictResetCapMs)
      ? Math.floor(strictResetCapMs / HOUR_MS) * HOUR_MS
      : null;

  for (const b of buckets || []) {
    if (!b || !activeIdSet.has(b.member_id)) continue;
    const h = Number(b.bucket_hour_ms);
    if (!Number.isFinite(h) || h < startMs) continue;
    if (resetHourFloor != null) {
      if (h > resetHourFloor) continue;
      if (h === resetHourFloor) {
        if (strictResetCapMs === resetHourFloor) continue;
        const upd = Number(b.updated_at);
        if (!Number.isFinite(upd) || upd > strictResetCapMs) continue;
      }
    } else if (h >= endMs) {
      continue;
    }
    if (poolKey !== null && classifyQuotaPoolForModel(normalizeModelName(b.model)) !== poolKey) {
      continue;
    }
    const tokens =
      (Number(b.input_tokens) || 0) +
      (Number(b.output_tokens) || 0) +
      (Number(b.cache_read_tokens) || 0);
    const steps = Number(b.steps) || 0;
    const rawUsd = Number(computeBucketCostParts(b, settings).rawQuotaWeightUsd) || 0;
    const usd = Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : 0;
    if (!usd && !tokens && !steps) continue;
    const cur = byMember.get(b.member_id) || { usd: 0, tokens: 0, steps: 0 };
    cur.usd += usd;
    cur.tokens += tokens;
    cur.steps += steps;
    byMember.set(b.member_id, cur);
    totalUsd += usd;
    totalTokens += tokens;
    totalSteps += steps;
  }

  return {
    byMember,
    totalUsd: roundUsd(totalUsd),
    totalTokens,
    totalSteps,
  };
}

function buildEmptyPoolHistory() {
  return {
    available: false,
    kind: null,
    cycleStartMs: null,
    cycleResetAt: null,
    sealedAt: null,
    remainingPct: null,
    consumedPct: 0,
    attributedConsumedPct: 0,
    totalUsd: 0,
    totalTokens: 0,
    totalSteps: 0,
    byMember: {},
    suggestedQuotas: {},
  };
}

/**
 * Build normalized `quotaHistory` payload for `GET /api/admin/overview` containing:
 * - `periods.previous`: most recent sealed pre-reset weekly snapshots per pool (reconciled with
 *   any late offline pre-reset bucket backfills), with Day-1 7-day bucket fallback if no sealed
 *   snapshot has rolled over yet.
 * - `periods.current`: live in-progress cycle per pool.
 * - `defaultPeriod`: `'previous'` | `'current'` | `null`.
 * - `recentCycles`: compact summary of recent sealed weekly pool snapshots.
 */
export function buildAdminQuotaHistory({
  snapshotRows = [],
  allMembers = null,
  activeMembers = [],
  board = null,
  buckets = [],
  historicalWeekRows = [],
  historicalAnchorMs = null,
  poolChanges = [],
  settings = {},
  now = Date.now(),
} = {}) {
  const members = (activeMembers || []).filter((m) => m && (m.active === undefined || Boolean(m.active)));
  const activeIdSet = new Set(members.map((m) => m.id));
  const memberMetaById = new Map();
  for (const m of allMembers || members) {
    if (!m || !m.id) continue;
    memberMetaById.set(m.id, {
      id: m.id,
      name: m.name || m.id,
      color: m.color || '#64748b',
      active: m.active === undefined ? true : Boolean(m.active),
      role: m.role === 'manager' ? 'manager' : 'member',
    });
  }
  const isExcludedZero = (m, scopeKey) =>
    memberPinnedQuotaPct(m, scopeKey === 'total' ? null : scopeKey) === 0;

  const suggestForScope = (scopeKey, byMemberMap) =>
    computeInverseQuotaAllocation(
      members.map((m) => ({
        id: m.id,
        excludedZero: isExcludedZero(m, scopeKey),
        usedPct: Number(byMemberMap?.[m.id]?.poolUsedPct ?? 0),
      })),
      5,
    );

  const buildOrderedMemberList = (byMemberMap, extraStored = []) => {
    const out = [];
    const seen = new Set();
    for (const m of members) {
      seen.add(m.id);
      const entry = byMemberMap?.[m.id] || {};
      const meta = memberMetaById.get(m.id) || {};
      out.push({
        id: m.id,
        name: meta.name || m.name || m.id,
        color: meta.color || m.color || '#64748b',
        active: true,
        poolUsedPct: roundPct(Number(entry.poolUsedPct) || 0),
        usageSharePct: roundPct(Number(entry.usageSharePct) || 0),
        prevQuotaPct: entry.prevQuotaPct ?? null,
        usd: roundUsd(Number(entry.usd) || 0),
        tokens: Math.max(0, Math.floor(Number(entry.tokens) || 0)),
        steps: Math.max(0, Math.floor(Number(entry.steps) || 0)),
      });
    }
    for (const ex of extraStored || []) {
      if (!ex || !ex.id || seen.has(ex.id)) continue;
      const usd = roundUsd(Number(ex.usd) || 0);
      const tokens = Math.max(0, Math.floor(Number(ex.tokens) || 0));
      const steps = Math.max(0, Math.floor(Number(ex.steps) || 0));
      const poolUsedPct = roundPct(Number(ex.poolUsedPct) || 0);
      if (!(usd > 0 || tokens > 0 || steps > 0 || poolUsedPct > 0)) continue;
      seen.add(ex.id);
      const meta = memberMetaById.get(ex.id) || null;
      out.push({
        id: ex.id,
        name: meta?.name || ex.name || ex.id,
        color: meta?.color || '#94a3b8',
        active: Boolean(meta?.active),
        poolUsedPct,
        usageSharePct: roundPct(Number(ex.usageSharePct) || 0),
        prevQuotaPct: ex.quotaPct ?? ex.prevQuotaPct ?? null,
        usd,
        tokens,
        steps,
      });
    }
    out.sort(
      (a, b) =>
        b.poolUsedPct - a.poolUsedPct ||
        b.usd - a.usd ||
        b.tokens - a.tokens ||
        String(a.name).localeCompare(String(b.name)),
    );
    return out;
  };

  const sealedRows = (snapshotRows || [])
    .filter((r) => r && (r.sealed_at != null || Number(r.cycle_reset_at) <= now))
    .sort((a, b) => Number(b.cycle_reset_at || 0) - Number(a.cycle_reset_at || 0));

  const buildPoolFromSealedRow = (snap, poolKey, { allowLateBackfill = false } = {}) => {
    if (!snap) return buildEmptyPoolHistory();
    const storedShares = parseMemberSharesJson(snap.member_shares_json);
    const storedById = new Map(storedShares.map((s) => [s.id, s]));
    const cycleStartMs = Number(snap.cycle_start_ms) || 0;
    const cycleResetAt = Number(snap.cycle_reset_at) || 0;
    const liveAgg =
      allowLateBackfill && cycleStartMs > 0 && cycleResetAt > cycleStartMs
        ? aggregatePoolBucketsInWindow({
            buckets,
            activeIdSet,
            poolKey,
            startMs: cycleStartMs,
            endMs: cycleResetAt,
            strictResetCapMs: cycleResetAt,
            settings,
          })
        : { byMember: new Map(), totalUsd: 0, totalTokens: 0, totalSteps: 0 };

    const snapTotalUsd = roundUsd(snap.total_usd || 0);
    const snapTotalTokens = Number(snap.total_tokens) || 0;
    const snapTotalSteps = Number(snap.total_steps) || 0;
    const hasLateBackfill =
      allowLateBackfill &&
      (liveAgg.totalUsd > snapTotalUsd + 1e-4 ||
        liveAgg.totalTokens > snapTotalTokens ||
        liveAgg.totalSteps > snapTotalSteps);

    const consumedPct = roundPct(Math.max(0, Number(snap.consumed_pct) || 0));
    const unattributedPct = roundPct(Math.max(0, Number(snap.unattributed_pct) || 0));
    const baseAttributed = roundPct(Math.max(0, Number(snap.attributed_consumed_pct) || 0));
    const effectiveAttributedPct = hasLateBackfill
      ? roundPct(Math.max(baseAttributed, Math.max(0, consumedPct - unattributedPct)))
      : baseAttributed;

    const byMember = {};
    if (hasLateBackfill) {
      const basis =
        liveAgg.totalUsd > 0 ? 'usd' : liveAgg.totalTokens > 0 ? 'tokens' : 'steps';
      const denom =
        basis === 'usd'
          ? liveAgg.totalUsd
          : basis === 'tokens'
            ? liveAgg.totalTokens
            : liveAgg.totalSteps;
      for (const m of members) {
        const cur = liveAgg.byMember.get(m.id) || { usd: 0, tokens: 0, steps: 0 };
        const prevMeta = storedById.get(m.id) || null;
        const val = basis === 'usd' ? cur.usd : basis === 'tokens' ? cur.tokens : cur.steps;
        const weight = denom > 0 ? val / denom : 0;
        byMember[m.id] = {
          poolUsedPct: roundPct(effectiveAttributedPct * weight),
          usageSharePct: roundPct(weight * 100),
          usd: roundUsd(cur.usd),
          tokens: cur.tokens,
          steps: cur.steps,
          prevQuotaPct: prevMeta?.quotaPct ?? null,
        };
      }
    } else {
      for (const m of members) {
        const prev = storedById.get(m.id) || null;
        byMember[m.id] = {
          poolUsedPct: roundPct(Number(prev?.poolUsedPct) || 0),
          usageSharePct: roundPct(Number(prev?.usageSharePct) || 0),
          usd: roundUsd(Number(prev?.usd) || 0),
          tokens: Math.max(0, Math.floor(Number(prev?.tokens) || 0)),
          steps: Math.max(0, Math.floor(Number(prev?.steps) || 0)),
          prevQuotaPct: prev?.quotaPct ?? null,
        };
      }
    }

    const finalTotalUsd = hasLateBackfill ? liveAgg.totalUsd : snapTotalUsd;
    const finalTotalTokens = hasLateBackfill ? liveAgg.totalTokens : snapTotalTokens;
    const finalTotalSteps = hasLateBackfill ? liveAgg.totalSteps : snapTotalSteps;

    return {
      available: true,
      kind: 'snapshot',
      isRelativeOnly: false,
      planTier: String(snap.plan_tier || ''),
      cycleStartMs,
      cycleResetAt,
      sealedAt: Number(snap.sealed_at) || cycleResetAt,
      remainingPct: roundPct(Number(snap.remaining_pct) || 0),
      consumedPct,
      attributedConsumedPct: effectiveAttributedPct,
      totalUsd: finalTotalUsd,
      totalTokens: finalTotalTokens,
      totalSteps: finalTotalSteps,
      byMember,
      members: buildOrderedMemberList(byMember, storedShares),
      suggestedQuotas: suggestForScope(poolKey, byMember),
    };
  };

  const buildPreviousPool = (poolKey, winId) => {
    const snap = sealedRows.find((r) => r.pool === poolKey) || null;
    if (snap) {
      return buildPoolFromSealedRow(snap, poolKey, { allowLateBackfill: true });
    }

    // Day-1 fallback: no sealed weekly snapshot exists for this pool yet.
    const livePool = board?.summary?.subscriptionPools?.[poolKey] || null;
    const refEndMs =
      livePool?.available && Number.isSafeInteger(livePool.cycleStartMs)
        ? livePool.cycleStartMs
        : computeLocalWeekStartMs(now, settings.timezoneOffsetMin);
    const refStartMs = refEndMs - 7 * DAY_MS;
    const fallbackAgg = aggregatePoolBucketsInWindow({
      buckets,
      activeIdSet,
      poolKey,
      startMs: refStartMs,
      endMs: refEndMs,
      settings,
    });
    const basis =
      fallbackAgg.totalUsd > 0 ? 'usd' : fallbackAgg.totalTokens > 0 ? 'tokens' : 'steps';
    const denom =
      basis === 'usd'
        ? fallbackAgg.totalUsd
        : basis === 'tokens'
          ? fallbackAgg.totalTokens
          : fallbackAgg.totalSteps;
    if (!(denom > 0)) return buildEmptyPoolHistory();

    const poolChangeRow = (poolChanges || []).find((r) => r && r.pool === winId) || null;
    const baselineRate = parseBaselineUsdPerPct(poolChangeRow);
    const poolTotalCredits = Math.max(0, Number(settings.poolTotalCredits) || 0);
    const creditsPerUsd = Math.max(1, Number(settings.creditsPerUsd) || 100);
    let estConsumedPct = 100;
    if (baselineRate && fallbackAgg.totalUsd > 0) {
      estConsumedPct = Math.min(100, roundPct(fallbackAgg.totalUsd / baselineRate));
    } else if (poolTotalCredits > 0 && fallbackAgg.totalUsd > 0) {
      estConsumedPct = Math.min(
        100,
        roundPct(((fallbackAgg.totalUsd * creditsPerUsd) / poolTotalCredits) * 100),
      );
    }

    const byMember = {};
    for (const m of members) {
      const cur = fallbackAgg.byMember.get(m.id) || { usd: 0, tokens: 0, steps: 0 };
      const val = basis === 'usd' ? cur.usd : basis === 'tokens' ? cur.tokens : cur.steps;
      const weight = denom > 0 ? val / denom : 0;
      byMember[m.id] = {
        poolUsedPct: roundPct(estConsumedPct * weight),
        usageSharePct: roundPct(weight * 100),
        usd: roundUsd(cur.usd),
        tokens: cur.tokens,
        steps: cur.steps,
        prevQuotaPct: null,
      };
    }

    return {
      available: true,
      kind: 'buckets_7d',
      cycleStartMs: refStartMs,
      cycleResetAt: refEndMs,
      sealedAt: refEndMs,
      remainingPct: roundPct(Math.max(0, 100 - estConsumedPct)),
      consumedPct: estConsumedPct,
      attributedConsumedPct: estConsumedPct,
      totalUsd: fallbackAgg.totalUsd,
      totalTokens: fallbackAgg.totalTokens,
      totalSteps: fallbackAgg.totalSteps,
      byMember,
      suggestedQuotas: suggestForScope(poolKey, byMember),
    };
  };

  const combineTotalFromPools = (poolsObj, fallbackAgg = null) => {
    const activePools = [poolsObj.gemini, poolsObj.thirdParty].filter(
      (p) =>
        p &&
        p.available &&
        (Number(p.consumedPct) > 0 ||
          Number(p.totalUsd) > 0 ||
          Number(p.totalTokens) > 0 ||
          Number(p.totalSteps) > 0),
    );
    const anyAvailable = [poolsObj.gemini, poolsObj.thirdParty].some((p) => p && p.available);

    if (activePools.length > 0) {
      const byMember = {};
      let sumUsd = 0;
      for (const m of members) {
        const avgPoolUsed =
          activePools.reduce(
            (s, p) => s + (Number(p.byMember?.[m.id]?.poolUsedPct) || 0),
            0,
          ) / activePools.length;
        const mUsd = roundUsd(
          activePools.reduce((s, p) => s + (Number(p.byMember?.[m.id]?.usd) || 0), 0),
        );
        sumUsd += mUsd;
        byMember[m.id] = {
          poolUsedPct: roundPct(avgPoolUsed),
          usageSharePct: 0,
          usd: mUsd,
        };
      }
      const totalPoolUsed = Object.values(byMember).reduce((s, x) => s + x.poolUsedPct, 0);
      for (const m of members) {
        byMember[m.id].usageSharePct =
          totalPoolUsed > 0
            ? roundPct((byMember[m.id].poolUsedPct / totalPoolUsed) * 100)
            : sumUsd > 0
              ? roundPct((byMember[m.id].usd / sumUsd) * 100)
              : 0;
      }
      const avgConsumed = roundPct(
        activePools.reduce((s, p) => s + (Number(p.attributedConsumedPct ?? p.consumedPct) || 0), 0) /
          activePools.length,
      );
      return {
        available: true,
        consumedPct: avgConsumed,
        totalUsd: roundUsd(sumUsd),
        byMember,
        suggestedQuotas: suggestForScope('total', byMember),
      };
    }

    if (fallbackAgg && (fallbackAgg.totalUsd > 0 || fallbackAgg.totalTokens > 0 || fallbackAgg.totalSteps > 0)) {
      const basis =
        fallbackAgg.totalUsd > 0 ? 'usd' : fallbackAgg.totalTokens > 0 ? 'tokens' : 'steps';
      const denom =
        basis === 'usd'
          ? fallbackAgg.totalUsd
          : basis === 'tokens'
            ? fallbackAgg.totalTokens
            : fallbackAgg.totalSteps;
      const poolTotalCredits = Math.max(0, Number(settings.poolTotalCredits) || 0);
      const creditsPerUsd = Math.max(1, Number(settings.creditsPerUsd) || 100);
      const estConsumedPct =
        poolTotalCredits > 0 && fallbackAgg.totalUsd > 0
          ? Math.min(100, roundPct(((fallbackAgg.totalUsd * creditsPerUsd) / poolTotalCredits) * 100))
          : 100;
      const byMember = {};
      for (const m of members) {
        const cur = fallbackAgg.byMember.get(m.id) || { usd: 0, tokens: 0, steps: 0 };
        const val = basis === 'usd' ? cur.usd : basis === 'tokens' ? cur.tokens : cur.steps;
        const weight = denom > 0 ? val / denom : 0;
        byMember[m.id] = {
          poolUsedPct: roundPct(estConsumedPct * weight),
          usageSharePct: roundPct(weight * 100),
          usd: roundUsd(cur.usd),
        };
      }
      return {
        available: true,
        consumedPct: estConsumedPct,
        totalUsd: fallbackAgg.totalUsd,
        byMember,
        suggestedQuotas: suggestForScope('total', byMember),
      };
    }

    if (anyAvailable) {
      const byMember = {};
      for (const m of members) {
        byMember[m.id] = { poolUsedPct: 0, usageSharePct: 0, usd: 0 };
      }
      return {
        available: true,
        consumedPct: 0,
        totalUsd: 0,
        byMember,
        suggestedQuotas: suggestForScope('total', byMember),
      };
    }

    return {
      available: false,
      consumedPct: 0,
      totalUsd: 0,
      byMember: {},
      suggestedQuotas: suggestForScope('total', {}),
    };
  };

  const prevPools = {
    gemini: buildPreviousPool('gemini', 'gemini-weekly'),
    thirdParty: buildPreviousPool('thirdParty', '3p-weekly'),
  };
  let prevFallbackAll = null;
  if (!prevPools.gemini.available && !prevPools.thirdParty.available) {
    const refEndMs = computeLocalWeekStartMs(now, settings.timezoneOffsetMin);
    prevFallbackAll = aggregatePoolBucketsInWindow({
      buckets,
      activeIdSet,
      poolKey: null,
      startMs: refEndMs - 7 * DAY_MS,
      endMs: refEndMs,
      settings,
    });
  }
  const prevTotal = combineTotalFromPools(prevPools, prevFallbackAll);
  const prevKind =
    prevPools.gemini.kind === 'snapshot' || prevPools.thirdParty.kind === 'snapshot'
      ? 'snapshot'
      : prevTotal.available
        ? 'buckets_7d'
        : null;
  const prevStarts = [prevPools.gemini.cycleStartMs, prevPools.thirdParty.cycleStartMs].filter(
    (x) => Number.isFinite(x) && x > 0,
  );
  const prevEnds = [prevPools.gemini.cycleResetAt, prevPools.thirdParty.cycleResetAt].filter(
    (x) => Number.isFinite(x) && x > 0,
  );
  const previous = {
    available: Boolean(
      prevTotal.available || prevPools.gemini.available || prevPools.thirdParty.available,
    ),
    kind: prevKind,
    windowStartMs: prevStarts.length ? Math.min(...prevStarts) : null,
    windowEndMs: prevEnds.length ? Math.max(...prevEnds) : null,
    pools: prevPools,
    total: prevTotal,
  };

  // Current in-progress cycle
  const buildCurrentPool = (poolKey) => {
    const poolInfo = board?.summary?.subscriptionPools?.[poolKey] || null;
    if (!poolInfo?.available) return buildEmptyPoolHistory();
    const boardMembers = Array.isArray(board?.members) ? board.members : [];
    const boardById = new Map(boardMembers.map((m) => [m.id, m]));
    let totalUsd = 0;
    let totalTokens = 0;
    let totalSteps = 0;
    for (const m of members) {
      const sp = boardById.get(m.id)?.subscriptionUsage?.[poolKey] || null;
      totalUsd += Number(sp?.memberUsd) || 0;
      totalTokens += Math.max(0, Math.floor(Number(sp?.memberTokens) || 0));
      totalSteps += Math.max(0, Math.floor(Number(sp?.memberSteps) || 0));
    }
    totalUsd = roundUsd(totalUsd);
    const consumedPct = roundPct(Math.max(0, Number(poolInfo.consumedPct) || 0));
    const attributedConsumedPct = roundPct(
      Math.max(0, Number(poolInfo.attributedConsumedPct ?? consumedPct) || 0),
    );
    const hasActivity = consumedPct > 0 || totalUsd > 0 || totalTokens > 0 || totalSteps > 0;
    if (!hasActivity) return buildEmptyPoolHistory();

    const basis = totalUsd > 0 ? 'usd' : totalTokens > 0 ? 'tokens' : 'steps';
    const denom = basis === 'usd' ? totalUsd : basis === 'tokens' ? totalTokens : totalSteps;
    const byMember = {};
    for (const m of members) {
      const sp = boardById.get(m.id)?.subscriptionUsage?.[poolKey] || null;
      const usd = roundUsd(sp?.memberUsd || 0);
      const tokens = Math.max(0, Math.floor(Number(sp?.memberTokens) || 0));
      const steps = Math.max(0, Math.floor(Number(sp?.memberSteps) || 0));
      const val = basis === 'usd' ? usd : basis === 'tokens' ? tokens : steps;
      const weight = denom > 0 ? val / denom : 0;
      byMember[m.id] = {
        poolUsedPct:
          sp?.memberPoolPct != null
            ? roundPct(sp.memberPoolPct)
            : roundPct(attributedConsumedPct * weight),
        usageSharePct: roundPct(weight * 100),
        usd,
        tokens,
        steps,
        prevQuotaPct: sp?.quotaPct ?? null,
      };
    }

    return {
      available: true,
      kind: 'current',
      isRelativeOnly: false,
      cycleStartMs: Number(poolInfo.cycleStartMs) || null,
      cycleResetAt: Number(poolInfo.resetAt) || null,
      sealedAt: null,
      remainingPct: roundPct(Number(poolInfo.remainingPct) || 0),
      consumedPct,
      attributedConsumedPct,
      totalUsd,
      totalTokens,
      totalSteps,
      byMember,
      members: buildOrderedMemberList(byMember),
      suggestedQuotas: suggestForScope(poolKey, byMember),
    };
  };

  const curPools = {
    gemini: buildCurrentPool('gemini'),
    thirdParty: buildCurrentPool('thirdParty'),
  };
  let curFallbackAll = null;
  if (!curPools.gemini.available && !curPools.thirdParty.available) {
    const curWeekStart = computeLocalWeekStartMs(now, settings.timezoneOffsetMin);
    curFallbackAll = aggregatePoolBucketsInWindow({
      buckets,
      activeIdSet,
      poolKey: null,
      startMs: curWeekStart,
      endMs: now + HOUR_MS,
      settings,
    });
  }
  const curTotal = combineTotalFromPools(curPools, curFallbackAll);
  const curStarts = [curPools.gemini.cycleStartMs, curPools.thirdParty.cycleStartMs].filter(
    (x) => Number.isFinite(x) && x > 0,
  );
  const curEnds = [curPools.gemini.cycleResetAt, curPools.thirdParty.cycleResetAt].filter(
    (x) => Number.isFinite(x) && x > 0,
  );
  const current = {
    available: Boolean(
      curTotal.available || curPools.gemini.available || curPools.thirdParty.available,
    ),
    kind: curPools.gemini.available || curPools.thirdParty.available ? 'current' : curTotal.available ? 'buckets_7d' : null,
    windowStartMs: curStarts.length ? Math.min(...curStarts) : null,
    windowEndMs: curEnds.length ? Math.max(...curEnds) : null,
    pools: curPools,
    total: curTotal,
  };

  const defaultPeriod = previous.available ? 'previous' : current.available ? 'current' : null;
  const recentCycles = sealedRows.slice(0, 12).map((r) => ({
    pool: r.pool,
    cycleStartMs: Number(r.cycle_start_ms) || null,
    cycleResetAt: Number(r.cycle_reset_at) || null,
    sealedAt: Number(r.sealed_at) || Number(r.cycle_reset_at) || null,
    remainingPct: roundPct(Number(r.remaining_pct) || 0),
    consumedPct: roundPct(Number(r.consumed_pct) || 0),
    attributedConsumedPct: roundPct(Number(r.attributed_consumed_pct) || 0),
    totalUsd: roundUsd(Number(r.total_usd) || 0),
  }));

  // Build multi-week episodes archive (newest first) for the Settings -> "历史用量快照" viewer.
  const episodes = [];
  if (current.available) {
    episodes.push({
      id: 'current',
      isCurrent: true,
      kind: current.kind || 'current',
      windowStartMs: current.windowStartMs,
      windowEndMs: current.windowEndMs,
      planTier: String(board?.masterSubscriptionQuota?.planTier || ''),
      pools: curPools,
      total: curTotal,
    });
  }

  // Group sealed weekly_pool_snapshots rows into weekly episodes (pairing gemini + thirdParty within <= 3.5d).
  const groupedSealed = [];
  const PAIR_WINDOW_MS = 3.5 * DAY_MS;
  const latestSealedByPool = new Map();
  for (const r of sealedRows) {
    if (!latestSealedByPool.has(r.pool)) latestSealedByPool.set(r.pool, r);
    const rReset = Number(r.cycle_reset_at) || 0;
    const matchEp = groupedSealed.find(
      (ep) => !ep.rawPools[r.pool] && Math.abs(ep.anchorResetAt - rReset) <= PAIR_WINDOW_MS,
    );
    if (matchEp) {
      matchEp.rawPools[r.pool] = r;
    } else {
      groupedSealed.push({ anchorResetAt: rReset, rawPools: { [r.pool]: r } });
    }
  }

  const sealedEpisodes = groupedSealed.map((ep) => {
    const gRow = ep.rawPools.gemini || null;
    const cRow = ep.rawPools.thirdParty || null;
    const gPool = gRow
      ? buildPoolFromSealedRow(gRow, 'gemini', {
          allowLateBackfill: latestSealedByPool.get('gemini') === gRow,
        })
      : buildEmptyPoolHistory();
    const cPool = cRow
      ? buildPoolFromSealedRow(cRow, 'thirdParty', {
          allowLateBackfill: latestSealedByPool.get('thirdParty') === cRow,
        })
      : buildEmptyPoolHistory();
    const epPools = { gemini: gPool, thirdParty: cPool };
    const epTotal = combineTotalFromPools(epPools, null);
    const starts = [gPool.cycleStartMs, cPool.cycleStartMs].filter((x) => Number.isFinite(x) && x > 0);
    const ends = [gPool.cycleResetAt, cPool.cycleResetAt].filter((x) => Number.isFinite(x) && x > 0);
    return {
      id: `snap:${ep.anchorResetAt}`,
      isCurrent: false,
      kind: 'snapshot',
      windowStartMs: starts.length ? Math.min(...starts) : null,
      windowEndMs: ends.length ? Math.max(...ends) : ep.anchorResetAt,
      planTier: gPool.planTier || cPool.planTier || '',
      pools: epPools,
      total: epTotal,
    };
  });

  // Synthesize historical 7-day weekly episodes from aggregated usage_buckets for weeks predating snapshots.
  const bucketEpisodes = [];
  if (
    Array.isArray(historicalWeekRows) &&
    historicalWeekRows.length > 0 &&
    Number.isFinite(Number(historicalAnchorMs))
  ) {
    const anchorMs = Number(historicalAnchorMs);
    const rowsByWeek = new Map();
    for (const row of historicalWeekRows) {
      const wk = Number(row?.weeks_ago);
      if (!Number.isInteger(wk) || wk < 0 || wk >= 12) continue;
      let list = rowsByWeek.get(wk);
      if (!list) {
        list = [];
        rowsByWeek.set(wk, list);
      }
      list.push(row);
    }

    const poolTotalCredits = Math.max(0, Number(settings.poolTotalCredits) || 0);
    const creditsPerUsd = Math.max(1, Number(settings.creditsPerUsd) || 100);
    const baselineByPool = {
      gemini: parseBaselineUsdPerPct((poolChanges || []).find((r) => r && r.pool === 'gemini-weekly')),
      thirdParty: parseBaselineUsdPerPct((poolChanges || []).find((r) => r && r.pool === '3p-weekly')),
    };

    const overlapsSealed = (wStart, wEnd) =>
      sealedEpisodes.some((ep) => {
        const s = Number(ep.windowStartMs) || 0;
        const e = Number(ep.windowEndMs) || 0;
        if (!(e > s)) return false;
        const overlap = Math.min(wEnd, e) - Math.max(wStart, s);
        return overlap >= 24 * HOUR_MS;
      });

    for (const [wk, wkRows] of Array.from(rowsByWeek.entries()).sort((a, b) => a[0] - b[0])) {
      const wEnd = anchorMs - wk * 7 * DAY_MS;
      const wStart = wEnd - 7 * DAY_MS;
      if (overlapsSealed(wStart, wEnd)) continue;

      const buildBucketWeekPool = (poolKey) => {
        const perMem = new Map();
        let totalUsd = 0;
        let totalTokens = 0;
        let totalSteps = 0;
        for (const r of wkRows) {
          if (!r || !r.member_id) continue;
          if (poolKey !== null && classifyQuotaPoolForModel(normalizeModelName(r.model)) !== poolKey) {
            continue;
          }
          const tokens =
            (Number(r.input_tokens) || 0) +
            (Number(r.output_tokens) || 0) +
            (Number(r.cache_read_tokens) || 0);
          const steps = Number(r.steps) || 0;
          const rawUsd = Number(computeBucketCostParts(r, settings).rawQuotaWeightUsd) || 0;
          const usd = Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : 0;
          if (!usd && !tokens && !steps) continue;
          const cur = perMem.get(r.member_id) || { usd: 0, tokens: 0, steps: 0 };
          cur.usd += usd;
          cur.tokens += tokens;
          cur.steps += steps;
          perMem.set(r.member_id, cur);
          totalUsd += usd;
          totalTokens += tokens;
          totalSteps += steps;
        }
        totalUsd = roundUsd(totalUsd);
        const basis = totalUsd > 0 ? 'usd' : totalTokens > 0 ? 'tokens' : 'steps';
        const denom = basis === 'usd' ? totalUsd : basis === 'tokens' ? totalTokens : totalSteps;
        if (!(denom > 0)) return buildEmptyPoolHistory();

        const bRate = poolKey ? baselineByPool[poolKey] : null;
        let estConsumedPct = null;
        if (bRate && totalUsd > 0) {
          estConsumedPct = Math.min(100, roundPct(totalUsd / bRate));
        } else if (poolTotalCredits > 0 && totalUsd > 0) {
          estConsumedPct = Math.min(100, roundPct(((totalUsd * creditsPerUsd) / poolTotalCredits) * 100));
        }
        const isRelativeOnly = estConsumedPct == null;
        const scalePct = isRelativeOnly ? 100 : estConsumedPct;

        const byMember = {};
        const extraStored = [];
        for (const m of members) {
          const cur = perMem.get(m.id) || { usd: 0, tokens: 0, steps: 0 };
          const val = basis === 'usd' ? cur.usd : basis === 'tokens' ? cur.tokens : cur.steps;
          const weight = denom > 0 ? val / denom : 0;
          byMember[m.id] = {
            poolUsedPct: roundPct(scalePct * weight),
            usageSharePct: roundPct(weight * 100),
            usd: roundUsd(cur.usd),
            tokens: cur.tokens,
            steps: cur.steps,
            prevQuotaPct: null,
          };
        }
        for (const [mid, cur] of perMem.entries()) {
          if (activeIdSet.has(mid)) continue;
          const val = basis === 'usd' ? cur.usd : basis === 'tokens' ? cur.tokens : cur.steps;
          const weight = denom > 0 ? val / denom : 0;
          extraStored.push({
            id: mid,
            poolUsedPct: roundPct(scalePct * weight),
            usageSharePct: roundPct(weight * 100),
            usd: roundUsd(cur.usd),
            tokens: cur.tokens,
            steps: cur.steps,
          });
        }

        return {
          available: true,
          kind: 'buckets_7d',
          isRelativeOnly,
          cycleStartMs: wStart,
          cycleResetAt: wEnd,
          sealedAt: wEnd,
          remainingPct: isRelativeOnly ? null : roundPct(Math.max(0, 100 - estConsumedPct)),
          consumedPct: isRelativeOnly ? 0 : estConsumedPct,
          attributedConsumedPct: isRelativeOnly ? 0 : estConsumedPct,
          totalUsd,
          totalTokens,
          totalSteps,
          byMember,
          members: buildOrderedMemberList(byMember, extraStored),
          suggestedQuotas: suggestForScope(poolKey || 'total', byMember),
        };
      };

      const gPool = buildBucketWeekPool('gemini');
      const cPool = buildBucketWeekPool('thirdParty');
      const allFallback = !gPool.available && !cPool.available ? buildBucketWeekPool(null) : null;
      if (!gPool.available && !cPool.available && !allFallback?.available) continue;
      const epPools = { gemini: gPool, thirdParty: cPool };
      const epTotal = allFallback?.available
        ? {
            available: true,
            consumedPct: allFallback.consumedPct,
            totalUsd: allFallback.totalUsd,
            byMember: allFallback.byMember,
            suggestedQuotas: allFallback.suggestedQuotas,
          }
        : combineTotalFromPools(epPools, null);
      bucketEpisodes.push({
        id: `bk:${wEnd}`,
        isCurrent: false,
        kind: 'buckets_7d',
        windowStartMs: wStart,
        windowEndMs: wEnd,
        planTier: '',
        pools: epPools,
        total: epTotal,
      });
    }
  }

  const pastEpisodes = [...sealedEpisodes, ...bucketEpisodes].sort(
    (a, b) => Number(b.windowEndMs || 0) - Number(a.windowEndMs || 0),
  );
  for (const ep of pastEpisodes.slice(0, 25)) {
    episodes.push(ep);
  }

  return {
    defaultPeriod,
    periods: { previous, current },
    recentCycles,
    episodes,
  };
}

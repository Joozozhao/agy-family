// Pre-reset weekly pool usage snapshots, late-backfill reconciliation, and
// inverse fair-use quota rebalancing (mean-reversion carryover with floor).
// IMPORTANT: Keep free of `node:*` imports so Cloudflare Workers bundles cleanly.

import { usageAfterFloor, usageBeforeReset } from './quota-boundary.mjs';
import { normalizeModelName } from '../../core/src/protobuf.mjs';
import { ARCHIVED_DEVICE_ID, runBatchedWrites } from './http-utils.mjs';
import {
  computeBucketCostParts,
  DAY_MS,
  HOUR_MS,
  roundPct,
  roundQuotaDisplayPct,
  roundUsd,
} from './stats/pricing-format.mjs';
import {
  classifyQuotaPoolForModel,
  memberPinnedQuotaPct,
  resolveMinUnattributedAcuteUsd,
  resolveMinUnattributedCycleUsd,
} from './stats/quota-reconcile.mjs';

// Match active weekly cycles across upstream resetAt jitter & gradual multi-day drift (<= 2h),
// while any real weekly rollover advances resetAt by ~168h (7 days).
const SAME_CYCLE_WINDOW_MS = 2 * HOUR_MS;
const POOL_CONFIGS = Object.freeze([
  ['gemini', 'gemini-weekly'],
  ['thirdParty', '3p-weekly'],
]);

function isNoSuchTableError(err) {
  return /no such table/i.test(String(err?.message || err || ''));
}

function isSameCycleStillLive(row, board, now) {
  if (!row || row.sealed_at != null) return false;
  const poolKey = row.pool;
  const winId = poolKey === 'gemini' ? 'gemini-weekly' : '3p-weekly';
  const livePool = board?.summary?.subscriptionPools?.[poolKey] || null;
  const liveVerified = board?.masterSubscriptionQuota?.windowVerified?.[winId] !== false;
  const cycleResetAt = Number(row.cycle_reset_at) || 0;
  const liveResetAt = Number(livePool?.resetAt);
  return Boolean(
    livePool?.available &&
      liveVerified &&
      Number.isSafeInteger(liveResetAt) &&
      liveResetAt > now &&
      Math.abs(liveResetAt - cycleResetAt) <= SAME_CYCLE_WINDOW_MS,
  );
}

/**
 * Self-contained pure inverse quota allocator (also serialized via `.toString()` into the browser UI).
 *
 * Rule: mean-reversion carryover around equal share with a per-member floor (default 5%).
 * - Members with `excludedZero: true` (e.g. explicitly pinned `0%` web-only members) stay `0%`.
 *   If every entry is `excludedZero: true`, all entries stay `0%`.
 * - Newly joined members absent during the reference cycle (`neutral: true`) participate at the
 *   veteran average usage (`u_new = avgVeteranUsed`), receiving an unbiased equal baseline share
 *   rather than a windfall "quota saver" bonus over members who conserved quota last week.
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

  const participating = list.filter((e) => !e.excludedZero);
  if (!participating.length) {
    for (const e of list) out[e.id] = 0;
    return out;
  }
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

  const veterans = participating.filter((e) => !e.neutral);
  const avgVeteranUsed =
    veterans.length > 0
      ? veterans.reduce((s, e) => {
          const v = Number(e.usedPct);
          return s + (Number.isFinite(v) && v > 0 ? v : 0);
        }, 0) / veterans.length
      : 0;

  const cleanUsed = participating.map((e) => {
    if (e.neutral) return avgVeteranUsed;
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

/**
 * Self-contained pure monthly true-share aggregator across weekly quota episodes
 * (also serialized via `.toString()` into the browser UI for instant client-side recalculation).
 *
 * Formula (`mode === 'ratio'`, default `geminiWeight = 6` so `1% Gemini = 6 × 1% Claude`,
 * corresponding to ~85.7% : 14.3% full-pool capacity/scarcity equivalence on Ultra 20x):
 *   Score_i = K * sum_w(GeminiPoolUsedPct_{i,w}) + sum_w(ClaudePoolUsedPct_{i,w})
 *   Share_i = Score_i / sum_j(Score_j)   (rounded to exact 100.0% via Largest-Remainder)
 *
 * In `mode === 'weight_usd'`, `Score_i = sum_w(weightUsd_{i,w})` (quota-multiplier-weighted USD,
 * falling back cleanly to display USD -> pool ratio -> tokens -> steps when needed).
 *
 * Weekly episodes are attributed to monthly paid billing cycles (`[MM/DD, next MM/DD)` in
 * `timezoneOffsetMin`, anchored on `billingDay` / `cycleResetDay` 1..31) by their 7-day cycle
 * midpoint `(startMs + endMs) / 2`, so every cycle belongs deterministically to the billing month
 * containing the majority (>= 84h) of its window and never shifts periods on reset/sealing.
 */
export function computeMonthlyPoolShares(episodes = [], opts = {}) {
  const HALF_WEEK_MS = 3.5 * 86_400_000;
  const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const pad2 = (n) => String(n).padStart(2, '0');
  const clampDay = (year, month0, targetDay) => {
    const maxD = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
    return Math.min(Math.max(1, targetDay), maxD);
  };
  const resolveScale = (tier) => {
    const s = String(tier || '');
    if (/\bultra\b/i.test(s)) return 20;
    if (/\bpro\b/i.test(s)) return 5;
    return null;
  };
  const toX = (pct, scale) => (scale ? r1(((Number(pct) || 0) / 100) * scale) : null);
  const fallbackTier = String(opts?.planTier || '');

  const cleanMode = opts && opts.mode === 'weight_usd' ? 'weight_usd' : 'ratio';
  const rawK = Number(opts?.geminiWeight);
  const k =
    Number.isFinite(rawK) && rawK > 0
      ? Math.min(100, Math.max(0.1, Math.round(rawK * 100) / 100))
      : 6;
  const rawBillingDay = Number(opts?.billingDay ?? opts?.cycleResetDay);
  const billingDay =
    Number.isFinite(rawBillingDay) && rawBillingDay >= 1
      ? Math.min(31, Math.max(1, Math.floor(rawBillingDay)))
      : 1;
  const tzMin = Number.isFinite(Number(opts?.timezoneOffsetMin))
    ? Number(opts.timezoneOffsetMin)
    : 480;
  const tzOffMs = tzMin * 60_000;
  const rawPlanCost = Number(opts?.monthlyPlanCost);
  const planCost = Number.isFinite(rawPlanCost) && rawPlanCost > 0 ? rawPlanCost : 0;
  const fallbackNow =
    Number.isFinite(Number(opts?.now)) && Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const activeInput = Array.isArray(opts?.activeMembers) ? opts.activeMembers : [];

  const activeCatalog = [];
  const catalogById = new Map();
  for (const m of activeInput) {
    if (!m || !m.id) continue;
    const isAct = m.active === undefined ? true : Boolean(m.active);
    const rawQ = m.quota_pct !== undefined ? m.quota_pct : m.quotaPct;
    const isAuto = Boolean(m.is_auto_quota ?? m.isAutoQuota ?? (rawQ === null || rawQ === undefined));
    const isZeroQuota = !isAuto && rawQ !== null && rawQ !== undefined && Number(rawQ) === 0;
    const meta = {
      id: m.id,
      name: m.name || m.id,
      color: m.color || '#64748b',
      active: isAct,
      createdAt: Number(m.created_at ?? m.createdAt) || 0,
      isZeroQuota,
    };
    catalogById.set(m.id, meta);
    if (isAct) activeCatalog.push(meta);
  }

  const extractPoolEntries = (poolObj) => {
    const map = new Map();
    if (!poolObj || typeof poolObj !== 'object') return map;
    if (poolObj.byMember && typeof poolObj.byMember === 'object') {
      for (const [mid, entry] of Object.entries(poolObj.byMember)) {
        if (!mid || !entry) continue;
        const cat = catalogById.get(mid);
        map.set(mid, {
          id: mid,
          name: entry.name || cat?.name || mid,
          color: entry.color || cat?.color || '#64748b',
          active: entry.active !== undefined ? Boolean(entry.active) : Boolean(cat?.active),
          neutral: Boolean(entry.neutral),
          prevQuotaPct: entry.prevQuotaPct ?? null,
          poolUsedPct: Math.max(0, Number(entry.poolUsedPct) || 0),
          usageSharePct: Math.max(0, Number(entry.usageSharePct) || 0),
          usd: Math.max(0, Number(entry.usd) || 0),
          weightUsd: Math.max(0, Number(entry.weightUsd ?? entry.usd) || 0),
          tokens: Math.max(0, Math.floor(Number(entry.tokens) || 0)),
          steps: Math.max(0, Math.floor(Number(entry.steps) || 0)),
        });
      }
    }
    if (Array.isArray(poolObj.members)) {
      for (const mr of poolObj.members) {
        if (!mr || !mr.id) continue;
        const prev = map.get(mr.id);
        const cat = catalogById.get(mr.id);
        map.set(mr.id, {
          id: mr.id,
          name: mr.name || prev?.name || cat?.name || mr.id,
          color: mr.color || prev?.color || cat?.color || '#94a3b8',
          active:
            mr.active !== undefined
              ? Boolean(mr.active)
              : prev
                ? prev.active
                : Boolean(cat?.active),
          neutral: mr.neutral !== undefined ? Boolean(mr.neutral) : Boolean(prev?.neutral),
          prevQuotaPct: mr.prevQuotaPct ?? prev?.prevQuotaPct ?? null,
          poolUsedPct: Math.max(0, Number(mr.poolUsedPct ?? prev?.poolUsedPct) || 0),
          usageSharePct: Math.max(0, Number(mr.usageSharePct ?? prev?.usageSharePct) || 0),
          usd: Math.max(0, Number(mr.usd ?? prev?.usd) || 0),
          weightUsd: Math.max(0, Number(mr.weightUsd ?? prev?.weightUsd ?? mr.usd ?? prev?.usd) || 0),
          tokens: Math.max(0, Math.floor(Number(mr.tokens ?? prev?.tokens) || 0)),
          steps: Math.max(0, Math.floor(Number(mr.steps ?? prev?.steps) || 0)),
        });
      }
    }
    return map;
  };

  const monthBuckets = new Map();
  const seenEpisodeIds = new Set();
  const epList = Array.isArray(episodes) ? episodes : [];

  for (let idx = 0; idx < epList.length; idx++) {
    const ep = epList[idx];
    if (!ep || typeof ep !== 'object') continue;
    const gAvail = Boolean(ep.pools?.gemini?.available);
    const cAvail = Boolean(ep.pools?.thirdParty?.available);
    const tAvail = Boolean(ep.total?.available);
    if (!gAvail && !cAvail && !tAvail) continue;

    const epKey = ep.id ? String(ep.id) : `ep:${idx}`;
    if (seenEpisodeIds.has(epKey)) continue;
    seenEpisodeIds.add(epKey);

    const starts = [
      Number(ep.windowStartMs),
      Number(ep.pools?.gemini?.cycleStartMs),
      Number(ep.pools?.thirdParty?.cycleStartMs),
    ].filter((v) => Number.isFinite(v) && v > 0);
    const ends = [
      Number(ep.windowEndMs),
      Number(ep.pools?.gemini?.cycleResetAt),
      Number(ep.pools?.thirdParty?.cycleResetAt),
    ].filter((v) => Number.isFinite(v) && v > 0);

    const startMs = starts.length ? Math.min(...starts) : null;
    const endMs = ends.length ? Math.max(...ends) : null;
    const anchorMs =
      startMs && endMs && endMs > startMs
        ? Math.floor((startMs + endMs) / 2)
        : endMs
          ? Math.floor(endMs - HALF_WEEK_MS)
          : startMs || (ep.isCurrent ? fallbackNow : null);
    if (!anchorMs) continue;

    const localDt = new Date(anchorMs + tzOffMs);
    if (Number.isNaN(localDt.getTime())) continue;
    const ay = localDt.getUTCFullYear();
    const am = localDt.getUTCMonth();
    const ad = localDt.getUTCDate();
    const thisStartDay = clampDay(ay, am, billingDay);
    let cy = ay;
    let cm = am;
    if (ad < thisStartDay) {
      cm -= 1;
      if (cm < 0) {
        cm = 11;
        cy -= 1;
      }
    }
    const startDay = clampDay(cy, cm, billingDay);
    const ny = cm === 11 ? cy + 1 : cy;
    const nm = (cm + 1) % 12;
    const nextDay = clampDay(ny, nm, billingDay);
    const billingStartMs = Date.UTC(cy, cm, startDay, 0, 0, 0) - tzOffMs;
    const billingEndMs = Date.UTC(ny, nm, nextDay, 0, 0, 0) - tzOffMs;
    const year = cy;
    const month = cm + 1;
    const monthKey =
      billingDay === 1
        ? year + '-' + pad2(month)
        : year + '-' + pad2(month) + '-' + pad2(startDay);

    let grp = monthBuckets.get(monthKey);
    if (!grp) {
      grp = { monthKey, year, month, startDay, billingStartMs, billingEndMs, episodes: [] };
      monthBuckets.set(monthKey, grp);
    }
    grp.episodes.push({ ep, startMs, endMs, gAvail, cAvail, tAvail });
  }

  const sortedGroups = Array.from(monthBuckets.values()).sort(
    (a, b) => b.billingStartMs - a.billingStartMs || b.monthKey.localeCompare(a.monthKey),
  );

  const months = sortedGroups.map((grp) => {
    let windowStartMs = null;
    let windowEndMs = null;
    let sealedCount = 0;
    let hasCurrent = false;
    let hasBucketFallback = false;
    let planTier = '';
    let geminiAvailableWeeks = 0;
    let claudeAvailableWeeks = 0;
    let geminiPoolSegments = 0;
    let claudePoolSegments = 0;
    let geminiPoolConsumedRaw = 0;
    let geminiAttributedRaw = 0;
    let claudePoolConsumedRaw = 0;
    let claudeAttributedRaw = 0;

    for (const item of grp.episodes) {
      const { ep, startMs, endMs, gAvail, cAvail } = item;
      if (startMs && (windowStartMs === null || startMs < windowStartMs)) windowStartMs = startMs;
      if (endMs && (windowEndMs === null || endMs > windowEndMs)) windowEndMs = endMs;
      if (ep.isCurrent) hasCurrent = true;
      else if (ep.kind === 'snapshot') sealedCount += 1;
      if (
        ep.kind === 'buckets_7d' ||
        Boolean(ep.pools?.gemini?.isRelativeOnly) ||
        Boolean(ep.pools?.thirdParty?.isRelativeOnly)
      ) {
        hasBucketFallback = true;
      }
      if (!planTier && ep.planTier) planTier = String(ep.planTier);
      if (gAvail) {
        geminiAvailableWeeks += 1;
        const gp = ep.pools.gemini;
        geminiPoolSegments += Math.max(1, Math.floor(Number(gp.segmentCount) || 1));
        geminiPoolConsumedRaw += Math.max(0, Number(gp.consumedPct) || 0);
        geminiAttributedRaw += Math.max(0, Number(gp.attributedConsumedPct ?? gp.consumedPct) || 0);
      }
      if (cAvail) {
        claudeAvailableWeeks += 1;
        const cp = ep.pools.thirdParty;
        claudePoolSegments += Math.max(1, Math.floor(Number(cp.segmentCount) || 1));
        claudePoolConsumedRaw += Math.max(0, Number(cp.consumedPct) || 0);
        claudeAttributedRaw += Math.max(0, Number(cp.attributedConsumedPct ?? cp.consumedPct) || 0);
      }
    }
    if (!planTier && fallbackTier) planTier = fallbackTier;
    const planScale = resolveScale(planTier);

    const hasPreExistingBeforeMonthEnd =
      windowEndMs !== null &&
      activeCatalog.some((m) => m.createdAt > 0 && m.createdAt < windowEndMs);

    const memberAcc = new Map();
    const ensureAcc = (id, seedMeta) => {
      let acc = memberAcc.get(id);
      if (!acc) {
        const cat = catalogById.get(id);
        acc = {
          id,
          name: seedMeta?.name || cat?.name || id,
          color: seedMeta?.color || cat?.color || '#64748b',
          active: seedMeta?.active !== undefined ? Boolean(seedMeta.active) : Boolean(cat?.active),
          isZeroQuota: Boolean(cat?.isZeroQuota),
          sawNonNeutral: false,
          sawNeutral: false,
          sawZeroPin: false,
          sawNonZeroPin: false,
          geminiUsedRaw: 0,
          claudeUsedRaw: 0,
          fallbackPoolRaw: 0,
          usdRaw: 0,
          weightUsdRaw: 0,
          tokens: 0,
          steps: 0,
        };
        memberAcc.set(id, acc);
      } else {
        if (seedMeta?.name && (!acc.name || acc.name === acc.id)) acc.name = seedMeta.name;
        if (seedMeta?.color && acc.color === '#94a3b8') acc.color = seedMeta.color;
      }
      return acc;
    };

    const hasPositiveUsage = (entry) =>
      entry.poolUsedPct > 0 ||
      entry.weightUsd > 0 ||
      entry.usd > 0 ||
      entry.tokens > 0 ||
      entry.steps > 0;

    for (const item of grp.episodes) {
      const { ep, gAvail, cAvail, tAvail } = item;
      if (gAvail || cAvail) {
        if (gAvail) {
          for (const [mid, entry] of extractPoolEntries(ep.pools.gemini)) {
            const isSeededActive = catalogById.get(mid)?.active === true;
            if (!isSeededActive && !hasPositiveUsage(entry) && !memberAcc.has(mid)) continue;
            const acc = ensureAcc(mid, entry);
            if (entry.neutral) acc.sawNeutral = true;
            else acc.sawNonNeutral = true;
            if (entry.prevQuotaPct !== null && entry.prevQuotaPct !== undefined) {
              if (Number(entry.prevQuotaPct) === 0) acc.sawZeroPin = true;
              else acc.sawNonZeroPin = true;
            }
            acc.geminiUsedRaw += entry.poolUsedPct;
            acc.usdRaw += entry.usd;
            acc.weightUsdRaw += entry.weightUsd;
            acc.tokens += entry.tokens;
            acc.steps += entry.steps;
          }
        }
        if (cAvail) {
          for (const [mid, entry] of extractPoolEntries(ep.pools.thirdParty)) {
            const isSeededActive = catalogById.get(mid)?.active === true;
            if (!isSeededActive && !hasPositiveUsage(entry) && !memberAcc.has(mid)) continue;
            const acc = ensureAcc(mid, entry);
            if (entry.neutral) acc.sawNeutral = true;
            else acc.sawNonNeutral = true;
            if (entry.prevQuotaPct !== null && entry.prevQuotaPct !== undefined) {
              if (Number(entry.prevQuotaPct) === 0) acc.sawZeroPin = true;
              else acc.sawNonZeroPin = true;
            }
            acc.claudeUsedRaw += entry.poolUsedPct;
            acc.usdRaw += entry.usd;
            acc.weightUsdRaw += entry.weightUsd;
            acc.tokens += entry.tokens;
            acc.steps += entry.steps;
          }
        }
      } else if (tAvail) {
        for (const [mid, entry] of extractPoolEntries(ep.total)) {
          const isSeededActive = catalogById.get(mid)?.active === true;
          if (!isSeededActive && !hasPositiveUsage(entry) && !memberAcc.has(mid)) continue;
          const acc = ensureAcc(mid, entry);
          if (entry.neutral) acc.sawNeutral = true;
          else acc.sawNonNeutral = true;
          acc.fallbackPoolRaw += entry.poolUsedPct;
          acc.usdRaw += entry.usd;
          acc.weightUsdRaw += entry.weightUsd;
          acc.tokens += entry.tokens;
          acc.steps += entry.steps;
        }
      }
    }

    for (const meta of activeCatalog) {
      const existing = memberAcc.get(meta.id);
      if (!existing) {
        const joinedAfterMonth =
          hasPreExistingBeforeMonthEnd &&
          windowEndMs !== null &&
          meta.createdAt >= windowEndMs;
        if (!joinedAfterMonth) {
          const acc = ensureAcc(meta.id, meta);
          acc.sawNonNeutral = true;
        }
      }
    }

    const filteredAccs = Array.from(memberAcc.values()).filter((acc) => {
      const anyUse =
        acc.geminiUsedRaw > 0 ||
        acc.claudeUsedRaw > 0 ||
        acc.fallbackPoolRaw > 0 ||
        acc.weightUsdRaw > 0 ||
        acc.usdRaw > 0 ||
        acc.tokens > 0 ||
        acc.steps > 0;
      if (anyUse) return true;
      if (!acc.active) return false;
      if (acc.sawNeutral && !acc.sawNonNeutral) return false;
      return true;
    });

    const sumGeminiRaw = filteredAccs.reduce((s, a) => s + a.geminiUsedRaw, 0);
    const sumClaudeRaw = filteredAccs.reduce((s, a) => s + a.claudeUsedRaw, 0);
    const sumFallbackRaw = filteredAccs.reduce((s, a) => s + a.fallbackPoolRaw, 0);
    const sumWeightUsdRaw = filteredAccs.reduce((s, a) => s + a.weightUsdRaw, 0);
    const sumUsdRaw = filteredAccs.reduce((s, a) => s + a.usdRaw, 0);
    const sumTokens = filteredAccs.reduce((s, a) => s + a.tokens, 0);
    const sumSteps = filteredAccs.reduce((s, a) => s + a.steps, 0);
    const sumRatioRaw = filteredAccs.reduce((s, a) => s + (k * a.geminiUsedRaw + a.claudeUsedRaw), 0);

    let effectiveBasis = 'empty';
    if (cleanMode === 'ratio') {
      if (sumRatioRaw > 0) effectiveBasis = 'pool_ratio';
      else if (sumFallbackRaw > 0) effectiveBasis = 'fallback_pool';
      else if (sumWeightUsdRaw > 0) effectiveBasis = 'weight_usd';
      else if (sumUsdRaw > 0) effectiveBasis = 'usd';
      else if (sumTokens > 0) effectiveBasis = 'tokens';
      else if (sumSteps > 0) effectiveBasis = 'steps';
    } else {
      if (sumWeightUsdRaw > 0) effectiveBasis = 'weight_usd';
      else if (sumUsdRaw > 0) effectiveBasis = 'usd';
      else if (sumRatioRaw > 0) effectiveBasis = 'pool_ratio';
      else if (sumFallbackRaw > 0) effectiveBasis = 'fallback_pool';
      else if (sumTokens > 0) effectiveBasis = 'tokens';
      else if (sumSteps > 0) effectiveBasis = 'steps';
    }

    const scored = filteredAccs.map((acc, idx) => {
      let rawScore = 0;
      if (effectiveBasis === 'pool_ratio') rawScore = k * acc.geminiUsedRaw + acc.claudeUsedRaw;
      else if (effectiveBasis === 'fallback_pool') rawScore = acc.fallbackPoolRaw;
      else if (effectiveBasis === 'weight_usd') rawScore = acc.weightUsdRaw;
      else if (effectiveBasis === 'usd') rawScore = acc.usdRaw;
      else if (effectiveBasis === 'tokens') rawScore = acc.tokens;
      else if (effectiveBasis === 'steps') rawScore = acc.steps;
      return { acc, idx, rawScore };
    });

    const totalScore = scored.reduce((s, x) => s + x.rawScore, 0);
    const tenthsById = new Map();
    if (totalScore > 0) {
      const positives = scored
        .filter((x) => x.rawScore > 0)
        .map((x) => {
          const exact = (x.rawScore / totalScore) * 1000;
          const fl = Math.max(0, Math.floor(exact + 1e-9));
          return { ...x, fl, frac: exact - fl };
        });
      let rem = 1000 - positives.reduce((s, p) => s + p.fl, 0);
      if (rem > 0) {
        const order = positives
          .slice()
          .sort(
            (a, b) =>
              b.frac - a.frac ||
              b.rawScore - a.rawScore ||
              b.acc.weightUsdRaw - a.acc.weightUsdRaw ||
              a.idx - b.idx,
          );
        for (let i = 0; i < order.length && rem > 0; i++) {
          order[i].fl += 1;
          rem -= 1;
        }
      } else if (rem < 0) {
        while (rem < 0) {
          const elig = positives
            .filter((p) => p.fl > 0)
            .sort((a, b) => a.frac - b.frac || a.rawScore - b.rawScore || b.idx - a.idx);
          if (!elig.length) break;
          elig[0].fl -= 1;
          rem += 1;
        }
      }
      for (const p of positives) {
        tenthsById.set(p.acc.id, p.fl);
      }
    }

    const membersOut = scored.map(({ acc, rawScore }) => {
      const tenths = tenthsById.get(acc.id) || 0;
      const combinedSharePct = Math.round(tenths) / 10;
      const exactSharePct = totalScore > 0 ? (rawScore / totalScore) * 100 : 0;
      const isZeroPin = acc.isZeroQuota || (acc.sawZeroPin && !acc.sawNonZeroPin);
      return {
        id: acc.id,
        name: acc.name,
        color: acc.color,
        active: acc.active,
        isZeroQuota: isZeroPin,
        geminiUsedPct: r1(acc.geminiUsedRaw),
        claudeUsedPct: r1(acc.claudeUsedRaw),
        geminiUsedX: toX(acc.geminiUsedRaw, planScale),
        claudeUsedX: toX(acc.claudeUsedRaw, planScale),
        geminiSharePct: sumGeminiRaw > 0 ? r1((acc.geminiUsedRaw / sumGeminiRaw) * 100) : 0,
        claudeSharePct: sumClaudeRaw > 0 ? r1((acc.claudeUsedRaw / sumClaudeRaw) * 100) : 0,
        combinedSharePct,
        exactSharePct: Math.round(exactSharePct * 100) / 100,
        rawScore: Math.round(rawScore * 100) / 100,
        usd: r2(acc.usdRaw),
        weightUsd: r2(acc.weightUsdRaw),
        tokens: acc.tokens,
        steps: acc.steps,
        planCostShare:
          planCost > 0 && totalScore > 0 ? r2((planCost * rawScore) / totalScore) : null,
      };
    });

    membersOut.sort(
      (a, b) =>
        b.combinedSharePct - a.combinedSharePct ||
        b.rawScore - a.rawScore ||
        b.weightUsd - a.weightUsd ||
        b.usd - a.usd ||
        b.tokens - a.tokens ||
        String(a.name).localeCompare(String(b.name)),
    );

    return {
      monthKey: grp.monthKey,
      year: grp.year,
      month: grp.month,
      billingDay,
      billingStartMs: grp.billingStartMs,
      billingEndMs: grp.billingEndMs,
      cycleCount: grp.episodes.length,
      sealedCount,
      hasCurrent,
      hasBucketFallback,
      planTier,
      planScale,
      windowStartMs,
      windowEndMs,
      effectiveBasis,
      geminiAvailableWeeks,
      claudeAvailableWeeks,
      geminiPoolSegments,
      claudePoolSegments,
      geminiPoolConsumedPct: r1(geminiPoolConsumedRaw),
      geminiPoolConsumedX: toX(geminiPoolConsumedRaw, planScale),
      geminiCapacityX: planScale ? r1(geminiPoolSegments * planScale) : null,
      geminiAttributedPct: r1(Math.max(geminiAttributedRaw, sumGeminiRaw)),
      claudePoolConsumedPct: r1(claudePoolConsumedRaw),
      claudePoolConsumedX: toX(claudePoolConsumedRaw, planScale),
      claudeCapacityX: planScale ? r1(claudePoolSegments * planScale) : null,
      claudeAttributedPct: r1(Math.max(claudeAttributedRaw, sumClaudeRaw)),
      totalUsd: r2(sumUsdRaw),
      totalWeightUsd: r2(sumWeightUsdRaw),
      totalTokens: sumTokens,
      totalSteps: sumSteps,
      members: membersOut,
    };
  });

  const fullPoolGeminiSharePct = r1((k / (k + 1)) * 100);
  const fullPoolClaudeSharePct = r1(100 - fullPoolGeminiSharePct);

  return {
    mode: cleanMode,
    geminiWeight: k,
    billingDay,
    fullPoolGeminiSharePct,
    fullPoolClaudeSharePct,
    months,
  };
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

function parseSegmentsJson(raw) {
  if (!raw || typeof raw !== 'string') return { currentStartMs: 0, banked: [] };
  try {
    const parsed = JSON.parse(raw);
    const banked = Array.isArray(parsed?.banked) ? parsed.banked.filter((s) => s && typeof s === 'object') : [];
    const currentStartMs = Number(parsed?.currentStartMs) || 0;
    return { currentStartMs, banked };
  } catch {
    return { currentStartMs: 0, banked: [] };
  }
}

function sumSegmentMemberShares(segments = []) {
  const byId = new Map();
  for (const seg of segments) {
    for (const s of seg?.memberShares || []) {
      if (!s || !s.id) continue;
      const prev = byId.get(s.id) || {
        id: s.id,
        name: s.name || s.id,
        quotaPct: s.quotaPct ?? 0,
        isAutoQuota: Boolean(s.isAutoQuota),
        poolUsedPct: 0,
        usd: 0,
        weightUsd: 0,
        tokens: 0,
        steps: 0,
      };
      if (s.name) prev.name = s.name;
      if (s.quotaPct != null) prev.quotaPct = s.quotaPct;
      if (s.isAutoQuota !== undefined) prev.isAutoQuota = Boolean(s.isAutoQuota);
      prev.poolUsedPct = roundPct(prev.poolUsedPct + (Number(s.poolUsedPct) || 0));
      prev.usd = roundUsd(prev.usd + (Number(s.usd) || 0));
      prev.weightUsd = roundUsd(prev.weightUsd + (Number(s.weightUsd ?? s.usd) || 0));
      prev.tokens += Math.max(0, Math.floor(Number(s.tokens) || 0));
      prev.steps += Math.max(0, Math.floor(Number(s.steps) || 0));
      byId.set(s.id, prev);
    }
  }
  const list = Array.from(byId.values()).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const totalWeight = roundUsd(list.reduce((s, x) => s + x.weightUsd, 0));
  const totalTokens = list.reduce((s, x) => s + x.tokens, 0);
  const totalSteps = list.reduce((s, x) => s + x.steps, 0);
  const basis = totalWeight > 0 ? 'weightUsd' : totalTokens > 0 ? 'tokens' : 'steps';
  const denom = basis === 'weightUsd' ? totalWeight : basis === 'tokens' ? totalTokens : totalSteps;
  return list.map((x) => {
    const val = basis === 'weightUsd' ? x.weightUsd : basis === 'tokens' ? x.tokens : x.steps;
    return {
      ...x,
      usageSharePct: denom > 0 ? roundPct((val / denom) * 100) : 0,
    };
  });
}

function subtractBankedFromRow(row, banked = []) {
  const bankedShares = sumSegmentMemberShares(banked);
  const bankedById = new Map(bankedShares.map((s) => [s.id, s]));
  const rowShares = parseMemberSharesJson(row.member_shares_json);
  const diffShares = rowShares
    .map((s) => {
      const b = bankedById.get(s.id);
      return {
        id: s.id,
        name: s.name,
        quotaPct: s.quotaPct,
        isAutoQuota: Boolean(s.isAutoQuota),
        poolUsedPct: roundPct(Math.max(0, (Number(s.poolUsedPct) || 0) - (Number(b?.poolUsedPct) || 0))),
        usageSharePct: 0,
        usd: roundUsd(Math.max(0, (Number(s.usd) || 0) - (Number(b?.usd) || 0))),
        weightUsd: roundUsd(Math.max(0, (Number(s.weightUsd ?? s.usd) || 0) - (Number(b?.weightUsd) || 0))),
        tokens: Math.max(0, Math.floor(Number(s.tokens) || 0) - Math.floor(Number(b?.tokens) || 0)),
        steps: Math.max(0, Math.floor(Number(s.steps) || 0) - Math.floor(Number(b?.steps) || 0)),
      };
    })
    .filter((s) => s.poolUsedPct > 0 || s.usd > 0 || s.weightUsd > 0 || s.tokens > 0 || s.steps > 0);
  const sumBanked = (fn) => banked.reduce((acc, seg) => acc + (Number(fn(seg)) || 0), 0);
  return {
    cycleStartMs: Number(parseSegmentsJson(row.segments_json).currentStartMs || row.cycle_start_ms) || 0,
    sealedAt: Number(row.observed_at) || Date.now(),
    remainingPct: roundPct(Number(row.remaining_pct) || 0),
    consumedPct: roundPct(Math.max(0, (Number(row.consumed_pct) || 0) - sumBanked((g) => g.consumedPct))),
    attributedConsumedPct: roundPct(Math.max(0, (Number(row.attributed_consumed_pct) || 0) - sumBanked((g) => g.attributedConsumedPct))),
    unattributedPct: roundPct(Math.max(0, (Number(row.unattributed_pct) || 0) - sumBanked((g) => g.unattributedPct))),
    pendingCoveragePct: roundPct(Math.max(0, (Number(row.pending_coverage_pct) || 0) - sumBanked((g) => g.pendingCoveragePct))),
    totalUsd: roundUsd(Math.max(0, (Number(row.total_usd) || 0) - sumBanked((g) => g.totalUsd))),
    totalWeightUsd: roundUsd(Math.max(0, (Number(row.total_weight_usd ?? row.total_usd) || 0) - sumBanked((g) => g.totalWeightUsd))),
    totalTokens: Math.max(0, Math.floor(Number(row.total_tokens) || 0) - sumBanked((g) => g.totalTokens)),
    totalSteps: Math.max(0, Math.floor(Number(row.total_steps) || 0) - sumBanked((g) => g.totalSteps)),
    memberShares: diffShares,
  };
}

function parseValidatedBaselineUsdPerPct(poolChangeRow, { planTier = '', members = [] } = {}) {
  if (!poolChangeRow?.baseline_json) return null;
  try {
    const parsed = JSON.parse(poolChangeRow.baseline_json);
    if (Number(parsed?.invalidatedAt) > 0 && !parsed?.usdPerPct) return null;
    const rate = Number(parsed?.usdPerPct);
    if (!Number.isFinite(rate) || rate <= 0) return null;
    if (planTier && parsed?.planTier && parsed.planTier !== planTier) return null;
    if (Array.isArray(parsed?.memberIds) && members.length > 0) {
      const curIds = members.map((m) => m.id).sort();
      if (JSON.stringify(parsed.memberIds) !== JSON.stringify(curIds)) return null;
    }
    return rate;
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
 * Seal completed weekly pool snapshots and upsert the active pre-reset cycle snapshot
 * for each weekly subscription pool (`gemini`, `thirdParty`).
 * Skips no-op writes to stay lightweight on Cloudflare D1.
 */
export async function recordWeeklyPoolSnapshots(
  db,
  board,
  { now = Date.now(), preloadedRows = null, adjustedPools = [], raw = null } = {},
) {
  let existingRows = Array.isArray(preloadedRows) ? preloadedRows.map((r) => ({ ...r })) : null;
  if (!existingRows) {
    try {
      existingRows =
        (await db.all(
          'SELECT * FROM weekly_pool_snapshots ORDER BY cycle_reset_at DESC LIMIT 52',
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
  const removedKeys = new Set();
  let sealed = 0;
  let updated = 0;

  // Pass 1: seal any unsealed snapshot whose weekly cycle has genuinely ended or rolled over.
  for (const row of existingRows) {
    if (!row || row.sealed_at != null) continue;
    const poolKey = row.pool;
    const winId = poolKey === 'gemini' ? 'gemini-weekly' : '3p-weekly';
    const livePool = board?.summary?.subscriptionPools?.[poolKey] || null;
    const liveVerified = board?.masterSubscriptionQuota?.windowVerified?.[winId] !== false;
    const cycleResetAt = Number(row.cycle_reset_at) || 0;
    const liveResetAt = Number(livePool?.resetAt);
    const hasLiveReset = Boolean(
      livePool?.available && liveVerified && Number.isSafeInteger(liveResetAt) && liveResetAt > 0,
    );
    // Defer clock sealing while a verified live reading reports the same cycle's reset slightly
    // in the future (within SAME_CYCLE_WINDOW_MS), so late pre-reset activity is never dropped.
    const sameCycleStillLive = isSameCycleStillLive(row, board, now);
    const expiredByClock = cycleResetAt > 0 && cycleResetAt <= now && !sameCycleStillLive;
    const supersededByNewWindow =
      hasLiveReset && liveResetAt > cycleResetAt + SAME_CYCLE_WINDOW_MS;
    const abandonedByEarlierAccountSwitch =
      hasLiveReset &&
      liveResetAt > now &&
      liveResetAt < cycleResetAt - SAME_CYCLE_WINDOW_MS;
    const supersededByEarlyFullReset = Boolean(
      livePool?.available &&
        liveVerified &&
        !livePool.resetAt &&
        Number(livePool.remainingPct) >= 99.5 &&
        Number(livePool.observedAt) > Number(row.observed_at || 0) &&
        Number(row.consumed_pct || 0) > 0.5,
    );

    if (abandonedByEarlierAccountSwitch) {
      stmts.push({
        sql: 'DELETE FROM weekly_pool_snapshots WHERE pool = ? AND cycle_reset_at = ? AND sealed_at IS NULL',
        params: [poolKey, cycleResetAt],
      });
      removedKeys.add(`${poolKey}:${cycleResetAt}`);
      continue;
    }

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

  if (removedKeys.size > 0) {
    existingRows = existingRows.filter((r) => !removedKeys.has(`${r.pool}:${r.cycle_reset_at}`));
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
          Math.abs(Number(r.cycle_reset_at) - rawResetAt) <= SAME_CYCLE_WINDOW_MS,
      );
      if (sealedMatch) continue;

      const match = existingRows.find(
        (r) =>
          r &&
          r.pool === poolKey &&
          r.sealed_at == null &&
          !justSealedKeys.has(`${r.pool}:${r.cycle_reset_at}`) &&
          Math.abs(Number(r.cycle_reset_at) - rawResetAt) <= SAME_CYCLE_WINDOW_MS,
      );
      const canonicalResetAt = match ? Number(match.cycle_reset_at) : Math.round(rawResetAt);
      const baseSnapStartMs = Number.isSafeInteger(poolInfo.cycleStartMs)
        ? poolInfo.cycleStartMs
        : Math.floor((canonicalResetAt - 168 * HOUR_MS) / HOUR_MS) * HOUR_MS;
      const exactFloorMs = Number(poolInfo.cycleFloorAt) || 0;
      const liveCycleStartMs =
        exactFloorMs > baseSnapStartMs && exactFloorMs < canonicalResetAt ? exactFloorMs : baseSnapStartMs;

      let totalDisplayUsd = 0;
      let totalWeightUsd = 0;
      let totalTokens = 0;
      let totalSteps = 0;
      const perMemberRaw = boardMembers.map((m) => {
        const sp = m.subscriptionUsage?.[poolKey] || null;
        const weightUsd = roundUsd(sp?.memberUsd || 0);
        const displayUsd = roundUsd(sp?.memberDisplayUsd ?? sp?.memberUsd ?? 0);
        const tokens = Math.max(0, Math.floor(Number(sp?.memberTokens) || 0));
        const steps = Math.max(0, Math.floor(Number(sp?.memberSteps) || 0));
        totalDisplayUsd += displayUsd;
        totalWeightUsd += weightUsd;
        totalTokens += tokens;
        totalSteps += steps;
        return { m, sp, displayUsd, weightUsd, tokens, steps };
      });
      totalDisplayUsd = roundUsd(totalDisplayUsd);
      totalWeightUsd = roundUsd(totalWeightUsd);

      const basis = totalWeightUsd > 0 ? 'weightUsd' : totalTokens > 0 ? 'tokens' : 'steps';
      const denom =
        basis === 'weightUsd' ? totalWeightUsd : basis === 'tokens' ? totalTokens : totalSteps;
      const remainingPct = roundPct(poolInfo.remainingPct);
      const liveConsumedPct = roundPct(
        poolInfo.consumedPct != null ? poolInfo.consumedPct : Math.max(0, 100 - remainingPct),
      );
      const liveAttributedConsumedPct = roundPct(
        Math.max(0, Number(poolInfo.attributedConsumedPct ?? liveConsumedPct) || 0),
      );
      const liveUnattributedPct = roundPct(Math.max(0, Number(poolInfo.unattributedPct) || 0));
      const livePendingCoveragePct = roundPct(Math.max(0, Number(poolInfo.pendingCoveragePct) || 0));
      const rawObsAt = Number(poolInfo.observedAt) || now;

      const liveMemberShares = perMemberRaw.map(({ m, sp, displayUsd, weightUsd, tokens, steps }) => {
        const val = basis === 'weightUsd' ? weightUsd : basis === 'tokens' ? tokens : steps;
        const usageSharePct = denom > 0 ? roundPct((val / denom) * 100) : 0;
        const poolUsedPct =
          sp?.memberPoolPct != null
            ? roundPct(sp.memberPoolPct)
            : denom > 0
              ? roundPct(liveAttributedConsumedPct * (val / denom))
              : 0;
        return {
          id: m.id,
          name: m.name,
          quotaPct: roundQuotaDisplayPct(sp?.quotaPct ?? m.quotaPct ?? 0),
          isAutoQuota: Boolean(sp?.isAutoQuota ?? m.isAutoQuota),
          poolUsedPct,
          usageSharePct,
          usd: displayUsd,
          weightUsd,
          tokens,
          steps,
        };
      });

      // Detect unscheduled mid-cycle resets that keep the same `cycle_reset_at` (e.g. Google
      // refilling a weekly pool mid-week): bank the previous segment instead of overwriting it,
      // and accumulate `banked + liveSegment` into the canonical weekly snapshot row.
      const parsedSeg = match ? parseSegmentsJson(match.segments_json) : { currentStartMs: 0, banked: [] };
      const banked = parsedSeg.banked.slice();
      const prevCurrentStartMs = match ? Number(parsedSeg.currentStartMs || match.cycle_start_ms || 0) : 0;
      const sumPrevBankedConsumed = banked.reduce((acc, g) => acc + (Number(g.consumedPct) || 0), 0);
      const prevLiveConsumedPct = match
        ? Math.max(0, (Number(match.consumed_pct) || 0) - sumPrevBankedConsumed)
        : 0;
      const hasNewExplicitFloor =
        exactFloorMs > prevCurrentStartMs && exactFloorMs < canonicalResetAt;
      const hasBigStartJumpWithRefill =
        liveCycleStartMs > prevCurrentStartMs + 2 * HOUR_MS &&
        (remainingPct > Number(match?.remaining_pct ?? 100) + 1 || liveConsumedPct < prevLiveConsumedPct - 1);
      const midCycleResetDetected = Boolean(
        match && prevCurrentStartMs > 0 && (hasNewExplicitFloor || hasBigStartJumpWithRefill),
      );
      if (match && adjustedPools.includes(poolKey)) {
        // A manual edit moves the last boundary. The stored whole week
        // already contains the newly visible suffix, so exclude it once.
        if (!exactFloorMs) banked.length = 0;
        else if (exactFloorMs !== prevCurrentStartMs) {
          banked.pop();
          while (banked.length && banked.at(-1).sealedAt >= exactFloorMs) banked.pop();
          const prefix = subtractBankedFromRow(match, [...banked, {
            memberShares: liveMemberShares, totalUsd: totalDisplayUsd, totalWeightUsd, totalTokens, totalSteps,
            consumedPct: liveConsumedPct, attributedConsumedPct: liveAttributedConsumedPct,
            unattributedPct: liveUnattributedPct, pendingCoveragePct: livePendingCoveragePct,
          }]);
          prefix.cycleStartMs = banked.at(-1)?.sealedAt || Number(match.cycle_start_ms);
          prefix.sealedAt = exactFloorMs;
          if (prefix.totalTokens || prefix.totalSteps || prefix.consumedPct) banked.push(prefix);
        }
      } else if (midCycleResetDetected) {
        const prevSeg = subtractBankedFromRow(match, banked);
        if (hasNewExplicitFloor && raw?.buckets) {
          // The upload that first reports a refill may itself advance
          // cumulative counters. Its observation at the floor belongs to
          // the segment being closed, not to the new live pool.
          const naturalStart = canonicalResetAt - 7 * DAY_MS;
          const startMs = banked.length ? prevCurrentStartMs : Math.max(prevCurrentStartMs, naturalStart);
          const observed = aggregatePoolBucketsInWindow({
            buckets: raw.buckets, settings: raw.settings, poolKey, startMs,
            endMs: exactFloorMs + 1, strictResetCapMs: exactFloorMs + 1,
            floorAt: startMs === naturalStart ? startMs - 1 : startMs,
          });
          supplementSegmentUsage(prevSeg, observed, liveMemberShares);
        }
        if (prevSeg.consumedPct > 0.5 || prevSeg.totalTokens > 0 || prevSeg.totalSteps > 0) {
          prevSeg.sealedAt = liveCycleStartMs;
          banked.push(prevSeg);
        }
      }

      const hasBanked = banked.length > 0;
      const segmentsJson = hasBanked
        ? JSON.stringify({ currentStartMs: liveCycleStartMs, banked })
        : null;
      const cycleStartMs = hasBanked
        ? Math.min(liveCycleStartMs, ...banked.map((g) => Number(g.cycleStartMs) || liveCycleStartMs))
        : liveCycleStartMs;

      const sumBanked = (fn) => banked.reduce((acc, g) => acc + (Number(fn(g)) || 0), 0);
      const consumedPct = roundPct(sumBanked((g) => g.consumedPct) + liveConsumedPct);
      const attributedConsumedPct = roundPct(sumBanked((g) => g.attributedConsumedPct) + liveAttributedConsumedPct);
      const unattributedPct = roundPct(sumBanked((g) => g.unattributedPct) + liveUnattributedPct);
      const pendingCoveragePct = roundPct(sumBanked((g) => g.pendingCoveragePct) + livePendingCoveragePct);
      totalDisplayUsd = roundUsd(sumBanked((g) => g.totalUsd) + totalDisplayUsd);
      totalWeightUsd = roundUsd(sumBanked((g) => g.totalWeightUsd) + totalWeightUsd);
      totalTokens = Math.max(0, Math.floor(sumBanked((g) => g.totalTokens)) + totalTokens);
      totalSteps = Math.max(0, Math.floor(sumBanked((g) => g.totalSteps)) + totalSteps);
      const memberShares = hasBanked
        ? sumSegmentMemberShares([...banked, { memberShares: liveMemberShares }])
        : liveMemberShares;
      const memberSharesJson = JSON.stringify(memberShares);

      if (
        match &&
        Number(match.cycle_start_ms || 0) === cycleStartMs &&
        Number(match.remaining_pct) === remainingPct &&
        Number(match.consumed_pct) === consumedPct &&
        Number(match.attributed_consumed_pct) === attributedConsumedPct &&
        Number(match.unattributed_pct || 0) === unattributedPct &&
        Number(match.pending_coverage_pct || 0) === pendingCoveragePct &&
        Number(match.total_usd || 0) === totalDisplayUsd &&
        Number(match.total_weight_usd ?? match.total_usd ?? 0) === totalWeightUsd &&
        Number(match.total_tokens || 0) === totalTokens &&
        Number(match.total_steps || 0) === totalSteps &&
        String(match.plan_tier || '') === planTier &&
        String(match.member_shares_json || '') === memberSharesJson &&
        String(match.segments_json || '') === String(segmentsJson || '')
      ) {
        continue;
      }

      // Allow monotonic pool drops or newly synced usage to advance even when the reconciled
      // low-water quota winner carries a slightly older peer `windowObservedAt` (#51 / P2-2),
      // while still rejecting genuine stale replays.
      const prevObsAt = match ? Number(match.observed_at || 0) : 0;
      const hasMonotonicProgress =
        !match ||
        midCycleResetDetected ||
        Number(match.cycle_start_ms || 0) !== cycleStartMs ||
        remainingPct < Number(match.remaining_pct) - 1e-6 ||
        pendingCoveragePct < Number(match.pending_coverage_pct || 0) - 1e-6 ||
        attributedConsumedPct > Number(match.attributed_consumed_pct || 0) + 1e-6 ||
        totalTokens > Number(match.total_tokens || 0) ||
        totalSteps > Number(match.total_steps || 0);
      if (match && rawObsAt < prevObsAt && !hasMonotonicProgress) {
        continue;
      }
      const effectiveObsAt = match ? Math.max(rawObsAt, prevObsAt) : rawObsAt;

      stmts.push({
        sql: `INSERT INTO weekly_pool_snapshots (
                pool, cycle_reset_at, cycle_start_ms, plan_tier, remaining_pct, consumed_pct,
                attributed_consumed_pct, unattributed_pct, pending_coverage_pct,
                total_usd, total_weight_usd, total_tokens, total_steps,
                member_shares_json, segments_json, observed_at, sealed_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
              ON CONFLICT (pool, cycle_reset_at) DO UPDATE SET
                cycle_start_ms = excluded.cycle_start_ms,
                plan_tier = excluded.plan_tier,
                remaining_pct = excluded.remaining_pct,
                consumed_pct = excluded.consumed_pct,
                attributed_consumed_pct = excluded.attributed_consumed_pct,
                unattributed_pct = excluded.unattributed_pct,
                pending_coverage_pct = excluded.pending_coverage_pct,
                total_usd = excluded.total_usd,
                total_weight_usd = excluded.total_weight_usd,
                total_tokens = excluded.total_tokens,
                total_steps = excluded.total_steps,
                member_shares_json = excluded.member_shares_json,
                segments_json = excluded.segments_json,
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
          pendingCoveragePct,
          totalDisplayUsd,
          totalWeightUsd,
          totalTokens,
          totalSteps,
          memberSharesJson,
          segmentsJson,
          effectiveObsAt,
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
        pending_coverage_pct: pendingCoveragePct,
        total_usd: totalDisplayUsd,
        total_weight_usd: totalWeightUsd,
        total_tokens: totalTokens,
        total_steps: totalSteps,
        member_shares_json: memberSharesJson,
        segments_json: segmentsJson,
        observed_at: effectiveObsAt,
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

function supplementSegmentUsage(segment, observed, members) {
  const saved = new Map(segment.memberShares.map(m => [m.id, m]));
  for (const m of members) {
    const sample = observed.byMember.get(m.id);
    if (!sample) continue;
    const before = saved.get(m.id);
    if (sample.tokens <= (before?.tokens || 0) && sample.steps <= (before?.steps || 0)) continue;
    const row = before || { ...m, poolUsedPct: 0, usageSharePct: 0, tokens: 0, steps: 0, usd: 0, weightUsd: 0 };
    if (!before) segment.memberShares.push(row);
    for (const [field, total, value] of [
      ['tokens', 'totalTokens', sample.tokens], ['steps', 'totalSteps', sample.steps],
      ['usd', 'totalUsd', roundUsd(sample.displayUsd)], ['weightUsd', 'totalWeightUsd', roundUsd(sample.weightUsd)],
    ]) {
      const growth = Math.max(0, value - row[field]);
      segment[total] += growth;
      row[field] += growth;
    }
  }
}

function aggregatePoolBucketsInWindow({
  buckets = [],
  memberIdSet = null,
  poolKey = null,
  startMs,
  endMs,
  strictResetCapMs = null,
  floorAt = null,
  settings = {},
}) {
  const byMember = new Map();
  const cycleDevicesByMember = new Map();
  let totalDisplayUsd = 0;
  let totalWeightUsd = 0;
  let totalTokens = 0;
  let totalRawTokens = 0;
  let totalSteps = 0;
  const startHourFloor = Math.floor(startMs / HOUR_MS) * HOUR_MS;
  const naturalStart = strictResetCapMs != null && startMs === strictResetCapMs - 7 * DAY_MS;
  const startFloor = floorAt ?? (startMs > startHourFloor ? startMs - (naturalStart ? 1 : 0) : 0);
  const resetHourFloor =
    strictResetCapMs != null && Number.isFinite(strictResetCapMs)
      ? Math.floor(strictResetCapMs / HOUR_MS) * HOUR_MS
      : null;

  for (const row of buckets || []) {
    if (!row?.member_id || (memberIdSet && !memberIdSet.has(row.member_id))) continue;
    const h = Number(row.bucket_hour_ms);
    if (!Number.isFinite(h) || h < startHourFloor) continue;
    let b = row;
    if (resetHourFloor != null) {
      if (h > resetHourFloor) continue;
      if (h === resetHourFloor) {
        if (strictResetCapMs === resetHourFloor) continue;
        b = usageBeforeReset(row, strictResetCapMs);
        if (!b) continue;
      }
    } else if (h >= endMs) {
      continue;
    }
    b = usageAfterFloor(b, startFloor);
    if (!b) continue;
    if (b.device_id && b.device_id !== ARCHIVED_DEVICE_ID) {
      let dSet = cycleDevicesByMember.get(b.member_id);
      if (!dSet) {
        dSet = new Set();
        cycleDevicesByMember.set(b.member_id, dSet);
      }
      dSet.add(b.device_id);
    }
    if (poolKey !== null && classifyQuotaPoolForModel(normalizeModelName(b.model)) !== poolKey) {
      continue;
    }
    const tokens =
      (Number(b.input_tokens) || 0) +
      (Number(b.output_tokens) || 0) +
      (Number(b.cache_read_tokens) || 0);
    const thinkingTokens = Number(b.thinking_tokens) || 0;
    const rawTokens = tokens + thinkingTokens;
    const steps = Number(b.steps) || 0;
    const costParts = computeBucketCostParts(b, settings);
    const dispUsd = Number.isFinite(Number(costParts.usd)) && Number(costParts.usd) > 0 ? Number(costParts.usd) : 0;
    const wUsd =
      Number.isFinite(Number(costParts.rawQuotaWeightUsd)) && Number(costParts.rawQuotaWeightUsd) > 0
        ? Number(costParts.rawQuotaWeightUsd)
        : 0;
    if (!wUsd && !dispUsd && !rawTokens && !steps) continue;
    const cur = byMember.get(b.member_id) || { displayUsd: 0, weightUsd: 0, tokens: 0, rawTokens: 0, steps: 0 };
    cur.displayUsd += dispUsd;
    cur.weightUsd += wUsd;
    cur.tokens += tokens;
    cur.rawTokens += rawTokens;
    cur.steps += steps;
    byMember.set(b.member_id, cur);
    totalDisplayUsd += dispUsd;
    totalWeightUsd += wUsd;
    totalTokens += tokens;
    totalRawTokens += rawTokens;
    totalSteps += steps;
  }

  return {
    byMember,
    cycleDevicesByMember,
    totalDisplayUsd: roundUsd(totalDisplayUsd),
    totalWeightUsd: roundUsd(totalWeightUsd),
    totalTokens,
    totalRawTokens,
    totalSteps,
  };
}

function areAllCycleParticipantsCoveredPastReset({
  members = [],
  memberMetaById = new Map(),
  devices = [],
  cycleDevicesByMember = new Map(),
  usageByMember = new Map(),
  storedById = new Map(),
  poolKey,
  cycleStartMs,
  cycleResetAt,
}) {
  if (!Array.isArray(devices) || devices.length === 0) return false;
  const participantIds = new Set([
    ...members.map((m) => m.id),
    ...storedById.keys(),
    ...usageByMember.keys(),
  ]);
  const activeMemberById = new Map(members.map((m) => [m.id, m]));
  const knownByMember = new Map(Array.from(participantIds, (id) => [id, new Map()]));
  for (const d of devices) {
    const known = knownByMember.get(d?.member_id);
    if (!known || !d.device_id || d.device_id === ARCHIVED_DEVICE_ID) continue;
    const throughAt = Number(d.through_at ?? d.usageThroughAt) || 0;
    const rawSeen = d.last_seen_at ?? d.lastSeenAt;
    const lastSeenAt = rawSeen != null && Number.isFinite(Number(rawSeen)) && Number(rawSeen) > 0 ? Number(rawSeen) : null;
    const rawRetired = d.retired_at ?? d.retiredAt;
    const retiredAt = rawRetired != null && Number.isFinite(Number(rawRetired)) && Number(rawRetired) > 0 ? Number(rawRetired) : null;
    known.set(d.device_id, { throughAt, lastSeenAt, retiredAt });
  }

  let expected = 0;
  let covered = 0;
  for (const mid of participantIds) {
    const activeRow = activeMemberById.get(mid) || null;
    const meta = memberMetaById.get(mid) || null;
    const stored = storedById.get(mid) || null;
    const createdAt = Number(activeRow?.created_at ?? meta?.createdAt) || 0;
    if (createdAt >= cycleResetAt && !usageByMember.has(mid) && !stored) {
      continue;
    }
    const pinnedZero =
      (activeRow ? memberPinnedQuotaPct(activeRow, poolKey) === 0 : false) ||
      stored?.quotaPct === 0;
    if (pinnedZero && !usageByMember.has(mid)) continue;
    expected += 1;
    const known = knownByMember.get(mid) || new Map();
    const cycleUsed = cycleDevicesByMember.get(mid) || new Set();
    const relevant = [];
    for (const [devId, devMeta] of known.entries()) {
      if (devMeta.retiredAt !== null) continue;
      const activeInCycle =
        devMeta.lastSeenAt === null ||
        devMeta.lastSeenAt >= cycleStartMs ||
        devMeta.throughAt >= cycleStartMs ||
        cycleUsed.has(devId);
      if (activeInCycle) relevant.push(devMeta.throughAt);
    }
    for (const devId of cycleUsed) {
      if (!known.has(devId)) relevant.push(0);
    }
    if (relevant.length > 0 && relevant.every((at) => at >= cycleResetAt)) {
      covered += 1;
    }
  }
  return expected > 0 && covered === expected;
}

function computeSealedDropSnapshotsUnattributedPct({
  dropSnapshots = [],
  poolKey,
  planTier,
  consumedPct,
  remainingPct,
  cycleStartMs,
  cycleEndTs,
  empiricalRate,
  hasEmpiricalRate = false,
  addedWeightUsd = 0,
}) {
  if (!Array.isArray(dropSnapshots) || !dropSnapshots.length || !(consumedPct > 0)) return 0;
  const isUltra = /\bultra\b/i.test(String(planTier || ''));
  const intervals = [];
  for (const dSnap of dropSnapshots) {
    if (!dSnap || dSnap.pool !== poolKey) continue;
    const isVerifiedUnattr = dSnap.mode === 'unattributed';
    const isAcute = dSnap.mode === 'acute';
    if (!isVerifiedUnattr && !isAcute) continue;
    const detectedAt = Number(dSnap.detected_at) || 0;
    const dropPct = Number(dSnap.drop_pct) || 0;
    const remPct = Number(dSnap.remaining_pct);
    if (!(dropPct > 0) || !Number.isFinite(remPct)) continue;
    if (detectedAt < cycleStartMs || detectedAt > cycleEndTs + 60_000) continue;
    if (remPct < remainingPct - 0.5) continue;

    const snapReportedUsd = Math.max(0, Number(dSnap.reported_usd) || 0);
    const effectiveWindowUsd = roundUsd(snapReportedUsd + Math.max(0, Number(addedWeightUsd) || 0));

    if (isVerifiedUnattr) {
      if (effectiveWindowUsd > 0) continue;
      const lo = Math.max(remainingPct, remPct);
      const hi = Math.min(100, remPct + dropPct);
      if (hi > lo) intervals.push([lo, hi]);
      continue;
    }
    if (effectiveWindowUsd <= 0) {
      const lo = Math.max(remainingPct, remPct);
      const hi = Math.min(100, remPct + dropPct);
      if (hi > lo) intervals.push([lo, hi]);
      continue;
    }
    if (!isUltra && !hasEmpiricalRate) continue;
    const minExplainUsd = resolveMinUnattributedAcuteUsd(planTier, poolKey, dropPct);
    if (effectiveWindowUsd >= minExplainUsd) continue;
    if (hasEmpiricalRate && !isUltra && effectiveWindowUsd >= dropPct * empiricalRate * 0.25) continue;
    const explainRate = Math.max(minExplainUsd / dropPct, empiricalRate * 0.6);
    const explainableDrop = explainRate > 0 ? Math.min(dropPct, effectiveWindowUsd / explainRate) : 0;
    const gapDrop = roundPct(Math.max(0, dropPct - explainableDrop));
    if (gapDrop >= 1) {
      const lo = Math.max(remainingPct, remPct);
      const hi = Math.min(100, remPct + gapDrop);
      if (hi > lo) intervals.push([lo, hi]);
    }
  }
  if (!intervals.length) return 0;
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
  return roundPct(Math.min(consumedPct, Math.max(0, mergedSum)));
}

function buildEmptyPoolHistory() {
  return {
    available: false,
    kind: null,
    isRelativeOnly: false,
    segmentCount: 0,
    cycleStartMs: null,
    cycleResetAt: null,
    sealedAt: null,
    remainingPct: null,
    consumedPct: 0,
    attributedConsumedPct: 0,
    totalUsd: 0,
    totalWeightUsd: 0,
    totalTokens: 0,
    totalSteps: 0,
    byMember: {},
    suggestedQuotas: {},
  };
}

/**
 * Build normalized `quotaHistory` payload for `GET /api/admin/overview` containing:
 * - `periods.previous`: most recent sealed pre-reset weekly snapshots per pool (reconciled safely
 *   with late offline pre-reset bucket backfills while preserving `#30` `pending_coverage_pct`
 *   isolation and `#50` display-USD separation), with Day-1 7-day bucket fallback if no sealed
 *   snapshot has rolled over yet.
 * - `periods.current`: live in-progress cycle per pool.
 * - `defaultPeriod`: `'previous'` | `'current'` | `null`.
 * - `recentCycles` & `episodes`: archive of live + sealed weekly snapshots (plus at most 1 Day-1
 *   7-day fallback episode when no sealed snapshots exist yet — zero 84-day D1 table scans).
 */
export function buildAdminQuotaHistory({
  snapshotRows = [],
  allMembers = null,
  activeMembers = [],
  devices = [],
  board = null,
  buckets = [],
  bucketsStartMs = null,
  poolChanges = [],
  dropSnapshots = [],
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
      createdAt: Number(m.created_at) || 0,
    });
  }
  const isExcludedZero = (m, scopeKey) =>
    memberPinnedQuotaPct(m, scopeKey === 'total' ? null : scopeKey) === 0;

  const isNewcomerAfterCycle = (m, cycleEndMs, byMemberMap, storedById = null) => {
    if (!cycleEndMs || !Number.isFinite(cycleEndMs)) return false;
    if (storedById && storedById.has(m.id)) return false;
    const createdAt = Number(m?.created_at ?? memberMetaById.get(m?.id)?.createdAt) || 0;
    if (!(createdAt >= cycleEndMs)) return false;
    const hasPreExistingMember =
      (storedById && storedById.size > 0) ||
      Array.from(memberMetaById.values()).some(
        (meta) => meta.id !== m.id && meta.createdAt > 0 && meta.createdAt < cycleEndMs,
      );
    if (!hasPreExistingMember) return false;
    const entry = byMemberMap?.[m.id];
    if (entry && (Number(entry.poolUsedPct) > 0 || Number(entry.tokens) > 0 || Number(entry.steps) > 0 || Number(entry.usd) > 0)) {
      return false;
    }
    return true;
  };

  const suggestForScope = (
    scopeKey,
    byMemberMap,
    { cycleEndMs = null, storedById = null, segmentCount = 1 } = {},
  ) => {
    const segDiv = Math.max(1, Number(segmentCount) || 1);
    return computeInverseQuotaAllocation(
      members.map((m) => ({
        id: m.id,
        excludedZero: isExcludedZero(m, scopeKey),
        neutral: isNewcomerAfterCycle(m, cycleEndMs, byMemberMap, storedById),
        usedPct: Number(byMemberMap?.[m.id]?.poolUsedPct ?? 0) / segDiv,
      })),
      5,
    );
  };

  const buildOrderedMemberList = (byMemberMap, extraStored = []) => {
    const out = [];
    const seen = new Set();
    for (const m of members) {
      seen.add(m.id);
      const entry = byMemberMap?.[m.id] || {};
      if (entry.neutral) continue;
      const meta = memberMetaById.get(m.id) || {};
      out.push({
        id: m.id,
        name: meta.name || m.name || m.id,
        color: meta.color || m.color || '#64748b',
        active: true,
        neutral: Boolean(entry.neutral),
        poolUsedPct: roundPct(Number(entry.poolUsedPct) || 0),
        usageSharePct: roundPct(Number(entry.usageSharePct) || 0),
        prevQuotaPct: entry.prevQuotaPct ?? null,
        usd: roundUsd(Number(entry.usd) || 0),
        weightUsd: roundUsd(Number(entry.weightUsd ?? entry.usd) || 0),
        tokens: Math.max(0, Math.floor(Number(entry.tokens) || 0)),
        steps: Math.max(0, Math.floor(Number(entry.steps) || 0)),
      });
    }
    for (const ex of extraStored || []) {
      if (!ex || !ex.id || seen.has(ex.id)) continue;
      const usd = roundUsd(Number(ex.usd) || 0);
      const weightUsd = roundUsd(Number(ex.weightUsd ?? ex.usd) || 0);
      const tokens = Math.max(0, Math.floor(Number(ex.tokens) || 0));
      const steps = Math.max(0, Math.floor(Number(ex.steps) || 0));
      const poolUsedPct = roundPct(Number(ex.poolUsedPct) || 0);
      if (!(usd > 0 || weightUsd > 0 || tokens > 0 || steps > 0 || poolUsedPct > 0)) continue;
      seen.add(ex.id);
      const meta = memberMetaById.get(ex.id) || null;
      out.push({
        id: ex.id,
        name: meta?.name || ex.name || ex.id,
        color: meta?.color || '#94a3b8',
        active: Boolean(meta?.active),
        neutral: false,
        poolUsedPct,
        usageSharePct: roundPct(Number(ex.usageSharePct) || 0),
        prevQuotaPct: ex.quotaPct ?? ex.prevQuotaPct ?? null,
        usd,
        weightUsd,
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
    .filter(
      (r) =>
        r &&
        (r.sealed_at != null ||
          (Number(r.cycle_reset_at) <= now && !isSameCycleStillLive(r, board, now))),
    )
    .sort((a, b) => Number(b.cycle_reset_at || 0) - Number(a.cycle_reset_at || 0));

  const buildPoolFromSealedRow = (snap, poolKey, { allowLateBackfill = false } = {}) => {
    if (!snap) return buildEmptyPoolHistory();
    const winId = poolKey === 'gemini' ? 'gemini-weekly' : '3p-weekly';
    const storedShares = parseMemberSharesJson(snap.member_shares_json);
    const storedById = new Map(storedShares.map((s) => [s.id, s]));
    const cycleStartMs = Number(snap.cycle_start_ms) || 0;
    const cycleResetAt = Number(snap.cycle_reset_at) || 0;
    const planTier = String(snap.plan_tier || board?.masterSubscriptionQuota?.planTier || '');

    // Guard against truncated bucket arrays (>15d old) and aggregate across ALL known members
    // (including paused/deactivated members) so a deactivated member's Week 1 burn is never
    // redistributed onto active members or double-counted.
    const allKnownIds = new Set([...memberMetaById.keys(), ...storedById.keys()]);
    const parsedSegs = parseSegmentsJson(snap.segments_json);
    const bankedSegments = parsedSegs.banked;
    const segmentCount = 1 + bankedSegments.length;
    const hasMultiSegment = bankedSegments.length > 0;
    const finalSeg = hasMultiSegment ? subtractBankedFromRow(snap, bankedSegments) : null;
    const backfillStartMs = hasMultiSegment
      ? (parsedSegs.currentStartMs > 0 ? parsedSegs.currentStartMs : 0)
      : cycleStartMs;
    const bucketsCoverBackfill =
      bucketsStartMs == null ||
      !Number.isFinite(Number(bucketsStartMs)) ||
      backfillStartMs >= Number(bucketsStartMs);
    const canBackfill =
      allowLateBackfill &&
      bucketsCoverBackfill &&
      backfillStartMs > 0 &&
      cycleResetAt > backfillStartMs;

    const liveAgg = canBackfill
      ? aggregatePoolBucketsInWindow({
          buckets,
          memberIdSet: allKnownIds.size > 0 ? allKnownIds : null,
          poolKey,
          startMs: backfillStartMs,
          endMs: cycleResetAt,
          strictResetCapMs: cycleResetAt,
          floorAt: hasMultiSegment ? backfillStartMs : null,
          settings,
        })
      : {
          byMember: new Map(),
          cycleDevicesByMember: new Map(),
          totalDisplayUsd: 0,
          totalWeightUsd: 0,
          totalTokens: 0,
          totalRawTokens: 0,
          totalSteps: 0,
        };

    const snapTotalDisplayUsd = roundUsd(snap.total_usd || 0);
    const snapTotalWeightUsd = roundUsd(snap.total_weight_usd ?? snap.total_usd ?? 0);
    const snapTotalTokens = Number(snap.total_tokens) || 0;
    const snapTotalSteps = Number(snap.total_steps) || 0;
    // Detect late backfills strictly by monotonic token/step growth (never USD alone),
    // so editing `quotaMultipliers` or `customPricing` never rewrites sealed snapshots (#50).
    const baseTokensForBackfill = hasMultiSegment ? finalSeg.totalTokens : snapTotalTokens;
    const baseStepsForBackfill = hasMultiSegment ? finalSeg.totalSteps : snapTotalSteps;
    const hasTokenOrStepBackfill =
      canBackfill &&
      (liveAgg.totalTokens > baseTokensForBackfill ||
        liveAgg.totalSteps > baseStepsForBackfill ||
        (baseTokensForBackfill === 0 && baseStepsForBackfill === 0 && liveAgg.totalRawTokens > 0));

    const consumedPct = roundPct(Math.max(0, Number(snap.consumed_pct) || 0));
    const unattributedPct = roundPct(Math.max(0, Number(snap.unattributed_pct) || 0));
    const pendingCoveragePct = roundPct(Math.max(0, Number(snap.pending_coverage_pct) || 0));
    const baseAttributed = roundPct(Math.max(0, Number(snap.attributed_consumed_pct) || 0));
    const heldBackPct = roundPct(Math.max(0, consumedPct - baseAttributed));

    let effectiveAttributedPct = baseAttributed;
    let reconciledById = null;
    let reconciledTotalDisplayUsd = snapTotalDisplayUsd;
    let reconciledTotalWeightUsd = snapTotalWeightUsd;
    let reconciledTotalTokens = snapTotalTokens;
    let reconciledTotalSteps = snapTotalSteps;
    let hasReconciliationChange = hasTokenOrStepBackfill;

    if (hasMultiSegment && canBackfill && hasTokenOrStepBackfill) {
      const bankedSharesById = new Map(sumSegmentMemberShares(bankedSegments).map((s) => [s.id, s]));
      const finalStoredById = new Map((finalSeg.memberShares || []).map((s) => [s.id, s]));
      const finalReconciledById = new Map();
      let sumFinalDisp = 0;
      let sumFinalWeight = 0;
      let sumFinalTokens = 0;
      let sumFinalSteps = 0;
      const allFinalIds = new Set([
        ...members.map((m) => m.id),
        ...liveAgg.byMember.keys(),
        ...finalStoredById.keys(),
        ...bankedSharesById.keys(),
      ]);
      for (const mid of allFinalIds) {
        const cur = liveAgg.byMember.get(mid) || { displayUsd: 0, weightUsd: 0, tokens: 0, steps: 0 };
        const prevMeta = finalStoredById.get(mid) || null;
        const prevTokens = Math.max(0, Math.floor(Number(prevMeta?.tokens) || 0));
        const prevSteps = Math.max(0, Math.floor(Number(prevMeta?.steps) || 0));
        const prevDisp = roundUsd(Number(prevMeta?.usd) || 0);
        const prevWeight = roundUsd(Number(prevMeta?.weightUsd ?? prevMeta?.usd) || 0);
        const memberGrew = cur.tokens > prevTokens || cur.steps > prevSteps;
        let effDisp = prevDisp;
        let effWeight = prevWeight;
        if (memberGrew) {
          effDisp = Math.max(prevDisp, roundUsd(cur.displayUsd));
          if (prevTokens > 0 && prevDisp > 0 && cur.displayUsd >= prevDisp) {
            const avgCurMult = cur.displayUsd > 0 ? cur.weightUsd / cur.displayUsd : 1;
            effWeight = roundUsd(prevWeight + Math.max(0, cur.displayUsd - prevDisp) * avgCurMult);
          } else {
            effWeight = Math.max(prevWeight, roundUsd(cur.weightUsd));
          }
        }
        const effTokens = Math.max(prevTokens, cur.tokens);
        const effSteps = Math.max(prevSteps, cur.steps);
        finalReconciledById.set(mid, {
          displayUsd: effDisp,
          weightUsd: effWeight,
          tokens: effTokens,
          steps: effSteps,
        });
        sumFinalDisp += effDisp;
        sumFinalWeight += effWeight;
        sumFinalTokens += effTokens;
        sumFinalSteps += effSteps;
      }
      sumFinalDisp = roundUsd(sumFinalDisp);
      sumFinalWeight = roundUsd(sumFinalWeight);
      const finalBasis =
        sumFinalWeight > 0 ? 'weightUsd' : sumFinalTokens > 0 ? 'tokens' : 'steps';
      const finalDenom =
        finalBasis === 'weightUsd'
          ? sumFinalWeight
          : finalBasis === 'tokens'
            ? sumFinalTokens
            : sumFinalSteps;

      reconciledById = new Map();
      reconciledTotalDisplayUsd = 0;
      reconciledTotalWeightUsd = 0;
      reconciledTotalTokens = 0;
      reconciledTotalSteps = 0;
      for (const mid of allFinalIds) {
        const f = finalReconciledById.get(mid) || { displayUsd: 0, weightUsd: 0, tokens: 0, steps: 0 };
        const b = bankedSharesById.get(mid) || null;
        const fVal =
          finalBasis === 'weightUsd'
            ? f.weightUsd
            : finalBasis === 'tokens'
              ? f.tokens
              : f.steps;
        const fWeight = finalDenom > 0 ? fVal / finalDenom : 0;
        const fPoolUsed = roundPct(finalSeg.attributedConsumedPct * fWeight);
        const totDisp = roundUsd((Number(b?.usd) || 0) + f.displayUsd);
        const totWeight = roundUsd((Number(b?.weightUsd) || 0) + f.weightUsd);
        const totTokens = Math.max(0, Math.floor(Number(b?.tokens) || 0)) + f.tokens;
        const totSteps = Math.max(0, Math.floor(Number(b?.steps) || 0)) + f.steps;
        const totPoolUsed = roundPct((Number(b?.poolUsedPct) || 0) + fPoolUsed);
        reconciledById.set(mid, {
          displayUsd: totDisp,
          weightUsd: totWeight,
          tokens: totTokens,
          steps: totSteps,
          poolUsedPct: totPoolUsed,
        });
        reconciledTotalDisplayUsd += totDisp;
        reconciledTotalWeightUsd += totWeight;
        reconciledTotalTokens += totTokens;
        reconciledTotalSteps += totSteps;
      }
      reconciledTotalDisplayUsd = roundUsd(reconciledTotalDisplayUsd);
      reconciledTotalWeightUsd = roundUsd(reconciledTotalWeightUsd);
    } else if (!hasMultiSegment && canBackfill && (hasTokenOrStepBackfill || (pendingCoveragePct > 0 && heldBackPct > 0))) {
      reconciledById = new Map();
      reconciledTotalDisplayUsd = 0;
      reconciledTotalWeightUsd = 0;
      reconciledTotalTokens = 0;
      reconciledTotalSteps = 0;
      let addedWeightUsd = 0;
      const allReconcileIds = new Set([
        ...members.map((m) => m.id),
        ...liveAgg.byMember.keys(),
        ...storedById.keys(),
      ]);
      for (const mid of allReconcileIds) {
        const cur = liveAgg.byMember.get(mid) || { displayUsd: 0, weightUsd: 0, tokens: 0, steps: 0 };
        const prevMeta = storedById.get(mid) || null;
        const prevTokens = Math.max(0, Math.floor(Number(prevMeta?.tokens) || 0));
        const prevSteps = Math.max(0, Math.floor(Number(prevMeta?.steps) || 0));
        const prevDisp = roundUsd(Number(prevMeta?.usd) || 0);
        const prevWeight = roundUsd(Number(prevMeta?.weightUsd ?? prevMeta?.usd) || 0);
        const memberGrew = cur.tokens > prevTokens || cur.steps > prevSteps;
        let effDisp = prevDisp;
        let effWeight = prevWeight;
        if (memberGrew) {
          effDisp = Math.max(prevDisp, roundUsd(cur.displayUsd));
          if (prevTokens > 0 && prevDisp > 0 && cur.displayUsd >= prevDisp) {
            const avgCurMult = cur.displayUsd > 0 ? cur.weightUsd / cur.displayUsd : 1;
            effWeight = roundUsd(prevWeight + Math.max(0, cur.displayUsd - prevDisp) * avgCurMult);
          } else {
            effWeight = Math.max(prevWeight, roundUsd(cur.weightUsd));
          }
          addedWeightUsd += Math.max(0, effWeight - prevWeight);
        }
        const effTokens = Math.max(prevTokens, cur.tokens);
        const effSteps = Math.max(prevSteps, cur.steps);
        reconciledById.set(mid, {
          displayUsd: effDisp,
          weightUsd: effWeight,
          tokens: effTokens,
          steps: effSteps,
        });
        reconciledTotalDisplayUsd += effDisp;
        reconciledTotalWeightUsd += effWeight;
        reconciledTotalTokens += effTokens;
        reconciledTotalSteps += effSteps;
      }
      reconciledTotalDisplayUsd = roundUsd(reconciledTotalDisplayUsd);
      reconciledTotalWeightUsd = roundUsd(reconciledTotalWeightUsd);

      if (heldBackPct > 0) {
        const poolChangeRow = (poolChanges || []).find((r) => r && r.pool === winId) || null;
        const baselineRate = parseValidatedBaselineUsdPerPct(poolChangeRow, { planTier, members });
        const refPct = Math.max(20, consumedPct);
        const empiricalRate =
          baseAttributed >= 5 && snapTotalWeightUsd > 0
            ? snapTotalWeightUsd / baseAttributed
            : baselineRate || resolveMinUnattributedCycleUsd(planTier, poolKey, refPct) / refPct;
        const explainRate = Math.max(1e-6, empiricalRate * 0.6);

        let unlockedFromPending =
          pendingCoveragePct > 0 && addedWeightUsd > 0
            ? Math.min(pendingCoveragePct, addedWeightUsd / explainRate)
            : 0;
        if (pendingCoveragePct > 0) {
          const allCovered = areAllCycleParticipantsCoveredPastReset({
            members,
            memberMetaById,
            devices,
            cycleDevicesByMember: liveAgg.cycleDevicesByMember,
            usageByMember: liveAgg.byMember,
            storedById,
            poolKey,
            cycleStartMs,
            cycleResetAt,
          });
          if (allCovered) {
            const hasEmpiricalRate = baseAttributed >= 5 && snapTotalWeightUsd > 0;
            const dropUnattrPct = computeSealedDropSnapshotsUnattributedPct({
              dropSnapshots,
              poolKey,
              planTier,
              consumedPct,
              remainingPct: roundPct(Number(snap.remaining_pct) || 0),
              cycleStartMs,
              cycleEndTs: Math.max(Number(snap.observed_at) || 0, cycleResetAt),
              empiricalRate,
              hasEmpiricalRate,
              addedWeightUsd,
            });
            const effectiveUnattrPct = Math.max(unattributedPct, dropUnattrPct);
            const nonUnattrConsumed = Math.max(0, consumedPct - effectiveUnattrPct);
            const minFullExplainUsd = resolveMinUnattributedCycleUsd(
              planTier,
              poolKey,
              nonUnattrConsumed,
            );
            const isUltraTier = /\bultra\b/i.test(String(planTier || ''));
            let reportingCount = 0;
            let positiveShareCount = 0;
            for (const [mid, rec] of reconciledById.entries()) {
              if ((rec.weightUsd || 0) > 0 || (rec.tokens || 0) > 0 || (rec.steps || 0) > 0) {
                reportingCount += 1;
              }
              if (storedById.get(mid)?.quotaPct !== 0) positiveShareCount += 1;
            }
            const singleReporterUltraMismatch =
              isUltraTier &&
              positiveShareCount >= 2 &&
              reportingCount <= 1 &&
              nonUnattrConsumed >= 20 &&
              reconciledTotalWeightUsd < minFullExplainUsd;
            if (!singleReporterUltraMismatch && reconciledTotalWeightUsd >= minFullExplainUsd) {
              const maxPendingUnlockable = Math.max(
                0,
                Math.min(pendingCoveragePct, nonUnattrConsumed - baseAttributed),
              );
              unlockedFromPending = Math.max(unlockedFromPending, maxPendingUnlockable);
            }
          }
        }
        const excessAddedWeight = Math.max(0, addedWeightUsd - unlockedFromPending * empiricalRate);
        const unlockedFromUnattr =
          unattributedPct > 0 && excessAddedWeight > 0
            ? Math.min(unattributedPct, excessAddedWeight / Math.max(1e-6, empiricalRate))
            : 0;
        const unlocked = Math.min(heldBackPct, unlockedFromPending + unlockedFromUnattr);
        if (unlocked > 1e-6) {
          effectiveAttributedPct = roundPct(Math.min(consumedPct, baseAttributed + unlocked));
          hasReconciliationChange = true;
        }
      }
    }

    const byMember = {};
    let extraForList = storedShares;
    if (hasReconciliationChange && reconciledById) {
      const basis =
        reconciledTotalWeightUsd > 0
          ? 'weightUsd'
          : reconciledTotalTokens > 0
            ? 'tokens'
            : 'steps';
      const denom =
        basis === 'weightUsd'
          ? reconciledTotalWeightUsd
          : basis === 'tokens'
            ? reconciledTotalTokens
            : reconciledTotalSteps;
      for (const m of members) {
        const cur = reconciledById.get(m.id) || { displayUsd: 0, weightUsd: 0, tokens: 0, steps: 0 };
        const prevMeta = storedById.get(m.id) || null;
        const val =
          basis === 'weightUsd' ? cur.weightUsd : basis === 'tokens' ? cur.tokens : cur.steps;
        const weight = denom > 0 ? val / denom : 0;
        const entry = {
          poolUsedPct: cur.poolUsedPct != null ? cur.poolUsedPct : roundPct(effectiveAttributedPct * weight),
          usageSharePct: roundPct(weight * 100),
          usd: roundUsd(cur.displayUsd),
          weightUsd: roundUsd(cur.weightUsd),
          tokens: cur.tokens,
          steps: cur.steps,
          prevQuotaPct: prevMeta?.quotaPct ?? null,
          neutral: false,
        };
        entry.neutral = isNewcomerAfterCycle(m, cycleResetAt, { [m.id]: entry }, storedById);
        byMember[m.id] = entry;
      }
      extraForList = [];
      const extraIds = new Set([...reconciledById.keys(), ...storedById.keys()]);
      for (const mid of extraIds) {
        if (activeIdSet.has(mid)) continue;
        const cur = reconciledById.get(mid) || { displayUsd: 0, weightUsd: 0, tokens: 0, steps: 0 };
        const prevMeta = storedById.get(mid) || null;
        const val =
          basis === 'weightUsd' ? cur.weightUsd : basis === 'tokens' ? cur.tokens : cur.steps;
        const weight = denom > 0 ? val / denom : 0;
        extraForList.push({
          id: mid,
          name: prevMeta?.name || memberMetaById.get(mid)?.name || mid,
          quotaPct: prevMeta?.quotaPct ?? null,
          poolUsedPct: cur.poolUsedPct != null ? cur.poolUsedPct : roundPct(effectiveAttributedPct * weight),
          usageSharePct: roundPct(weight * 100),
          usd: roundUsd(cur.displayUsd),
          weightUsd: roundUsd(cur.weightUsd),
          tokens: cur.tokens,
          steps: cur.steps,
        });
      }
    } else {
      for (const m of members) {
        const prev = storedById.get(m.id) || null;
        const entry = {
          poolUsedPct: roundPct(Number(prev?.poolUsedPct) || 0),
          usageSharePct: roundPct(Number(prev?.usageSharePct) || 0),
          usd: roundUsd(Number(prev?.usd) || 0),
          weightUsd: roundUsd(Number(prev?.weightUsd ?? prev?.usd) || 0),
          tokens: Math.max(0, Math.floor(Number(prev?.tokens) || 0)),
          steps: Math.max(0, Math.floor(Number(prev?.steps) || 0)),
          prevQuotaPct: prev?.quotaPct ?? null,
          neutral: false,
        };
        entry.neutral = isNewcomerAfterCycle(m, cycleResetAt, { [m.id]: entry }, storedById);
        byMember[m.id] = entry;
      }
    }

    const finalTotalUsd = hasReconciliationChange ? reconciledTotalDisplayUsd : snapTotalDisplayUsd;
    const finalTotalWeightUsd = hasReconciliationChange ? reconciledTotalWeightUsd : snapTotalWeightUsd;
    const finalTotalTokens = hasReconciliationChange
      ? Math.max(snapTotalTokens, reconciledTotalTokens)
      : snapTotalTokens;
    const finalTotalSteps = hasReconciliationChange
      ? Math.max(snapTotalSteps, reconciledTotalSteps)
      : snapTotalSteps;

    return {
      available: true,
      kind: 'snapshot',
      isRelativeOnly: false,
      segmentCount,
      planTier,
      cycleStartMs,
      cycleResetAt,
      sealedAt: Number(snap.sealed_at) || cycleResetAt,
      remainingPct: roundPct(Number(snap.remaining_pct) || 0),
      consumedPct,
      attributedConsumedPct: effectiveAttributedPct,
      totalUsd: finalTotalUsd,
      totalWeightUsd: finalTotalWeightUsd,
      totalTokens: finalTotalTokens,
      totalSteps: finalTotalSteps,
      byMember,
      members: buildOrderedMemberList(byMember, extraForList),
      suggestedQuotas: suggestForScope(poolKey, byMember, {
        cycleEndMs: cycleResetAt,
        storedById,
        segmentCount,
      }),
    };
  };

  const resolveLiveEmpiricalRate = (poolKey) => {
    const poolInfo = board?.summary?.subscriptionPools?.[poolKey] || null;
    const attrPct = Number(poolInfo?.attributedConsumedPct);
    if (!poolInfo?.available || !Number.isFinite(attrPct) || attrPct < 5) return null;
    const boardMembers = Array.isArray(board?.members) ? board.members : [];
    let sumWeightUsd = 0;
    for (const bm of boardMembers) {
      sumWeightUsd += Number(bm?.subscriptionUsage?.[poolKey]?.memberUsd) || 0;
    }
    return sumWeightUsd > 0 ? sumWeightUsd / attrPct : null;
  };

  const buildPreviousPool = (poolKey, winId) => {
    const snap = sealedRows.find((r) => r.pool === poolKey) || null;
    if (snap) {
      return buildPoolFromSealedRow(snap, poolKey, { allowLateBackfill: true });
    }

    // Day-1 fallback: no sealed weekly snapshot exists for this pool yet.
    const livePool = board?.summary?.subscriptionPools?.[poolKey] || null;
    const planTier = String(board?.masterSubscriptionQuota?.planTier || '');
    const refEndMs =
      livePool?.available && Number.isSafeInteger(livePool.cycleStartMs)
        ? livePool.cycleStartMs
        : computeLocalWeekStartMs(now, settings.timezoneOffsetMin);
    const refStartMs = refEndMs - 7 * DAY_MS;
    const allKnownIds = new Set(memberMetaById.keys());
    const fallbackAgg = aggregatePoolBucketsInWindow({
      buckets,
      memberIdSet: allKnownIds.size > 0 ? allKnownIds : activeIdSet,
      poolKey,
      startMs: refStartMs,
      endMs: refEndMs,
      strictResetCapMs: livePool?.available ? refEndMs + (livePool.cycleFloorAt ? 1 : 0) : null,
      settings,
    });
    const basis =
      fallbackAgg.totalWeightUsd > 0
        ? 'weightUsd'
        : fallbackAgg.totalTokens > 0
          ? 'tokens'
          : 'steps';
    const denom =
      basis === 'weightUsd'
        ? fallbackAgg.totalWeightUsd
        : basis === 'tokens'
          ? fallbackAgg.totalTokens
          : fallbackAgg.totalSteps;
    if (!(denom > 0)) return buildEmptyPoolHistory();

    const poolChangeRow = (poolChanges || []).find((r) => r && r.pool === winId) || null;
    const baselineRate =
      parseValidatedBaselineUsdPerPct(poolChangeRow, { planTier, members }) ||
      resolveLiveEmpiricalRate(poolKey);
    const poolTotalCredits = Math.max(0, Number(settings.poolTotalCredits) || 0);
    const creditsPerUsd = Math.max(1, Number(settings.creditsPerUsd) || 100);
    let estConsumedPct = 0;
    let hasMeasuredRate = false;
    if (baselineRate && fallbackAgg.totalWeightUsd > 0) {
      hasMeasuredRate = true;
      estConsumedPct = Math.min(100, roundPct(fallbackAgg.totalWeightUsd / baselineRate));
    } else if (poolTotalCredits > 0 && fallbackAgg.totalDisplayUsd > 0) {
      hasMeasuredRate = true;
      estConsumedPct = Math.min(
        100,
        roundPct(((fallbackAgg.totalDisplayUsd * creditsPerUsd) / poolTotalCredits) * 100),
      );
    } else if (fallbackAgg.totalWeightUsd > 0) {
      // Scale conservatively against the tier's weekly sanity floor so a $0.02 test prompt
      // never fabricates a 100% pool wipeout or slams a light tester to the 5% floor.
      const tierFullPoolUsd = Math.max(
        1.5,
        resolveMinUnattributedCycleUsd(planTier, poolKey, 100),
      );
      estConsumedPct = Math.min(100, roundPct((fallbackAgg.totalWeightUsd / tierFullPoolUsd) * 100));
    } else if (fallbackAgg.totalTokens > 0) {
      estConsumedPct = Math.min(100, roundPct((fallbackAgg.totalTokens / 1_000_000) * 100));
    } else {
      estConsumedPct = Math.min(100, roundPct((fallbackAgg.totalSteps / 100) * 100));
    }

    const byMember = {};
    const extraForList = [];
    for (const m of members) {
      const cur = fallbackAgg.byMember.get(m.id) || { displayUsd: 0, weightUsd: 0, tokens: 0, steps: 0 };
      const val =
        basis === 'weightUsd' ? cur.weightUsd : basis === 'tokens' ? cur.tokens : cur.steps;
      const weight = denom > 0 ? val / denom : 0;
      const entry = {
        poolUsedPct: roundPct(estConsumedPct * weight),
        usageSharePct: roundPct(weight * 100),
        usd: roundUsd(cur.displayUsd),
        weightUsd: roundUsd(cur.weightUsd),
        tokens: cur.tokens,
        steps: cur.steps,
        prevQuotaPct: null,
        neutral: false,
      };
      entry.neutral = isNewcomerAfterCycle(m, refEndMs, { [m.id]: entry }, null);
      byMember[m.id] = entry;
    }
    for (const [mid, cur] of fallbackAgg.byMember.entries()) {
      if (activeIdSet.has(mid)) continue;
      const val =
        basis === 'weightUsd' ? cur.weightUsd : basis === 'tokens' ? cur.tokens : cur.steps;
      const weight = denom > 0 ? val / denom : 0;
      extraForList.push({
        id: mid,
        poolUsedPct: roundPct(estConsumedPct * weight),
        usageSharePct: roundPct(weight * 100),
        usd: roundUsd(cur.displayUsd),
        weightUsd: roundUsd(cur.weightUsd),
        tokens: cur.tokens,
        steps: cur.steps,
      });
    }

    return {
      available: true,
      kind: 'buckets_7d',
      isRelativeOnly: !hasMeasuredRate,
      segmentCount: 1,
      cycleStartMs: refStartMs,
      cycleResetAt: refEndMs,
      sealedAt: refEndMs,
      remainingPct: hasMeasuredRate ? roundPct(Math.max(0, 100 - estConsumedPct)) : null,
      consumedPct: estConsumedPct,
      attributedConsumedPct: estConsumedPct,
      totalUsd: fallbackAgg.totalDisplayUsd,
      totalWeightUsd: fallbackAgg.totalWeightUsd,
      totalTokens: fallbackAgg.totalTokens,
      totalSteps: fallbackAgg.totalSteps,
      byMember,
      members: buildOrderedMemberList(byMember, extraForList),
      suggestedQuotas: suggestForScope(poolKey, byMember, { cycleEndMs: refEndMs }),
    };
  };

  const combineTotalFromPools = (poolsObj, fallbackAgg = null, { cycleEndMs = null } = {}) => {
    const availablePools = [poolsObj.gemini, poolsObj.thirdParty].filter(
      (p) => p && p.available,
    );
    const measuredPools = availablePools.filter((p) => !p.isRelativeOnly);
    const activePools = availablePools.filter(
      (p) =>
        Number(p.consumedPct) > 0 ||
        Number(p.totalUsd) > 0 ||
        Number(p.totalTokens) > 0 ||
        Number(p.totalSteps) > 0,
    );
    const anyAvailable = availablePools.length > 0;
    const isRelativeOnly = measuredPools.length === 0 && activePools.length > 0;

    if (activePools.length > 0) {
      // Include all available pools (both measured snapshots and scaled buckets_7d rollups,
      // plus 0%-used sibling subscription pools) so staggered-reset weeks never drop a pool
      // and moving a second available pool from 0% to 0.1% never creates a 2x cliff.
      const denomPools = availablePools;
      const byMember = {};
      let sumUsd = 0;
      let sumWeightUsd = 0;
      for (const m of members) {
        const avgPoolUsed =
          denomPools.reduce(
            (s, p) =>
              s +
              (Number(p.byMember?.[m.id]?.poolUsedPct) || 0) /
                Math.max(1, Number(p.segmentCount) || 1),
            0,
          ) / denomPools.length;
        const mUsd = roundUsd(
          denomPools.reduce((s, p) => s + (Number(p.byMember?.[m.id]?.usd) || 0), 0),
        );
        const mWeightUsd = roundUsd(
          denomPools.reduce(
            (s, p) => s + (Number(p.byMember?.[m.id]?.weightUsd ?? p.byMember?.[m.id]?.usd) || 0),
            0,
          ),
        );
        const mTokens = denomPools.reduce(
          (s, p) => s + Math.max(0, Math.floor(Number(p.byMember?.[m.id]?.tokens) || 0)),
          0,
        );
        const mSteps = denomPools.reduce(
          (s, p) => s + Math.max(0, Math.floor(Number(p.byMember?.[m.id]?.steps) || 0)),
          0,
        );
        const allNeutral = denomPools.every((p) => Boolean(p.byMember?.[m.id]?.neutral));
        sumUsd += mUsd;
        sumWeightUsd += mWeightUsd;
        byMember[m.id] = {
          poolUsedPct: roundPct(avgPoolUsed),
          usageSharePct: 0,
          usd: mUsd,
          weightUsd: mWeightUsd,
          tokens: mTokens,
          steps: mSteps,
          neutral: allNeutral,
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
        denomPools.reduce((s, p) => s + (Number(p.attributedConsumedPct ?? p.consumedPct) || 0), 0) /
          denomPools.length,
      );
      return {
        available: true,
        isRelativeOnly,
        consumedPct: avgConsumed,
        totalUsd: roundUsd(sumUsd),
        totalWeightUsd: roundUsd(sumWeightUsd),
        byMember,
        suggestedQuotas: computeInverseQuotaAllocation(
          members.map((m) => ({
            id: m.id,
            excludedZero: isExcludedZero(m, 'total'),
            neutral: Boolean(byMember[m.id]?.neutral),
            usedPct: Number(byMember[m.id]?.poolUsedPct ?? 0),
          })),
          5,
        ),
      };
    }

    if (fallbackAgg && (fallbackAgg.totalWeightUsd > 0 || fallbackAgg.totalTokens > 0 || fallbackAgg.totalSteps > 0)) {
      const basis =
        fallbackAgg.totalWeightUsd > 0
          ? 'weightUsd'
          : fallbackAgg.totalTokens > 0
            ? 'tokens'
            : 'steps';
      const denom =
        basis === 'weightUsd'
          ? fallbackAgg.totalWeightUsd
          : basis === 'tokens'
            ? fallbackAgg.totalTokens
            : fallbackAgg.totalSteps;
      const poolTotalCredits = Math.max(0, Number(settings.poolTotalCredits) || 0);
      const creditsPerUsd = Math.max(1, Number(settings.creditsPerUsd) || 100);
      const hasCreditsScale = poolTotalCredits > 0 && fallbackAgg.totalDisplayUsd > 0;
      const estConsumedPct = hasCreditsScale
        ? Math.min(100, roundPct(((fallbackAgg.totalDisplayUsd * creditsPerUsd) / poolTotalCredits) * 100))
        : fallbackAgg.totalWeightUsd > 0
          ? Math.min(100, roundPct((fallbackAgg.totalWeightUsd / 6.0) * 100))
          : fallbackAgg.totalTokens > 0
            ? Math.min(100, roundPct((fallbackAgg.totalTokens / 1_000_000) * 100))
            : Math.min(100, roundPct((fallbackAgg.totalSteps / 100) * 100));
      const byMember = {};
      for (const m of members) {
        const cur = fallbackAgg.byMember.get(m.id) || { displayUsd: 0, weightUsd: 0, tokens: 0, steps: 0 };
        const val =
          basis === 'weightUsd' ? cur.weightUsd : basis === 'tokens' ? cur.tokens : cur.steps;
        const weight = denom > 0 ? val / denom : 0;
        const entry = {
          poolUsedPct: roundPct(estConsumedPct * weight),
          usageSharePct: roundPct(weight * 100),
          usd: roundUsd(cur.displayUsd),
          weightUsd: roundUsd(cur.weightUsd),
          tokens: cur.tokens,
          steps: cur.steps,
          neutral: false,
        };
        entry.neutral = isNewcomerAfterCycle(m, cycleEndMs, { [m.id]: entry }, null);
        byMember[m.id] = entry;
      }
      return {
        available: true,
        isRelativeOnly: !hasCreditsScale,
        consumedPct: estConsumedPct,
        totalUsd: fallbackAgg.totalDisplayUsd,
        totalWeightUsd: fallbackAgg.totalWeightUsd,
        byMember,
        suggestedQuotas: suggestForScope('total', byMember, { cycleEndMs }),
      };
    }

    if (anyAvailable) {
      const byMember = {};
      for (const m of members) {
        byMember[m.id] = { poolUsedPct: 0, usageSharePct: 0, usd: 0, neutral: false };
      }
      return {
        available: true,
        isRelativeOnly: false,
        consumedPct: 0,
        totalUsd: 0,
        byMember,
        suggestedQuotas: suggestForScope('total', byMember, { cycleEndMs }),
      };
    }

    return {
      available: false,
      isRelativeOnly: false,
      consumedPct: 0,
      totalUsd: 0,
      byMember: {},
      suggestedQuotas: suggestForScope('total', {}, { cycleEndMs }),
    };
  };

  const prevPools = {
    gemini: buildPreviousPool('gemini', 'gemini-weekly'),
    thirdParty: buildPreviousPool('thirdParty', '3p-weekly'),
  };
  let prevFallbackAll = null;
  const prevFallbackEndMs = computeLocalWeekStartMs(now, settings.timezoneOffsetMin);
  if (!prevPools.gemini.available && !prevPools.thirdParty.available) {
    prevFallbackAll = aggregatePoolBucketsInWindow({
      buckets,
      memberIdSet: activeIdSet,
      poolKey: null,
      startMs: prevFallbackEndMs - 7 * DAY_MS,
      endMs: prevFallbackEndMs,
      settings,
    });
  }
  const prevStarts = [prevPools.gemini.cycleStartMs, prevPools.thirdParty.cycleStartMs].filter(
    (x) => Number.isFinite(x) && x > 0,
  );
  const prevEnds = [prevPools.gemini.cycleResetAt, prevPools.thirdParty.cycleResetAt].filter(
    (x) => Number.isFinite(x) && x > 0,
  );
  const prevWindowEndMs = prevEnds.length ? Math.max(...prevEnds) : prevFallbackEndMs;
  const prevTotal = combineTotalFromPools(prevPools, prevFallbackAll, { cycleEndMs: prevWindowEndMs });
  const prevKind =
    prevPools.gemini.kind === 'snapshot' || prevPools.thirdParty.kind === 'snapshot'
      ? 'snapshot'
      : prevTotal.available
        ? 'buckets_7d'
        : null;
  const previous = {
    available: Boolean(
      prevTotal.available || prevPools.gemini.available || prevPools.thirdParty.available,
    ),
    kind: prevKind,
    windowStartMs: prevStarts.length ? Math.min(...prevStarts) : (prevTotal.available ? prevFallbackEndMs - 7 * DAY_MS : null),
    windowEndMs: prevEnds.length ? Math.max(...prevEnds) : (prevTotal.available ? prevFallbackEndMs : null),
    pools: prevPools,
    total: prevTotal,
  };

  // Current in-progress cycle
  const liveSnapshot = (poolKey, resetAt) => (snapshotRows || []).find(r =>
    r?.pool === poolKey && r.sealed_at == null &&
    Math.abs(Number(r.cycle_reset_at) - resetAt) <= SAME_CYCLE_WINDOW_MS);
  const hasPoolLiveActivity = (poolKey) => {
    const poolInfo = board?.summary?.subscriptionPools?.[poolKey] || null;
    if (!poolInfo?.available) return false;
    if (liveSnapshot(poolKey, poolInfo.resetAt)?.segments_json) return true;
    if (roundPct(Math.max(0, Number(poolInfo.consumedPct) || 0)) > 0) return true;
    const boardMembers = Array.isArray(board?.members) ? board.members : [];
    const boardById = new Map(boardMembers.map((m) => [m.id, m]));
    for (const m of members) {
      const sp = boardById.get(m.id)?.subscriptionUsage?.[poolKey] || null;
      if ((Number(sp?.memberUsd) || 0) > 0 || (Number(sp?.memberTokens) || 0) > 0 || (Number(sp?.memberSteps) || 0) > 0) {
        return true;
      }
    }
    return false;
  };
  const anyCurrentPoolActive = hasPoolLiveActivity('gemini') || hasPoolLiveActivity('thirdParty');

  const buildCurrentPool = (poolKey) => {
    const poolInfo = board?.summary?.subscriptionPools?.[poolKey] || null;
    if (!poolInfo?.available || !anyCurrentPoolActive) return buildEmptyPoolHistory();
    const liveResetAt = Number(poolInfo.resetAt) || null;
    const liveSnapRow = liveResetAt ? liveSnapshot(poolKey, liveResetAt) : null;
    const bankedSegments = liveSnapRow ? parseSegmentsJson(liveSnapRow.segments_json).banked : [];
    const segmentCount = 1 + bankedSegments.length;
    const bankedSharesById = new Map(sumSegmentMemberShares(bankedSegments).map((s) => [s.id, s]));
    const sumBanked = (fn) => bankedSegments.reduce((acc, g) => acc + (Number(fn(g)) || 0), 0);

    const boardMembers = Array.isArray(board?.members) ? board.members : [];
    const boardById = new Map(boardMembers.map((m) => [m.id, m]));
    let liveDisplayUsd = 0;
    let liveWeightUsd = 0;
    let liveTokens = 0;
    let liveSteps = 0;
    for (const m of members) {
      const sp = boardById.get(m.id)?.subscriptionUsage?.[poolKey] || null;
      liveWeightUsd += Number(sp?.memberUsd) || 0;
      liveDisplayUsd += Number(sp?.memberDisplayUsd ?? sp?.memberUsd) || 0;
      liveTokens += Math.max(0, Math.floor(Number(sp?.memberTokens) || 0));
      liveSteps += Math.max(0, Math.floor(Number(sp?.memberSteps) || 0));
    }
    liveDisplayUsd = roundUsd(liveDisplayUsd);
    liveWeightUsd = roundUsd(liveWeightUsd);
    const liveConsumedPct = roundPct(Math.max(0, Number(poolInfo.consumedPct) || 0));
    const liveAttributedPct = roundPct(
      Math.max(0, Number(poolInfo.attributedConsumedPct ?? liveConsumedPct) || 0),
    );
    const consumedPct = roundPct(sumBanked((g) => g.consumedPct) + liveConsumedPct);
    const attributedConsumedPct = roundPct(sumBanked((g) => g.attributedConsumedPct) + liveAttributedPct);
    const totalDisplayUsd = roundUsd(sumBanked((g) => g.totalUsd) + liveDisplayUsd);
    const totalWeightUsd = roundUsd(sumBanked((g) => g.totalWeightUsd) + liveWeightUsd);
    const totalTokens = Math.max(0, Math.floor(sumBanked((g) => g.totalTokens)) + liveTokens);
    const totalSteps = Math.max(0, Math.floor(sumBanked((g) => g.totalSteps)) + liveSteps);

    const liveBasis = liveWeightUsd > 0 ? 'weightUsd' : liveTokens > 0 ? 'tokens' : 'steps';
    const liveDenom =
      liveBasis === 'weightUsd' ? liveWeightUsd : liveBasis === 'tokens' ? liveTokens : liveSteps;
    const totalBasis = totalWeightUsd > 0 ? 'weightUsd' : totalTokens > 0 ? 'tokens' : 'steps';
    const totalDenom =
      totalBasis === 'weightUsd' ? totalWeightUsd : totalBasis === 'tokens' ? totalTokens : totalSteps;

    const byMember = {};
    for (const m of members) {
      const sp = boardById.get(m.id)?.subscriptionUsage?.[poolKey] || null;
      const bShare = bankedSharesById.get(m.id) || null;
      const mLiveWeightUsd = roundUsd(sp?.memberUsd || 0);
      const mLiveDisplayUsd = roundUsd(sp?.memberDisplayUsd ?? sp?.memberUsd ?? 0);
      const mLiveTokens = Math.max(0, Math.floor(Number(sp?.memberTokens) || 0));
      const mLiveSteps = Math.max(0, Math.floor(Number(sp?.memberSteps) || 0));
      const liveVal =
        liveBasis === 'weightUsd' ? mLiveWeightUsd : liveBasis === 'tokens' ? mLiveTokens : mLiveSteps;
      const liveWeight = liveDenom > 0 ? liveVal / liveDenom : 0;
      const livePoolUsed =
        sp?.memberPoolPct != null
          ? roundPct(sp.memberPoolPct)
          : roundPct(liveAttributedPct * liveWeight);

      const mPoolUsed = roundPct((Number(bShare?.poolUsedPct) || 0) + livePoolUsed);
      const mDisplayUsd = roundUsd((Number(bShare?.usd) || 0) + mLiveDisplayUsd);
      const mWeightUsd = roundUsd((Number(bShare?.weightUsd) || 0) + mLiveWeightUsd);
      const mTokens = Math.max(0, Math.floor(Number(bShare?.tokens) || 0)) + mLiveTokens;
      const mSteps = Math.max(0, Math.floor(Number(bShare?.steps) || 0)) + mLiveSteps;
      const totVal =
        totalBasis === 'weightUsd' ? mWeightUsd : totalBasis === 'tokens' ? mTokens : mSteps;
      const totWeight = totalDenom > 0 ? totVal / totalDenom : 0;
      byMember[m.id] = {
        poolUsedPct: mPoolUsed,
        usageSharePct: roundPct(totWeight * 100),
        usd: mDisplayUsd,
        weightUsd: mWeightUsd,
        tokens: mTokens,
        steps: mSteps,
        prevQuotaPct: sp?.quotaPct ?? null,
        neutral: false,
      };
    }

    const extraBanked = [];
    for (const [mid, bShare] of bankedSharesById.entries()) {
      if (activeIdSet.has(mid)) continue;
      const totVal =
        totalBasis === 'weightUsd'
          ? bShare.weightUsd
          : totalBasis === 'tokens'
            ? bShare.tokens
            : bShare.steps;
      extraBanked.push({
        ...bShare,
        usageSharePct: totalDenom > 0 ? roundPct((totVal / totalDenom) * 100) : 0,
      });
    }

    const liveStartMs = Number(poolInfo.cycleFloorAt) || Number(poolInfo.cycleStartMs) || null;
    const canonicalStartMs = bankedSegments.length
      ? Math.min(
          ...(liveStartMs ? [liveStartMs] : []),
          ...bankedSegments.map((g) => Number(g.cycleStartMs)).filter((v) => v > 0),
        )
      : liveStartMs;

    return {
      available: true,
      kind: 'current',
      isRelativeOnly: false,
      segmentCount,
      planTier: String(board?.masterSubscriptionQuota?.planTier || ''),
      cycleStartMs: Number.isFinite(canonicalStartMs) && canonicalStartMs > 0 ? canonicalStartMs : null,
      cycleResetAt: liveResetAt,
      sealedAt: null,
      remainingPct: roundPct(Number(poolInfo.remainingPct) || 0),
      consumedPct,
      attributedConsumedPct,
      totalUsd: totalDisplayUsd,
      totalWeightUsd,
      totalTokens,
      totalSteps,
      byMember,
      members: buildOrderedMemberList(byMember, extraBanked),
      suggestedQuotas: suggestForScope(poolKey, byMember, { segmentCount }),
    };
  };

  const curPools = {
    gemini: buildCurrentPool('gemini'),
    thirdParty: buildCurrentPool('thirdParty'),
  };
  let curFallbackAll = null;
  let curFallbackWeekStart = null;
  if (!curPools.gemini.available && !curPools.thirdParty.available) {
    curFallbackWeekStart = computeLocalWeekStartMs(now, settings.timezoneOffsetMin);
    curFallbackAll = aggregatePoolBucketsInWindow({
      buckets,
      memberIdSet: activeIdSet,
      poolKey: null,
      startMs: curFallbackWeekStart,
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
    kind:
      curPools.gemini.available || curPools.thirdParty.available
        ? 'current'
        : curTotal.available
          ? 'buckets_7d'
          : null,
    windowStartMs: curStarts.length
      ? Math.min(...curStarts)
      : curTotal.available
        ? curFallbackWeekStart
        : null,
    windowEndMs: curEnds.length
      ? Math.max(...curEnds)
      : curTotal.available && curFallbackWeekStart
        ? curFallbackWeekStart + 7 * DAY_MS
        : null,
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

  // Build multi-week episodes archive (newest first) for Settings -> "历史用量快照".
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
    const starts = [gPool.cycleStartMs, cPool.cycleStartMs].filter((x) => Number.isFinite(x) && x > 0);
    const ends = [gPool.cycleResetAt, cPool.cycleResetAt].filter((x) => Number.isFinite(x) && x > 0);
    const epEndMs = ends.length ? Math.max(...ends) : ep.anchorResetAt;
    const epTotal = combineTotalFromPools(epPools, null, { cycleEndMs: epEndMs });
    return {
      id: `snap:${ep.anchorResetAt}`,
      isCurrent: false,
      kind: 'snapshot',
      windowStartMs: starts.length ? Math.min(...starts) : null,
      windowEndMs: epEndMs,
      planTier: gPool.planTier || cPool.planTier || '',
      pools: epPools,
      total: epTotal,
    };
  });

  if (sealedEpisodes.length > 0) {
    for (const ep of sealedEpisodes.slice(0, 25)) {
      episodes.push(ep);
    }
  } else if (previous.available && previous.kind === 'buckets_7d') {
    // Day-1 upgrade convenience: surface the single prior 7-day rollup already computed in memory
    // from the loaded 15d bucket window without scanning multi-month historical D1 tables.
    episodes.push({
      id: `bk:${previous.windowEndMs || now}`,
      isCurrent: false,
      kind: 'buckets_7d',
      windowStartMs: previous.windowStartMs,
      windowEndMs: previous.windowEndMs,
      planTier: '',
      pools: prevPools,
      total: prevTotal,
    });
  }

  return {
    defaultPeriod,
    periods: { previous, current },
    recentCycles,
    episodes,
  };
}

import { weeklyStartAt } from '../quota-boundary.mjs';
import { quotaWindowProblem, QUOTA_STALE_MS } from '../../../core/src/quota-windows.mjs';
import { DAY_MS, HOUR_MS, roundPct, roundUsd } from './pricing-format.mjs';

// These are planning figures only. No estimate feeds allocation, policy or alerts.
// Pace tracks the whole shared balance, whereas unit costs require attribution.
export function weeklyForecast({ info, totals, meta, quota, now }) {
  const { resetAt, cycleFloorAt, pool } = info;
  const startAt = weeklyStartAt(resetAt, cycleFloorAt, now) || null;
  const observedAt = quota.windowObservedAt?.[pool] || quota.observedAt || null;
  const attributed = meta.attributedConsumedPct;
  const result = { startAt, observedAt, coveragePct: null, dailyPct: null, projectedPct: null,
    exhaustionAt: null, aheadMs: null, capacity: null, reason: null };
  const problem = quotaWindowProblem(quota, pool);
  if (problem) return { ...result, reason: problem };
  if (!(observedAt > 0) || now - observedAt > QUOTA_STALE_MS || observedAt > now + 60_000) {
    return { ...result, reason: 'stale-quota' };
  }
  if (!startAt || !resetAt || resetAt <= now) return { ...result, reason: 'unknown-reset' };
  if (info.dropPct < 0 && !(cycleFloorAt && info.previousAt && cycleFloorAt >= info.previousAt)) {
    return { ...result, reason: 'rebound' };
  }
  const elapsed = now - startAt;
  if (Math.min(now, observedAt) - startAt < 6 * HOUR_MS || meta.consumed < 5) return { ...result, reason: 'small-sample' };
  const dailyPct = meta.consumed * DAY_MS / elapsed;
  const projected = meta.consumed * (resetAt - startAt) / elapsed;
  result.dailyPct = roundPct(dailyPct);
  result.projectedPct = roundPct(Math.min(100, projected));
  if (projected > 100) {
    result.exhaustionAt = Math.round(startAt + 100 * elapsed / meta.consumed);
    result.aheadMs = resetAt - result.exhaustionAt;
  }
  if (info.reason || meta.pendingCoveragePct > 0) {
    return { ...result, reason: info.reason || 'coverage' };
  }
  if (meta.unattributedSuspected && !meta.unattributedPct) {
    return { ...result, reason: 'low-report-rate' };
  }
  // Within the reading's hour a later cumulative counter may include new
  // turns. Allow for upload latency, but never price a long unmatched tail.
  if (totals.latestInHourUpdate > observedAt + 5 * 60_000) return { ...result, reason: 'newer-usage' };
  if (!(attributed >= 5 && totals.usd > 0 && totals.displayUsd > 0)) return { ...result, reason: 'small-sample' };
  // Never round a sub-threshold sample up to the displayed 80% cutoff.
  result.coveragePct = Math.floor(1000 * attributed / meta.consumed + 1e-9) / 10;
  if (result.coveragePct < 80) return { ...result, reason: 'low-coverage' };
  result.capacity = {
    referenceUsdPerPct: roundUsd(totals.displayUsd / attributed),
    weightedUsdPerPct: roundUsd(totals.usd / attributed),
    referenceUsd: roundUsd(totals.displayUsd * 100 / attributed),
    weightedUsd: roundUsd(totals.usd * 100 / attributed),
    tokens: Math.round(totals.tokens * 100 / attributed),
  };
  return result;
}

export function memberWeeklyBudget(forecast, quotaPct, usedPct, daysLeft) {
  if (!forecast?.capacity || usedPct == null || !(daysLeft > 0) || !(quotaPct > 0)) return null;
  const remaining = Math.max(0, quotaPct - usedPct);
  const daily = remaining / Math.max(1, daysLeft);
  return { remainingPct: roundPct(remaining), dailyPct: roundPct(daily),
    dailyWeightedUsd: roundUsd(forecast.capacity.weightedUsd * daily / 100) };
}

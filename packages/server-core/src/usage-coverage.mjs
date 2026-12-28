// Each percentage belongs to its own provider reset window. Keep its last change
// so another device can catch up without chasing identical quota observations.
import { usageAfterFloor, weeklyStartAt, weeklyUsageFloor } from './quota-boundary.mjs';
import { quotaWindowProblem } from '../../core/src/quota-windows.mjs';
import { ARCHIVED_DEVICE_ID, formatShortDeviceTag } from './http-utils.mjs';

const HOUR = 3_600_000;
const RESET_TOLERANCE = 10 * 60_000;
// Allow upstream resetAt jitter (+/-15 min across two cycles) and DST spring-forward (167h week)
// while remaining >166 hours away from a same-cycle sample (-168h).
const ADJACENT_RESET_EARLY_TOLERANCE = 75 * 60_000;
const baselineInvalidatedAtExpr = (col = 'baseline_json') => `CASE
  WHEN NOT json_valid(${col}) THEN 0
  WHEN json_type(${col}, '$.invalidatedAt') = 'integer'
    AND json_extract(${col}, '$.invalidatedAt') BETWEEN 1 AND 8640000000000000
  THEN json_extract(${col}, '$.invalidatedAt')
  ELSE 0 END`;
const windows = [
  ['gemini-weekly', 'gemini', 'weekly', 168], ['3p-weekly', 'thirdParty', 'weekly', 168],
  ['gemini-5h', 'gemini', 'fiveHour', 5], ['3p-5h', 'thirdParty', 'fiveHour', 5],
];
const sameReset = (a, b) => (!a && !b) || (a && b && Math.abs(a - b) <= RESET_TOLERANCE);

export function acceptedCoverage(body, { accountStatus, count, blocked, now }) {
  const at = body.usageThroughAt;
  if (!Number.isSafeInteger(at) || at <= 0 || at !== body.syncedAt || at > now + 300_000 ||
      !Array.isArray(body.buckets) || count !== body.buckets.length || blocked ||
      !Number.isFinite(body.lookbackDays) || body.lookbackDays < 7 || !['verified', 'unbound', 'mismatch'].includes(accountStatus)) return null;
  if (accountStatus !== 'mismatch' &&
      !['dbFiles', 'allTimeSteps', 'allTimeTokens'].every((k) => Number.isSafeInteger(body.odometer?.[k]) && body.odometer[k] >= 0)) return null;
  return Math.min(at, now);
}

// Only administrative / re-baseline changes need this schema check. Keep the reset in the same batch as the edit.
export async function invalidateWeeklyBaselines(db, stmts, now) {
  let columns = [];
  try {
    columns = (await db.all('PRAGMA table_info(quota_pool_changes)')) || [];
  } catch {
    return;
  }
  if (columns.some(c => c.name === 'baseline_json')) stmts.push({
    // Compare at commit time: an older admin request may finish last. Keep only the
    // timestamp, never the rate, and ignore malformed or out-of-range date values.
    sql: `UPDATE quota_pool_changes SET baseline_json = json_object('invalidatedAt', max(CAST(? AS INTEGER), ${baselineInvalidatedAtExpr('baseline_json')}))
          WHERE pool IN ('gemini-weekly', '3p-weekly')`,
    params: [now],
  });
}

function readBaseline(row) {
  if (!row?.baseline_json) return null;
  try {
    return JSON.parse(row.baseline_json);
  } catch {
    return null;
  }
}

export function previousWeeklyRate(row, info, planTier, members) {
  if (!info.resetAt || !sameReset(row?.reset_at, info.resetAt)) return null;
  const sample = readBaseline(row);
  if (!sample || !planTier || sample.planTier !== planTier || !Number.isSafeInteger(sample.resetAt) || sample.resetAt <= 0 ||
      !Number.isFinite(sample.usdPerPct) || sample.usdPerPct <= 0 ||
      JSON.stringify(sample.memberIds) !== JSON.stringify(members.map(m => m.id).sort())) return null;

  // Compare exact reset times, not hour-rounded bucket boundaries. Allow upstream jitter,
  // DST spring-forward, and idle time, while rejecting same-cycle (-168h) or skipped-week samples.
  const idle = info.resetAt - 168 * HOUR - sample.resetAt;
  return idle >= -ADJACENT_RESET_EARLY_TOLERANCE && idle < 168 * HOUR - RESET_TOLERANCE ? sample.usdPerPct : null;
}

export async function recordPoolChanges(db, before, after) {
  if (!after?.configured) return;
  const saved = await db.all('SELECT * FROM quota_pool_changes');
  const updates = [];
  const midUpdates = [];
  const legacyUpdates = [];
  for (const [pool, family, period, hours] of windows) {
    const prev = before?.[family];
    const next = after[family];
    const pct = next?.[period + 'Pct'];
    if (pct == null || quotaWindowProblem(after, pool)) continue;
    const reset = next[period + 'ResetAt'] || null;
    const prevPct = prev?.[period + 'Pct'];
    const prevReset = prev?.[period + 'ResetAt'];
    const at = after.windowObservedAt?.[pool] || after.observedAt;
    const prevAt = before?.windowObservedAt?.[pool] || before?.observedAt;
    // A reset may synthesize 100% between observations. Only compare measured values.
    const prior = saved.find((row) => row.pool === pool);
    // A delayed observation must not invalidate a sample accepted after the read above.
    const baseline = readBaseline(prior);
    const tier = baseline?.planTier || before?.planTier;
    const tierChanged = tier && after.planTier && tier !== after.planTier;
    const rebound = prior && sameReset(prior.reset_at, reset) && pct > prior.remaining_pct + 0.5;
    const invalidate = period === 'weekly' && prior && 'baseline_json' in prior &&
      (tierChanged || rebound) && at > (baseline?.invalidatedAt || 0);
    // Commit-time monotonicity guard: an older concurrent `recordCoveredWatermarks` (< at)
    // must not block a newer rebound/tier-switch invalidation, while any newer observation,
    // newer coverage checkpoint, or newer admin invalidation (>= at) stays protected.
    const guard = `quota_pool_changes.observed_at < ? AND coalesce(quota_pool_changes.covered_at, 0) < ? AND (${baselineInvalidatedAtExpr('quota_pool_changes.baseline_json')}) < ?`;
    const guardParams = invalidate ? [at, at, at] : [];
    // A plan-only change must not move the last-drop clock that devices are catching up to.
    if (invalidate && prior.remaining_pct === pct && sameReset(prior.reset_at, reset)) {
      const stmt = {
        sql: `UPDATE quota_pool_changes SET baseline_json = ? WHERE pool = ? AND ${guard}`,
        params: [JSON.stringify({ invalidatedAt: at }), pool, ...guardParams],
      };
      updates.push(stmt);
      midUpdates.push(stmt);
      continue;
    }
    // A rejected invalidation must not block a valid balance change or weekly reset.
    const rateUpdate = invalidate ? `, baseline_json = CASE WHEN ${guard} THEN ? ELSE baseline_json END` : '';
    const isManualSource = (after.windowSource?.[pool] || after.source) === 'manual';
    const measuredBefore = !prior || (prior.remaining_pct === prevPct && sameReset(prior.reset_at, prevReset));
    const comparable = measuredBefore && prevPct != null && prevPct > pct && prevAt < at &&
      !isManualSource &&
      (before?.windowSource?.[pool] || before?.source) !== 'manual' && before?.windowVerified?.[pool] !== false &&
      ((prevReset && reset && sameReset(prevReset, reset)) || (prevPct === 100 && !prevReset && reset) ||
       (!prevReset && !reset && at - prevAt < hours * HOUR));
    const maxNoResetSpanMs = hours * HOUR;
    const sameCycleExpr = `(((excluded.reset_at IS NULL AND quota_pool_changes.reset_at IS NULL
                  AND excluded.observed_at - quota_pool_changes.observed_at < ?)
                  OR (excluded.reset_at IS NOT NULL AND quota_pool_changes.reset_at IS NOT NULL
                    AND abs(excluded.reset_at - quota_pool_changes.reset_at) <= ?)
                  OR (quota_pool_changes.remaining_pct >= 99.5 AND quota_pool_changes.reset_at IS NULL
                    AND excluded.reset_at IS NOT NULL))
                  AND excluded.remaining_pct <= quota_pool_changes.remaining_pct + 0.5)`;
    const sameResetSql = `(excluded.reset_at IS NOT NULL AND quota_pool_changes.reset_at IS NOT NULL AND abs(excluded.reset_at - quota_pool_changes.reset_at) <= ?)`;
    const fromResetlessFullSql = `(quota_pool_changes.remaining_pct >= 99.5 AND quota_pool_changes.reset_at IS NULL AND excluded.reset_at IS NOT NULL AND excluded.remaining_pct <= quota_pool_changes.remaining_pct + 0.5)`;
    const sameResetReboundSql = isManualSource
      ? '0'
      : `(${sameResetSql} AND ((excluded.remaining_pct - quota_pool_changes.remaining_pct >= 20) OR (excluded.remaining_pct >= 90 AND excluded.remaining_pct - quota_pool_changes.remaining_pct >= 15) OR (excluded.remaining_pct >= 99.5 AND quota_pool_changes.remaining_pct <= 95)))`;
    const cycleFloorExpr = `CASE
      WHEN ${sameResetReboundSql} THEN CASE
        WHEN excluded.remaining_pct >= 99.5 THEN max(coalesce(quota_pool_changes.cycle_floor_at, 0), excluded.observed_at)
        ELSE max(coalesce(quota_pool_changes.cycle_floor_at, 0), quota_pool_changes.observed_at)
      END
      WHEN ${sameResetSql} THEN quota_pool_changes.cycle_floor_at
      WHEN ${fromResetlessFullSql} THEN CASE
        WHEN quota_pool_changes.observed_at > excluded.reset_at - ? + ?
        THEN max(coalesce(quota_pool_changes.cycle_floor_at, 0), quota_pool_changes.observed_at)
        ELSE NULL
      END
      WHEN excluded.reset_at IS NULL AND excluded.remaining_pct >= 99.5 THEN max(coalesce(quota_pool_changes.cycle_floor_at, 0), excluded.observed_at)
      WHEN excluded.reset_at IS NULL AND quota_pool_changes.reset_at IS NULL AND excluded.observed_at - quota_pool_changes.observed_at < ? THEN quota_pool_changes.cycle_floor_at
      ELSE NULL
    END`;
    const cycleFloorParams = isManualSource
      ? [RESET_TOLERANCE, maxNoResetSpanMs, HOUR, maxNoResetSpanMs]
      : [RESET_TOLERANCE, RESET_TOLERANCE, maxNoResetSpanMs, HOUR, maxNoResetSpanMs];
    const initialCycleFloor = !reset && pct >= 99.5 ? at : null;
    updates.push({
      sql: `INSERT INTO quota_pool_changes (pool, remaining_pct, reset_at, observed_at, previous_pct, previous_at, cycle_floor_at)
            VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(pool) DO UPDATE SET
              remaining_pct=excluded.remaining_pct,
              reset_at=excluded.reset_at,
              observed_at=excluded.observed_at,
              previous_pct=excluded.previous_pct,
              previous_at=excluded.previous_at,
              covered_pct=CASE WHEN ${sameCycleExpr} THEN quota_pool_changes.covered_pct ELSE NULL END,
              covered_at=CASE WHEN ${sameCycleExpr} THEN quota_pool_changes.covered_at ELSE NULL END,
              covered_usd=CASE WHEN ${sameCycleExpr} THEN CASE
                WHEN quota_pool_changes.remaining_pct >= 99.5 AND quota_pool_changes.reset_at IS NULL AND excluded.reset_at IS NOT NULL THEN 0
                ELSE quota_pool_changes.covered_usd END ELSE NULL END,
              cycle_floor_at=${cycleFloorExpr}${rateUpdate}
            WHERE excluded.observed_at >= quota_pool_changes.observed_at AND (excluded.remaining_pct != quota_pool_changes.remaining_pct
              OR abs(coalesce(excluded.reset_at, 0) - coalesce(quota_pool_changes.reset_at, 0)) > ?)`,
      params: [
        pool, pct, reset, at, comparable ? prevPct : null, comparable ? prevAt : null, initialCycleFloor,
        maxNoResetSpanMs, RESET_TOLERANCE,
        maxNoResetSpanMs, RESET_TOLERANCE,
        maxNoResetSpanMs, RESET_TOLERANCE,
        ...cycleFloorParams,
        ...(invalidate ? [...guardParams, JSON.stringify({ invalidatedAt: at })] : []),
        RESET_TOLERANCE,
      ],
    });
    midUpdates.push({
      sql: `INSERT INTO quota_pool_changes (pool, remaining_pct, reset_at, observed_at, previous_pct, previous_at)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(pool) DO UPDATE SET
              remaining_pct=excluded.remaining_pct,
              reset_at=excluded.reset_at,
              observed_at=excluded.observed_at,
              previous_pct=excluded.previous_pct,
              previous_at=excluded.previous_at,
              covered_pct=CASE WHEN ${sameCycleExpr} THEN quota_pool_changes.covered_pct ELSE NULL END,
              covered_at=CASE WHEN ${sameCycleExpr} THEN quota_pool_changes.covered_at ELSE NULL END,
              covered_usd=CASE WHEN ${sameCycleExpr} THEN CASE
                WHEN quota_pool_changes.remaining_pct >= 99.5 AND quota_pool_changes.reset_at IS NULL AND excluded.reset_at IS NOT NULL THEN 0
                ELSE quota_pool_changes.covered_usd END ELSE NULL END${rateUpdate}
            WHERE excluded.observed_at >= quota_pool_changes.observed_at AND (excluded.remaining_pct != quota_pool_changes.remaining_pct
              OR abs(coalesce(excluded.reset_at, 0) - coalesce(quota_pool_changes.reset_at, 0)) > ?)`,
      params: [
        pool, pct, reset, at, comparable ? prevPct : null, comparable ? prevAt : null,
        maxNoResetSpanMs, RESET_TOLERANCE,
        maxNoResetSpanMs, RESET_TOLERANCE,
        maxNoResetSpanMs, RESET_TOLERANCE,
        ...(invalidate ? [...guardParams, JSON.stringify({ invalidatedAt: at })] : []),
        RESET_TOLERANCE,
      ],
    });
    legacyUpdates.push({
      sql: `INSERT INTO quota_pool_changes (pool, remaining_pct, reset_at, observed_at, previous_pct, previous_at)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(pool) DO UPDATE SET
              remaining_pct=excluded.remaining_pct,
              reset_at=excluded.reset_at,
              observed_at=excluded.observed_at,
              previous_pct=excluded.previous_pct,
              previous_at=excluded.previous_at
            WHERE excluded.observed_at >= quota_pool_changes.observed_at AND (excluded.remaining_pct != quota_pool_changes.remaining_pct
              OR abs(coalesce(excluded.reset_at, 0) - coalesce(quota_pool_changes.reset_at, 0)) > ?)`,
      params: [pool, pct, reset, at, comparable ? prevPct : null, comparable ? prevAt : null, RESET_TOLERANCE],
    });
  }
  const runStmts = async (stmts) => {
    if (stmts.length && db.batch) await db.batch(stmts);
    else for (const { sql, params } of stmts) await db.run(sql, params);
  };
  try {
    await runStmts(updates);
  } catch (err) {
    if (/no such column|no column named/i.test(String(err?.message || err || ''))) {
      try {
        await runStmts(midUpdates);
      } catch (midErr) {
        if (/no such column|no column named/i.test(String(midErr?.message || midErr || ''))) {
          await runStmts(legacyUpdates);
        } else {
          throw midErr;
        }
      }
    } else {
      throw err;
    }
  }
}

/**
 * Persist the latest confirmed full-coverage (`status === 'ready'`) weekly pool watermark
 * (`covered_pct`, `covered_at`, `covered_usd`) so subsequent drops while teammates are offline
 * can isolate unverified increments without inflating synced members (#30).
 */
export async function recordCoveredWatermarks(db, board, { skipPools = null, changes = [] } = {}) {
  const list = Array.isArray(board?.summary?.quotaWindows) ? board.summary.quotaWindows : [];
  const updates = [];
  for (const w of list) {
    if (!w || !String(w.pool || '').endsWith('weekly')) continue;
    const poolKey = w.pool.startsWith('gemini') ? 'gemini' : 'thirdParty';
    if (skipPools && skipPools.has(poolKey)) continue;
    if (w.status !== 'ready' || w.reason !== null || w.unlimited || w.unattributedSuspected ||
        quotaWindowProblem(board.masterSubscriptionQuota, w.pool)) continue;
    const pct = Number(w.remainingPct);
    const obsAt = Number(w.observedAt);
    const resetAt = w.resetAt ? Number(w.resetAt) : null;
    // A resetless 100% idle reading uses a 7-day rolling bucket window in `assessQuotaWindows`;
    // never persist last week's rolling spend as `covered_usd` on a fresh 100% watermark.
    const rawUsd = Math.max(0, Math.round((Number(w.usd) || 0) * 10_000) / 10_000);
    const usd = resetAt == null && pct >= 99.5 ? 0 : rawUsd;
    if (!Number.isFinite(pct) || !Number.isFinite(obsAt) || obsAt <= 0) continue;
    // Never overwrite `covered_usd` for an already-recorded `covered_at` (prevents post-observation
    // same-hour spend from inflating `covered_usd` before the next quota drop arrives).
    if (w.coveredAt != null && obsAt <= w.coveredAt && (w.coveredPct == null || pct >= w.coveredPct - 0.5)) {
      continue;
    }
    // Only learn from a measured, fully covered weekly drop. Older databases keep the original SQL.
    const row = Array.isArray(changes) ? changes.find(r => r.pool === w.pool) : null;
    const invalidatedAt = Number(readBaseline(row)?.invalidatedAt) || 0;
    const boardGeneratedAt = Number(board?.generatedAt) || 0;
    const calibratedAfterInvalidation = !invalidatedAt || !boardGeneratedAt || boardGeneratedAt > invalidatedAt;
    // Never let a delayed pre-invalidation sync overwrite an already-recorded post-invalidation watermark.
    if (!calibratedAfterInvalidation && row?.covered_at != null) {
      continue;
    }
    const quota = board?.masterSubscriptionQuota;
    const membersList = Array.isArray(board?.members) ? board.members : [];
    const consumed = Math.round((100 - pct) * 10) / 10;
    const learn = row && 'baseline_json' in row && obsAt > invalidatedAt &&
      Number.isSafeInteger(resetAt) && resetAt > obsAt && resetAt - obsAt <= 169 * HOUR + RESET_TOLERANCE && consumed >= 5 &&
      usd > 0 && Number.isFinite(usd) && w.memberCount > 0 && w.coveredMembers === w.memberCount &&
      membersList.length > 0 && quota?.planTier && (quota.windowSource?.[w.pool] || quota.source) !== 'manual';
    const sample = learn ? JSON.stringify({
      resetAt, planTier: quota.planTier, memberIds: membersList.map(m => m.id).sort(), usdPerPct: usd / consumed,
    }) : null;
    // A later drop or invalidation blocks rate learning, but the earlier ready checkpoint
    // can still explain the covered portion of this cycle (#30).
    const rateUpdate = learn ? `, baseline_json = CASE
              WHEN quota_pool_changes.baseline_json IS ? AND quota_pool_changes.observed_at <= excluded.observed_at
              THEN ? ELSE quota_pool_changes.baseline_json END` : '';
    updates.push({
      sql: `INSERT INTO quota_pool_changes (pool, remaining_pct, reset_at, observed_at, covered_pct, covered_at, covered_usd)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(pool) DO UPDATE SET
              covered_pct = excluded.covered_pct,
              covered_at = excluded.covered_at,
              covered_usd = excluded.covered_usd${rateUpdate}
            WHERE ((quota_pool_changes.reset_at IS NULL AND excluded.reset_at IS NULL)
              OR (quota_pool_changes.reset_at IS NOT NULL AND excluded.reset_at IS NOT NULL
                AND abs(quota_pool_changes.reset_at - excluded.reset_at) <= ?))
              AND excluded.covered_pct >= quota_pool_changes.remaining_pct - 0.5
              AND (quota_pool_changes.covered_at IS NULL
                OR excluded.covered_at > quota_pool_changes.covered_at
                OR (excluded.covered_at = quota_pool_changes.covered_at
                  AND excluded.covered_pct < quota_pool_changes.covered_pct - 0.5))`,
      params: [w.pool, pct, resetAt, obsAt, pct, obsAt, usd, ...(learn ? [row.baseline_json, sample] : []), RESET_TOLERANCE],
    });
  }
  if (!updates.length) return false;
  try {
    if (db.batch) await db.batch(updates);
    else for (const { sql, params } of updates) await db.run(sql, params);
    return true;
  } catch (err) {
    // Ignore only pre-0018 databases before covered_* columns are added.
    if (!/(?:no such column: |no column named )(?:quota_pool_changes\.)?covered_/i.test(String(err?.message || err))) throw err;
    return false;
  }
}

export const deviceCoverageSql = `SELECT d.*, c.through_at, c.scan_at, c.uploaded_at, c.sync_trigger,
  c.pre_invocation_at, c.policy_received_at, c.quota_at FROM member_devices d LEFT JOIN device_sync_coverage c
  ON c.member_id=d.member_id AND c.device_id=d.device_id ORDER BY d.last_seen_at DESC`;

export function assessQuotaWindows({ quota, changes, devices, members, buckets, classify, costOf, displayCostOf = null, now, quotasMap = null, quotasByPool = null }) {
  const byMember = new Map(members.map((m) => [m.id, new Map()]));
  const memberNameById = new Map(members.map((m) => [m.id, String(m.name || m.id).trim() || m.id]));
  for (const d of devices) {
    const known = byMember.get(d.member_id);
    if (!known || !d.device_id || d.device_id === ARCHIVED_DEVICE_ID) continue;
    const throughAt = Number(d.through_at) || 0;
    const rawSeen = d.last_seen_at ?? d.lastSeenAt;
    const lastSeenAt = rawSeen != null && Number.isFinite(Number(rawSeen)) && Number(rawSeen) > 0 ? Number(rawSeen) : null;
    const rawRetired = d.retired_at ?? d.retiredAt;
    const retiredAt = rawRetired != null && Number.isFinite(Number(rawRetired)) && Number(rawRetired) > 0 ? Number(rawRetired) : null;
    known.set(d.device_id, { throughAt, lastSeenAt, retiredAt });
  }
  const out = {};
  if (!quota?.configured) return out;
  for (const [pool, family, period, hours] of windows) {
    const fam = quota[family];
    const pct = fam?.[period + 'Pct'];
    if (pct == null) continue;
    const resetAt = fam[period + 'ResetAt'] || null;
    const anyPoolRow = changes.find((r) => r.pool === pool) || null;
    const poolRow = anyPoolRow && sameReset(anyPoolRow.reset_at, resetAt) ? anyPoolRow : null;
    const change = poolRow && poolRow.remaining_pct === pct ? poolRow : null;
    const observedAt = change?.observed_at || quota.windowObservedAt?.[pool] || quota.observedAt;
    const previousPct = change?.previous_pct ?? null;
    const prevAt = Number(change?.previous_at) || 0;
    const isFullResetless = !resetAt && pct >= 100;
    const obsTs = Number(observedAt) > 0 ? Math.min(Number(observedAt), now) : 0;
    const rawExpiredQuotaReset = Number(quota.windowExpiredResetAt?.[pool]) || 0;
    const expiredQuotaResetAt = rawExpiredQuotaReset > 0 && rawExpiredQuotaReset <= now ? rawExpiredQuotaReset : 0;
    const rawChangeReset = Number(anyPoolRow?.reset_at) || 0;
    const expiredChangeResetAt =
      rawChangeReset > 0 && rawChangeReset <= now && (Number(anyPoolRow?.observed_at) || 0) >= obsTs
        ? rawChangeReset
        : 0;
    const expiredResetAt = Math.max(expiredQuotaResetAt, expiredChangeResetAt);
    const idleSinceMs = isFullResetless ? Math.max(expiredResetAt, obsTs) : 0;
    const rollingStartMs = Math.floor((now - hours * HOUR) / HOUR) * HOUR;
    const idleFloorMs = idleSinceMs > 0 ? Math.floor(idleSinceMs / HOUR) * HOUR : rollingStartMs;
    const baseCycleStartMs = Math.floor(((resetAt || observedAt) - hours * HOUR) / HOUR) * HOUR;
    // Respect a persisted mid-cycle reset floor (`cycle_floor_at`, auto-recorded on official same-resetAt
    // rebounds or explicitly marked by the admin, #60) so pre-reset buckets are excluded from the new share.
    const rawCycleFloor = Number(poolRow?.cycle_floor_at) || 0;
    const cycleFloorAt =
      !isFullResetless &&
      rawCycleFloor > baseCycleStartMs &&
      rawCycleFloor <= now &&
      (!resetAt || rawCycleFloor < resetAt)
        ? rawCycleFloor
        : 0;
    const cycleFloorHourMs = cycleFloorAt > 0 ? Math.floor(cycleFloorAt / HOUR) * HOUR : 0;
    const weekStart = period === 'weekly' ? weeklyStartAt(resetAt, cycleFloorAt, now) : 0;
    const usageFloor = weekStart ? weeklyUsageFloor(resetAt, cycleFloorAt, now) : cycleFloorAt;
    const cycleStartMs = isFullResetless
      ? Math.max(rollingStartMs, idleFloorMs)
      : cycleFloorAt > 0
        ? Math.max(baseCycleStartMs, cycleFloorHourMs)
        : baseCycleStartMs;
    const bucketEndMs = isFullResetless
      ? now
      : cycleFloorAt > 0
        ? Math.min(now, Math.max(observedAt, cycleFloorAt))
        : Math.min(observedAt, now);
    const rawCoveredAt = poolRow?.covered_at != null && Number.isFinite(Number(poolRow.covered_at)) ? Number(poolRow.covered_at) : null;
    // Allow a preserved 100% pre-start watermark (`covered_pct >= 99.5`) when a rolling 7-day
    // reset timer begins >= 1h after the pool sat idle at 100% (`resetAt != null` already matches this cycle).
    const validWatermark =
      rawCoveredAt != null &&
      (!cycleFloorAt || rawCoveredAt >= cycleFloorAt) &&
      (rawCoveredAt >= cycleStartMs || (resetAt != null && Number(poolRow?.covered_pct) >= 99.5));
    const coveredPct = validWatermark && poolRow?.covered_pct != null && Number.isFinite(Number(poolRow.covered_pct)) ? Number(poolRow.covered_pct) : null;
    const coveredAt = validWatermark ? rawCoveredAt : null;
    const coveredUsd = validWatermark && poolRow?.covered_usd != null && Number.isFinite(Number(poolRow.covered_usd)) ? Number(poolRow.covered_usd) : null;
    const evidenceStart = prevAt > 0 ? Math.max(cycleStartMs, Math.floor(prevAt / HOUR) * HOUR) : cycleStartMs;
    // Shares are per pool family (`gemini` / `thirdParty`), so a member disabled in one pool still counts in the other.
    const poolQuotas = quotasByPool?.[family] || quotasMap;
    const usage = new Map();
    const cycleDevicesByMember = new Map();
    let usd = 0, displayUsd = 0, tokens = 0, steps = 0, matchingActivity = false;
    let latestInHourUpdate = 0;
    for (const row of buckets) {
      if (!byMember.has(row.member_id) || row.bucket_hour_ms < cycleStartMs || row.bucket_hour_ms > bucketEndMs) continue;
      const b = usageAfterFloor(row, usageFloor);
      if (!b) continue;
      if (b.updated_at != null && Number.isFinite(Number(b.updated_at))) {
        const bUpd = Number(b.updated_at);
        if (isFullResetless && b.bucket_hour_ms === idleFloorMs) {
          if ((expiredResetAt > 0 && bUpd <= expiredResetAt) || (obsTs > expiredResetAt && bUpd < obsTs)) continue;
        }
      }
      if (b.device_id && b.device_id !== ARCHIVED_DEVICE_ID) {
        let devSet = cycleDevicesByMember.get(b.member_id);
        if (!devSet) {
          devSet = new Set();
          cycleDevicesByMember.set(b.member_id, devSet);
        }
        devSet.add(b.device_id);
      }
      if (classify(b.model) !== family) continue;
      const t = (b.input_tokens || 0) + (b.output_tokens || 0) + (b.cache_read_tokens || 0);
      const s = b.steps || 0;
      const rawUsd = typeof costOf === 'function' ? Number(costOf(b)) : 0;
      const u = Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : 0;
      const rawDisp = typeof displayCostOf === 'function' ? Number(displayCostOf(b)) : u;
      const du = Number.isFinite(rawDisp) && rawDisp > 0 ? rawDisp : 0;
      if (!u && !du && !t && !s) continue;
      if (b.bucket_hour_ms + HOUR > bucketEndMs) {
        latestInHourUpdate = Math.max(latestInHourUpdate, Number(b.updated_at) || 0);
      }
      const member = usage.get(b.member_id) || { usd: 0, displayUsd: 0, tokens: 0, steps: 0 };
      member.usd += u; member.displayUsd += du; member.tokens += t; member.steps += s;
      usage.set(b.member_id, member);
      usd += u; displayUsd += du; tokens += t; steps += s;
      // Buckets finalized in the same hour as `previous_at` (with `updated_at <= previous_at`) predated the drop;
      // only strictly later hours or buckets updated after `previous_at` count as matching activity (#29).
      const hasFreshUpdate =
        !prevAt ||
        b.bucket_hour_ms > evidenceStart ||
        (b.bucket_hour_ms === evidenceStart &&
          (b.updated_at == null || !Number.isFinite(Number(b.updated_at)) || Number(b.updated_at) > prevAt));
      if (hasFreshUpdate) matchingActivity = true;
    }
    let coveredMembers = 0;
    let expectedMembers = 0;
    const uncoveredMemberIds = [];
    const uncoveredMembers = [];
    const uncoveredDevices = [];
    for (const [memberId, knownDevices] of byMember.entries()) {
      const cycleUsedIds = cycleDevicesByMember.get(memberId) || new Set();
      // Members explicitly assigned 0% in this pool (e.g. web-only Google Family members or admins with 0% share)
      // with zero usage in THIS pool during the current cycle should not stall family pool reconciliation — even if
      // they previously registered a device or actively use the OTHER pool. If they do consume this pool,
      // `usage.has(memberId)` immediately brings them back into coverage and triggers over-quota alerts.
      const isZeroQuota = poolQuotas?.get(memberId)?.quotaPct === 0;
      if (isZeroQuota && !usage.has(memberId)) continue;
      expectedMembers++;
      let deviceCount = 0;
      let pending = false;
      const checkDevice = (id, throughAt, lastSeenAt) => {
        deviceCount++;
        if (throughAt >= observedAt) return;
        pending = true;
        if (period === 'weekly') {
          uncoveredDevices.push({ memberId, tag: formatShortDeviceTag(id), usageThroughAt: throughAt || null, lastSeenAt });
        }
      };
      for (const [devId, meta] of knownDevices.entries()) {
        if (meta.retiredAt !== null) continue;
        // Ignore inactive devices with no sync or usage in the current cycle.
        const isActiveInCycle = meta.lastSeenAt === null || meta.lastSeenAt >= cycleStartMs || meta.throughAt >= cycleStartMs || cycleUsedIds.has(devId);
        if (isActiveInCycle) checkDevice(devId, meta.throughAt, meta.lastSeenAt);
      }
      // A database predating device telemetry can still contain hourly rows from an unconfirmed device.
      for (const devId of cycleUsedIds) {
        if (!knownDevices.has(devId)) checkDevice(devId, 0, null);
      }
      if (deviceCount && !pending) {
        coveredMembers++;
      } else {
        uncoveredMemberIds.push(memberId);
        uncoveredMembers.push(memberNameById.get(memberId) || memberId);
      }
    }
    const coverageDenom = expectedMembers > 0 ? expectedMembers : members.length;
    const problem = quotaWindowProblem(quota, pool);
    const reason = pct >= 100 ? null : problem || (coveredMembers < coverageDenom ? 'coverage' : !matchingActivity ? 'no-matching-usage' : null);
    out[pool] = { info: { pool, remainingPct: pct, previousPct, previousAt: prevAt || null, dropPct: previousPct == null ? null : Math.round((previousPct - pct) * 10) / 10,
      observedAt, resetAt, cycleStartMs: weekStart || cycleStartMs, cycleFloorAt: cycleFloorAt || null, evidenceStart, coveredMembers, memberCount: coverageDenom,
      coveredPct, coveredAt, coveredUsd,
      uncoveredMemberIds: reason === 'coverage' ? uncoveredMemberIds : [],
      uncoveredMembers: reason === 'coverage' ? uncoveredMembers : [],
      ...(reason === 'coverage' && uncoveredDevices.length ? { uncoveredDevices } : {}),
      usd: Math.round(usd * 10_000) / 10_000, displayUsd: Math.round(displayUsd * 10_000) / 10_000, tokens, steps,
      status: reason ? 'pending' : 'ready', reason }, totals: { usd, displayUsd, tokens, steps, latestInHourUpdate }, usage };
  }
  return out;
}

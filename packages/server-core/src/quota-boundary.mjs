// Buckets are cumulative. The most recent observation at or before a reset
// is the part of that hour which must not be charged to the new cycle.
const HOUR = 3_600_000;
const WEEK = 168 * HOUR;

// Explicit resets exclude the reading at that instant. A normal renewal
// begins inclusively, so a reading at the exact start belongs to the new week.
export function weeklyStartAt(resetAt, cycleFloorAt, now) {
  if (cycleFloorAt > 0 && cycleFloorAt <= now && (!resetAt || cycleFloorAt < resetAt)) return cycleFloorAt;
  return resetAt > now && resetAt - WEEK <= now ? resetAt - WEEK : 0;
}

export function weeklyUsageFloor(resetAt, cycleFloorAt, now) {
  const start = weeklyStartAt(resetAt, cycleFloorAt, now);
  if (start && start === cycleFloorAt) return start;
  return start % HOUR ? start - 1 : 0;
}

// Append the previous reading only on growth, in the same atomic UPSERT as
// the new totals. Newline-delimited arrays avoid parsing and rebuilding a
// JSON document on each sync. Normal syncs (15s or slower) retain every point.
// For very fast manual bursts, coalesce within a second after the first 8 KiB.
// This bounds the row by time without ever freezing the history mid-hour.
export const checkpointOnIncreaseSql = `CASE
  WHEN usage_buckets.updated_at >= usage_buckets.bucket_hour_ms
   AND usage_buckets.updated_at < usage_buckets.bucket_hour_ms + 3600000
   AND usage_buckets.updated_at < excluded.updated_at
   AND (usage_buckets.updated_at / 1000 < excluded.updated_at / 1000
        OR coalesce(length(CAST(usage_buckets.quota_checkpoints AS BLOB)), 0) < 8192)
  THEN coalesce(usage_buckets.quota_checkpoints || char(10), '') ||
       json_array(usage_buckets.updated_at - usage_buckets.bucket_hour_ms,
                  usage_buckets.input_tokens, usage_buckets.output_tokens, usage_buckets.cache_read_tokens,
                  usage_buckets.thinking_tokens, usage_buckets.steps)
  ELSE usage_buckets.quota_checkpoints END`;

// Keep live and historical boundaries in separate IN lists. The D1 runtime
// rejects a compound query with all six SELECTs, even on an empty board.
export const quotaCheckpointColumn = `CASE WHEN quota_checkpoints IS NOT NULL AND (bucket_hour_ms IN (
  SELECT cycle_floor_at - cycle_floor_at % 3600000 FROM quota_pool_changes WHERE cycle_floor_at IS NOT NULL
  UNION SELECT gemini_weekly_reset_at - gemini_weekly_reset_at % 3600000 - ${WEEK} FROM subscription_quotas WHERE gemini_weekly_reset_at % 3600000 != 0
  UNION SELECT third_party_weekly_reset_at - third_party_weekly_reset_at % 3600000 - ${WEEK} FROM subscription_quotas WHERE third_party_weekly_reset_at % 3600000 != 0
) OR bucket_hour_ms IN (
  SELECT boundary - boundary % 3600000 FROM (
    SELECT cycle_start_ms AS boundary FROM weekly_pool_snapshots WHERE cycle_start_ms % 3600000 != 0
    UNION ALL SELECT cycle_reset_at FROM weekly_pool_snapshots WHERE cycle_reset_at % 3600000 != 0
    UNION ALL SELECT CASE WHEN json_valid(segments_json)
      THEN CAST(json_extract(segments_json, '$.currentStartMs') AS INTEGER) END
      FROM weekly_pool_snapshots WHERE segments_json IS NOT NULL
  ) WHERE boundary IS NOT NULL
)) THEN quota_checkpoints END AS quota_checkpoints`;

const counters = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'thinking_tokens', 'steps'];

function observationAt(history, offset) {
  // updated_at is monotone, even when two uploads commit out of order.
  const rows = history.split('\n');
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const time = Number(rows[mid].slice(1, rows[mid].indexOf(',')));
    if (time <= offset) lo = mid + 1;
    else hi = mid;
  }
  if (!lo) return null;
  try {
    const sample = JSON.parse(rows[lo - 1]);
    return Array.isArray(sample) && sample.length === counters.length + 1 &&
      sample.every(n => Number.isSafeInteger(n) && n >= 0) && sample[0] <= offset ? sample : null;
  } catch {
    return null;
  }
}

export function usageAfterFloor(row, floorAt) {
  if (!floorAt) return row;
  const offset = floorAt - row.bucket_hour_ms;
  if (offset < 0) return row;
  if (offset >= HOUR || (row.updated_at != null && Number(row.updated_at) <= floorAt)) return null;
  // Legacy rows and first uploads after a reset have no earlier observation.
  if (!row.quota_checkpoints) return row;
  const prior = observationAt(row.quota_checkpoints, offset);
  if (!prior) return row;
  // Price only the delta. Historical reports still use the unmodified row.
  const delta = { ...row };
  counters.forEach((key, i) => { delta[key] = Math.max(0, (Number(row[key]) || 0) - prior[i + 1]); });
  return delta;
}

// A later upload can replace the last hourly total of a sealed week. Recover
// just the reading before renewal, never the combined total for both weeks.
export function usageBeforeReset(row, resetAt) {
  if (row.updated_at != null && Number(row.updated_at) < resetAt) return row;
  if (!row.quota_checkpoints) return null;
  const prior = observationAt(row.quota_checkpoints, resetAt - row.bucket_hour_ms - 1);
  if (!prior) return null;
  const snapshot = { ...row, updated_at: Number(row.bucket_hour_ms) + prior[0] };
  counters.forEach((key, i) => { snapshot[key] = prior[i + 1]; });
  return snapshot;
}

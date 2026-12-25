-- Persist pre-reset weekly pool usage snapshots per cycle so admins can review prior-cycle
-- shares after weekly reset and one-click rebalance next-cycle member quotas inversely.
CREATE TABLE IF NOT EXISTS weekly_pool_snapshots (
  pool TEXT NOT NULL,
  cycle_reset_at INTEGER NOT NULL,
  cycle_start_ms INTEGER NOT NULL,
  plan_tier TEXT NOT NULL DEFAULT '',
  remaining_pct REAL NOT NULL,
  consumed_pct REAL NOT NULL,
  attributed_consumed_pct REAL NOT NULL,
  unattributed_pct REAL NOT NULL DEFAULT 0,
  pending_coverage_pct REAL NOT NULL DEFAULT 0,
  total_usd REAL NOT NULL DEFAULT 0,
  total_weight_usd REAL NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  total_steps INTEGER NOT NULL DEFAULT 0,
  member_shares_json TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  sealed_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (pool, cycle_reset_at)
);
CREATE INDEX IF NOT EXISTS idx_weekly_pool_snapshots_reset ON weekly_pool_snapshots (cycle_reset_at DESC);

-- 0024_cycle_floor_and_member_tokens.sql
-- Adds `quota_pool_changes.cycle_floor_at` for mid-cycle official quota resets
-- that preserve `weeklyResetAt` (#60), and `member_tokens` for issuing additional
-- device invites without revoking a member's existing enrolled devices (#57).

ALTER TABLE quota_pool_changes ADD COLUMN cycle_floor_at INTEGER;

CREATE TABLE IF NOT EXISTS member_tokens (
  token_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_member_tokens_member ON member_tokens (member_id, created_at DESC);

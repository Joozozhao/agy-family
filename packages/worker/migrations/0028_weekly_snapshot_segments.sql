-- Preserve pre-reset segments when an unscheduled mid-cycle reset keeps the same cycle_reset_at.
ALTER TABLE weekly_pool_snapshots ADD COLUMN segments_json TEXT;

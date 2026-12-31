-- Frozen all-source monthly statements. No member FK: leaving a family must not edit history.
CREATE TABLE IF NOT EXISTS billing_statements (
    start_ms INTEGER PRIMARY KEY,
    end_ms INTEGER NOT NULL CHECK (end_ms > start_ms),
    confirmed_at INTEGER NOT NULL,
    timezone_offset_min INTEGER NOT NULL,
    usage_stamp TEXT NOT NULL,
    snapshot_json TEXT NOT NULL
  );

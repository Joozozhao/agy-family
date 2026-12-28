-- Earlier numeric readings of a cumulative bucket allow mid-hour reset splits.
-- Historical rows stay NULL because earlier observations cannot be reconstructed.
ALTER TABLE usage_buckets ADD COLUMN quota_checkpoints TEXT;
CREATE INDEX IF NOT EXISTS idx_quota_checkpoints_hour ON usage_buckets(bucket_hour_ms) WHERE quota_checkpoints IS NOT NULL;

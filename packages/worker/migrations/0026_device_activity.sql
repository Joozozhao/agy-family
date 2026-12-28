-- Only observed timestamps and a bounded sync trigger. Existing devices have unknown history.
ALTER TABLE device_sync_coverage ADD COLUMN scan_at INTEGER;
ALTER TABLE device_sync_coverage ADD COLUMN uploaded_at INTEGER;
ALTER TABLE device_sync_coverage ADD COLUMN sync_trigger TEXT;
ALTER TABLE device_sync_coverage ADD COLUMN pre_invocation_at INTEGER;
ALTER TABLE device_sync_coverage ADD COLUMN policy_received_at INTEGER;
ALTER TABLE device_sync_coverage ADD COLUMN quota_at INTEGER;

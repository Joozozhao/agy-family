-- Existing manual locks apply to all pools. An expiry remains a fixed UTC instant.
ALTER TABLE members ADD COLUMN lock_pool TEXT;

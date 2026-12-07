ALTER TABLE publish_jobs ADD COLUMN production_key TEXT;
ALTER TABLE publish_jobs ADD COLUMN publish_deadline_at INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_production_key ON publish_jobs(user_id,platform,production_key) WHERE production_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_publish_deadline ON publish_jobs(status,publish_deadline_at);

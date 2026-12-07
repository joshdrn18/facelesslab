CREATE TABLE IF NOT EXISTS content_backlog (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 topic TEXT NOT NULL,
 topic_key TEXT NOT NULL,
 hook TEXT NOT NULL,
 style TEXT NOT NULL CHECK(style IN ('anime','storytelling')),
 status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','planned','archived')),
 planned_date TEXT,
 planned_slot INTEGER CHECK(planned_slot IN (12,20)),
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
 UNIQUE(user_id,topic_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_content_backlog_slot ON content_backlog(user_id,planned_date,planned_slot) WHERE status='planned';
CREATE INDEX IF NOT EXISTS idx_content_backlog_user ON content_backlog(user_id,status,updated_at DESC);

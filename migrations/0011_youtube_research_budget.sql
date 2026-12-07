CREATE TABLE IF NOT EXISTS youtube_research_budget (
 quota_date TEXT PRIMARY KEY,
 research_runs INTEGER NOT NULL DEFAULT 0 CHECK(research_runs>=0),
 updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Persistent, account-local external text provider safety counters.
CREATE TABLE IF NOT EXISTS ai_text_provider_health (
  provider_key TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK(status IN ('healthy','degraded')),
  checked_at INTEGER NOT NULL,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ai_text_daily_budget (
  utc_date TEXT PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0 CHECK(requests >= 0),
  reserved_completion_tokens INTEGER NOT NULL DEFAULT 0 CHECK(reserved_completion_tokens >= 0),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

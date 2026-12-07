CREATE TABLE IF NOT EXISTS learning_snapshots (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 connection_id TEXT NOT NULL REFERENCES social_connections(id) ON DELETE CASCADE,
 range_days INTEGER NOT NULL CHECK(range_days IN (7,28,90,365)),
 start_date TEXT NOT NULL,
 end_date TEXT NOT NULL,
 report_json TEXT NOT NULL,
 observed_at INTEGER NOT NULL,
 UNIQUE(user_id,connection_id,range_days,end_date)
);
CREATE INDEX IF NOT EXISTS idx_learning_snapshots_owner ON learning_snapshots(user_id,connection_id,observed_at DESC);
CREATE TABLE IF NOT EXISTS learning_experiments (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 snapshot_id TEXT NOT NULL REFERENCES learning_snapshots(id) ON DELETE CASCADE,
 proposal_index INTEGER NOT NULL CHECK(proposal_index>=0),
 proposal_json TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','reviewed','archived')),
 review_note TEXT,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
 UNIQUE(user_id,snapshot_id,proposal_index)
);
CREATE INDEX IF NOT EXISTS idx_learning_experiments_owner ON learning_experiments(user_id,status,updated_at DESC);

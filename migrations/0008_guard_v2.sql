CREATE TABLE IF NOT EXISTS features (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, value TEXT NOT NULL DEFAULT '',
  value_hash TEXT NOT NULL, weight INTEGER NOT NULL DEFAULT 10,
  hits INTEGER NOT NULL DEFAULT 0, false_hits INTEGER NOT NULL DEFAULT 0,
  sources INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1,
  created_day INTEGER NOT NULL, last_seen_day INTEGER NOT NULL,
  UNIQUE(type, value_hash)
);
CREATE INDEX IF NOT EXISTS features_lookup ON features(type, value_hash, enabled);
CREATE INDEX IF NOT EXISTS features_weight ON features(enabled, weight DESC);
CREATE TABLE IF NOT EXISTS feature_candidates (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, value TEXT NOT NULL DEFAULT '',
  value_hash TEXT NOT NULL, weight INTEGER NOT NULL DEFAULT 10,
  hits INTEGER NOT NULL DEFAULT 0, sources INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'pending',
  created_day INTEGER NOT NULL, last_seen_day INTEGER NOT NULL,
  UNIQUE(type, value_hash)
);
CREATE INDEX IF NOT EXISTS candidates_state ON feature_candidates(state, sources DESC);
CREATE TABLE IF NOT EXISTS candidate_sources (
  candidate_id TEXT NOT NULL, source_hash TEXT NOT NULL,
  PRIMARY KEY(candidate_id, source_hash)
);
CREATE TABLE IF NOT EXISTS held_messages (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, update_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL, message_json TEXT NOT NULL,
  kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'held',
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(user_id, message_id)
);
CREATE INDEX IF NOT EXISTS held_user ON held_messages(user_id, state, created_at);
CREATE INDEX IF NOT EXISTS held_expiry ON held_messages(state, expires_at);
CREATE TABLE IF NOT EXISTS user_tags (
  user_id TEXT NOT NULL, tag TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '', expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, PRIMARY KEY(user_id, tag)
);
CREATE INDEX IF NOT EXISTS tags_expiry ON user_tags(expires_at);
CREATE TABLE IF NOT EXISTS context_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS context_user ON context_messages(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS review_log (
  id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, user_id TEXT,
  verdict TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '', feature_score INTEGER NOT NULL DEFAULT 0,
  feature_hits TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
  latency_ms INTEGER NOT NULL DEFAULT 0, neurons_est REAL NOT NULL DEFAULT 0,
  action TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS review_time ON review_log(created_at DESC);
CREATE INDEX IF NOT EXISTS review_user ON review_log(user_id, created_at DESC);

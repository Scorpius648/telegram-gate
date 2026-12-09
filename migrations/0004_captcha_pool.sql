CREATE TABLE IF NOT EXISTS captcha_pool (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  options TEXT NOT NULL,
  gif BLOB,
  state TEXT NOT NULL DEFAULT 'ready',
  created_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS captcha_pool_ready ON captcha_pool(state, created_at);

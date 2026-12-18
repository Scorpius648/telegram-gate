ALTER TABLE challenges ADD COLUMN pool_id TEXT;
ALTER TABLE captcha_pool ADD COLUMN claimed_until INTEGER;
CREATE TABLE IF NOT EXISTS captcha_seen (
  user_id TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, pool_id)
);
CREATE INDEX IF NOT EXISTS captcha_seen_at ON captcha_seen(seen_at);

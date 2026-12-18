import initialSchema from '../../migrations/0001_initial.sql';
import challengeMessagesSchema from '../../migrations/0002_challenge_messages.sql';
import aiStrikesSchema from '../../migrations/0003_ai_strikes.sql';
import captchaPoolSchema from '../../migrations/0004_captcha_pool.sql';
import aiStrikesAtSchema from '../../migrations/0005_ai_strikes_at.sql';
import captchaPoolHintSchema from '../../migrations/0006_captcha_pool_hint.sql';
import captchaRandomPoolSchema from '../../migrations/0007_captcha_random_pool.sql';
import guardV2Schema from '../../migrations/0008_guard_v2.sql';

const initialMigration = '0001_initial.sql';
const challengeMessagesMigration = '0002_challenge_messages.sql';
const aiStrikesMigration = '0003_ai_strikes.sql';
const captchaPoolMigration = '0004_captcha_pool.sql';
const aiStrikesAtMigration = '0005_ai_strikes_at.sql';
const captchaPoolHintMigration = '0006_captcha_pool_hint.sql';
const captchaRandomPoolMigration = '0007_captcha_random_pool.sql';
const guardV2Migration = '0008_guard_v2.sql';
// Cache completed work only. Sharing in-flight D1 promises across requests can
// cause Workers cross-request I/O errors, and a failure must remain retryable.
const ready = new WeakSet<D1Database>();

export class DatabaseSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseSetupError';
  }
}

export async function ensureDatabase(db: D1Database | undefined): Promise<void> {
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function')
    throw new DatabaseSetupError(
      '缺少 D1 数据库绑定。请在 Worker 设置 → 绑定中添加 D1，绑定名为 DB。',
    );
  if (ready.has(db)) return;

  // Fast path: one round trip verifies every migration marker, table and
  // added column. The full bootstrap below issues ~19 serial queries; on a
  // cold isolate (low-traffic bots are cold for most webhooks) with D1 in a
  // far region that alone stacked up to several seconds per command.
  try {
    const check = await db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM d1_migrations WHERE name IN (?,?,?,?,?,?,?,?)) AS migs,
          (SELECT COUNT(*) FROM sqlite_master WHERE type='table'
             AND name IN ('users','challenge_messages','captcha_pool','captcha_seen','features')) AS tables,
          (SELECT COUNT(*) FROM pragma_table_info('users')
             WHERE name IN ('ai_strikes','ai_strikes_at')) AS user_cols,
          (SELECT COUNT(*) FROM pragma_table_info('captcha_pool')
             WHERE name IN ('hint','claimed_until')) AS pool_cols,
          (SELECT COUNT(*) FROM pragma_table_info('challenges')
             WHERE name='pool_id') AS challenge_cols`,
      )
      .bind(
        initialMigration, challengeMessagesMigration, aiStrikesMigration, captchaPoolMigration,
        aiStrikesAtMigration, captchaPoolHintMigration, captchaRandomPoolMigration,
        guardV2Migration,
      )
      .first<{ migs: number; tables: number; user_cols: number; pool_cols: number; challenge_cols: number }>();
    if (
      check && check.migs === 8 && check.tables === 5 && check.user_cols === 2 &&
      check.pool_cols === 2 && check.challenge_cols === 1
    ) {
      ready.add(db);
      return;
    }
  } catch {
    // d1_migrations does not exist yet: fall through to full bootstrap.
  }

  try {
    const hasMigrations = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='d1_migrations'")
      .first();
    const applied = hasMigrations
      ? await db
          .prepare('SELECT name FROM d1_migrations WHERE name=?')
          .bind(initialMigration)
          .first()
      : null;
    const hasUsers = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'")
      .first();
    if (!applied || !hasUsers) {
      // This immutable initial migration contains only idempotent CREATEs, with
      // no triggers or semicolons in strings. Do not use this splitter or this
      // automatic bootstrap to execute arbitrary/future migration files.
      const statements = initialSchema
        .split(';')
        .map((sql) => sql.trim())
        .filter(Boolean);
      // D1 batch is transactional: schema and Wrangler-compatible migration
      // marker commit together. IF NOT EXISTS / OR IGNORE permit cold-start races.
      await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS d1_migrations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT UNIQUE,
          applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
        )`),
        ...statements.map((sql) => db.prepare(sql)),
        db.prepare('INSERT OR IGNORE INTO d1_migrations(name) VALUES(?)').bind(initialMigration),
      ]);
    }
    const hasChallengeMessages = await db
      .prepare('SELECT name FROM d1_migrations WHERE name=?')
      .bind(challengeMessagesMigration)
      .first();
    const hasChallengeMessagesTable = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='challenge_messages'")
      .first();
    if (!hasChallengeMessages || !hasChallengeMessagesTable) {
      // Explicitly allow this additive, idempotent migration for existing installs.
      // Keep arbitrary future SQL out of the request-time bootstrap.
      await db.batch([
        db.prepare(challengeMessagesSchema),
        db
          .prepare('INSERT OR IGNORE INTO d1_migrations(name) VALUES(?)')
          .bind(challengeMessagesMigration),
      ]);
    }
    const hasAiStrikes = await db
      .prepare('SELECT name FROM d1_migrations WHERE name=?')
      .bind(aiStrikesMigration)
      .first();
    const aiStrikesColumns = await db.prepare('PRAGMA table_info(users)').all<{ name: string }>();
    if (!hasAiStrikes || !aiStrikesColumns.results.some((c) => c.name === 'ai_strikes')) {
      // ALTER TABLE ADD COLUMN is not idempotent; check the column first so a
      // cold-start race or a Wrangler-applied migration cannot fail the batch.
      const marker = db
        .prepare('INSERT OR IGNORE INTO d1_migrations(name) VALUES(?)')
        .bind(aiStrikesMigration);
      const columns = await db.prepare('PRAGMA table_info(users)').all<{ name: string }>();
      if (columns.results.some((column) => column.name === 'ai_strikes')) {
        await marker.run();
      } else {
        try {
          await db.batch([db.prepare(aiStrikesSchema), marker]);
        } catch {
          // A concurrent cold start may have added the column first.
          const retry = await db.prepare('PRAGMA table_info(users)').all<{ name: string }>();
          if (!retry.results.some((column) => column.name === 'ai_strikes')) throw new Error();
          await marker.run();
        }
      }
    }
    const hasCaptchaPool = await db
      .prepare('SELECT name FROM d1_migrations WHERE name=?')
      .bind(captchaPoolMigration)
      .first();
    const hasCaptchaPoolTable = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='captcha_pool'")
      .first();
    if (!hasCaptchaPool || !hasCaptchaPoolTable) {
      // Idempotent CREATE TABLE/INDEX only, same allowlist pattern as 0002.
      await db.batch([
        ...captchaPoolSchema
          .split(';')
          .map((sql) => sql.trim())
          .filter(Boolean)
          .map((sql) => db.prepare(sql)),
        db
          .prepare('INSERT OR IGNORE INTO d1_migrations(name) VALUES(?)')
          .bind(captchaPoolMigration),
      ]);
    }
    const hasAiStrikesAt = await db
      .prepare('SELECT name FROM d1_migrations WHERE name=?')
      .bind(aiStrikesAtMigration)
      .first();
    const aiStrikesAtColumns = await db.prepare('PRAGMA table_info(users)').all<{ name: string }>();
    if (!hasAiStrikesAt || !aiStrikesAtColumns.results.some((c) => c.name === 'ai_strikes_at')) {
      // Same non-idempotent ALTER pattern as 0003: check the column first.
      const marker = db
        .prepare('INSERT OR IGNORE INTO d1_migrations(name) VALUES(?)')
        .bind(aiStrikesAtMigration);
      const columns = await db.prepare('PRAGMA table_info(users)').all<{ name: string }>();
      if (columns.results.some((column) => column.name === 'ai_strikes_at')) {
        await marker.run();
      } else {
        try {
          await db.batch([db.prepare(aiStrikesAtSchema), marker]);
        } catch {
          const retry = await db.prepare('PRAGMA table_info(users)').all<{ name: string }>();
          if (!retry.results.some((column) => column.name === 'ai_strikes_at')) throw new Error();
          await marker.run();
        }
      }
    }
    const hasCaptchaPoolHint = await db
      .prepare('SELECT name FROM d1_migrations WHERE name=?')
      .bind(captchaPoolHintMigration)
      .first();
    const captchaPoolColumns = await db
      .prepare('PRAGMA table_info(captcha_pool)')
      .all<{ name: string }>();
    if (!hasCaptchaPoolHint || !captchaPoolColumns.results.some((c) => c.name === 'hint')) {
      // Same non-idempotent ALTER pattern as 0003/0005: check the column
      // first (the hint column on captcha_pool, for the letnum captcha).
      const marker = db
        .prepare('INSERT OR IGNORE INTO d1_migrations(name) VALUES(?)')
        .bind(captchaPoolHintMigration);
      const columns = await db.prepare('PRAGMA table_info(captcha_pool)').all<{ name: string }>();
      if (columns.results.some((column) => column.name === 'hint')) {
        await marker.run();
      } else {
        try {
          await db.batch([db.prepare(captchaPoolHintSchema), marker]);
        } catch {
          const retry = await db.prepare('PRAGMA table_info(captcha_pool)').all<{ name: string }>();
          if (!retry.results.some((column) => column.name === 'hint')) throw new Error();
          await marker.run();
        }
      }
    }

    const hasCaptchaRandomPool = await db
      .prepare('SELECT name FROM d1_migrations WHERE name=?')
      .bind(captchaRandomPoolMigration)
      .first();
    const challengeColumns = await db.prepare('PRAGMA table_info(challenges)').all<{ name: string }>();
    const poolColumns = await db.prepare('PRAGMA table_info(captcha_pool)').all<{ name: string }>();
    const hasSeenTable = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='captcha_seen'")
      .first();
    if (
      !hasCaptchaRandomPool ||
      !challengeColumns.results.some((c) => c.name === 'pool_id') ||
      !poolColumns.results.some((c) => c.name === 'claimed_until') ||
      !hasSeenTable
    ) {
      // 0007: random-draw pool (challenge->pool link, claim expiry, per-user
      // seen table). ALTERs are not idempotent, so only run the missing
      // statements from the reviewed migration file, in file order.
      const wanted = captchaRandomPoolSchema
        .split(';')
        .map((sql) => sql.trim())
        .filter(Boolean)
        .filter((sql) => {
          if (sql.includes('challenges ADD COLUMN pool_id'))
            return !challengeColumns.results.some((c) => c.name === 'pool_id');
          if (sql.includes('captcha_pool ADD COLUMN claimed_until'))
            return !poolColumns.results.some((c) => c.name === 'claimed_until');
          return true; // CREATE TABLE/INDEX IF NOT EXISTS are idempotent
        });
      const marker = db
        .prepare('INSERT OR IGNORE INTO d1_migrations(name) VALUES(?)')
        .bind(captchaRandomPoolMigration);
      try {
        await db.batch([...wanted.map((sql) => db.prepare(sql)), marker]);
      } catch {
        // Concurrent cold start may have applied it first; verify then mark.
        const retryChallenges = await db
          .prepare('PRAGMA table_info(challenges)')
          .all<{ name: string }>();
        const retryPool = await db.prepare('PRAGMA table_info(captcha_pool)').all<{ name: string }>();
        const retrySeen = await db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='captcha_seen'")
          .first();
        if (
          !retryChallenges.results.some((c) => c.name === 'pool_id') ||
          !retryPool.results.some((c) => c.name === 'claimed_until') ||
          !retrySeen
        )
          throw new Error();
        await marker.run();
      }
    }
    const hasGuardV2 = await db
      .prepare('SELECT name FROM d1_migrations WHERE name=?')
      .bind(guardV2Migration)
      .first();
    const hasFeatures = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='features'")
      .first();
    if (!hasGuardV2 || !hasFeatures) {
      await db.batch([
        ...guardV2Schema.split(';').map((sql) => sql.trim()).filter(Boolean).map((sql) => db.prepare(sql)),
        db.prepare('INSERT OR IGNORE INTO d1_migrations(name) VALUES(?)').bind(guardV2Migration),
      ]);
    }
    ready.add(db);
  } catch {
    // Database errors can contain stored data. Expose only actionable guidance.
    throw new DatabaseSetupError(
      '数据库初始化暂时失败，请稍后重试；若持续失败，请检查 DB 绑定和 D1 用量。',
    );
  }
}

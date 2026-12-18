import { z } from 'zod';
import type { Person, Settings } from '../shared/types';
import type { Env, Link, Message, TgUser } from './types';
import { messageKind, now } from './security';

// AI review models: only Cloudflare Workers AI models that were verified
// by live A/B on 2026-12-07. Text models must
// return JSON verdicts; vision models must read image text. The '' value
// for a backup means "no backup model". Keeping this an allowlist (not
// free text) prevents a typo from silently breaking review — a bad model
// name fails every call and the review fails open.
export const TEXT_REVIEW_MODELS = [
  '@cf/meta/llama-3.1-8b-instruct-fp8-fast',
  '@cf/qwen/qwen3.8-27b',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
] as const;
export const IMAGE_REVIEW_MODELS = [
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/meta/llama-3.2-11b-vision-instruct',
] as const;
export const settingsSchema = z
  .object({
    verification: z.enum(['native', 'turnstile', 'gif']),
    verifiedHours: z.number().int().min(1).max(720),
    messagesPerMinute: z.number().int().min(1).max(60),
    blockLinks: z.boolean(),
    aiReview: z.boolean(),
    textReviewModel: z.enum(TEXT_REVIEW_MODELS),
    textReviewBackupModel: z.enum([...TEXT_REVIEW_MODELS, '']),
    imageReviewModel: z.enum(IMAGE_REVIEW_MODELS),
    imageReviewBackupModel: z.enum([...IMAGE_REVIEW_MODELS, '']),
    keywords: z.array(z.string().trim().min(1).max(100)).max(100),
    paused: z.boolean(),
    retentionDays: z.number().int().min(1).max(365),
    storeContent: z.boolean(),
    welcome: z.string().max(1000),
    turnstileSiteKey: z.string().max(200),
    guardV2: z.boolean(),
    shadowMode: z.boolean(),
    linkHoldSeconds: z.number().int().min(5).max(300),
    codeHoldSeconds: z.number().int().min(10).max(600),
    featureHighScore: z.number().int().min(10).max(500),
    featureBanScore: z.number().int().min(20).max(1000),
    safeDomains: z.array(z.string().trim().toLowerCase().max(100)).max(50),
  })
  .superRefine((v, ctx) => {
    if (v.textReviewBackupModel && v.textReviewBackupModel === v.textReviewModel)
      ctx.addIssue({
        code: 'custom',
        path: ['textReviewBackupModel'],
        message: '备用模型不能与主模型相同',
      });
    if (v.imageReviewBackupModel && v.imageReviewBackupModel === v.imageReviewModel)
      ctx.addIssue({
        code: 'custom',
        path: ['imageReviewBackupModel'],
        message: '备用模型不能与主模型相同',
      });
  });
export const defaultSettings: Settings = {
  verification: 'gif',
  verifiedHours: 3,
  messagesPerMinute: 10,
  blockLinks: false,
  aiReview: true,
  textReviewModel: '@cf/meta/llama-3.1-8b-instruct-fp8-fast',
  textReviewBackupModel: '@cf/qwen/qwen3.8-27b',
  imageReviewModel: '@cf/meta/llama-4-scout-17b-16e-instruct',
  // No default image backup: the only other verified vision model
  // (@cf/meta/llama-3.2-11b-vision-instruct) is license-gated per account
  // (must submit prompt 'agree' first), so a fresh deploy that has not
  // accepted that license would silently get a dead backup. It stays in
  // IMAGE_REVIEW_MODELS for admins who have accepted the license and pick
  // it explicitly in settings.
  imageReviewBackupModel: '',
  keywords: [],
  paused: false,
  retentionDays: 30,
  storeContent: true,
  welcome: '你好，欢迎留言。请先完成验证，再发送你的消息。',
  turnstileSiteKey: '',
  guardV2: true,
  shadowMode: false,
  linkHoldSeconds: 30,
  codeHoldSeconds: 60,
  featureHighScore: 60,
  featureBanScore: 100,
  safeDomains: [],
};
export async function getValue(env: Env, key: string): Promise<string | null> {
  return (
    (
      await env.DB.prepare('SELECT value FROM settings WHERE key = ?')
        .bind(key)
        .first<{ value: string }>()
    )?.value ?? null
  );
}
export async function setValue(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  )
    .bind(key, value)
    .run();
}
export interface SettingsHealth {
  settings: Settings;
  /**
   * Stored-config problems that forced a fallback to defaults: 'config'
   * for unparseable / non-object JSON, otherwise the field names whose
   * stored values were invalid. Field names only, never values, so this
   * is safe to log and to return to the admin panel. Empty when healthy
   * (including no config stored yet and legacy configs missing new keys).
   */
  issues: string[];
}
export async function getSettings(env: Env): Promise<Settings> {
  const { settings, issues } = await getSettingsWithHealth(env);
  // Corrupt config must not fall back silently: the effective settings may
  // differ from what the admin saved (e.g. paused/aiReview back to
  // defaults). The admin API also surfaces `issues` (index.ts) and logs a
  // deduplicated event; this line covers webhook-only paths.
  if (issues.length)
    console.error(`stored config invalid, fell back to defaults for: ${issues.join(', ')}`);
  return settings;
}
export async function getSettingsWithHealth(env: Env): Promise<SettingsHealth> {
  const value = await getValue(env, 'config');
  if (!value) return { settings: { ...defaultSettings }, issues: [] };
  let stored: Record<string, unknown>;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return { settings: { ...defaultSettings }, issues: ['config'] };
    stored = parsed as Record<string, unknown>;
  } catch {
    return { settings: { ...defaultSettings }, issues: ['config'] };
  }
  // Legacy configs only carry verifiedDays (whole days); convert to hours so
  // the effective validity survives the switch to verifiedHours.
  if (stored.verifiedHours === undefined && typeof stored.verifiedDays === 'number')
    stored.verifiedHours = Math.min(720, Math.max(1, Math.round(stored.verifiedDays * 24)));
  // Per-field fallback: one stale/invalid stored field (e.g. a model that
  // was later removed from the allowlist) must not brick the bot or the
  // settings page. Valid fields keep their stored values.
  const result = { ...defaultSettings } as Record<string, unknown>;
  const issues: string[] = [];
  for (const key of Object.keys(defaultSettings) as (keyof Settings)[]) {
    if (!(key in stored)) continue;
    const field = settingsSchema.shape[key].safeParse(stored[key]);
    if (field.success) result[key] = field.data;
    else issues.push(key);
  }
  const settings = result as unknown as Settings;
  if (settings.textReviewBackupModel === settings.textReviewModel) {
    settings.textReviewBackupModel = '';
    issues.push('textReviewBackupModel');
  }
  if (settings.imageReviewBackupModel === settings.imageReviewModel) {
    settings.imageReviewBackupModel = '';
    issues.push('imageReviewBackupModel');
  }
  return { settings, issues };
}
export async function getConfigRevision(env: Env): Promise<number> {
  const value = await getValue(env, 'config');
  if (!value) return 0;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return typeof parsed._rev === 'number' ? parsed._rev : 0;
  } catch {
    return 0;
  }
}
/**
 * Flip only `paused` in the stored config, atomically. The owner's
 * /pause /resume must not write back a whole settings snapshot taken at
 * update start: a concurrent admin-panel save (keywords, models, ...)
 * would be silently overwritten by the stale copy. json_set updates the
 * one field and bumps _rev in a single statement, so a panel save based
 * on the pre-pause revision then correctly gets a 409 instead of
 * clobbering the pause. Returns the new revision.
 */
export async function setPaused(env: Env, paused: boolean): Promise<number> {
  let corrupt = false;
  try {
    const row = await env.DB.prepare(
      `UPDATE settings
       SET value = json_set(value, '$.paused', json(?),
                            '$._rev', COALESCE(json_extract(value, '$._rev'), 0) + 1)
       WHERE key = 'config'
       RETURNING json_extract(value, '$._rev') AS rev`,
    )
      .bind(paused ? 'true' : 'false')
      .first<{ rev: number }>();
    if (row) return row.rev;
  } catch {
    // Stored config is not valid JSON: json_set cannot patch it. Fall
    // through and rewrite a clean config below (the corruption is also
    // reported by getSettings / the admin API).
    corrupt = true;
    console.error('stored config invalid, rewriting defaults to apply paused change');
  }
  if (!corrupt) {
    // No config row yet: materialize defaults with the flag. INSERT OR
    // IGNORE so a row created concurrently is patched, not overwritten.
    const inserted = await env.DB.prepare(
      `INSERT OR IGNORE INTO settings(key,value) VALUES('config',?)
       RETURNING json_extract(value, '$._rev') AS rev`,
    )
      .bind(JSON.stringify({ ...defaultSettings, paused, _rev: 1 }))
      .first<{ rev: number }>();
    if (inserted) return inserted.rev;
    return setPaused(env, paused);
  }
  await setValue(env, 'config', JSON.stringify({ ...defaultSettings, paused, _rev: 1 }));
  return 1;
}
export async function touchUser(env: Env, user: TgUser): Promise<Person> {
  const id = String(user.id),
    at = now();
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ').slice(0, 200);
  const row = await env.DB.prepare(
    `INSERT INTO users(id,name,username,first_seen,last_seen) VALUES(?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,username=excluded.username,last_seen=excluded.last_seen
    RETURNING *`,
  )
    .bind(id, name, user.username || '', at, at)
    .first<Person>();
  return row!;
}
export async function getUser(env: Env, id: string): Promise<Person | null> {
  return env.DB.prepare('SELECT * FROM users WHERE id=?').bind(id).first<Person>();
}
export async function takeRate(
  env: Env,
  key: string,
  limit: number,
  seconds: number,
): Promise<boolean> {
  const at = now();
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits(key,count,expires_at) VALUES(?,1,?)
    ON CONFLICT(key) DO UPDATE SET count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
    expires_at=CASE WHEN expires_at<=? THEN excluded.expires_at ELSE expires_at END RETURNING count`,
  )
    .bind(key, at + seconds, at, at)
    .first<{ count: number }>();
  return !!row && row.count <= limit;
}
export async function logEvent(
  env: Env,
  data: {
    user?: string;
    direction?: string;
    status: string;
    reason: string;
    message?: Message;
    content?: string;
    detail?: string;
    storeContent?: boolean;
    id?: string;
  },
): Promise<void> {
  const text = data.content ?? data.message?.text ?? data.message?.caption ?? '';
  await env.DB.prepare(
    `INSERT OR IGNORE INTO events(id,created_at,user_id,direction,status,reason,message_type,content,message_id,detail)
    VALUES(?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      data.id || crypto.randomUUID(),
      now(),
      data.user || null,
      data.direction || 'system',
      data.status,
      data.reason,
      data.message ? messageKind(data.message) : 'system',
      data.storeContent === false ? '' : text.slice(0, 4096),
      data.message?.message_id ?? null,
      (data.detail || '').slice(0, 1000),
    )
    .run();
}
export async function findLink(env: Env, chat: string, message: number): Promise<Link | null> {
  return env.DB.prepare(
    `SELECT * FROM message_links WHERE (source_chat=? AND source_message=?) OR (target_chat=? AND target_message=?) LIMIT 1`,
  )
    .bind(chat, message, chat, message)
    .first<Link>();
}
// AI ad strikes are kept as history (the ban itself is immediate on the
// first AI ad verdict); counts decay outside a 30-day window anchored at
// the first strike of the window.
export const AI_STRIKE_WINDOW_SECONDS = 30 * 86400;

/**
 * Atomically record one AI ad strike and return the in-window count.
 * Single UPDATE ... RETURNING avoids the read-modify-write race where
 * concurrent ad messages from one user lose increments.
 */
export async function recordAiStrike(env: Env, userId: string): Promise<number> {
  const at = now();
  const row = await env.DB.prepare(
    `UPDATE users SET
      ai_strikes = CASE WHEN ai_strikes_at > 0 AND ai_strikes_at < ? THEN 1 ELSE ai_strikes + 1 END,
      ai_strikes_at = CASE WHEN ai_strikes_at = 0 OR ai_strikes_at < ? THEN ? ELSE ai_strikes_at END
    WHERE id=? RETURNING ai_strikes`,
  )
    .bind(at - AI_STRIKE_WINDOW_SECONDS, at - AI_STRIKE_WINDOW_SECONDS, at, userId)
    .first<{ ai_strikes: number }>();
  return row?.ai_strikes ?? 0;
}

export async function changeUser(
  env: Env,
  id: string,
  action: 'ban' | 'unban' | 'trust' | 'untrust' | 'reset',
  reason = '',
  duration = 0,
): Promise<boolean> {
  if (id === env.OWNER_ID) return false;
  let user = await getUser(env, id);
  if (!user && (action === 'ban' || action === 'trust')) {
    // Pre-emptive ban/trust of a known ID that has not messaged yet.
    await env.DB.prepare(
      'INSERT OR IGNORE INTO users(id,name,username,first_seen,last_seen) VALUES(?,?,?,?,?)',
    )
      .bind(id, '', '', now(), now())
      .run();
    user = await getUser(env, id);
  }
  if (!user) return false;
  const queries: Record<string, string> = {
    ban: 'UPDATE users SET banned_until=?,ban_reason=?,trusted=0,verified_until=0 WHERE id=?',
    unban:
      "UPDATE users SET banned_until=0,ban_reason='',verify_failures=0,cooldown_until=0,ai_strikes=0,ai_strikes_at=0 WHERE id=?",
    trust: "UPDATE users SET trusted=1,banned_until=0,ban_reason='' WHERE id=?",
    untrust: 'UPDATE users SET trusted=0 WHERE id=?',
    reset:
      'UPDATE users SET verified_until=0,verify_failures=0,cooldown_until=0,trusted=0 WHERE id=?',
  };
  const stmt = env.DB.prepare(queries[action]);
  await env.DB.batch([
    action === 'ban'
      ? stmt.bind(duration ? now() + duration : -1, reason.slice(0, 300), id)
      : stmt.bind(id),
    env.DB.prepare('DELETE FROM challenges WHERE user_id=?').bind(id),
  ]);
  await logEvent(env, { user: id, status: 'action', reason: action, detail: reason });
  return true;
}
export async function cleanup(env: Env): Promise<void> {
  const settings = await getSettings(env),
    at = now(),
    cutoff = at - settings.retentionDays * 86400;
  // Bounded batches avoid large deletes exceeding free-plan CPU/write quotas.
  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM events WHERE id IN (SELECT id FROM events WHERE created_at<? LIMIT 2000)',
    ).bind(cutoff),
    env.DB.prepare(
      'DELETE FROM message_links WHERE id IN (SELECT id FROM message_links WHERE created_at<? LIMIT 2000)',
    ).bind(cutoff),
    env.DB.prepare(
      'DELETE FROM updates WHERE id IN (SELECT id FROM updates WHERE started_at<? LIMIT 5000)',
    ).bind(at - 7 * 86400),
    env.DB.prepare('DELETE FROM challenges WHERE expires_at<?').bind(at),
    env.DB.prepare(
      'DELETE FROM rate_limits WHERE key IN (SELECT key FROM rate_limits WHERE expires_at<? LIMIT 5000)',
    ).bind(at),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(at),
    env.DB.prepare('DELETE FROM context_messages WHERE created_at<?').bind(at - 2 * 86400),
    env.DB.prepare('DELETE FROM review_log WHERE created_at<?').bind(cutoff),
    env.DB.prepare('DELETE FROM user_tags WHERE expires_at<?').bind(at),
    env.DB.prepare("DELETE FROM held_messages WHERE state!='held' AND created_at<?").bind(at - 7 * 86400),
    // Visitor slimming: ordinary inactive rows go entirely; banned rows are
    // kept minimal and expire after 180 days (returning = new user);
    // trusted (whitelist) rows are never auto-deleted.
    env.DB.prepare(
      'DELETE FROM users WHERE trusted=0 AND banned_until<=? AND last_seen<? AND id NOT IN (SELECT user_id FROM message_links)',
    ).bind(at, at - 180 * 86400),
  ]);
}

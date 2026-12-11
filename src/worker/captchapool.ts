// Pre-generated captcha pool (600 MP4 images seeded from the repo).
// Dynamic images only: there is no static-image fallback. When no unseen
// MP4 is ready, issuing fails with a retry notice instead of serving a
// static image.
//
// - Images are generated ahead of time and stored as BLOBs in D1 together with
//   their answer code, the hint (two target colors), and the four answer
//   options (JSON: one correct, three distractors).
// - Issue draws a RANDOM ready image and claims it (state='claimed') so two
//   visitors never get the same image at once. If the visitor does not pass
//   (wrong pick, expiry, abandonment) the image returns to the pool and can
//   be drawn again by others; only a passed image is consumed (bytes dropped).
// - Per-user no-repeat: captcha_seen records every image a user was shown;
//   the same user never draws the same image again within 3 hours.
// - Codes are globally unique forever: captcha_pool.code is UNIQUE and used
//   rows keep their code, so a newly generated code can never repeat any code
//   that was ever pooled or served.
// - Refills are bounded per invocation (image generation costs a few ms CPU
//   each) and triggered after each issue, on settings save, and by cron.
//
// Two image kinds live in the pool, told apart by magic bytes (no schema
// change; the D1 column is still named `gif` for history, see below):
// - 'mp4': looping H.264 animations, pre-generated on the VM with ffmpeg
//   (tools/generate-letnum-pool.py) and seeded into D1. These are what users
//   should see: sendAnimation renders them inline and looping on iOS.
//   A GIF sent the same way was stored as a document by Telegram and showed
//   as a file row, which is why the pool moved to MP4.
// - Legacy 'png' rows from older versions may still exist in D1; they are
//   never drawn or counted, so visitors only ever see dynamic MP4s.
//
// NOTE: the D1 column is still named `gif` (it predates the switch from
// animated GIF to static PNG; renaming it would need a table rebuild). It
// now stores MP4 or PNG bytes; the TypeScript side calls the payload `image`.
import { now, randomToken } from './security';
import type { Env } from './types';

export const POOL_TARGET = 30;
// A claimed image returns to the pool if not resolved within this window
// (challenge itself lives 60s; the extra minute covers slow callbacks).
export const CLAIM_SECONDS = 120;
// Same user never redraws the same image within 3 hours.
export const SEEN_SECONDS = 3 * 3600;

export type CaptchaFormat = 'mp4' | 'png';

// MP4 files start with a 4-byte box size followed by 'ftyp'; PNG files start
// with the 8-byte signature 89 50 4E 47 0D 0A 1A 0A. Anything unrecognized is
// treated as PNG (the sendPhoto path always renders), so a corrupt row can
// never break issuing a challenge.
export function detectImageFormat(image: Uint8Array): CaptchaFormat {
  if (
    image.length >= 8 &&
    image[4] === 0x66 && // f
    image[5] === 0x74 && // t
    image[6] === 0x79 && // y
    image[7] === 0x70 // p
  )
    return 'mp4';
  return 'png';
}

export interface CaptchaItem {
  id: string | null;
  code: string;
  hint: string;
  options: string[];
  image: Uint8Array;
  format: CaptchaFormat;
}

interface PoolRow {
  id: string;
  code: string;
  hint: string | null;
  options: string;
  gif: ArrayBuffer | null;
}

// Only dynamic MP4 rows count as ready. NOTE: substr() on a BLOB returns a
// BLOB in SQLite, and BLOB = TEXT is never true, so the ftyp magic must be
// compared via hex() — substr(gif,5,4)='ftyp' silently matches nothing.
export const MP4_MAGIC_SQL = "hex(substr(gif,5,4))='66747970'";
export async function poolReadyCount(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM captcha_pool WHERE state='ready' AND gif IS NOT NULL AND ${MP4_MAGIC_SQL}`,
  ).first<{ n: number }>();
  return row?.n ?? 0;
}

// Top up from the bundled MP4 seed only (no static generation). Once the
// bundled 600 are imported this is a no-op; the pool then only shrinks as
// visitors pass, and issuing stops with a retry notice when it runs out.
export async function refillCaptchaPool(env: Env, maxGenerate = 3): Promise<number> {
  return seedBundledCaptchaPool(env, Math.max(maxGenerate, 25));
}

// Return a claimed-but-unpassed image to the pool (wrong pick / replaced
// challenge). No-op for already-consumed rows.
export async function releaseCaptcha(env: Env, poolId: string | null): Promise<void> {
  if (!poolId) return;
  await env.DB.prepare(
    "UPDATE captcha_pool SET state='ready',claimed_until=NULL WHERE id=? AND state='claimed'",
  )
    .bind(poolId)
    .run()
    .catch(() => undefined);
}

// Consume an image the visitor passed with: bytes dropped, never served again.
export async function consumeCaptcha(env: Env, poolId: string | null): Promise<void> {
  if (!poolId) return;
  await env.DB.prepare(
    "UPDATE captcha_pool SET state='used',used_at=?,gif=NULL,claimed_until=NULL WHERE id=? AND state IN ('claimed','ready')",
  )
    .bind(now(), poolId)
    .run()
    .catch(() => undefined);
}

// Draw a random ready MP4 and claim it. Images this user saw in the last
// 3 hours are excluded; if everything ready was already seen by them (or
// the pool is empty), null is returned and the caller asks the visitor to
// retry later — never a repeat and never a static image. Expired claims
// (abandoned challenges) return to the pool first.
export async function takeCaptcha(env: Env, userId?: string): Promise<CaptchaItem | null> {
  const at = now();
  await env.DB.prepare(
    "UPDATE captcha_pool SET state='ready',claimed_until=NULL WHERE state='claimed' AND claimed_until<=?",
  )
    .bind(at)
    .run()
    .catch(() => undefined);
  await env.DB.prepare('DELETE FROM captcha_seen WHERE seen_at<=?')
    .bind(at - SEEN_SECONDS)
    .run()
    .catch(() => undefined);
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = userId
      ? await env.DB.prepare(
          `SELECT id,code,hint,options,gif FROM captcha_pool WHERE id=(
             SELECT id FROM captcha_pool
             WHERE state='ready' AND gif IS NOT NULL AND hex(substr(gif,5,4))='66747970'
               AND id NOT IN (SELECT pool_id FROM captcha_seen WHERE user_id=? AND seen_at>?)
             ORDER BY RANDOM() LIMIT 1)`,
        )
          .bind(userId, at - SEEN_SECONDS)
          .first<PoolRow>()
      : await env.DB.prepare(
          "SELECT id,code,hint,options,gif FROM captcha_pool WHERE id=(SELECT id FROM captcha_pool WHERE state='ready' AND gif IS NOT NULL AND hex(substr(gif,5,4))='66747970' ORDER BY RANDOM() LIMIT 1)",
        ).first<PoolRow>();
    if (!row) return null;
    let options: unknown = null;
    try {
      options = JSON.parse(row.options);
    } catch {
      options = null;
    }
    const validOptions =
      Array.isArray(options) &&
      (options.length === 4 || options.length === 8) && // 8 = legacy rows only; new rows are 4
      options.every((o) => typeof o === 'string') &&
      new Set(options).size === options.length &&
      options.includes(row.code);
    if (!row.gif || !validOptions) {
      // A corrupt row must not block the pool forever: drop it and redraw.
      await env.DB.prepare('DELETE FROM captcha_pool WHERE id=?').bind(row.id).run();
      continue;
    }
    const claimed = await env.DB.prepare(
      "UPDATE captcha_pool SET state='claimed',claimed_until=? WHERE id=? AND state='ready'",
    )
      .bind(at + CLAIM_SECONDS, row.id)
      .run();
    if (claimed.meta.changes === 1) {
      if (userId) {
        try {
          await env.DB.prepare(
            'INSERT INTO captcha_seen(user_id,pool_id,seen_at) VALUES(?,?,?) ON CONFLICT(user_id,pool_id) DO UPDATE SET seen_at=excluded.seen_at',
          )
            .bind(userId, row.id, at)
            .run();
        } catch {
          // Without the seen record the 3h no-repeat rule cannot hold for
          // this image: release it and redraw instead of serving a
          // repeatable image.
          await releaseCaptcha(env, row.id);
          continue;
        }
      }
      return {
        id: row.id,
        code: row.code,
        hint: row.hint ?? '',
        options: options as string[],
        image: new Uint8Array(row.gif),
        format: detectImageFormat(new Uint8Array(row.gif)),
      };
    }
    // Lost a claim race: redraw another random image.
  }
  return null;
}

interface BundledManifestItem {
  id: string;
  code: string;
  hint: string;
  options: string[];
  file: string;
}

// The repo ships 600 pre-generated MP4s under public/captcha-pool/ (static
// assets). A fresh deployment imports them into D1 in small batches (25 per
// trigger, respecting Worker subrequest limits) so new installs are dynamic
// from the first challenge without any manual seeding. Progress is tracked
// in settings.captchaSeedOffset; INSERT OR IGNORE makes retries idempotent
// and skips codes an existing deployment already used. Best-effort: any
// failure leaves the offset untouched and PNG fallback keeps working.
let bundledManifestCache: BundledManifestItem[] | null = null;

export async function seedBundledCaptchaPool(env: Env, maxItems = 25): Promise<number> {
  try {
    const offsetRow = await env.DB.prepare("SELECT value FROM settings WHERE key='captchaSeedOffset'")
      .first<{ value: string }>()
      .catch(() => null);
    const offset = Math.max(0, Number(offsetRow?.value ?? 0) || 0);
    if (offset >= 600) return 0;
    if (!bundledManifestCache) {
      const manifestRes = await env.ASSETS.fetch('https://assets/captcha-pool/manifest.json');
      if (!manifestRes.ok) return 0;
      bundledManifestCache = (await manifestRes.json()) as BundledManifestItem[];
    }
    const manifest = bundledManifestCache;
    if (!Array.isArray(manifest) || offset >= manifest.length) return 0;
    const batch = manifest.slice(offset, offset + maxItems);
    const statements = [];
    for (const item of batch) {
      if (!item?.id || !item?.code || !Array.isArray(item.options) || item.options.length !== 4)
        continue;
      const res = await env.ASSETS.fetch(`https://assets/captcha-pool/${item.file}`);
      if (!res.ok) return 0;
      const bytes = await res.arrayBuffer();
      if (bytes.byteLength < 8 || new Uint8Array(bytes)[4] !== 0x66) return 0;
      statements.push(
        env.DB.prepare(
          'INSERT OR IGNORE INTO captcha_pool(id,code,hint,options,gif,state,created_at) VALUES(?,?,?,?,?,?,?)',
        ).bind(item.id, item.code, item.hint ?? null, JSON.stringify(item.options), bytes, 'ready', now()),
      );
    }
    if (!statements.length) return 0;
    statements.push(
      env.DB.prepare(
        "INSERT INTO settings(key,value) VALUES('captchaSeedOffset',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).bind(String(offset + batch.length)),
    );
    await env.DB.batch(statements);
    return batch.length;
  } catch {
    return 0;
  }
}

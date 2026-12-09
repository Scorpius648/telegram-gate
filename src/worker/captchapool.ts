// Pre-generated captcha pool (target 30 ready images in D1).
//
// - Images are generated ahead of time and stored as BLOBs in D1 together with
//   their answer code, the hint (two target colors), and the four answer
//   options (JSON).
// - Issue takes the oldest ready image (FIFO by insertion order). A used image
//   is marked used and its bytes are dropped; it is never served again.
// - Codes are globally unique forever: captcha_pool.code is UNIQUE and used
//   rows keep their code, so a newly generated code can never repeat any code
//   that was ever pooled or served. Pool rows carry no user identity.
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
// - 'png': static PNGs generated inside the Worker (renderLetnumPng).
//   The Worker cannot run ffmpeg, so refills and the empty-pool fallback
//   still produce PNGs; they render inline via sendPhoto. MP4 rows are only
//   replenished by seeding from the VM, so over time the pool degrades
//   gracefully from MP4 to PNG instead of ever failing to issue a challenge.
//
// NOTE: the D1 column is still named `gif` (it predates the switch from
// animated GIF to static PNG; renaming it would need a table rebuild). It
// now stores MP4 or PNG bytes; the TypeScript side calls the payload `image`.
import { captchaDistractors, randomLetnumSpec, renderLetnumPng } from './pngcaptcha';
import { now, randomToken } from './security';
import type { Env } from './types';

export const POOL_TARGET = 30;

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

function shuffledOptions(code: string): string[] {
  const options = [code, ...captchaDistractors(code, 7)];
  for (let i = options.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    [options[i], options[j]] = [options[j], options[i]];
  }
  return options;
}

async function uniqueSpec(env: Env): Promise<ReturnType<typeof randomLetnumSpec>> {
  for (let i = 0; i < 50; i++) {
    const spec = randomLetnumSpec();
    const exists = await env.DB.prepare('SELECT 1 FROM captcha_pool WHERE code=?')
      .bind(spec.code)
      .first();
    if (!exists) return spec;
  }
  throw new Error('无法生成不重复的验证码');
}

export async function poolReadyCount(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM captcha_pool WHERE state='ready' AND gif IS NOT NULL",
  ).first<{ n: number }>();
  return row?.n ?? 0;
}

// Generate up to maxGenerate new images until the pool reaches POOL_TARGET.
// Returns how many were actually added. Best-effort: callers catch errors.
//
// NOTE: the Worker cannot encode MP4, so refills are static PNGs. That is a
// deliberate graceful downgrade: the VM-seeded MP4 rows are served first
// (FIFO), and once they run out the pool keeps working on PNGs until someone
// seeds fresh MP4s from the VM (tools/generate-letnum-pool.py).
export async function refillCaptchaPool(env: Env, maxGenerate = 3): Promise<number> {
  const deficit = POOL_TARGET - (await poolReadyCount(env));
  const count = Math.min(deficit, maxGenerate);
  let made = 0;
  for (let i = 0; i < count; i++) {
    const spec = await uniqueSpec(env);
    const options = shuffledOptions(spec.code);
    const image = renderLetnumPng(spec);
    try {
      await env.DB.prepare(
        'INSERT INTO captcha_pool(id,code,hint,options,gif,state,created_at) VALUES(?,?,?,?,?,?,?)',
      )
        .bind(randomToken(16), spec.code, spec.hint, JSON.stringify(options), image, 'ready', now())
        .run();
      made++;
    } catch {
      // UNIQUE(code) race with a concurrent refill: skip, next round retries.
    }
  }
  return made;
}

// Claim the oldest ready image (FIFO). The claim is a conditional UPDATE so
// two concurrent issues can never serve the same image.
export async function takeCaptcha(env: Env): Promise<CaptchaItem | null> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = await env.DB.prepare(
      "SELECT id,code,hint,options,gif FROM captcha_pool WHERE state='ready' ORDER BY rowid ASC LIMIT 1",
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
      (options.length === 4 || options.length === 8) &&
      options.every((o) => typeof o === 'string') &&
      new Set(options).size === options.length &&
      options.includes(row.code);
    if (!row.gif || !validOptions) {
      // A corrupt head row must not block the pool forever: drop it and
      // move on to the next ready row.
      await env.DB.prepare('DELETE FROM captcha_pool WHERE id=?').bind(row.id).run();
      continue;
    }
    const claimed = await env.DB.prepare(
      "UPDATE captcha_pool SET state='used',used_at=?,gif=NULL WHERE id=? AND state='ready'",
    )
      .bind(now(), row.id)
      .run();
    if (claimed.meta.changes === 1)
      return {
        code: row.code,
        hint: row.hint ?? '',
        options: options as string[],
        image: new Uint8Array(row.gif),
        format: detectImageFormat(new Uint8Array(row.gif)),
      };
  }
  return null;
}

// Fallback when the pool is empty: generate one image on the spot and record
// its code as used, so the global no-repeat rule still holds.
export async function generateCaptchaNow(env: Env): Promise<CaptchaItem> {
  // The code must be recorded before serving, or the no-repeat rule breaks.
  // Retry with a fresh spec on a UNIQUE race instead of serving unrecorded.
  for (let attempt = 0; attempt < 5; attempt++) {
    const spec = await uniqueSpec(env);
    const options = shuffledOptions(spec.code);
    const image = renderLetnumPng(spec);
    try {
      await env.DB.prepare(
        'INSERT INTO captcha_pool(id,code,hint,options,gif,state,created_at,used_at) VALUES(?,?,?,?,?,?,?,?)',
      )
        .bind(
          randomToken(16),
          spec.code,
          spec.hint,
          JSON.stringify(options),
          null,
          'used',
          now(),
          now(),
        )
        .run();
      return { code: spec.code, hint: spec.hint, options, image, format: 'png' };
    } catch {
      if (attempt === 4) throw new Error('无法生成验证码');
    }
  }
  throw new Error('无法生成验证码');
}

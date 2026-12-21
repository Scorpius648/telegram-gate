import type { Person } from '../shared/types';
import type { BotContext, Challenge } from './types';
import {
  consumeCaptcha,
  refillCaptchaPool,
  releaseCaptcha,
  seedBundledCaptchaPool,
  takeCaptcha,
} from './captchapool';
import { isBanned, now, randomToken } from './security';
import { getUser, getValue, logEvent, takeRate } from './store';
import { sendAnimation, sendText, telegram, TelegramError } from './telegram';

/** Short callback toast; the persistent resend reminder is sent as its own
 * message so the visitor still sees it after the prompt is deleted. */
export const verificationSuccessText = '✅ 验证通过';

export const verificationSuccessMessage = '✅ 验证通过，现在可以发送留言了，请重新发送。';

/** After a pass deletes its prompt, proactively remind the visitor to resend
 * (pre-verification messages were not forwarded). Best-effort: a failed send
 * must never undo the verification. Callers invoke this only on the single
 * successful completeChallenge, so replays/concurrency cannot duplicate it. */
export async function sendVerificationSuccess(ctx: BotContext, userId: string): Promise<void> {
  await sendText(ctx.env, userId, verificationSuccessMessage).catch(() => undefined);
}

/** Passed verification removes its own prompt at once, keeping the chat
 * clean like other gate bots. Best-effort: a failed delete (message already
 * gone, bot blocked) must never undo or block the verification. */
export async function deleteChallengeMessage(
  ctx: BotContext,
  userId: string,
  messageId: number | null,
): Promise<void> {
  if (messageId === null) return;
  await telegram(ctx.env, 'deleteMessage', { chat_id: userId, message_id: messageId }).catch(
    () => undefined,
  );
}

export async function issueChallenge(
  ctx: BotContext,
  user: Person,
  force = false,
): Promise<boolean> {
  const { env, settings } = ctx,
    at = now();
  if (isBanned(user)) return false;
  if (user.cooldown_until > at) {
    if (await takeRate(env, `cooldown-notice:${user.id}`, 1, 60))
      await sendText(
        env,
        user.id,
        `验证尝试过多，请在 ${Math.max(1, Math.ceil((user.cooldown_until - at) / 60))} 分钟后重试。`,
      );
    return false;
  }
  if (user.cooldown_until > 0) {
    await env.DB.prepare(
      'UPDATE users SET verify_failures=0,cooldown_until=0 WHERE id=? AND cooldown_until<=?',
    )
      .bind(user.id, at)
      .run();
  }
  const existing = await env.DB.prepare('SELECT * FROM challenges WHERE user_id=?')
    .bind(user.id)
    .first<Challenge>();
  if (!force && existing && existing.expires_at > at && existing.kind === settings.verification) {
    if (await takeRate(env, `verify-notice:${user.id}`, 1, 60))
      await sendText(env, user.id, '请完成上方的验证。验证后请重新发送刚才的留言。');
    return false;
  }
  if (!(await takeRate(env, `challenge:${user.id}`, 3, 60))) {
    if (await takeRate(env, `challenge-notice:${user.id}`, 1, 60))
      await sendText(env, user.id, '验证请求太频繁，请稍后再发送 /verify。').catch(() => undefined);
    return false;
  }
  // Replacing an unresolved challenge returns its image to the pool; the
  // per-user 3h seen record still prevents redrawing it for this user.
  if (existing?.pool_id) await releaseCaptcha(env, existing.pool_id);
  const id = randomToken(16);
  let answer = '',
    poolId: string | null = null,
    prompt = '',
    reply_markup: unknown,
    imageBytes: Uint8Array | null = null;
  if (settings.verification === 'gif') {
    // Draw a random pre-generated dynamic image (excluding ones this user
    // saw in the last 3 hours). No static fallback: if nothing unseen is
    // ready, ask the visitor to retry later instead of serving a static
    // image or a repeat.
    await seedBundledCaptchaPool(env);
    const item = await takeCaptcha(env, user.id);
    if (!item) {
      await sendText(env, user.id, '验证图暂时不足，请稍后再发送 /verify 重试。').catch(
        () => undefined,
      );
      return false;
    }
    poolId = item.id;
    const buttons = item.options.map((value) => {
      const token = randomToken(4);
      if (value === item.code) answer = token;
      return { text: value, callback_data: `g:${id}:${token}` };
    });
    reply_markup = {
      inline_keyboard: Array.from({ length: Math.ceil(buttons.length / 2) }, (_, i) =>
        buttons.slice(i * 2, i * 2 + 2),
      ),
    };
    // Two-color letnum hint (e.g. "只选绿色和白色的字符（字母和数字），按从左
    // 到右拼出答案"); rows seeded before the hint column fall back to the old
    // color wording.
    const hint = item.hint || '请看图中的颜色，从左到右选择正确的颜色组合。';
    const suffix = `\n\n${hint}\n选错会立即换一张新图。60 秒内有效，验证后请重新发送留言。`;
    // Telegram photo/animation captions are capped at 1024 chars; a long
    // welcome must not make every captcha send fail. Count UTF-16 units
    // (emoji count double) without splitting a surrogate pair.
    let welcome = '';
    for (const ch of settings.welcome) {
      if (welcome.length + ch.length > 1024 - suffix.length) break;
      welcome += ch;
    }
    prompt = `${welcome}${suffix}`;
    imageBytes = item.image;
  } else if (settings.verification === 'turnstile') {
    const origin = (await getValue(env, 'publicOrigin')) || ctx.origin;
    prompt = `${settings.welcome}\n\n点击下方按钮完成验证。链接 5 分钟内有效，验证后请重新发送留言。`;
    reply_markup = {
      inline_keyboard: [[{ text: '🛡 完成人机验证', url: `${origin}/verify#${id}` }]],
    };
  } else {
    const random = crypto.getRandomValues(new Uint32Array(4));
    const a = 2 + (random[0] % 17),
      b = 2 + (random[1] % 13);
    const correct = a + b;
    const options = [
      correct - 3,
      correct - 2,
      correct - 1,
      correct,
      correct + 1,
      correct + 2,
      correct + 4,
      correct + 6,
    ];
    for (let i = options.length - 1; i > 0; i--) {
      const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
      [options[i], options[j]] = [options[j], options[i]];
    }
    reply_markup = {
      inline_keyboard: [0, 1].map((row) =>
        options.slice(row * 4, row * 4 + 4).map((value) => {
          const token = randomToken(4);
          if (value === correct) answer = token;
          return { text: String(value), callback_data: `v:${id}:${token}` };
        }),
      ),
    };
    prompt = `${settings.welcome}\n\n请选择 ${a} + ${b} 的结果。\n5 分钟内有效，验证后请重新发送留言。`;
  }
  await env.DB.batch([
    // Replacing a challenge also removes its old Telegram prompt association.
    env.DB.prepare('DELETE FROM challenges WHERE user_id=?').bind(user.id),
    env.DB.prepare(
      'INSERT INTO challenges(id,user_id,kind,answer,pool_id,expires_at,created_at) VALUES(?,?,?,?,?,?,?)',
    ).bind(
      id,
      user.id,
      settings.verification,
      answer,
      poolId,
      // GIF challenges live 60 seconds; other modes keep 5 minutes.
      at + (settings.verification === 'gif' ? 60 : 300),
      at,
    ),
  ]);
  let sent: { message_id: number };
  try {
    // Dynamic MP4 pool rows go out as looping animations.
    sent = imageBytes
      ? await sendAnimation(env, user.id, imageBytes, prompt, reply_markup)
      : await sendText(env, user.id, prompt, { reply_markup });
  } catch (error) {
    // A damaged pool image must not leave the visitor without a challenge:
    // redraw another dynamic image and retry once with a new answer. No
    // static fallback — if nothing else is ready, the challenge is dropped
    // and the visitor retries with /verify.
    if (!imageBytes) {
      await env.DB.prepare('DELETE FROM challenges WHERE id=?').bind(id).run();
      throw error;
    }
    try {
      await releaseCaptcha(env, poolId);
      const item = await takeCaptcha(env, user.id);
      if (!item) throw error;
      let fallbackAnswer = '';
      const buttons = item.options.map((value) => {
        const token = randomToken(4);
        if (value === item.code) fallbackAnswer = token;
        return { text: value, callback_data: `g:${id}:${token}` };
      });
      await env.DB.prepare('UPDATE challenges SET answer=?,pool_id=? WHERE id=?')
        .bind(fallbackAnswer, item.id, id)
        .run();
      sent = await sendAnimation(env, user.id, item.image, prompt, {
        inline_keyboard: Array.from({ length: Math.ceil(buttons.length / 2) }, (_, i) =>
          buttons.slice(i * 2, i * 2 + 2),
        ),
      });
    } catch {
      await env.DB.prepare('DELETE FROM challenges WHERE id=?').bind(id).run();
      throw error;
    }
  }
  if (settings.verification === 'turnstile') {
    // The browser never supplies Telegram IDs. Persist the bot's own response,
    // but don't recreate a challenge that was consumed/reset while sending.
    await env.DB.prepare(
      'INSERT INTO challenge_messages(challenge_id,message_id) SELECT id,? FROM challenges WHERE id=? AND user_id=?',
    )
      .bind(sent.message_id, id, user.id)
      .run();
  }
  if (settings.verification === 'gif') {
    // Continue importing the bundled MP4 seed if it is not done yet
    // (bounded, best-effort; the daily cron and settings save also do).
    try {
      await refillCaptchaPool(env, 2);
    } catch {
      // The challenge is already sent; a failed refill must not undo it.
    }
  }
  return true;
}

export async function completeChallenge(
  ctx: BotContext,
  id: string,
  userId: string,
  kind: string,
  answer: string,
): Promise<boolean> {
  const at = now();
  const result = await ctx.env.DB.prepare(
    `DELETE FROM challenges WHERE id=? AND user_id=? AND kind=? AND answer=? AND expires_at>? RETURNING user_id,pool_id`,
  )
    .bind(id, userId, kind, answer, at)
    .first<{ user_id: string; pool_id: string | null }>();
  if (!result) return false;
  // Passed: consume the image so its known answer is never served again.
  await consumeCaptcha(ctx.env, result.pool_id);
  const updated = await ctx.env.DB.prepare(
    `UPDATE users SET verified_until=?,verify_failures=0,cooldown_until=0
    WHERE id=? AND banned_until!=-1 AND banned_until<=? AND cooldown_until<=? RETURNING id`,
  )
    .bind(at + ctx.settings.verifiedHours * 3600, userId, at, at)
    .first();
  if (!updated) return false;
  await logEvent(ctx.env, { user: userId, status: 'verified', reason: 'verified' });
  return true;
}

export async function failChallenge(ctx: BotContext, id: string, userId: string): Promise<void> {
  const claim = await ctx.env.DB.prepare(
    'DELETE FROM challenges WHERE id=? AND user_id=? RETURNING id,pool_id',
  )
    .bind(id, userId)
    .first<{ id: string; pool_id: string | null }>();
  if (!claim) return;
  // Not passed: image returns to the pool for other visitors.
  await releaseCaptcha(ctx.env, claim.pool_id);
  await ctx.env.DB.prepare(
    `UPDATE users SET verify_failures=verify_failures+1,
    cooldown_until=CASE WHEN verify_failures+1>=3 THEN ? ELSE cooldown_until END WHERE id=?`,
  )
    .bind(now() + 900, userId)
    .run();
  await logEvent(ctx.env, { user: userId, status: 'blocked', reason: 'verification_failed' });
}

export async function nativeVerify(
  ctx: BotContext,
  userId: string,
  id: string,
  answer: string,
): Promise<{ text: string; updateMessage?: boolean; deleteMessage?: boolean }> {
  const user = await getUser(ctx.env, userId);
  if (!user || isBanned(user)) return { text: '暂时无法验证。' };
  if (ctx.settings.paused) return { text: '主人暂时停止接收留言，请稍后再来。' };
  if (ctx.settings.verification !== 'native')
    return { text: '验证方式已更新，请发送 /verify 重新验证。' };
  if (user.cooldown_until > now()) return { text: '验证尝试过多，请稍后再试。' };
  const challenge = await ctx.env.DB.prepare(
    "SELECT * FROM challenges WHERE id=? AND user_id=? AND kind='native'",
  )
    .bind(id, userId)
    .first<Challenge>();
  if (!challenge)
    return {
      text:
        user.trusted || user.verified_until > now()
          ? '你已通过验证，可以直接发送留言。'
          : '验证已过期或已使用，请发送 /verify 重新获取。',
    };
  if (challenge.expires_at <= now())
    return { text: '⌛ 这道题已过期\n\n请发送 /verify 获取新题。', updateMessage: true };
  if (challenge.answer !== answer) {
    await failChallenge(ctx, id, userId);
    const current = await getUser(ctx.env, userId);
    return {
      text:
        current && current.cooldown_until > now()
          ? '⏳ 验证暂时锁定\n\n连续答错 3 次，请在 15 分钟后发送 /verify 重试。'
          : '❌ 答案不正确\n\n请发送 /verify 获取新题。连续答错 3 次将冷却 15 分钟。',
      updateMessage: true,
    };
  }
  return (await completeChallenge(ctx, id, userId, 'native', answer))
    ? {
        // Caller deletes the prompt immediately, then sends the resend
        // reminder message; the toast stays short to avoid duplication.
        text: verificationSuccessText,
        deleteMessage: true,
      }
    : { text: '验证已失效，请重试。' };
}

export async function gifVerify(
  ctx: BotContext,
  userId: string,
  id: string,
  answer: string,
  messageId: number | null,
): Promise<{ text: string }> {
  const user = await getUser(ctx.env, userId);
  if (!user || isBanned(user)) return { text: '暂时无法验证。' };
  if (ctx.settings.paused) return { text: '主人暂时停止接收留言，请稍后再来。' };
  if (ctx.settings.verification !== 'gif')
    return { text: '验证方式已更新，请发送 /verify 重新验证。' };
  if (user.cooldown_until > now()) return { text: '验证尝试过多，请稍后再试。' };
  const challenge = await ctx.env.DB.prepare(
    "SELECT * FROM challenges WHERE id=? AND user_id=? AND kind='gif'",
  )
    .bind(id, userId)
    .first<Challenge>();
  if (!challenge)
    return {
      text:
        user.trusted || user.verified_until > now()
          ? '你已通过验证，可以直接发送留言。'
          : '验证已过期或已使用，请发送 /verify 重新获取。',
    };
  const deleteOld = () => deleteChallengeMessage(ctx, userId, messageId);
  if (challenge.expires_at <= now()) {
    await deleteOld();
    const sent = await issueChallenge(ctx, user);
    return { text: sent ? '⌛ 已过期，已重新发送新图。' : '⌛ 已过期，请发送 /verify 重新获取。' };
  }
  if (challenge.answer !== answer) {
    await failChallenge(ctx, id, userId);
    await deleteOld();
    const current = await getUser(ctx.env, userId);
    if (current && current.cooldown_until > now())
      return { text: '⏳ 连续选错 3 次，验证锁定 15 分钟。' };
    // Wrong pick: the old challenge is already deleted, issue a fresh GIF now.
    const sent = current ? await issueChallenge(ctx, current) : false;
    return { text: sent ? '❌ 不正确，已重新生成新图。' : '❌ 不正确，请发送 /verify 重新获取。' };
  }
  if (!(await completeChallenge(ctx, id, userId, 'gif', answer)))
    return { text: '验证已失效，请重试。' };
  // Delete the captcha message immediately, then remind the visitor to
  // resend; the reminder goes out even if the delete failed.
  await deleteOld();
  await sendVerificationSuccess(ctx, userId);
  return { text: verificationSuccessText };
}

export async function updateChallengeMessage(
  ctx: BotContext,
  userId: string,
  messageId: number | null,
  text: string,
): Promise<void> {
  if (messageId !== null) {
    try {
      await telegram(ctx.env, 'editMessageText', {
        chat_id: userId,
        message_id: messageId,
        text,
        reply_markup: { inline_keyboard: [] },
      });
      return;
    } catch (error) {
      if (error instanceof TelegramError && error.description.includes('message is not modified'))
        return;
    }
  }
  // Verification is already stored. A missing/uneditable prompt must not undo it
  // or replay a consumed challenge; send a persistent result as a best-effort fallback.
  try {
    if (await takeRate(ctx.env, `verify-result:${userId}:${messageId ?? 'untracked'}`, 1, 60))
      await sendText(ctx.env, userId, text);
  } catch {
    // The callback acknowledgement or verification web page still shows the result.
  }
}

import { reactionEmoji } from '../shared/types';
import type { Person } from '../shared/types';
import type { BotContext, Callback, Env, Link, Message, Update } from './types';
import { isBanned, messageKind, messageText, now, validUserId } from './security';
import {
  changeUser,
  findLink,
  getSettings,
  getUser,
  logEvent,
  recordAiStrike,
  setPaused,
  takeRate,
  touchUser,
} from './store';
import {
  AI_REVIEW_FAIL_OPEN,
  reviewImage,
  reviewMessageDetailed,
  reviewModelsFromSettings,
} from './ai';
import {
  deleteChallengeMessage,
  gifVerify,
  issueChallenge,
  nativeVerify,
  sendVerificationSuccess,
  updateChallengeMessage,
} from './verification';
import { sendText, telegram, TelegramError } from './telegram';

function verificationDesc(settings: BotContext['settings']): string {
  if (settings.verification === 'gif')
    return `看图选出指定两种颜色的字母和数字完成验证（60 秒内有效，通过后 ${settings.verifiedHours} 小时有效）`;
  if (settings.verification === 'turnstile')
    return `打开网页完成人机验证（链接 5 分钟内有效，通过后 ${settings.verifiedHours} 小时有效）`;
  return `回答一道算术题完成验证（5 分钟内有效，通过后 ${settings.verifiedHours} 小时有效）`;
}
function helpText(settings: BotContext['settings'], aiAvailable = true): string {
  return `telegram-gate 使用说明\n\n引用机器人转发给你的访客消息，输入回复，即可发给对应访客。未引用访客消息的普通消息会被静默忽略；命令照常处理。\n\n/start — 使用说明和命令列表\n/verify — 管理员无需验证\n/ban [用户ID] [时长，如 30m/1h/7d] [原因] — 封禁（可回复消息，不填时长为永久）\n/unban [用户ID] — 解封（同时清除 AI 审查记录）\n/trust [用户ID] — 加入白名单\n/untrust [用户ID] — 移出白名单\n/reset [用户ID] — 要求重新验证（同时移出白名单）\n/who [用户ID] — 查看用户\n/react 👍 — 回复消息添加回应\n/react clear — 撤销回应\n/stats — 最近24小时统计\n/pause — 暂停接收\n/resume — 恢复接收\n\n当前设置：访客先${verificationDesc(settings)}；${settings.aiReview && aiAvailable ? '消息经 AI 审查，判广告直接拉黑（用 /unban 解除）' : settings.aiReview ? 'AI 审查已开启但当前部署无 AI 绑定，未生效' : 'AI 审查已关闭'}。更多设置在后台管理面板。\n\n双方都可引用消息发送 /react 表情。私聊长按产生的原生表情事件不会推送给机器人，无法自动同步。`;
}
function visitorHelpText(settings: BotContext['settings']): string {
  return `留言说明\n\n直接发送消息即可留言。未验证或验证过期时需先完成验证：${verificationDesc(settings)}。\n\n可引用消息发送 /react 👍 回应，/react clear 撤销。`;
}

function counterpart(link: Link, chat: string): { chat: string; message: number } {
  return link.source_chat === chat
    ? { chat: link.target_chat, message: link.target_message }
    : { chat: link.source_chat, message: link.source_message };
}
export function filterContent(ctx: BotContext, user: Person, message: Message): string | null {
  if (isBanned(user)) return 'banned';
  if (ctx.settings.paused) return 'paused';
  if (user.trusted) return null;
  if (user.cooldown_until > now()) return 'cooldown';
  if (user.verified_until <= now()) return 'unverified';
  const text = messageText(message);
  const entities = [...(message.entities || []), ...(message.caption_entities || [])];
  if (
    ctx.settings.blockLinks &&
    (/(?:https?:\/\/|www\.|t\.me\/|telegram\.me\/|tg:\/\/|(?:[a-z0-9-]+\.)+(?:com|net|org|io|xyz|cn|top)\b)/i.test(
      text,
    ) ||
      entities.some((e) =>
        ['url', 'text_link', 'mention', 'email', 'phone_number'].includes(String(e.type)),
      ))
  )
    return 'links';
  const hiddenUrls = entities
    .filter((e) => e.type === 'text_link')
    .map((e) => String(e.url || ''))
    .join('\n');
  const normalized = `${text}\n${hiddenUrls}`.normalize('NFKC').toLocaleLowerCase();
  // Compact form defeats zero-width / space / symbol insertion between chars.
  const compact = (s: string) => s.replace(/[\s\u200b-\u200d\ufeff\p{P}\p{S}]+/gu, '');
  const compactText = compact(normalized);
  if (
    ctx.settings.keywords.some((word) => {
      const w = word.normalize('NFKC').toLocaleLowerCase();
      return normalized.includes(w) || (compact(w) && compactText.includes(compact(w)));
    })
  )
    return 'keyword';
  return null;
}
interface BlockedOpts {
  detail?: string;
  /** The blocked update was an edit of an earlier message. */
  edited?: boolean;
  /** That earlier message was actually delivered (a link row exists), so
   * the recipient still sees the pre-edit original. */
  editedDelivered?: boolean;
}
async function blocked(
  ctx: BotContext,
  user: Person,
  message: Message,
  reason: string,
  updateId: number,
  opts: BlockedOpts = {},
) {
  const detail = opts.detail || '';
  // Floods of banned/rate-limited messages must not write an event per message.
  const logIt =
    (reason !== 'banned' && reason !== 'rate_limit') ||
    (await takeRate(ctx.env, `blocked-log:${user.id}`, 1, 60));
  if (logIt)
    await logEvent(ctx.env, {
      id: `update:${updateId}:blocked`,
      user: user.id,
      direction: 'in',
      status: 'blocked',
      reason,
      message,
      detail,
      storeContent: ctx.settings.storeContent,
    });
  if (reason === 'unverified') await issueChallenge(ctx, user);
  else if (
    reason !== 'banned' &&
    (await takeRate(ctx.env, `blocked-notice:${reason === 'ai_ad' ? 'ai:' : ''}${user.id}`, 1, 60))
  ) {
    const notices: Record<string, string> = {
      paused: '主人暂时停止接收留言，请稍后再来。',
      rate_limit: '消息发送太快了，请稍后再试。',
      links: '当前不接受包含链接的留言。',
      keyword: '这条留言未通过过滤，请调整内容后重试。',
      ai_ad: '系统已判定此信息为广告，已拒绝传达，你已被拉黑。',
      ai_unavailable: '消息未送达。',
      cooldown: '验证尝试过多，请稍后重新验证。',
    };
    let notice = notices[reason] || '这条留言暂时无法送达。';
    if (opts.edited) {
      // An edit that is blocked must not read as if nothing was ever sent:
      // when the original was delivered, the recipient still sees that
      // original and only the modification was held back.
      const tail = opts.editedDelivered
        ? '这次修改未同步给对方，对方看到的仍是修改前已传达的原文。'
        : '这次修改未同步，对方没有收到修改后的内容。';
      notice =
        reason === 'ai_ad'
          ? `系统已判定这次修改后的内容为广告，${tail}你已被拉黑。`
          : `${notice}${tail}`;
    }
    await sendText(ctx.env, user.id, notice).catch(() => undefined);
  }
}
async function react(ctx: BotContext, chat: string, link: Link, emoji: string): Promise<void> {
  const user = await getUser(ctx.env, link.user_id);
  if (!user || isBanned(user)) throw new TelegramError(400, '用户已封禁，无法发送回应');
  const target = counterpart(link, chat);
  await telegram(ctx.env, 'setMessageReaction', {
    chat_id: target.chat,
    message_id: target.message,
    reaction: emoji ? [{ type: 'emoji', emoji }] : [],
  });
  await logEvent(ctx.env, {
    user: link.user_id,
    status: 'action',
    reason: 'reaction',
    detail: emoji || '撤销',
    direction: chat === ctx.env.OWNER_ID ? 'out' : 'in',
  });
}
async function reactionCommand(ctx: BotContext, message: Message, args: string[]): Promise<void> {
  const chat = String(message.chat.id);
  const link = message.reply_to_message
    ? await findLink(ctx.env, chat, message.reply_to_message.message_id)
    : null;
  const value = args[0];
  const emoji = value?.toLowerCase() === 'clear' ? '' : value?.replace(/\uFE0F/g, '');
  // Validate the shape, then let Telegram decide which emoji the target supports.
  // Keep the old six-button list only for callbacks on messages sent before this version.
  const singleEmoji =
    value &&
    value.length <= 64 &&
    /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(value) &&
    [...new Intl.Segmenter().segment(value)].length === 1 &&
    !message.entities?.some((entity) => entity.type === 'custom_emoji');
  if (
    !link ||
    (chat !== ctx.env.OWNER_ID && link.user_id !== chat) ||
    args.length !== 1 ||
    (emoji !== '' && !singleEmoji)
  ) {
    await sendText(
      ctx.env,
      chat,
      '请引用一条对话消息，发送 /react 👍（一个普通表情），或 /react clear。',
    );
    return;
  }
  try {
    await react(ctx, chat, link, emoji!);
    await sendText(ctx.env, chat, emoji ? `已回应 ${emoji}` : '已撤销回应');
  } catch (error) {
    if (!(error instanceof TelegramError) || error.code >= 500 || error.code === 429) throw error;
    await sendText(
      ctx.env,
      chat,
      /REACTION_INVALID|REACTIONS_TOO_MANY|reactions? (?:are |is )?not (?:allowed|available|supported)/i.test(
        error.description,
      )
        ? '这个表情或这条消息不支持回应，未发送给对方。'
        : `未能回应：${error.description}`,
    );
  }
}
async function describeUser(env: Env, id: string): Promise<string> {
  const user = await getUser(env, id);
  if (!user) return '没有找到这个用户。';
  const state = isBanned(user)
    ? `已封禁${user.banned_until === -1 ? '（永久）' : `（至 ${new Date(user.banned_until * 1000).toISOString()}）`}`
    : user.trusted
      ? '白名单'
      : user.verified_until > now()
        ? '已验证'
        : '未验证';
  return `用户：${user.name}\nID：${user.id}\n用户名：${user.username ? `@${user.username}` : '未设置'}\n状态：${state}${isBanned(user) && user.ban_reason ? `\n封禁原因：${user.ban_reason}` : ''}`;
}
async function ownerCommand(ctx: BotContext, message: Message): Promise<boolean> {
  const text = message.text || '';
  if (!text.startsWith('/')) return false;
  const [raw, ...args] = text.trim().split(/\s+/),
    command = raw.split('@')[0].toLowerCase();
  const { env } = ctx;
  if (command === '/start' || command === '/help' || command === '/verify') {
    // Only these owner commands need settings; loading them lazily keeps
    // /stats and friends off the settings query entirely (fast path).
    if (!ctx.settings) ctx.settings = await getSettings(env);
    await sendText(
      env,
      env.OWNER_ID,
      command === '/verify'
        ? `管理员无需验证。访客验证是${verificationDesc(ctx.settings)}。`
        : helpText(ctx.settings, !!env.AI),
    );
    return true;
  }
  if (command === '/pause' || command === '/resume') {
    // Atomic single-field update: writing back the whole settings snapshot
    // would overwrite a concurrent admin-panel save with stale values.
    const paused = command === '/pause';
    await setPaused(env, paused);
    await logEvent(env, {
      status: 'action',
      reason: 'settings',
      detail: paused ? '暂停接收' : '恢复接收',
    });
    await sendText(
      env,
      env.OWNER_ID,
      paused ? '已暂停接收。发送 /resume 恢复。' : '已恢复接收留言。',
    );
    return true;
  }
  if (command === '/stats') {
    const since = now() - 86400;
    const rows = await env.DB.prepare(
      `SELECT status,COUNT(*) AS n,
         SUM(CASE WHEN reason='ai_ad' THEN 1 ELSE 0 END) AS ai
       FROM events WHERE created_at>=? GROUP BY status`,
    )
      .bind(since)
      .all<{ status: string; n: number; ai: number }>();
    const ai = rows.results.reduce((sum, r) => sum + (r.ai || 0), 0);
    await sendText(
      env,
      env.OWNER_ID,
      `最近 24 小时\n${rows.results.map((r) => `${({ delivered: '送达', blocked: '拦截', error: '失败', verified: '验证', action: '操作' } as Record<string, string>)[r.status] || r.status}：${r.n}`).join('\n') || '暂无记录'}\nAI拦截：${ai}`,
    );
    return true;
  }
  if (command === '/react') {
    await reactionCommand(ctx, message, args);
    return true;
  }
  const link = message.reply_to_message
    ? await findLink(env, env.OWNER_ID, message.reply_to_message.message_id)
    : null;
  const actions = ['/ban', '/unban', '/trust', '/untrust', '/reset', '/who'];
  if (!actions.includes(command)) {
    await sendText(
      env,
      env.OWNER_ID,
      '未知命令，发送 /help 查看。需要发送以 / 开头的原文时，请使用后台回复。',
    );
    return true;
  }
  if (args[0] && /^\d{4,}[a-z]*$/i.test(args[0]) && !validUserId(args[0])) {
    await sendText(env, env.OWNER_ID, `用户 ID「${args[0]}」无效，未执行任何操作。`);
    return true;
  }
  const explicitId = args[0] && validUserId(args[0]) ? args.shift() : undefined;
  const id = explicitId || link?.user_id;
  if (!id) {
    await sendText(env, env.OWNER_ID, '请回复目标用户的一条消息，或在命令后填写数字用户 ID。');
    return true;
  }
  if (command === '/who') {
    await sendText(env, env.OWNER_ID, await describeUser(env, id));
    return true;
  }
  let duration = 0;
  if (command === '/ban' && args[0] && /^\d+[a-z]+$/i.test(args[0])) {
    if (!/^\d+[mhd]$/.test(args[0])) {
      await sendText(
        env,
        env.OWNER_ID,
        `封禁时长「${args[0]}」格式不对，未执行。可用 30m、1h、7d，不填为永久封禁。`,
      );
      return true;
    }
    const value = args.shift()!,
      units: Record<string, number> = { m: 60, h: 3600, d: 86400 };
    duration = Number.parseInt(value) * units[value.slice(-1)];
    if (duration < 60 || duration > 365 * 86400) {
      await sendText(env, env.OWNER_ID, '临时封禁时长须在 1 分钟到 365 天之间，未执行。');
      return true;
    }
  } else if (command === '/ban' && args[0] && /^\d+$/.test(args[0])) {
    await sendText(
      env,
      env.OWNER_ID,
      `「${args[0]}」是纯数字，未执行。封禁时长请写 30m、1h、7d，不填为永久封禁。`,
    );
    return true;
  }
  const action = command.slice(1) as 'ban' | 'unban' | 'trust' | 'untrust' | 'reset';
  const success = await changeUser(env, id, action, args.join(' '), duration);
  if (success && action === 'unban') await unbanRecovery(ctx, id).catch(() => undefined);
  await sendText(
    env,
    env.OWNER_ID,
    success ? await describeUser(env, id) : '操作未执行：用户不存在或目标是管理员。',
  );
  return true;
}
async function callback(ctx: BotContext, query: Callback): Promise<void> {
  const { env } = ctx,
    userId = String(query.from.id),
    chatId = String(query.message?.chat.id || '');
  if (chatId !== userId || query.message?.chat.type !== 'private') return;
  let response = '操作已失效';
  try {
    if (!(await takeRate(env, `callback:${userId}`, 20, 60))) {
      response = '操作过于频繁';
      return;
    }
    const data = (query.data || '').split(':');
    if (data[0] === 'v') {
      const result = await nativeVerify(ctx, userId, data[1] || '', data[2] || '');
      response = result.text;
      if (result.deleteMessage) {
        await deleteChallengeMessage(ctx, userId, query.message.message_id);
        await sendVerificationSuccess(ctx, userId);
      }
      else if (result.updateMessage)
        await updateChallengeMessage(ctx, userId, query.message.message_id, result.text);
    } else if (data[0] === 'g') {
      const result = await gifVerify(
        ctx,
        userId,
        data[1] || '',
        data[2] || '',
        query.message?.message_id ?? null,
      );
      response = result.text;
    } else if (data[0] === 'r') {
      const link = await env.DB.prepare('SELECT * FROM message_links WHERE id=?')
        .bind(data[1] || '')
        .first<Link>();
      const index = Number(data[2]),
        emoji = data[2] === 'clear' ? '' : reactionEmoji[index];
      if (ctx.settings.paused && userId !== env.OWNER_ID) {
        response = '主人暂时停止接收留言';
        return;
      }
      if (
        !link ||
        link.target_chat !== chatId ||
        link.target_message !== query.message?.message_id ||
        emoji === undefined ||
        (userId !== env.OWNER_ID && userId !== link.user_id)
      )
        return;
      await react(ctx, chatId, link, emoji);
      response = emoji ? `已回应 ${emoji}` : '已撤销回应';
    } else if (userId === env.OWNER_ID && data[0] === 'ban' && validUserId(data[1] || '')) {
      response = (await changeUser(env, data[1], 'ban', '通过消息按钮封禁'))
        ? '已封禁，不再接收该用户消息'
        : '未找到用户';
    } else if (userId === env.OWNER_ID && data[0] === 'who' && validUserId(data[1] || '')) {
      await sendText(env, env.OWNER_ID, await describeUser(env, data[1]));
      response = '用户信息已发送';
    }
  } catch (error) {
    if (error instanceof TelegramError && error.code < 500)
      response = error.description.slice(0, 150);
    else throw error;
  } finally {
    // Expired callback acknowledgements must never retry an already completed action.
    await telegram(env, 'answerCallbackQuery', {
      callback_query_id: query.id,
      text: response.slice(0, 190),
      show_alert: false,
    }).catch(() => undefined);
  }
}
async function relay(
  ctx: BotContext,
  message: Message,
  user: Person,
  toOwner: boolean,
): Promise<void> {
  const { env } = ctx,
    source = String(message.chat.id),
    target = toOwner ? env.OWNER_ID : user.id;
  // If Telegram retries a completed relay, reuse the existing mapping.
  const existing = await env.DB.prepare(
    'SELECT id FROM message_links WHERE source_chat=? AND source_message=?',
  )
    .bind(source, message.message_id)
    .first();
  if (existing) return;
  const replyLink =
    !toOwner && message.reply_to_message
      ? await findLink(env, source, message.reply_to_message.message_id)
      : null;
  const reply = replyLink?.user_id === user.id ? counterpart(replyLink, source) : null;
  const id = crypto.randomUUID();
  // Native forwards show the visitor's attribution without our own identity/menu rows.
  // Copy owner replies to avoid exposing their personal Telegram account.
  // forwardMessage does not accept reply_parameters or reply_markup.
  const sent = await telegram<{ message_id: number }>(
    env,
    toOwner ? 'forwardMessage' : 'copyMessage',
    {
      chat_id: target,
      from_chat_id: source,
      message_id: message.message_id,
      ...(reply && reply.chat === target
        ? { reply_parameters: { message_id: reply.message, allow_sending_without_reply: true } }
        : {}),
    },
  );
  await env.DB.prepare(
    'INSERT INTO message_links(id,user_id,source_chat,source_message,target_chat,target_message,created_at) VALUES(?,?,?,?,?,?,?)',
  )
    .bind(id, user.id, source, message.message_id, target, sent.message_id, now())
    .run();
}
async function edit(ctx: BotContext, message: Message, userId: string): Promise<boolean> {
  const link = await ctx.env.DB.prepare(
    'SELECT * FROM message_links WHERE source_chat=? AND source_message=?',
  )
    .bind(String(message.chat.id), message.message_id)
    .first<Link>();
  if (!link || link.user_id !== userId) return false;
  const base = { chat_id: link.target_chat, message_id: link.target_message };
  try {
    if (message.text !== undefined)
      await telegram(ctx.env, 'editMessageText', {
        ...base,
        text: message.text,
        entities: message.entities,
        link_preview_options: { is_disabled: true },
      });
    else {
      const kind = messageKind(message),
        file =
          kind === 'photo'
            ? message.photo?.at(-1)?.file_id
            : (message[kind] as { file_id?: string } | undefined)?.file_id;
      if (file && ['photo', 'video', 'animation', 'audio', 'document'].includes(kind)) {
        await telegram(ctx.env, 'editMessageMedia', {
          ...base,
          media: {
            type: kind,
            media: file,
            caption: message.caption || '',
            caption_entities: message.caption_entities,
          },
        });
      } else if (message.caption !== undefined)
        await telegram(ctx.env, 'editMessageCaption', {
          ...base,
          caption: message.caption,
          caption_entities: message.caption_entities,
        });
      else return false;
    }
  } catch (error) {
    if (!(error instanceof TelegramError && error.description.includes('message is not modified')))
      throw error;
  }
  return true;
}
// Shared disposal for an AI ad verdict, identical for text and image: the
// strike is still recorded for history, but the ban is immediate — a single
// AI ad verdict blacklists the user (the owner's policy). The message is never
// relayed; the visitor is told it was judged an ad and they are banned
// (edited messages get edit-specific wording, see blocked()).
async function banForAiAd(
  ctx: BotContext,
  user: Person,
  message: Message,
  updateId: number,
  reason: string,
  opts: BlockedOpts = {},
): Promise<void> {
  const { env } = ctx;
  const bannedId = user.id;
  // Ban first: notifying the visitor must never gate the ban (they may have
  // already blocked the bot, making the notice fail with 403).
  await changeUser(env, bannedId, 'ban', 'AI 审查判定广告直接拉黑');
  await recordAiStrike(env, user.id).catch(() => undefined);
  await blocked(ctx, user, message, 'ai_ad', updateId, { ...opts, detail: reason }).catch(
    () => undefined,
  );
  await sendText(
    env,
    env.OWNER_ID,
    opts.edited
      ? `用户 ${user.name}（ID ${bannedId}）修改后的内容被 AI 审查判定为广告，修改未同步${
          opts.editedDelivered ? '（原文此前已传达，对方看到的仍是原文）' : ''
        }，已直接拉黑。误判时可用 /unban 解除。`
      : `用户 ${user.name}（ID ${bannedId}）发送的内容被 AI 审查判定为广告，已直接拉黑。误判时可用 /unban 解除。`,
  ).catch((error) =>
    console.error(
      `ai auto-ban notify failed for user ${bannedId}: ${
        error instanceof Error ? error.message : 'unknown error'
      }`,
    ),
  );
}
export async function handleUpdate(env: Env, update: Update, origin: string): Promise<void> {
  // Route visitor messages through their per-user Durable Object so bundle
  // state is serialized; owner/callback traffic goes direct.
  const msg = update.message || update.edited_message;
  if (
    env.USER_GATE && msg?.from && !msg.from.is_bot &&
    String(msg.from.id) !== env.OWNER_ID && msg.chat.type === 'private'
  ) {
    const stub = env.USER_GATE.get(env.USER_GATE.idFromName(String(msg.from.id)));
    const res = await stub.fetch('https://gate/update', {
      method: 'POST',
      body: JSON.stringify({ type: 'update', userId: String(msg.from.id), update, origin }),
    });
    if (!res.ok) {
      const info = (await res.json().catch(() => ({}))) as {
        error?: string; code?: number; retryAfter?: number;
      };
      const err = new TelegramError(info.code || 503, info.error || 'gate processing failed');
      if (info.retryAfter) err.retryAfter = info.retryAfter;
      throw err;
    }
    return;
  }
  await handleUpdateInternal(env, update, origin, false);
}
export async function handleUpdateInternal(
  env: Env, update: Update, origin: string, _inGate: boolean,
): Promise<void> {
  // Settings load lazily: owner commands take a fast path that never
  // touches the settings query unless the command actually needs it.
  // Every non-owner-command path below loads settings before use.
  const ctx: BotContext = {
    env,
    settings: undefined as unknown as BotContext['settings'],
    origin,
  };
  if (update.callback_query) {
    ctx.settings = await getSettings(env);
    await callback(ctx, update.callback_query);
    return;
  }
  const message = update.message || update.edited_message;
  if (
    !message?.from ||
    message.chat.type !== 'private' ||
    message.from.is_bot ||
    String(message.from.id) !== String(message.chat.id)
  )
    return;
  const owner = String(message.from.id) === env.OWNER_ID,
    edited = !!update.edited_message;
  let user: Person | null;
  // For a visitor edit: was the original actually delivered? Blocked-edit
  // notices must distinguish "original already with the recipient, only
  // the modification held" from "nothing was ever delivered".
  let editedDelivered = false;
  if (owner) {
    if (!edited) {
      try {
        if (await ownerCommand(ctx, message)) return;
      } catch (error) {
        if (!(error instanceof TelegramError) || error.code >= 500 || error.code === 429)
          throw error;
        await sendText(env, env.OWNER_ID, `操作未完成：${error.description}`);
        return;
      }
    }
    if (!ctx.settings) ctx.settings = await getSettings(env);
    // New replies must quote a visitor message that we delivered into the owner's chat.
    // Never infer a recipient from the latest conversation, an owner reply, or forward_origin.
    const ownerLink = edited
      ? await env.DB.prepare('SELECT * FROM message_links WHERE source_chat=? AND source_message=?')
          .bind(env.OWNER_ID, message.message_id)
          .first<Link>()
      : message.reply_to_message
        ? await env.DB.prepare(
            'SELECT * FROM message_links WHERE target_chat=? AND target_message=?',
          )
            .bind(env.OWNER_ID, message.reply_to_message.message_id)
            .first<Link>()
        : null;
    if (
      !ownerLink ||
      (edited ? ownerLink.target_chat : ownerLink.source_chat) !== ownerLink.user_id
    )
      return;
    user = ownerLink ? await getUser(env, ownerLink.user_id) : null;
    if (!user) return;
    if (isBanned(user)) {
      await sendText(env, env.OWNER_ID, '该用户已被封禁，请先 /unban 后再回复。');
      return;
    }
  } else {
    [ctx.settings, user] = await Promise.all([
      getSettings(env),
      touchUser(env, message.from),
    ]);
    if (edited)
      editedDelivered = !!(await env.DB.prepare(
        'SELECT id FROM message_links WHERE source_chat=? AND source_message=? AND user_id=?',
      )
        .bind(user.id, message.message_id, user.id)
        .first());
    const blockOpts: BlockedOpts = { edited, editedDelivered };
    if (isBanned(user)) {
      await blocked(ctx, user, message, 'banned', update.update_id, blockOpts);
      return;
    }
    // Rate-limit before commands and challenge issuance to avoid command spam.
    if (!(await takeRate(env, `incoming:${user.id}`, ctx.settings.messagesPerMinute, 60))) {
      await blocked(ctx, user, message, 'rate_limit', update.update_id, blockOpts);
      return;
    }
    const command = (message.text || '').split(/\s/)[0].split('@')[0].toLowerCase();
    if (!edited && command === '/help') {
      if (ctx.settings.paused) {
        await blocked(ctx, user, message, 'paused', update.update_id, blockOpts);
        return;
      }
      await sendText(env, user.id, visitorHelpText(ctx.settings));
      return;
    }
    if (!edited && ['/start', '/verify'].includes(command)) {
      if (ctx.settings.paused) {
        await blocked(ctx, user, message, 'paused', update.update_id, blockOpts);
        return;
      }
      if (user.trusted || user.verified_until > now())
        await sendText(
          env,
          user.id,
          '你已通过验证，可以直接发送留言。可引用消息发送 /react 👍 回应，/react clear 撤销。私聊长按点赞无法自动同步。',
        );
      else await issueChallenge(ctx, user, true);
      return;
    }
    if (!edited && command.startsWith('/') && command !== '/react') {
      // Unknown commands get the same pause treatment as /help etc.:
      // while paused, no visitor command is answered.
      if (ctx.settings.paused) {
        await blocked(ctx, user, message, 'paused', update.update_id, blockOpts);
        return;
      }
      await sendText(env, user.id, visitorHelpText(ctx.settings));
      return;
    }
    const reason = filterContent(ctx, user, message);
    // Link/keyword hits are content rules, not identity gates. Blocking
    // them here and returning would let an ad that trips a keyword dodge
    // the AI review (and its immediate ban) forever, one blocked message
    // at a time. So a links/keyword hit is held as `pendingBlock` and the
    // message still goes through AI review below: AI ad verdict bans as
    // usual; anything else (clean verdict, AI off/unavailable) still
    // blocks this single message with the original reason, never relays
    // it, and never bans on the rule hit alone — a legit visitor sharing
    // a link must not accumulate towards a ban.
    const pendingBlock =
      reason === 'links' || reason === 'keyword'
        ? ctx.settings.guardV2 && ctx.settings.aiReview
          ? null
          : reason
        : null;
    if (reason && !pendingBlock && !(ctx.settings.guardV2 && env.AI && (reason === 'links' || reason === 'keyword'))) {
      if (reason === 'unverified' && ctx.settings.guardV2) {
        // Keep as context and passively extract candidate features; no AI
        // review and no ban before verification (owner's decision).
        await Promise.all([
          saveContext(env, user.id, message).catch(() => undefined),
          depositCandidates(
            env,
            extractFeatures(message, { ownUsername: user.username }),
            user.id,
          ).catch(() => undefined),
        ]);
      }
      await blocked(ctx, user, message, reason, update.update_id, blockOpts);
      return;
    }
    if (!edited && command === '/react') {
      // A reaction relays no visitor content to the owner, so a rule hit
      // on the command text itself is simply blocked, no AI call needed.
      if (pendingBlock) {
        await blocked(ctx, user, message, pendingBlock, update.update_id, blockOpts);
        return;
      }
      await reactionCommand(ctx, message, (message.text || '').trim().split(/\s+/).slice(1));
      return;
    }
    // AI semantic review runs after the cheap filters and before relay.
    // Trusted users skip it. Text is reviewed first; the image is reviewed
    // only if the text passed, so a text ad never pays for a vision call.
    // Either verdict of "ad" bans immediately and the message is never
    // relayed. A review that was attempted but produced no verdict
    // ("unavailable": download/AI/timeout/parse failure) is decided in
    // exactly one place by AI_REVIEW_FAIL_OPEN (ai.ts): fail-open lets the
    // message through, fail-closed holds it and tells the owner.
    if (ctx.settings.aiReview && !user.trusted && ctx.settings.guardV2 && env.AI) {
      const [, reviewAllowed] = await Promise.all([
        saveContext(env, user.id, message).catch(() => undefined),
        takeRate(env, `review:${user.id}`, 40, 60),
      ]);
      if (!reviewAllowed) {
        await holdMessage(ctx, user, message, update.update_id, 'retry', 60);
        return;
      }
      await processGuard(ctx, user, message, update.update_id, blockOpts);
      return;
    }
    if (ctx.settings.aiReview && !user.trusted) {
      const models = reviewModelsFromSettings(ctx.settings);
      const textOutcome = await reviewMessageDetailed(env, message, models);
      if (textOutcome.verdict?.ad) {
        await banForAiAd(
          ctx,
          user,
          message,
          update.update_id,
          textOutcome.verdict.reason,
          blockOpts,
        );
        return;
      }
      const imageOutcome = await reviewImage(env, message, models);
      if (imageOutcome.verdict?.ad) {
        await banForAiAd(
          ctx,
          user,
          message,
          update.update_id,
          imageOutcome.verdict.reason,
          blockOpts,
        );
        return;
      }
      if (
        !pendingBlock &&
        !AI_REVIEW_FAIL_OPEN &&
        (textOutcome.unavailable || imageOutcome.unavailable)
      ) {
        await blocked(ctx, user, message, 'ai_unavailable', update.update_id, blockOpts);
        const heldUserId = user.id,
          heldUserName = user.name;
        await sendText(
          env,
          env.OWNER_ID,
          `用户 ${heldUserName}（ID ${heldUserId}）发送的内容因 AI 审查不可用已被暂扣，请检查 AI 服务。`,
        ).catch((error) =>
          console.error(
            `ai unavailable notify failed for user ${heldUserId}: ${
              error instanceof Error ? error.message : 'unknown error'
            }`,
          ),
        );
        return;
      }
    }
    if (pendingBlock) {
      await blocked(ctx, user, message, pendingBlock, update.update_id, blockOpts);
      return;
    }
  }
  try {
    if (edited) {
      if (!(await edit(ctx, message, user.id))) {
        if (!owner && (await takeRate(env, `edit-notice:${user.id}`, 1, 60)))
          await sendText(
            env,
            user.id,
            editedDelivered
              ? '这次修改未能同步，对方看到的仍是修改前已传达的原文，请重新发送修改后的内容。'
              : '这次修改未能同步，对方没有收到修改后的内容，请重新发送。',
          ).catch(() => undefined);
        return;
      }
    } else await relay(ctx, message, user, !owner);
    await logEvent(env, {
      id: `update:${update.update_id}:delivered`,
      user: user.id,
      direction: owner ? 'out' : 'in',
      status: 'delivered',
      reason: edited ? 'edited' : 'relayed',
      message,
      storeContent: ctx.settings.storeContent,
    });
  } catch (error) {
    if (!(error instanceof TelegramError) || error.code >= 500 || error.code === 429) throw error;
    await logEvent(env, {
      id: `update:${update.update_id}:error`,
      user: user.id,
      direction: owner ? 'out' : 'in',
      status: 'error',
      reason: 'delivery_failed',
      message,
      detail: error.description,
      storeContent: ctx.settings.storeContent,
    });
    if (await takeRate(env, `delivery-notice:${message.chat.id}`, 1, 60)) {
      await sendText(
        env,
        String(message.chat.id),
        edited
          ? editedDelivered
            ? '这次修改未能同步，对方看到的仍是修改前已传达的原文。原生转发或部分消息不能编辑，请重新发送修改后的内容。'
            : '这次修改未能同步，对方没有收到修改后的内容。原生转发或部分消息不能编辑，请重新发送修改后的内容。'
          : owner
            ? `未能送达：${error.description}`
            : '这条消息未能送达，请稍后重试或改用普通文本。',
      ).catch(() => undefined);
    }
  }
}

export async function sendAdminReply(env: Env, userId: string, text: string): Promise<void> {
  const user = await getUser(env, userId);
  if (!user || isBanned(user)) throw new TelegramError(400, '用户不存在或已封禁');
  const settings = await getSettings(env);
  // Mirror web replies into the owner's chat so later replies/reactions have two endpoints.
  const latest = await env.DB.prepare(
    'SELECT target_message FROM message_links WHERE user_id=? AND target_chat=? ORDER BY created_at DESC,target_message DESC LIMIT 1',
  )
    .bind(userId, env.OWNER_ID)
    .first<{ target_message: number }>();
  const replyTo = latest
    ? {
        message_id: latest.target_message,
        chat: { id: Number(env.OWNER_ID), type: 'private' },
      }
    : undefined;
  const sent = await sendText(env, env.OWNER_ID, text, {
    ...(replyTo
      ? { reply_parameters: { message_id: replyTo.message_id, allow_sending_without_reply: true } }
      : {}),
  });
  try {
    await relay(
      { env, settings, origin: '' },
      {
        message_id: sent.message_id,
        chat: { id: Number(env.OWNER_ID), type: 'private' },
        text,
        reply_to_message: replyTo,
      },
      user,
      false,
    );
    await logEvent(env, {
      user: userId,
      direction: 'out',
      status: 'delivered',
      reason: 'relayed',
      content: text,
      storeContent: settings.storeContent,
      detail: '后台回复',
    });
  } catch (error) {
    await logEvent(env, {
      user: userId,
      direction: 'out',
      status: 'error',
      reason: 'delivery_failed',
      content: text,
      storeContent: settings.storeContent,
      detail: '后台回复未送达，管理员聊天中的镜像不表示发送成功',
    });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Guard v2 pipeline: bundle hold + parallel AI/feature review + adjudication.
// ---------------------------------------------------------------------------
import {
  adjudicate,
  adjudicateAfterReview,
  depositCandidates,
  depositConfirmed,
  extractCode,
  extractFeatures,
  extractLinks,
  findEmbeddedCode,
  isGenericCode,
  isHighEntropyCode,
  looksLikeFiller,
  looksLikeReporting,
  matchFeatures,
  sanitizeTerm,
  seedGenericFeatures,
  type ExtractedFeature,
  type FeatureHit,
} from './features';
import { reviewBundleText } from './ai';

interface HeldRow {
  id: string;
  user_id: string;
  update_id: number;
  message_id: number;
  message_json: string;
  kind: string;
  state: string;
  expires_at: number;
  created_at: number;
}

async function saveContext(env: Env, userId: string, message: Message): Promise<void> {
  const text = messageText(message).slice(0, 1000);
  if (!text.trim()) return;
  await env.DB.prepare(
    'INSERT INTO context_messages(user_id,created_at,kind,text) VALUES(?,?,?,?)',
  )
    .bind(userId, now(), messageKind(message), text)
    .run();
}
async function loadContext(env: Env, userId: string): Promise<string[]> {
  const rows = await env.DB.prepare(
    'SELECT text FROM context_messages WHERE user_id=? AND created_at>? ORDER BY created_at DESC,id DESC LIMIT 8',
  )
    .bind(userId, now() - 2 * 86400)
    .all<{ text: string }>();
  return rows.results.map((r) => r.text).reverse();
}
async function heldItems(env: Env, userId: string): Promise<HeldRow[]> {
  const rows = await env.DB.prepare(
    "SELECT * FROM held_messages WHERE user_id=? AND state='held' ORDER BY created_at,message_id",
  )
    .bind(userId)
    .all<HeldRow>();
  return rows.results;
}
async function scheduleGate(env: Env, userId: string, atSeconds: number): Promise<void> {
  if (!env.USER_GATE) return;
  try {
    const stub = env.USER_GATE.get(env.USER_GATE.idFromName(userId));
    await stub.fetch('https://gate/schedule', {
      method: 'POST',
      body: JSON.stringify({ userId, at: atSeconds }),
    });
  } catch {
    // Cron sweep is the fallback; a missed alarm must not lose the message.
  }
}
async function holdMessage(
  ctx: BotContext,
  user: Person,
  message: Message,
  updateId: number,
  kind: string,
  ttlSeconds: number,
): Promise<void> {
  const expires = now() + ttlSeconds;
  await ctx.env.DB.prepare(
    `INSERT INTO held_messages(id,user_id,update_id,message_id,message_json,kind,state,expires_at,created_at)
     VALUES(?,?,?,?,?,?,'held',?,?)
     ON CONFLICT(user_id,message_id) DO UPDATE SET message_json=excluded.message_json,
       kind=excluded.kind,state='held',expires_at=excluded.expires_at`,
  )
    .bind(
      crypto.randomUUID(), user.id, updateId, message.message_id,
      JSON.stringify(message), kind, expires, now(),
    )
    .run();
  await scheduleGate(ctx.env, user.id, expires);
  await logEvent(ctx.env, {
    id: `update:${updateId}:held`,
    user: user.id, direction: 'in', status: 'held', reason: 'held',
    message, detail: kind, storeContent: ctx.settings.storeContent,
  }).catch(() => undefined);
}
async function setTag(
  env: Env, userId: string, tag: string, score: number, reason: string, ttl = 86400,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO user_tags(user_id,tag,score,reason,expires_at,updated_at) VALUES(?,?,?,?,?,?)
     ON CONFLICT(user_id,tag) DO UPDATE SET score=MAX(score,excluded.score),
       reason=excluded.reason,expires_at=excluded.expires_at,updated_at=excluded.updated_at`,
  )
    .bind(userId, tag, score, reason.slice(0, 200), now() + ttl, now())
    .run();
}
async function clearTag(env: Env, userId: string, tag: string): Promise<void> {
  await env.DB.prepare('DELETE FROM user_tags WHERE user_id=? AND tag=?').bind(userId, tag).run();
}
async function logReview(
  env: Env, userId: string, verdict: string, confidence: number, reason: string,
  score: number, hits: FeatureHit[], model: string, latencyMs: number,
  neurons: number, action: string,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO review_log(id,created_at,user_id,verdict,confidence,reason,feature_score,
       feature_hits,model,latency_ms,neurons_est,action) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      crypto.randomUUID(), now(), userId, verdict, confidence, reason.slice(0, 200),
      score, hits.slice(0, 8).map((h) => `${h.type}:${h.value || h.key}`).join(',').slice(0, 500),
      model, Math.round(latencyMs), neurons, action,
    )
    .run()
    .catch(() => undefined);
}
async function retrospectiveDelete(
  ctx: BotContext, user: Person,
): Promise<{ deleted: number; failed: number }> {
  const at = now();
  const rows = await ctx.env.DB.prepare(
    `SELECT l.* FROM message_links l WHERE l.user_id=? AND l.target_chat=?
       AND l.source_chat=? AND l.created_at>? ORDER BY l.created_at DESC LIMIT 50`,
  )
    .bind(user.id, ctx.env.OWNER_ID, user.id, at - 86400)
    .all<Link>();
  let deleted = 0;
  let failed = 0;
  for (const link of rows.results) {
    const recent = link.created_at > at - 600;
    let codeLike = false;
    if (!recent) {
      const ev = await ctx.env.DB.prepare(
        'SELECT content FROM events WHERE user_id=? AND message_id=? AND status=\'delivered\' LIMIT 1',
      )
        .bind(user.id, link.source_message)
        .first<{ content: string }>();
      codeLike = !!(ev && (extractCode(ev.content.trim()) || findEmbeddedCode(ev.content)));
    }
    if (!recent && !codeLike) continue;
    try {
      await telegram(ctx.env, 'deleteMessage', {
        chat_id: link.target_chat,
        message_id: link.target_message,
      });
      deleted++;
      await ctx.env.DB.prepare('DELETE FROM message_links WHERE id=?').bind(link.id).run();
    } catch {
      failed++;
    }
  }
  return { deleted, failed };
}
async function banGuard(
  ctx: BotContext, user: Person, message: Message, updateId: number,
  reason: string, extracted: ExtractedFeature[], opts: BlockedOpts = {},
): Promise<void> {
  const { env } = ctx;
  await changeUser(env, user.id, 'ban', `审查判定广告：${reason}`.slice(0, 300));
  await recordAiStrike(env, user.id).catch(() => undefined);
  await depositConfirmed(env, extracted, user.id).catch(() => undefined);
  const retro = await retrospectiveDelete(ctx, user).catch(() => ({ deleted: 0, failed: 0 }));
  await env.DB.prepare(
    "UPDATE held_messages SET state='discarded' WHERE user_id=? AND state='held'",
  )
    .bind(user.id)
    .run()
    .catch(() => undefined);
  await blocked(ctx, user, message, 'ai_ad', updateId, { ...opts, detail: reason }).catch(
    () => undefined,
  );
  await sendText(
    env, env.OWNER_ID,
    `用户 ${user.name}（ID ${user.id}）${opts.edited ? '修改后的内容被判定广告，修改未同步，' : ''}被判定广告已拉黑。回溯删除已送达消息 ${retro.deleted} 条${retro.failed ? `，${retro.failed} 条删除失败` : ''}。误判可用 /unban 解除。`,
  ).catch(() => undefined);
}
async function deliverBundle(
  ctx: BotContext, user: Person, current: Message | null, updateId: number,
): Promise<void> {
  const held = await heldItems(ctx.env, user.id);
  const seen = new Set<number>();
  for (const row of held) {
    if (current && row.message_id === current.message_id) continue;
    if (seen.has(row.message_id)) continue;
    seen.add(row.message_id);
    const msg = JSON.parse(row.message_json) as Message;
    await relay(ctx, msg, user, true);
    await logEvent(ctx.env, {
      id: `held:${row.id}:delivered`, user: user.id, direction: 'in',
      status: 'delivered', reason: 'relayed', message: msg,
      storeContent: ctx.settings.storeContent,
    }).catch(() => undefined);
  }
  await ctx.env.DB.prepare(
    "UPDATE held_messages SET state='delivered' WHERE user_id=? AND state='held'",
  )
    .bind(user.id)
    .run();
  if (current) {
    await relay(ctx, current, user, true);
    await logEvent(ctx.env, {
      id: `update:${updateId}:delivered`, user: user.id, direction: 'in',
      status: 'delivered', reason: 'relayed', message: current,
      storeContent: ctx.settings.storeContent,
    }).catch(() => undefined);
  }
}

export async function processGuard(
  ctx: BotContext, user: Person, message: Message, updateId: number,
  opts: BlockedOpts & { fromExpiry?: boolean } = {},
): Promise<boolean> {
  const { env, settings } = ctx;
  // Seed check, held bundle and context load are independent reads; run
  // them together instead of stacking three D1 round trips serially.
  const seedReady = seedGenericFeatures(env).catch(() => undefined);
  const text = messageText(message);
  const rawText = (message.text || message.caption || '').trim();
  const links = extractLinks(message);
  const code = extractCode(rawText) || findEmbeddedCode(rawText);
  const isCodeOnly = !!code && rawText.replace(/[\s\-_·.]/g, '').length <= 12;
  const isLinkOnly =
    links.length > 0 &&
    rawText.replace(/https?:\/\/[^\s]+/gi, '').replace(/\b[a-z0-9-]+(\.[a-z0-9-]+)+\b/gi, '')
      .trim().length <= 2;
  const isVoiceOnly =
    (!!message.voice || !!message.video_note) && !rawText && !message.forward_origin;
  const [held, context] = await Promise.all([
    heldItems(env, user.id),
    loadContext(env, user.id),
  ]);
  const heldMessages = held
    .filter((h) => h.message_id !== message.message_id)
    .map((h) => JSON.parse(h.message_json) as Message);
  const hasBundle = heldMessages.length > 0;
  const bundleMessages = [...heldMessages, message];
  const bundleText = [
    `访客昵称：${user.name}${user.username ? ` @${user.username}` : ''}`,
    ...context.slice(-6).map((t) => `此前：${t}`),
    ...bundleMessages.map((m) => messageText(m)),
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 6000);

  await seedReady;
  // Album: collect parts briefly, judge once.
  if (message.media_group_id && !opts.fromExpiry) {
    await holdMessage(ctx, user, message, updateId, 'album', 3);
    return true;
  }
  // Silent holds that need context before any judgement.
  if (!hasBundle && !opts.fromExpiry) {
    if (isCodeOnly && code && !isGenericCode(code)) {
      const extracted = extractFeatures(message, { ownUsername: user.username });
      await depositCandidates(env, extracted, user.id).catch(() => undefined);
      // Same high-entropy code from 2+ accounts with no normal context.
      if (isHighEntropyCode(code)) {
        const { matchFeatures: mf } = await import('./features');
        const m = await mf(env, extracted, settings.safeDomains);
        if (m.hits.some((h) => h.type === 'code') && m.score >= 60) {
          await banGuard(ctx, user, message, updateId, '同码指纹命中群发暗号', extracted, opts);
          return true;
        }
      }
      await holdMessage(ctx, user, message, updateId, 'code', settings.codeHoldSeconds);
      return true;
    }
    if (isLinkOnly) {
      await setTag(env, user.id, 'link_watch', 20, '单独发送链接/群组');
      await holdMessage(ctx, user, message, updateId, 'link', settings.linkHoldSeconds);
      return true;
    }
    if (isVoiceOnly) {
      await holdMessage(ctx, user, message, updateId, 'voice', 600);
      if (await takeRate(env, `voice-ask:${user.id}`, 1, 300))
        await sendText(env, user.id, '已收到语音，麻烦再补一句文字说明，我好转达。').catch(
          () => undefined,
        );
      return true;
    }
  }
  if (isVoiceOnly && hasBundle && !opts.fromExpiry) {
    await holdMessage(ctx, user, message, updateId, 'voice', 600);
    return true;
  }

  // Extract features from the whole bundle.
  const extractedMap = new Map<string, ExtractedFeature>();
  for (const m of bundleMessages)
    for (const f of extractFeatures(m, { ownUsername: user.username }))
      extractedMap.set(`${f.type}:${f.key}`, f);
  // Nickname-carried promotion counts too.
  for (const f of extractFeatures(
    { ...message, text: `${user.name} ${user.username ? '@' + user.username : ''}` },
    { ownUsername: user.username },
  ))
    if (f.type === 'phrase') extractedMap.set(`${f.type}:${f.key}`, f);
  const extracted = [...extractedMap.values()];
  const keywordHit = settings.keywords.some((w) =>
    bundleText.toLowerCase().includes(w.toLowerCase()),
  );

  const models = reviewModelsFromSettings(settings);
  const started = Date.now();
  const hasReviewableText = bundleMessages.some(
    (m) => (m.text || m.caption || '').trim() || m.forward_origin || m.voice || m.video_note,
  ) || context.length > 1;
  const [match, textOutcome] = await Promise.all([
    matchFeatures(env, extracted, settings.safeDomains),
    hasReviewableText
      ? reviewBundleText(env, bundleText, [], models)
      : Promise.resolve({ verdict: null, unavailable: false } as Awaited<
          ReturnType<typeof reviewBundleText>
        >),
  ]);
  // Image review only when text did not already flag an ad (saves neurons);
  // feature matching above already ran parallel with the text review.
  let imageOutcome: Awaited<ReturnType<typeof reviewImage>> = {
    verdict: null, unavailable: false,
  };
  if (!textOutcome.verdict?.ad) {
    for (const m of bundleMessages) {
      const outcome = await reviewImage(env, m, models);
      if (outcome.verdict || outcome.unavailable) { imageOutcome = outcome; break; }
    }
  }
  // Image description terms join the feature set for scoring/deposit.
  const descTerms = (imageOutcome.verdict?.descTerms || [])
    .map(sanitizeTerm)
    .filter(Boolean);
  let score = match.score + (keywordHit ? 30 : 0);
  if (descTerms.length && imageOutcome.verdict?.ad) score += 30;

  const verdict = imageOutcome.verdict?.ad
    ? {
        ...imageOutcome.verdict,
        category: imageOutcome.verdict.category === 'other' ? 'promotion' : imageOutcome.verdict.category,
        confidence: Math.max(imageOutcome.verdict.confidence, 0.85),
      }
    : textOutcome.verdict;
  const unavailable =
    !verdict && (textOutcome.unavailable || imageOutcome.unavailable || !env.AI);
  const aiDecision = unavailable
    ? 'unavailable'
    : verdict?.ad
      ? 'ad'
      : verdict && verdict.confidence < 0.45
        ? 'uncertain'
        : 'normal';
  const weakOnly =
    (links.length > 0 || verdict?.category === 'link' || verdict?.category === 'group' ||
      verdict?.category === 'humor') &&
    !extracted.some((f) => f.type === 'account' || f.type === 'phrase' || f.type === 'image_fp') &&
    !code;
  const input = {
    ai: aiDecision as 'ad' | 'normal' | 'uncertain' | 'unavailable',
    confidence: verdict?.confidence ?? 0,
    category: verdict?.category ?? 'other',
    featureScore: score,
    exactHit: match.exactHit,
    highScore: settings.featureHighScore,
    banScore: settings.featureBanScore,
    weakOnly,
    reportingContext: looksLikeReporting(bundleText),
    shadowMode: settings.shadowMode,
  };
  let decision = adjudicate(input);
  let neurons = (textOutcome.neuronsEst || 0) + (imageOutcome.neuronsEst || 0);
  let modelUsed = textOutcome.model || imageOutcome.model || '';

  if (decision.action === 're_review') {
    const hints = match.hits.slice(0, 8).map((h) => sanitizeTerm(h.value || h.key)).filter(Boolean);
    const second = await reviewBundleText(env, bundleText, hints, models, true);
    neurons += second.neuronsEst || 0;
    modelUsed = second.model || modelUsed;
    const secondDecision = second.unavailable || !second.verdict
      ? 'unavailable'
      : second.verdict.ad
        ? 'ad'
        : 'normal';
    decision = adjudicateAfterReview(
      input, secondDecision as never, second.verdict?.confidence ?? 0,
      second.verdict?.category ?? 'other',
    );
    if (decision.action === 'forward_tagged' && match.hits.length) {
      // False-positive feedback: downweight the hits that caused conflict.
      await env.DB.batch(
        match.hits.map((h) =>
          env.DB.prepare(
            'UPDATE features SET false_hits=false_hits+1,weight=MAX(1,weight-2) WHERE id=?',
          ).bind(h.id),
        ),
      ).catch(() => undefined);
    }
  }
  await logReview(
    env, user.id, aiDecision, input.confidence, verdict?.reason || decision.why,
    score, match.hits, modelUsed, Date.now() - started, neurons, decision.action,
  );

  if (decision.action === 'ban') {
    const allExtracted = [
      ...extracted,
      ...descTerms.map((t) => ({
        type: 'image_desc' as const, value: t, key: t, weight: 35, exact: false,
      })),
    ];
    await banGuard(ctx, user, message, updateId, verdict?.reason || decision.why, allExtracted, opts);
    return true;
  }
  if (decision.action === 'hold') {
    const kind = unavailable ? 'retry' : isCodeOnly ? 'code' : isLinkOnly ? 'link' : 'context';
    const ttl = unavailable ? 120 : kind === 'link' ? settings.linkHoldSeconds
      : settings.codeHoldSeconds;
    // Filler-only follow-ups do not clear a held code.
    await holdMessage(ctx, user, message, updateId, kind, ttl);
    if (links.length) await setTag(env, user.id, 'link_watch', Math.max(20, score), decision.why);
    if (unavailable && (await takeRate(env, `ai-hold-notice:${user.id}`, 1, 300)))
      await sendText(env, user.id, '消息已收到，正在处理，稍后送达。').catch(() => undefined);
    return true;
  }
  // forward / forward_tagged
  if (keywordHit && !hasBundle) {
    await blocked(ctx, user, message, 'keyword', updateId, opts);
    return true;
  }
  if (decision.action === 'forward_tagged' || links.length)
    await setTag(env, user.id, 'link_watch', Math.max(10, score), decision.why);
  else if (rawText.length >= 8 && !looksLikeFiller(rawText))
    await clearTag(env, user.id, 'link_watch');
  if (opts.edited && opts.editedDelivered) {
    await edit(ctx, message, user.id).catch(() => false);
    await logEvent(env, {
      id: `update:${updateId}:delivered`, user: user.id, direction: 'in',
      status: 'delivered', reason: 'edited', message,
      storeContent: settings.storeContent,
    }).catch(() => undefined);
    return true;
  }
  await deliverBundle(ctx, user, message, updateId);
  return true;
}

/** Expiry handling, called by the per-user Durable Object alarm (and cron
 * sweep as fallback). Idempotent: state checks make repeat alarms no-ops. */
export async function processExpiredHeld(env: Env, userId: string): Promise<void> {
  const settings = await getSettings(env);
  const ctx: BotContext = { env, settings, origin: '' };
  const user = await getUser(env, userId);
  if (!user || isBanned(user)) return;
  const rows = await env.DB.prepare(
    "SELECT * FROM held_messages WHERE user_id=? AND state='held' AND expires_at<=? ORDER BY created_at",
  )
    .bind(userId, now())
    .all<HeldRow>();
  for (const row of rows.results) {
    const message = JSON.parse(row.message_json) as Message;
    if (row.kind === 'code' || row.kind === 'voice') {
      await env.DB.prepare("UPDATE held_messages SET state='expired' WHERE id=? AND state='held'")
        .bind(row.id)
        .run();
      await logEvent(env, {
        id: `held:${row.id}:expired`, user: userId, direction: 'in', status: 'blocked',
        reason: 'held_expired', message, detail: row.kind,
        storeContent: settings.storeContent,
      }).catch(() => undefined);
    } else if (row.kind === 'link') {
      // Low-score link with no pairing content: forward with tag retained.
      const extracted = extractFeatures(message, { ownUsername: user.username });
      const match = await matchFeatures(env, extracted, settings.safeDomains);
      if (match.score >= settings.featureHighScore || match.exactHit) {
        await processGuard(ctx, user, message, row.update_id, { fromExpiry: true });
      } else {
        await setTag(env, userId, 'link_watch', 20, '链接单独发送，检验期无搭配内容');
        await relay(ctx, message, user, true).catch(() => undefined);
        await env.DB.prepare(
          "UPDATE held_messages SET state='delivered' WHERE id=? AND state='held'",
        )
          .bind(row.id)
          .run();
        await logEvent(env, {
          id: `held:${row.id}:delivered`, user: userId, direction: 'in',
          status: 'delivered', reason: 'relayed', message,
          storeContent: settings.storeContent,
        }).catch(() => undefined);
      }
    } else {
      // album / context / retry: judge the bundle now.
      await processGuard(ctx, user, message, row.update_id, { fromExpiry: true });
    }
  }
}

/** Per-user Durable Object: serializes visitor updates and fires bundle
 * expiry alarms on time. One alarm slot: always set to the earliest
 * pending expiry; processing re-checks state, so repeats are no-ops. */
export class UserGate {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private state: DurableObjectState,
    private env: Env,
  ) {}
  async fetch(request: Request): Promise<Response> {
    const body = (await request.json()) as {
      type?: string; userId: string; at?: number; update?: Update; origin?: string;
    };
    if (body.type === 'schedule' || body.at) {
      await this.state.storage.put('userId', body.userId);
      const current = await this.state.storage.getAlarm();
      const target = (body.at || now()) * 1000;
      if (!current || target < current) await this.state.storage.setAlarm(target);
      return Response.json({ ok: true });
    }
    if (body.update) {
      const run = this.queue.then(() =>
        handleUpdateInternal(this.env, body.update!, body.origin || '', true),
      );
      this.queue = run.catch(() => undefined);
      try {
        await run;
      } catch (error) {
        const tg = error instanceof TelegramError ? error : null;
        return Response.json(
          {
            error: tg?.description || 'processing failed',
            code: tg?.code || 503,
            retryAfter: tg?.retryAfter,
          },
          { status: 503 },
        );
      }
      return Response.json({ ok: true });
    }
    return Response.json({ ok: false }, { status: 400 });
  }
  async alarm(): Promise<void> {
    const userId = await this.state.storage.get<string>('userId');
    if (!userId) return;
    const run = this.queue.then(() => processExpiredHeld(this.env, userId));
    this.queue = run.catch(() => undefined);
    await run;
    const next = await this.env.DB.prepare(
      "SELECT MIN(expires_at) AS at FROM held_messages WHERE user_id=? AND state='held'",
    )
      .bind(userId)
      .first<{ at: number | null }>();
    if (next?.at) await this.state.storage.setAlarm(Math.max(next.at * 1000, Date.now() + 1000));
  }
}

/** After /unban: clear tags, downweight features that hit in the last
 * review of this user, and re-deliver held messages that never arrived. */
export async function unbanRecovery(ctx: BotContext, userId: string): Promise<number> {
  const { env } = ctx;
  await env.DB.prepare('DELETE FROM user_tags WHERE user_id=?').bind(userId).run();
  const last = await env.DB.prepare(
    'SELECT feature_hits FROM review_log WHERE user_id=? ORDER BY created_at DESC LIMIT 1',
  )
    .bind(userId)
    .first<{ feature_hits: string }>();
  if (last?.feature_hits) {
    for (const entry of last.feature_hits.split(',').filter(Boolean)) {
      const [type, ...rest] = entry.split(':');
      const value = rest.join(':');
      await env.DB.prepare(
        'UPDATE features SET false_hits=false_hits+1,weight=MAX(1,weight-5) WHERE type=? AND value=?',
      )
        .bind(type, value)
        .run()
        .catch(() => undefined);
    }
  }
  const user = await getUser(env, userId);
  if (!user) return 0;
  const held = await heldItems(env, userId);
  let delivered = 0;
  for (const row of held) {
    const msg = JSON.parse(row.message_json) as Message;
    try {
      await relay(ctx, msg, user, true);
      delivered++;
    } catch {
      // Keep counting; failed re-delivery stays visible in logs.
    }
  }
  await env.DB.prepare(
    "UPDATE held_messages SET state='delivered' WHERE user_id=? AND state='held'",
  )
    .bind(userId)
    .run();
  return delivered;
}

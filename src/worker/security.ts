import type { Env } from './types';
const encoder = new TextEncoder();
export const now = () => Math.floor(Date.now() / 1000);
export function randomToken(bytes = 24): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}
export async function digest(value: string): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
}
export async function constantEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}
export async function derivedSecret(env: Env, purpose: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(env.BOT_TOKEN),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`telegramdoor:v1:${purpose}`),
  );
  return Array.from(new Uint8Array(signature), (b) => b.toString(16).padStart(2, '0')).join('');
}
async function encryptionKey(env: Env) {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode((await derivedSecret(env, 'settings')).slice(0, 32)),
    'AES-GCM',
    false,
    ['encrypt', 'decrypt'],
  );
}
export async function encryptSecret(env: Env, value: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    await encryptionKey(env),
    encoder.encode(value),
  );
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(encrypted)));
}
export async function decryptSecret(env: Env, value: string): Promise<string> {
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.slice(0, 12) },
    await encryptionKey(env),
    bytes.slice(12),
  );
  return new TextDecoder().decode(decrypted);
}
export function configured(env: Env): boolean {
  return (
    typeof env.ADMIN_PASSWORD === 'string' &&
    env.ADMIN_PASSWORD.length >= 8 &&
    /^\d+:[\w-]{20,}$/.test(env.BOT_TOKEN || '') &&
    /^[1-9]\d{0,15}$/.test(env.OWNER_ID || '') &&
    Number.isSafeInteger(Number(env.OWNER_ID))
  );
}
export function validUserId(value: string): boolean {
  return /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
}
export function isBanned(user: { banned_until: number }, at = now()): boolean {
  return user.banned_until === -1 || user.banned_until > at;
}
// Names come from Telegram profiles/channels and are user-controlled; keep
// them on one bounded line so they cannot break the AI prompt structure.
function oneLine(value: unknown): string {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 80);
}
function namedSource(kind: string, name?: string, username?: string): string {
  const label = username ? `@${oneLine(username)}` : oneLine(name);
  return `（这条消息转发自${kind}${label ? ` ${label}` : ''}）`;
}
/**
 * Human-readable forward attribution, or '' when the message is not a
 * forward. Covers forward_origin (Bot API 7+) and the legacy
 * forward_from / forward_from_chat / forward_sender_name fields. A
 * forwarded channel post often has no caption at all; the origin line is
 * then the only text the filters can judge, so it must never be dropped
 * just because the body is empty.
 */
export function forwardOriginText(message: Record<string, any>): string {
  const origin = message.forward_origin;
  if (origin) {
    switch (origin.type) {
      case 'user':
        return namedSource('用户', origin.sender_user?.first_name, origin.sender_user?.username);
      case 'hidden_user':
        return namedSource('用户', origin.sender_user_name);
      case 'chat':
        return namedSource('群组', origin.sender_chat?.title, origin.sender_chat?.username);
      case 'channel':
        return namedSource('频道', origin.chat?.title, origin.chat?.username);
      default:
        return '（这条消息是转发来的）';
    }
  }
  if (message.forward_from_chat)
    return namedSource(
      message.forward_from_chat.type === 'channel' ? '频道' : '群组',
      message.forward_from_chat.title,
      message.forward_from_chat.username,
    );
  if (message.forward_from)
    return namedSource('用户', message.forward_from.first_name, message.forward_from.username);
  if (message.forward_sender_name) return namedSource('用户', message.forward_sender_name);
  return '';
}
function mediaMeta(label: string, media: Record<string, any>): string {
  const bits: string[] = [];
  if (typeof media.duration === 'number' && media.duration > 0)
    bits.push(`时长 ${Math.round(media.duration)} 秒`);
  if (media.mime_type) bits.push(`类型 ${oneLine(media.mime_type)}`);
  if (typeof media.file_size === 'number' && media.file_size > 0)
    bits.push(`大小 ${media.file_size} 字节`);
  return `（${label}${bits.length ? `，${bits.join('，')}` : ''}）`;
}
// All user-controlled text a message carries, including non-text payloads
// (poll, contact, venue, file names, sticker set, forward origin, media
// metadata) so keyword, link and AI filters cannot be bypassed by hiding
// the ad outside text/caption. Media with no reviewable image and no text
// (voice, bare document/audio, thumbnail-less video/animation/video_note)
// still contributes a metadata line, so the AI text review runs on it
// instead of the message sailing through all three layers unexamined; the
// review prompt forbids banning on metadata alone (duration/size/type).
export function messageText(message: Record<string, any>): string {
  const parts: string[] = [message.text || '', message.caption || ''];
  const origin = forwardOriginText(message);
  if (origin) parts.push(origin);
  if (message.via_bot?.username)
    parts.push(`（经由机器人 @${oneLine(message.via_bot.username)} 发送）`);
  if (message.quote?.text) parts.push(message.quote.text);
  const external = message.external_reply;
  if (external?.chat?.title || external?.chat?.username)
    parts.push(
      `（引用自${external.chat.username ? ` @${oneLine(external.chat.username)}` : ` ${oneLine(external.chat.title)}`}）`,
    );
  if (message.poll) {
    parts.push(message.poll.question || '');
    for (const o of message.poll.options || []) parts.push(o?.text || '');
  }
  if (message.contact)
    parts.push(
      message.contact.first_name || '',
      message.contact.last_name || '',
      message.contact.phone_number || '',
    );
  if (message.venue) parts.push(message.venue.title || '', message.venue.address || '');
  if (message.game) parts.push(message.game.title || '', message.game.description || '');
  if (message.invoice) parts.push(message.invoice.title || '', message.invoice.description || '');
  for (const kind of ['document', 'video', 'animation', 'audio'])
    if (message[kind]?.file_name) parts.push(message[kind].file_name);
  if (message.audio) parts.push(message.audio.title || '', message.audio.performer || '');
  if (message.sticker) parts.push(message.sticker.emoji || '', message.sticker.set_name || '');
  // Metadata-only payloads: no image for the vision model to judge (voice,
  // audio, document content) or no thumbnail to judge (video/animation/
  // video_note without one). Sticker/video_note thumbnails and static
  // sticker files go through image review instead (ai.ts), so no metadata
  // line is added when that path exists.
  if (message.voice) parts.push(mediaMeta('语音消息', message.voice));
  if (message.audio) parts.push(mediaMeta('音频文件', message.audio));
  if (message.document) parts.push(mediaMeta('文件', message.document));
  if (message.video && !message.video.thumbnail) parts.push(mediaMeta('视频', message.video));
  if (message.animation && !message.animation.thumbnail)
    parts.push(mediaMeta('动画', message.animation));
  if (message.video_note && !message.video_note.thumbnail)
    parts.push(mediaMeta('视频消息', message.video_note));
  if (
    message.sticker &&
    !message.sticker.thumbnail &&
    (message.sticker.is_animated || message.sticker.is_video) &&
    !message.sticker.emoji &&
    !message.sticker.set_name
  )
    parts.push(mediaMeta('贴纸', message.sticker));
  return parts.filter(Boolean).join('\n');
}
export function messageKind(message: Record<string, unknown>): string {
  return (
    [
      'text',
      'photo',
      'video',
      'animation',
      'voice',
      'audio',
      'document',
      'sticker',
      'video_note',
      'contact',
      'location',
      'venue',
      'poll',
      'dice',
    ].find((k) => message[k] !== undefined) || 'other'
  );
}
export function dayStart(at: number, offsetMinutes: number): number {
  const offset = offsetMinutes * 60;
  return Math.floor((at + offset) / 86400) * 86400 - offset;
}

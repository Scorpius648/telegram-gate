import type { Settings } from '../shared/types';
export interface Env {
  DB: D1Database;
  AI?: Ai;
  ASSETS: Fetcher;
  USER_GATE?: DurableObjectNamespace;
  ADMIN_PASSWORD: string;
  BOT_TOKEN: string;
  OWNER_ID: string;
}
export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}
export interface PhotoSize {
  file_id: string;
  file_unique_id?: string;
  width?: number;
  height?: number;
  file_size?: number;
}
export interface ForwardOrigin {
  type?: string;
  date?: number;
  sender_user?: TgUser;
  sender_chat?: { id?: number; title?: string; username?: string; type?: string };
  chat?: { id?: number; title?: string; username?: string; type?: string };
  sender_user_name?: string;
  author_signature?: string;
}
export interface Message {
  message_id: number;
  chat: { id: number; type: string };
  from?: TgUser;
  date?: number;
  text?: string;
  caption?: string;
  entities?: Record<string, unknown>[];
  caption_entities?: Record<string, unknown>[];
  reply_to_message?: Message;
  media_group_id?: string;
  // Forward attribution. A forwarded channel post may carry no text/caption
  // at all, so the origin itself is reviewable content (see messageText).
  forward_origin?: ForwardOrigin;
  // Legacy forward fields (pre-Bot-API-7 clients / old updates).
  forward_from?: TgUser;
  forward_from_chat?: { id?: number; title?: string; username?: string; type?: string };
  forward_sender_name?: string;
  via_bot?: TgUser;
  quote?: { text?: string };
  external_reply?: {
    origin?: ForwardOrigin;
    chat?: { title?: string; username?: string };
  };
  photo?: PhotoSize[];
  video?: {
    file_id: string;
    file_name?: string;
    mime_type?: string;
    duration?: number;
    file_size?: number;
    thumbnail?: PhotoSize;
  };
  animation?: {
    file_id: string;
    file_name?: string;
    mime_type?: string;
    duration?: number;
    file_size?: number;
    thumbnail?: PhotoSize;
  };
  audio?: {
    file_id: string;
    file_name?: string;
    title?: string;
    performer?: string;
    mime_type?: string;
    duration?: number;
    file_size?: number;
  };
  document?: {
    file_id: string;
    file_name?: string;
    mime_type?: string;
    file_size?: number;
    thumbnail?: PhotoSize;
  };
  voice?: { file_id: string; file_unique_id?: string; duration?: number; mime_type?: string; file_size?: number };
  sticker?: {
    file_id: string;
    emoji?: string;
    set_name?: string;
    type?: string;
    is_animated?: boolean;
    is_video?: boolean;
    width?: number;
    height?: number;
    file_size?: number;
    thumbnail?: PhotoSize;
  };
  video_note?: {
    file_id: string;
    duration?: number;
    length?: number;
    file_size?: number;
    thumbnail?: PhotoSize;
  };
  contact?: { phone_number?: string; first_name?: string; last_name?: string };
  location?: unknown;
  venue?: { title?: string; address?: string };
  poll?: { question?: string; options?: { text?: string }[] };
  dice?: unknown;
  game?: { title?: string; description?: string };
  invoice?: { title?: string; description?: string };
  [key: string]: unknown;
}
export interface Callback {
  id: string;
  from: TgUser;
  data?: string;
  message?: Message;
}
export interface Update {
  update_id: number;
  message?: Message;
  edited_message?: Message;
  callback_query?: Callback;
  message_reaction?: {
    chat: { id: number };
    message_id: number;
    user?: TgUser;
    new_reaction: { type: string; emoji?: string }[];
  };
}
export interface Link {
  id: string;
  user_id: string;
  source_chat: string;
  source_message: number;
  target_chat: string;
  target_message: number;
  created_at: number;
}
export interface Challenge {
  id: string;
  user_id: string;
  kind: string;
  answer: string;
  pool_id: string | null;
  expires_at: number;
  created_at: number;
}
export interface BotContext {
  env: Env;
  settings: Settings;
  origin: string;
}

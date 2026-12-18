export interface Person {
  id: string;
  name: string;
  username: string;
  first_seen: number;
  last_seen: number;
  verified_until: number;
  banned_until: number;
  ban_reason: string;
  trusted: number;
  verify_failures: number;
  cooldown_until: number;
  ai_strikes: number;
  ai_strikes_at: number;
}
export interface Settings {
  verification: 'native' | 'turnstile' | 'gif';
  verifiedHours: number;
  messagesPerMinute: number;
  blockLinks: boolean;
  aiReview: boolean;
  textReviewModel: string;
  textReviewBackupModel: string;
  imageReviewModel: string;
  imageReviewBackupModel: string;
  keywords: string[];
  paused: boolean;
  retentionDays: number;
  storeContent: boolean;
  welcome: string;
  turnstileSiteKey: string;
  guardV2: boolean;
  shadowMode: boolean;
  linkHoldSeconds: number;
  codeHoldSeconds: number;
  featureHighScore: number;
  featureBanScore: number;
  safeDomains: string[];
}
export interface EventRow {
  id: string;
  created_at: number;
  user_id: string | null;
  name?: string;
  username?: string;
  banned_until?: number;
  trusted?: number;
  direction: string;
  status: string;
  reason: string;
  message_type: string;
  content: string;
  message_id: number | null;
  detail: string;
}
export interface Stats {
  received: number;
  delivered: number;
  blocked: number;
  errors: number;
  verified: number;
  users: number;
  banned: number;
  chart: { day: string; delivered: number; blocked: number }[];
  reasons: { reason: string; count: number }[];
}
export const reasonLabels: Record<string, string> = {
  unverified: '尚未验证',
  banned: '已封禁',
  rate_limit: '发送过于频繁',
  links: '包含链接',
  keyword: '命中关键词',
  ai_ad: 'AI 判定广告',
  held: '拼包扣留',
  held_expired: '扣留到期',
  ai_unavailable: 'AI 审查不可用',
  feature_ad: '特征库判定广告',
  paused: '暂停接收',
  cooldown: '验证冷却中',
  verification_failed: '验证失败',
  verified: '验证通过',
  relayed: '正常送达',
  edited: '编辑已同步',
  reaction: '表情回应',
  delivery_failed: '发送失败',
  ban: '封禁用户',
  unban: '解除封禁',
  trust: '加入白名单',
  untrust: '移出白名单',
  settings: '更新设置',
  webhook: '连接机器人',
  reset: '重置验证',
  unsupported: '不支持的消息',
};
export const statusLabels: Record<string, string> = {
  delivered: '已送达',
  blocked: '已拦截',
  error: '失败',
  action: '管理操作',
  verified: '验证通过',
  held: '已扣留',
};
export const reactionEmoji = ['👍', '❤', '🔥', '👏', '😁', '🎉'] as const;

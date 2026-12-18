import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Bot,
  Check,
  CircleAlert,
  Database,
  ExternalLink,
  Fingerprint,
  Heart,
  Link2,
  Save,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import type { Settings } from '../shared/types';
import type { BotStatus, Notify } from './App';
import { api, formatTime } from './api';
import { ErrorBox, Spinner } from './components';
import { useResource } from './hooks';

type Config = Settings & {
  turnstileConfigured: boolean;
  aiConfigured?: boolean;
  revision?: number;
  pool?: {
    ready: number;
    total: number;
    target: number;
    mp4Ready?: number;
    pngReady?: number;
    used?: number;
  } | null;
};
// AI review model choices (Cloudflare Workers AI only, no external key).
// Labels show the tested trade-off; values are the exact model ids.
const TEXT_MODEL_OPTIONS = [
  { value: '@cf/meta/llama-3.1-8b-instruct-fp8-fast', label: 'Llama 3.1 8B Fast（快，默认）' },
  { value: '@cf/qwen/qwen3.8-27b', label: 'Qwen 3.8 27B（准，稍慢）' },
  { value: '@cf/meta/llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout 17B（视觉+文字）' },
];
const IMAGE_MODEL_OPTIONS = [
  { value: '@cf/meta/llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout 17B（默认）' },
  {
    value: '@cf/meta/llama-3.2-11b-vision-instruct',
    label: 'Llama 3.2 11B Vision（需先接受模型许可）',
  },
];
function Toggle({
  checked,
  onChange,
  label,
  text,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  text: string;
}) {
  return (
    <div className="toggle-row">
      <div>
        <strong>{label}</strong>
        <p>{text}</p>
      </div>
      <button
        className={`toggle ${checked ? 'on' : ''}`}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
      >
        <span />
      </button>
    </div>
  );
}
export default function SettingsPage({
  status,
  statusLoading,
  statusError,
  revision,
  refresh,
  notify,
}: {
  status: BotStatus | null;
  statusLoading: boolean;
  statusError: string;
  revision: number;
  refresh: () => void;
  notify: Notify;
}) {
  const resource = useResource<Config>('/admin/settings', revision);
  const [config, setConfig] = useState<Config | null>(null),
    [secret, setSecret] = useState(''),
    [keywordText, setKeywordText] = useState('');
  const [saving, setSaving] = useState(false),
    [connecting, setConnecting] = useState(false),
    [error, setError] = useState('');
  const [diagnostic, setDiagnostic] = useState<{
    pending: number;
    url: string;
    expectedUrl: string;
    matches: boolean;
    configured: boolean;
    lastError?: string;
    lastErrorAt?: number;
  } | null>(null);
  const [diagnosing, setDiagnosing] = useState(false);
  useEffect(() => setDiagnostic(null), [revision]);
  const dirtyRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  const markDirty = () => {
    dirtyRef.current = true;
    setDirty(true);
  };
  const statusReady = !statusLoading && !statusError && status !== null;
  const configured = statusReady && status.connected;
  useEffect(() => {
    // Never let a background refresh silently overwrite unsaved edits.
    if (resource.data && !dirtyRef.current) {
      setConfig(resource.data);
      setKeywordText(resource.data.keywords.join('\n'));
    }
  }, [resource.data]);
  const update = <K extends keyof Config>(key: K, value: Config[K]) => {
    if (saving) return;
    markDirty();
    setConfig((current) => (current ? { ...current, [key]: value } : current));
  };
  const connect = async () => {
    setConnecting(true);
    setError('');
    try {
      const result = await api<{ warnings: string[] }>('/admin/setup', {
        method: 'POST',
        body: {},
      });
      notify(
        result.warnings.length ? result.warnings.join(' ') : 'Telegram 已连接，命令菜单已设置',
      );
      setDiagnostic(null);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : '连接失败');
    } finally {
      setConnecting(false);
    }
  };
  const diagnose = async () => {
    setDiagnosing(true);
    setError('');
    setDiagnostic(null);
    try {
      setDiagnostic(await api('/admin/webhook'));
    } catch (e) {
      setError(e instanceof Error ? e.message : '检测失败');
    } finally {
      setDiagnosing(false);
    }
  };
  if (resource.error && !config) return <ErrorBox error={resource.error} retry={resource.reload} />;
  if (!config)
    return (
      <div className="loading-area">
        <Spinner /> 正在读取设置…
      </div>
    );
  return (
    <div className="settings-layout">
      <div className="settings-main">
        {error && <ErrorBox error={error} />}
        {resource.error && config && <ErrorBox error={resource.error} retry={resource.reload} />}
        <section className="panel settings-panel" id="settings-connection">
          <div className="section-title">
            <span className="section-icon">
              <Bot size={21} />
            </span>
            <div>
              <h2>Telegram 连接</h2>
              <p>首次配置一次，后续更新部署继续使用。这里显示的是数据库里保存的连接记录，不是实时检测；点「检查连接」才会向 Telegram 实测接收地址。</p>
            </div>
            <span className={`soft-tag ${configured ? 'green-tag' : ''}`}>
              {statusLoading
                ? '读取中…'
                : !statusReady
                  ? '状态未知'
                  : configured
                    ? '有连接记录（未实测）'
                    : '无连接记录'}
            </span>
          </div>
          <div className="connection-details">
            <div>
              <span>机器人</span>
              <strong>
                {status?.bot ? `@${status.bot.username}` : statusReady ? '暂无本地记录' : '—'}
              </strong>
            </div>
            <div>
              <span>管理员 ID</span>
              <code>{status?.ownerId || '—'}</code>
            </div>
            <div>
              <span>接收地址</span>
              <code>{status?.origin ? `${status.origin}/webhook` : '连接时自动设置'}</code>
            </div>
          </div>
          <div className="action-row">
            {statusReady && !configured && (
              <button className="button primary" disabled={connecting} onClick={connect}>
                {connecting ? <Spinner /> : <Link2 size={15} />}连接 Telegram
              </button>
            )}
            <button
              className={`button ${configured ? 'primary' : 'secondary'}`}
              disabled={diagnosing || connecting}
              onClick={diagnose}
            >
              {diagnosing ? <Spinner /> : <ShieldCheck size={15} />}检查连接
            </button>
            {status?.bot && (
              <a
                className="text-button"
                href={`https://t.me/${status.bot.username}`}
                target="_blank"
                rel="noreferrer"
              >
                打开机器人 <ArrowUpRight size={15} />
              </a>
            )}
          </div>
          <p className="field-hint">
            {statusLoading
              ? '正在读取已保存的连接配置，请稍候。'
              : !statusReady
                ? '暂时无法读取连接配置，不代表机器人已经断开。请刷新页面或检查连接。'
                : configured
                  ? '数据库中有连接记录（未向 Telegram 实测）。退出后台、重新登录和更新部署都不需要再次连接；收发异常时先点「检查连接」实测。'
                  : '首次部署：先向机器人发送 /start，再点击连接。若之前已经连接过，请先检查连接，并确认 DB 仍绑定原数据库。'}
          </p>
          {configured && (
            <details>
              <summary className="text-button">连接维护</summary>
              <p className="field-hint">
                仅在更换域名、Bot Token 或修复连接时使用。重新配置会把 Telegram
                接收地址设为当前后台地址，并更新命令菜单；保留待处理消息。
              </p>
              <button
                className="button secondary"
                disabled={connecting || diagnosing}
                onClick={connect}
              >
                {connecting ? <Spinner /> : <Link2 size={15} />}重新配置连接
              </button>
            </details>
          )}
          {diagnostic && (
            <div
              className={`alert ${!diagnostic.matches || !diagnostic.configured || diagnostic.lastError ? 'warning' : 'success'}`}
            >
              <div>
                <strong>
                  {!diagnostic.url
                    ? 'Telegram 尚未设置接收地址'
                    : !diagnostic.matches
                      ? 'Telegram 接收地址与本项目配置不一致'
                      : !diagnostic.configured
                        ? '接收地址已匹配，但当前数据库缺少连接记录'
                        : 'Telegram 接收地址与本项目配置一致'}
                </strong>
                <p>待处理消息：{diagnostic.pending}</p>
                <p>Telegram 接收地址：{diagnostic.url || '未设置'}</p>
                <p>本项目配置地址：{diagnostic.expectedUrl}</p>
                {!diagnostic.configured && diagnostic.url && (
                  <p>
                    若之前已经连接过，请检查 Cloudflare 的 DB 是否仍绑定原
                    D1；重新连接不会恢复另一数据库里的历史数据。
                  </p>
                )}
                {diagnostic.lastError && (
                  <p>
                    最近一次错误：{diagnostic.lastError}
                    {diagnostic.lastErrorAt ? `（${formatTime(diagnostic.lastErrorAt)}）` : ''}
                  </p>
                )}
                <small>这是 Telegram 返回的检测结果；历史错误不一定代表当前仍然异常。</small>
              </div>
            </div>
          )}
        </section>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const keywords = [
              ...new Set(
                keywordText
                  .split('\n')
                  .map((s) => s.trim())
                  .filter(Boolean),
              ),
            ];
            if (keywords.length > 100 || keywords.some((k) => k.length > 100)) {
              setError('拦截关键词最多 100 个，每个最多 100 个字符。');
              return;
            }
            setSaving(true);
            setError('');
            try {
              await api('/admin/settings', {
                method: 'PUT',
                body: {
                  ...config,
                  keywords,
                  ...(secret ? { turnstileSecret: secret } : {}),
                },
              });
              setSecret('');
              dirtyRef.current = false;
              setDirty(false);
              notify('防护设置已保存');
              refresh();
            } catch (err) {
              setError(err instanceof Error ? err.message : '保存失败');
            } finally {
              setSaving(false);
            }
          }}
        >
          <section className="panel settings-panel" id="settings-verify">
            <div className="section-title">
              <span className="section-icon">
                <Fingerprint size={21} />
              </span>
              <div>
                <h2>人机验证</h2>
                <p>让陌生访客先敲门，再开始对话。</p>
              </div>
            </div>
            <div className="verification-options">
              <label
                className={`choice-card ${config.verification === 'native' ? 'selected' : ''}`}
              >
                <input
                  type="radio"
                  name="verification"
                  value="native"
                  checked={config.verification === 'native'}
                  onChange={() => update('verification', 'native')}
                />
                <div>
                  <strong>
                    聊天内验证 <span>开箱即用</span>
                  </strong>
                  <p>在 Telegram 内回答简单题目。无需额外密钥，适合基础防护。</p>
                </div>
              </label>
              <label
                className={`choice-card ${config.verification === 'turnstile' ? 'selected' : ''}`}
              >
                <input
                  type="radio"
                  name="verification"
                  value="turnstile"
                  checked={config.verification === 'turnstile'}
                  onChange={() => update('verification', 'turnstile')}
                />
                <div>
                  <strong>
                    Cloudflare Turnstile <span>推荐防广告</span>
                  </strong>
                  <p>打开网页完成人机验证，对自动化骚扰提供更强的防护。</p>
                </div>
              </label>
              <label className={`choice-card ${config.verification === 'gif' ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="verification"
                  value="gif"
                  checked={config.verification === 'gif'}
                  onChange={() => update('verification', 'gif')}
                />
                <div>
                  <strong>
                    验证码图 <span>防 AI 自动化</span>
                  </strong>
                  <p>
                    在聊天内发送动态字母数字图，从选项中选出指定两种颜色字符拼出的答案。选错立即换新图，专防
                    AI 操控浏览器加家宽自动过验证。
                  </p>
                </div>
              </label>
            </div>
            {config.verification === 'gif' && (
              <div className="inline-note">
                <CircleAlert size={16} />
                <span>
                  图中是 6 个字母和数字，其中 4
                  个是指定两种颜色的答案，带浮动、线条和噪点干扰；全部为预生成动态图，不用静态图。每张图 60
                  秒内有效，选错一次立即换新图，连续选错 3 次冷却 15 分钟。同一用户 3
                  小时内不会抽到同一张；答对的图作废不再使用。
                  {config.pool
                    ? `动态图池：可用 ${config.pool.mp4Ready ?? config.pool.ready} 张，已用 ${config.pool.used ?? 0} 张。答对的图作废、图池只减不增，须定期补充新图池。${
                        (config.pool.mp4Ready ?? config.pool.ready) === 0
                          ? '图池已耗尽：访客现在无法完成验证，请尽快补池（导入新的一批预生成图）；耗尽期间不会用静态图顶替。'
                          : (config.pool.mp4Ready ?? config.pool.ready) <= 30
                            ? '图池余量已不多，请尽快补池，避免耗尽后访客无法验证。'
                            : '图池耗尽后访客将无法完成验证，不会用静态图顶替。'
                      }`
                    : '验证码池状态读取失败，请刷新页面。'}
                </span>
              </div>
            )}
            {config.verification === 'native' && (
              <div className="inline-note">
                <CircleAlert size={16} />
                <span>
                  简单题目可被脚本识别。遇到持续广告时，建议启用 Turnstile，并结合限频与封禁。
                </span>
              </div>
            )}
            {config.verification === 'turnstile' && (
              <div className="turnstile-settings">
                <div className="form-grid">
                  <label className="field">
                    Site key
                    <input
                      autoComplete="off"
                      required
                      maxLength={200}
                      value={config.turnstileSiteKey}
                      onChange={(e) => update('turnstileSiteKey', e.target.value.trim())}
                      placeholder="0x4AAAAAAA…"
                    />
                  </label>
                  <label className="field">
                    Secret key
                    {config.turnstileConfigured && (
                      <span className="saved-secret">
                        <Check size={12} /> 已加密保存
                      </span>
                    )}
                    <input
                      autoComplete="new-password"
                      type="password"
                      required={!config.turnstileConfigured}
                      maxLength={500}
                      value={secret}
                      onChange={(e) => {
                        markDirty();
                        setSecret(e.target.value.trim());
                      }}
                      placeholder={
                        config.turnstileConfigured
                          ? '留空以保留现有密钥'
                          : '输入 Turnstile Secret key'
                      }
                    />
                  </label>
                </div>
                <p className="field-hint">
                  在{' '}
                  <a
                    href="https://dash.cloudflare.com/?to=/:account/turnstile"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Cloudflare Turnstile <ExternalLink size={11} />
                  </a>{' '}
                  创建 Managed 类型的组件，将当前部署域名 <code>{location.hostname}</code>{' '}
                  加入允许列表。启用前请先连接机器人。
                </p>
              </div>
            )}
            <div className="form-grid">
              <label className="field">
                验证有效期（小时）
                <input
                  type="number"
                  required
                  min={1}
                  max={720}
                  value={config.verifiedHours}
                  onChange={(e) => update('verifiedHours', Number(e.target.value))}
                />
                <small>到期后再次留言需要重新验证。</small>
              </label>
              <div className="field-static">
                <strong>失败冷却</strong>
                <p>
                  连续 3 次失败后，冷却 15 分钟。
                  {config.verification === 'gif'
                    ? '每张图 60 秒内有效，选错立即换一张新图。'
                    : '验证链接 5 分钟内有效，且只能使用一次。'}
                </p>
              </div>
            </div>
          </section>
          <section className="panel settings-panel" id="settings-protection">
            <div className="section-title">
              <span className="section-icon">
                <SlidersHorizontal size={21} />
              </span>
              <div>
                <h2>消息防护</h2>
                <p>给对话留出空间，也划清边界。</p>
              </div>
            </div>
            <Toggle
              checked={config.paused}
              onChange={(v) => update('paused', v)}
              label="暂停接收新留言"
              text="暂停后，访客的全部命令（/start、/verify、/help、/react 等）和留言都会被挡下，白名单也不例外；管理员的命令和回复不受影响。"
            />
            <Toggle
              checked={config.blockLinks}
              onChange={(v) => update('blockLinks', v)}
              label="拦截带链接的消息"
              text="拦截文本链接、隐藏链接和常见域名，也拦 @提及、邮箱和电话号码。白名单跳过此项（但仍受暂停、封禁和发送频率限制）。"
            />
            <Toggle
              checked={config.aiReview}
              onChange={(v) => update('aiReview', v)}
              label="AI 内容审查"
              text="用 AI 判断留言是否为广告或引流，判定为广告的不转发并直接拉黑该用户。审查时文字和图片说明会送 Cloudflare Workers AI；图片会下载原图、视频/动图/文件会下载缩略图送审，图片本身不存入数据库。AI 调用失败时照常转发，不丢消息。白名单跳过 AI 审查（但仍受暂停、封禁和发送频率限制）。"
            />
            {config.aiReview && (
              <div className="form-grid">
                <label className="field">
                  文字审查主模型
                  <select
                    value={config.textReviewModel}
                    onChange={(e) => {
                      update('textReviewModel', e.target.value);
                      if (config.textReviewBackupModel === e.target.value)
                        update('textReviewBackupModel', '');
                    }}
                  >
                    {TEXT_MODEL_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <small>主模型有明确结论就直接采用。</small>
                </label>
                <label className="field">
                  文字审查备用模型
                  <select
                    value={config.textReviewBackupModel}
                    onChange={(e) => update('textReviewBackupModel', e.target.value)}
                  >
                    <option value="">不使用备用模型</option>
                    {TEXT_MODEL_OPTIONS.map((o) => (
                      <option
                        key={o.value}
                        value={o.value}
                        disabled={o.value === config.textReviewModel}
                      >
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <small>主模型超时、报错或无法判断时才调用。不能与主模型相同。</small>
                </label>
                <label className="field">
                  图片审查主模型
                  <select
                    value={config.imageReviewModel}
                    onChange={(e) => {
                      update('imageReviewModel', e.target.value);
                      if (config.imageReviewBackupModel === e.target.value)
                        update('imageReviewBackupModel', '');
                    }}
                  >
                    {IMAGE_MODEL_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <small>读图片里的文字和内容，判断是否为广告。</small>
                </label>
                <label className="field">
                  图片审查备用模型
                  <select
                    value={config.imageReviewBackupModel}
                    onChange={(e) => update('imageReviewBackupModel', e.target.value)}
                  >
                    <option value="">不使用备用模型</option>
                    {IMAGE_MODEL_OPTIONS.map((o) => (
                      <option
                        key={o.value}
                        value={o.value}
                        disabled={o.value === config.imageReviewModel}
                      >
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <small>主模型不可用时才调用。不能与主模型相同。</small>
                </label>
              </div>
            )}
            {config.aiReview && config.aiConfigured === false && (
              <p className="field-hint">
                当前部署没有 AI 绑定，AI 审查不会生效，请检查 Worker 的 AI 绑定。
              </p>
            )}
            {config.aiReview && (
              <p className="field-hint">
                只支持 Cloudflare Workers AI 自带模型，无需额外密钥，走免费额度。Llama 3.2 11B
                首次使用需在 Cloudflare 接受模型许可，否则该模型调用失败、审查会放行消息。
              </p>
            )}
            <div className="form-grid">
              <label className="field">
                每位用户每分钟最多发送
                <input
                  type="number"
                  required
                  min={1}
                  max={60}
                  value={config.messagesPerMinute}
                  onChange={(e) => update('messagesPerMinute', Number(e.target.value))}
                />
                <small>访客的命令、留言和编辑都计入，白名单同样受限；默认每分钟 10 条。</small>
              </label>
              <label className="field">
                拦截关键词
                <textarea
                  rows={4}
                  maxLength={10100}
                  value={keywordText}
                  onChange={(e) => {
                    markDirty();
                    setKeywordText(e.target.value);
                  }}
                  placeholder={'每行一个关键词\n例如：加群领红包'}
                />
                <small>最多 100 个，每个最多 100 个字符。匹配前先做归一化（全半角统一、不分大小写），并去掉空格、标点、符号和零宽字符后做紧凑匹配，所以「加 群·领 红包」这类插字写法也会命中；隐藏链接的网址同样参与匹配。白名单跳过关键词过滤。</small>
              </label>
            </div>
            <label className="field">
              验证欢迎语
              <textarea
                rows={3}
                value={config.welcome}
                maxLength={1000}
                onChange={(e) => update('welcome', e.target.value)}
              />
              <small>未验证的访客会在验证提示中看到这段话。</small>
            </label>
          </section>
          <section className="panel settings-panel" id="settings-records">
            <div className="section-title">
              <span className="section-icon">
                <Database size={21} />
              </span>
              <div>
                <h2>记录与隐私</h2>
                <p>保留需要的记录，定期清理过期内容。</p>
              </div>
            </div>
            <Toggle
              checked={config.storeContent}
              onChange={(v) => update('storeContent', v)}
              label="记录消息文本"
              text="保存文本与媒体说明，便于检查拦截原因。关闭后新记录不再保存消息文本，但处理详情（detail，如封禁原因、AI 判定摘要、错误说明）仍会保存；已有内容按保留期清理。"
            />
            <label className="field narrow">
              记录保留天数
              <input
                type="number"
                required
                min={1}
                max={365}
                value={config.retentionDays}
                onChange={(e) => update('retentionDays', Number(e.target.value))}
              />
              <small>
                每天清理一次，每次最多删 2000 条过期记录和 2000 条消息对应关系；积压较多时可能要多天才清完，并非到期立即全部删除。对应关系删除后，旧消息将无法继续引用回复或回应。
              </small>
            </label>
            <div className="inline-note">
              <ShieldCheck size={16} />
              <span>
                开启 AI 审查时，图片原图（或视频/动图/文件的缩略图）会被下载并送 Cloudflare
                Workers AI 审查，文字和图片说明同样送审；图片本身不存入数据库。关闭 AI
                审查后不再下载媒体。聊天文本（开启记录时）和元数据保存在你自己的
                D1；验证密钥加密保存，管理密码和 Bot Token 不会返回前端。
              </span>
            </div>
          </section>
          {error && <ErrorBox error={error} />}
          <div className="save-bar">
            <span>{dirty ? '有未保存的修改' : '设置保存后立即生效'}</span>
            {dirty && !saving && (
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  dirtyRef.current = false;
                  setDirty(false);
                  setSecret('');
                  if (resource.data) {
                    setConfig(resource.data);
                    setKeywordText(resource.data.keywords.join('\n'));
                  }
                  resource.reload();
                }}
              >
                放弃修改
              </button>
            )}
            <button className="button primary" disabled={saving}>
              {saving ? <Spinner /> : <Save size={16} />}保存设置
            </button>
          </div>
        </form>
      </div>
      <aside className="settings-aside">
        <nav className="tip-card settings-index" aria-label="设置章节">
          <span className="eyebrow">SECTIONS</span>
          {[
            ['settings-connection', 'Telegram 连接'],
            ['settings-verify', '人机验证'],
            ['settings-protection', '消息防护'],
            ['settings-records', '记录与隐私'],
          ].map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() =>
                document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              }
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="tip-card">
          <span className="eyebrow">GETTING STARTED</span>
          <h3>只需三个必填变量</h3>
          <ol>
            <li>
              <strong>ADMIN_PASSWORD</strong>
              <p>控制台登录密码，至少 8 个字符。</p>
            </li>
            <li>
              <strong>BOT_TOKEN</strong>
              <p>从 @BotFather 获取的机器人 Token。</p>
            </li>
            <li>
              <strong>OWNER_ID</strong>
              <p>接收留言的个人数字用户 ID。</p>
            </li>
          </ol>
          <p className="field-hint">
            D1 默认按名称 telegramdoor 绑定，无需填写数据库 ID。Turnstile 密钥在本页配置。
          </p>
        </div>
        <div className="tip-card">
          <Heart size={21} className="purple-text" />
          <h3>别忘了给个回应</h3>
          <p>
            双方都可引用消息发送 <code>/react 👍</code>，或用 <code>/react clear</code> 撤销。
          </p>
          <p>
            支持的普通表情会显示在对方消息上；不支持时只提示操作者。私聊长按点赞无法自动同步，付费回应和自定义表情不受支持。
          </p>
        </div>
        <div className="tip-card command-card">
          <h3>常用管理命令</h3>
          <p>回复目标消息即可操作。</p>
          <dl>
            <div>
              <code>/ban</code>
              <span>永久封禁</span>
            </div>
            <div>
              <code>/ban 1d</code>
              <span>封禁一天</span>
            </div>
            <div>
              <code>/unban</code>
              <span>解除封禁</span>
            </div>
            <div>
              <code>/trust</code>
              <span>加入白名单</span>
            </div>
            <div>
              <code>/who</code>
              <span>查看用户</span>
            </div>
            <div>
              <code>/help</code>
              <span>全部命令</span>
            </div>
          </dl>
        </div>
      </aside>
    </div>
  );
}

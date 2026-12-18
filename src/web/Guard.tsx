import { useState } from 'react';
import { api, formatTime } from './api';
import { Empty, ErrorBox, Spinner } from './components';
import { useResource } from './hooks';
import type { Settings } from '../shared/types';

interface Overview {
  features: number; candidates: number; tags: number; held: number;
  reviews24h: number; avgLatencyMs: number; neurons24h: number;
  bans24h: number; unavailable24h: number; unbans24h: number;
}
interface FeatureRow {
  id: string; type: string; value: string; weight: number; hits: number;
  false_hits: number; sources: number; enabled: number;
}
interface CandidateRow {
  id: string; type: string; value: string; weight: number; hits: number; sources: number;
}
interface TagRow {
  user_id: string; tag: string; score: number; reason: string;
  expires_at: number; name: string | null;
}
interface HeldRow {
  id: string; user_id: string; message_id: number; kind: string;
  expires_at: number; created_at: number; name: string | null;
}
interface ReviewRow {
  id: string; created_at: number; user_id: string; verdict: string;
  confidence: number; reason: string; feature_score: number;
  feature_hits: string; model: string; latency_ms: number;
  neurons_est: number; action: string;
}
type SettingsResp = Settings & { revision: number };

const typeLabels: Record<string, string> = {
  phrase: '话术词条', account: '推广账号', domain: '域名', code: '短码指纹',
  image_desc: '图片描述', image_fp: '图片指纹', text_hash: '文本指纹', behavior: '行为',
};

export default function GuardPage({ notify }: { notify: (m: string) => void }) {
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const overview = useResource<Overview>('/admin/guard/overview', revision);
  const features = useResource<{ items: FeatureRow[] }>(
    `/admin/guard/features?search=${encodeURIComponent(search)}`, revision);
  const candidates = useResource<{ items: CandidateRow[] }>('/admin/guard/candidates', revision);
  const tags = useResource<{ items: TagRow[] }>('/admin/guard/tags', revision);
  const held = useResource<{ items: HeldRow[] }>('/admin/guard/held', revision);
  const reviews = useResource<{ items: ReviewRow[] }>('/admin/guard/reviews', revision);
  const settingsRes = useResource<SettingsResp>('/admin/settings', revision);
  const [newType, setNewType] = useState('phrase');
  const [newValue, setNewValue] = useState('');
  const [newWeight, setNewWeight] = useState(30);

  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setError('');
    try {
      await fn();
      notify(ok);
      setRevision((r) => r + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
    }
  };
  const saveSettings = (patch: Partial<Settings>) => {
    const s = settingsRes.data;
    if (!s) return;
    const { revision: rev, ...rest } = s as SettingsResp & Record<string, unknown>;
    const body: Record<string, unknown> = { ...rest, ...patch, revision: rev };
    delete body.configIssues;
    delete body.turnstileConfigured;
    delete body.aiConfigured;
    delete body.pool;
    return act(() => api('/admin/settings', { method: 'PUT', body }), '设置已保存');
  };
  const s = settingsRes.data;
  const o = overview.data;

  return (
    <div className="guard-page">
      {error && <ErrorBox error={error} />}
      <section className="card">
        <h3>审查概览（最近 24 小时）</h3>
        {overview.loading ? <Spinner /> : o ? (
          <div className="stat-grid">
            <div><strong>{o.reviews24h}</strong><span>审查次数</span></div>
            <div><strong>{o.avgLatencyMs} ms</strong><span>平均延迟</span></div>
            <div><strong>{o.neurons24h}</strong><span>Neurons 估算</span></div>
            <div><strong>{o.bans24h}</strong><span>拉黑</span></div>
            <div><strong>{o.unbans24h}</strong><span>解封</span></div>
            <div><strong>{o.unavailable24h}</strong><span>AI 不可用扣留</span></div>
            <div><strong>{o.features}</strong><span>特征词条</span></div>
            <div><strong>{o.candidates}</strong><span>候选特征</span></div>
            <div><strong>{o.tags}</strong><span>观察标签</span></div>
            <div><strong>{o.held}</strong><span>扣留中</span></div>
          </div>
        ) : <Empty title="暂无数据" />}
      </section>

      <section className="card">
        <h3>拼包审查设置</h3>
        {settingsRes.loading || !s ? <Spinner /> : (
          <div className="form-grid">
            <label className="check">
              <input type="checkbox" checked={s.guardV2}
                onChange={(e) => saveSettings({ guardV2: e.target.checked })} />
              启用拼包审查（关闭则回退旧判定）
            </label>
            <label className="check">
              <input type="checkbox" checked={s.shadowMode}
                onChange={(e) => saveSettings({ shadowMode: e.target.checked })} />
              影子模式（只记录特征分，不因特征拉黑）
            </label>
            <label className="field">链接/群组检验秒数
              <input type="number" min={5} max={300} defaultValue={s.linkHoldSeconds}
                onBlur={(e) => saveSettings({ linkHoldSeconds: Number(e.target.value) })} />
            </label>
            <label className="field">短码拼包秒数
              <input type="number" min={10} max={600} defaultValue={s.codeHoldSeconds}
                onBlur={(e) => saveSettings({ codeHoldSeconds: Number(e.target.value) })} />
            </label>
            <label className="field">特征高分阈值
              <input type="number" min={10} max={500} defaultValue={s.featureHighScore}
                onBlur={(e) => saveSettings({ featureHighScore: Number(e.target.value) })} />
            </label>
            <label className="field">特征拉黑阈值
              <input type="number" min={20} max={1000} defaultValue={s.featureBanScore}
                onBlur={(e) => saveSettings({ featureBanScore: Number(e.target.value) })} />
            </label>
            <label className="field">自家安全域名（逗号分隔）
              <input type="text" defaultValue={(s.safeDomains || []).join(',')}
                onBlur={(e) => saveSettings({
                  safeDomains: e.target.value.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean),
                })} />
            </label>
          </div>
        )}
      </section>

      <section className="card">
        <h3>特征库</h3>
        <div className="toolbar">
          <input placeholder="搜索词条" value={search}
            onChange={(e) => setSearch(e.target.value)} />
          <select value={newType} onChange={(e) => setNewType(e.target.value)}>
            <option value="phrase">话术词条</option>
            <option value="account">推广账号</option>
            <option value="domain">域名</option>
            <option value="image_desc">图片描述</option>
          </select>
          <input placeholder="新词条" value={newValue}
            onChange={(e) => setNewValue(e.target.value)} />
          <input type="number" min={1} max={200} value={newWeight}
            onChange={(e) => setNewWeight(Number(e.target.value))} />
          <button className="button primary" disabled={!newValue.trim()}
            onClick={() => act(async () => {
              await api('/admin/guard/features', {
                method: 'POST',
                body: { type: newType, value: newValue, weight: newWeight },
              });
              setNewValue('');
            }, '词条已添加')}>
            添加词条
          </button>
        </div>
        {features.loading ? <Spinner /> : !features.data?.items.length
          ? <Empty title="暂无词条" />
          : (
            <table className="table">
              <thead><tr><th>类型</th><th>词条</th><th>权重</th><th>命中</th><th>误判</th><th>来源</th><th>操作</th></tr></thead>
              <tbody>
                {features.data.items.map((f) => (
                  <tr key={f.id}>
                    <td>{typeLabels[f.type] || f.type}</td>
                    <td>{f.value || '（指纹）'}</td>
                    <td>
                      <input type="number" min={1} max={200} defaultValue={f.weight}
                        onBlur={(e) => act(() => api(
                          `/admin/guard/features/${encodeURIComponent(f.id)}`,
                          { method: 'PUT', body: { weight: Number(e.target.value) } },
                        ), '权重已更新')} />
                    </td>
                    <td>{f.hits}</td><td>{f.false_hits}</td><td>{f.sources}</td>
                    <td>
                      <button className="button small" onClick={() => act(() => api(
                        `/admin/guard/features/${encodeURIComponent(f.id)}`,
                        { method: 'PUT', body: { enabled: !f.enabled } },
                      ), f.enabled ? '已禁用' : '已启用')}>
                        {f.enabled ? '禁用' : '启用'}
                      </button>
                      <button className="button small danger" onClick={() => act(() => api(
                        `/admin/guard/features/${encodeURIComponent(f.id)}`,
                        { method: 'DELETE' },
                      ), '已删除')}>
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </section>

      <section className="card">
        <h3>候选特征（未验证群发提取，确认后晋升）</h3>
        {candidates.loading ? <Spinner /> : !candidates.data?.items.length
          ? <Empty title="暂无候选" />
          : (
            <table className="table">
              <thead><tr><th>类型</th><th>词条</th><th>权重</th><th>命中</th><th>来源账号</th><th>操作</th></tr></thead>
              <tbody>
                {candidates.data.items.map((c) => (
                  <tr key={c.id}>
                    <td>{typeLabels[c.type] || c.type}</td>
                    <td>{c.value || '（指纹）'}</td>
                    <td>{c.weight}</td><td>{c.hits}</td><td>{c.sources}</td>
                    <td>
                      <button className="button small" onClick={() => act(() => api(
                        `/admin/guard/candidates/${encodeURIComponent(c.id)}/promote`,
                        { method: 'POST', body: {} },
                      ), '已晋升为正式词条')}>晋升</button>
                      <button className="button small danger" onClick={() => act(() => api(
                        `/admin/guard/candidates/${encodeURIComponent(c.id)}/reject`,
                        { method: 'POST', body: {} },
                      ), '已驳回')}>驳回</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </section>

      <section className="card">
        <h3>观察标签</h3>
        {tags.loading ? <Spinner /> : !tags.data?.items.length
          ? <Empty title="暂无标签" />
          : (
            <table className="table">
              <thead><tr><th>访客</th><th>标签</th><th>分数</th><th>原因</th><th>过期</th><th>操作</th></tr></thead>
              <tbody>
                {tags.data.items.map((t) => (
                  <tr key={`${t.user_id}-${t.tag}`}>
                    <td>{t.name || t.user_id}</td><td>{t.tag}</td><td>{t.score}</td>
                    <td>{t.reason}</td><td>{formatTime(t.expires_at, true)}</td>
                    <td>
                      <button className="button small" onClick={() => act(() => api(
                        `/admin/guard/tags/${t.user_id}`, { method: 'DELETE' },
                      ), '标签已清除')}>清除</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </section>

      <section className="card">
        <h3>扣留包</h3>
        {held.loading ? <Spinner /> : !held.data?.items.length
          ? <Empty title="暂无扣留" />
          : (
            <table className="table">
              <thead><tr><th>访客</th><th>类型</th><th>扣留于</th><th>到期</th><th>操作</th></tr></thead>
              <tbody>
                {held.data.items.map((h) => (
                  <tr key={h.id}>
                    <td>{h.name || h.user_id}</td><td>{h.kind}</td>
                    <td>{formatTime(h.created_at, true)}</td>
                    <td>{formatTime(h.expires_at, true)}</td>
                    <td>
                      <button className="button small" onClick={() => act(() => api(
                        `/admin/guard/held/${h.id}/release`, { method: 'POST', body: {} },
                      ), '已放行转发')}>放行</button>
                      <button className="button small danger" onClick={() => act(() => api(
                        `/admin/guard/held/${h.id}/discard`, { method: 'POST', body: {} },
                      ), '已丢弃')}>丢弃</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </section>

      <section className="card">
        <h3>审查记录</h3>
        {reviews.loading ? <Spinner /> : !reviews.data?.items.length
          ? <Empty title="暂无审查记录" />
          : (
            <table className="table">
              <thead><tr><th>时间</th><th>判定</th><th>置信</th><th>特征分</th><th>动作</th><th>延迟</th><th>理由</th></tr></thead>
              <tbody>
                {reviews.data.items.map((r) => (
                  <tr key={r.id}>
                    <td>{formatTime(r.created_at, true)}</td>
                    <td>{r.verdict}</td>
                    <td>{r.confidence.toFixed(2)}</td>
                    <td>{r.feature_score}</td>
                    <td>{r.action}</td>
                    <td>{r.latency_ms} ms</td>
                    <td>{r.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </section>
    </div>
  );
}

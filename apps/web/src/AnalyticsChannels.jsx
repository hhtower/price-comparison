import React, { useState } from 'react';
import { requestJson } from './api.js';

export default function AnalyticsChannels({ resource, onChange }) {
  const [name, setName] = useState('');
  const [editing, setEditing] = useState(null);
  const [draftName, setDraftName] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const { data, loading } = resource;
  const busy = pending || loading || !data || Boolean(resource.error);
  async function save(channel, nextName, enabled = true) {
    if (busy) return;
    const trimmed = nextName.trim();
    setError(''); setMessage('');
    if (!trimmed || trimmed.length > 60 || /[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) {
      setError('渠道名称须为 1–60 个字符，不能包含控制字符。');
      return;
    }
    setPending(true);
    try {
      await requestJson('/api/admin/analytics/channels' + (channel ? '/' + encodeURIComponent(channel.code) : ''), {
        method: channel ? 'PATCH' : 'POST',
        body: JSON.stringify(channel ? { name: trimmed, enabled } : { name: trimmed }),
      });
      if (channel) setEditing(null);
      else setName('');
      setMessage('渠道已保存');
      onChange();
    } catch (failure) { setError(failure.message); }
    finally { setPending(false); }
  }
  async function copy(link) {
    try {
      await navigator.clipboard.writeText(link);
      setMessage('链接已复制');
    } catch { setMessage('复制失败，请手动复制下方链接。'); }
  }
  return <section className="analytics-panel analytics-channels" aria-label="渠道管理" aria-busy={pending || loading}>
    <h2>渠道管理</h2>
    <p className="analytics-footnote">填写名称即可创建渠道，系统自动生成代码和推广链接。代码创建后保持不变；停用仅影响新访问，历史统计保留。</p>
    <form className="analytics-channel-form" onSubmit={event => { event.preventDefault(); void save(null, name); }}>
      <label>渠道名称<input value={name} onChange={event => setName(event.target.value)} maxLength={60} required disabled={busy} /></label>
      <button type="submit" className="outline-button" disabled={busy || !name.trim()}>创建渠道</button>
    </form>
    {resource.error && <p className="analytics-error" role="alert">{resource.error}<button type="button" onClick={onChange}>重试渠道列表</button></p>}
    {error && <p className="analytics-error" role="alert">{error}</p>}
    {message && <p className="analytics-exclusion-status" role="status">{message}</p>}
    {loading ? <p className="analytics-muted" role="status">正在加载渠道…</p> : data?.items?.length ? <div className="analytics-table-scroll"><table>
      <thead><tr><th>名称</th><th>代码</th><th>状态</th><th>首页链接</th><th>操作</th></tr></thead>
      <tbody>{data.items.map(channel => {
        const link = window.location.origin + '/?c=' + channel.code;
        return <tr key={channel.code}>
          <td>{editing === channel.code ? <form className="analytics-channel-form" onSubmit={event => { event.preventDefault(); void save(channel, draftName, channel.enabled); }}>
            <label>{channel.code} 新名称<input value={draftName} onChange={event => setDraftName(event.target.value)} maxLength={60} required disabled={busy} autoFocus /></label>
            <button type="submit" className="outline-button" aria-label={'保存 ' + channel.code + ' 名称'} disabled={busy || !draftName.trim()}>保存</button>
            <button type="button" className="outline-button" onClick={() => setEditing(null)} disabled={busy}>取消</button>
          </form> : channel.name}</td>
          <td><code>{channel.code}</code></td><td>{channel.enabled ? '已启用' : '已停用'}</td>
          <td>{channel.enabled ? <div className="analytics-channel-link"><input aria-label={channel.code + ' 渠道链接'} value={link} readOnly onFocus={event => event.target.select()} /><button type="button" className="outline-button" aria-label={'复制 ' + channel.code + ' 链接'} onClick={() => void copy(link)} disabled={busy}>复制链接</button></div> : <span className="analytics-muted">已停用，不再归因新访问</span>}</td>
          <td><div className="analytics-channel-actions"><button type="button" className="outline-button" aria-label={'改名 ' + channel.code} disabled={busy || editing !== null} onClick={() => { setEditing(channel.code); setDraftName(channel.name); setError(''); }}>改名</button><button type="button" className="outline-button" aria-label={(channel.enabled ? '停用 ' : '启用 ') + channel.code} disabled={busy || editing !== null} onClick={() => void save(channel, channel.name, !channel.enabled)}>{channel.enabled ? '停用' : '启用'}</button></div></td>
        </tr>;
      })}</tbody>
    </table></div> : !resource.error && <p className="analytics-muted">暂无渠道，请先创建渠道。</p>}
  </section>;
}

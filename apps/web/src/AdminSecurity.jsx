import React, { useState } from 'react';
import { requestJson } from './api.js';

export function AdminCredentials({ disabled }) {
  return <>
    <label>管理员密码<input name="password" type="password" autoComplete="current-password" maxLength={200} required disabled={disabled} /></label>
    <label>动态验证码或恢复码<input name="otp" type="password" autoComplete="one-time-code" required disabled={disabled}
      placeholder="6 位动态码或 32 位恢复码" pattern="[0-9]{6}|[0-9a-fA-F]{32}" maxLength={32} /></label>
  </>;
}

export function authError(error) {
  if (error.status === 429) return '尝试次数过多，请 5 分钟后重试。';
  if (error.status === 401) return '请检查密码并使用新的动态码或未使用的恢复码。';
  return '暂时无法完成验证，请稍后重试。';
}

export default function AdminSecurity({ onSignedOut }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(action, body) {
    setBusy(true);
    setError('');
    try {
      await requestJson(`/api/auth/${action}`, { method: 'POST', body: JSON.stringify(body) });
      onSignedOut();
    } catch (failure) {
      setError(authError(failure));
    } finally { setBusy(false); }
  }
  function change(event) {
    event.preventDefault();
    const { password, otp, newPassword, confirm } = Object.fromEntries(new FormData(event.currentTarget));
    if (newPassword !== confirm) return setError('两次输入的新密码不一致。');
    if (!newPassword.trim() || newPassword === password) return setError('请输入不同于当前密码的新密码。');
    void submit('password', { password, otp, newPassword });
  }
  return <section className="admin-scroll-area">
    <div className="login-card">
      <h1>账号安全</h1>
      <p>修改密码后所有设备都会退出。请使用新的验证码，刚登录时用过的动态码不能重复使用。</p>
      <form onSubmit={change}>
        <AdminCredentials disabled={busy} />
        <label>新密码<input name="newPassword" type="password" autoComplete="new-password" placeholder="至少 14 个字符" minLength={14} maxLength={200} required /></label>
        <label>确认新密码<input name="confirm" type="password" autoComplete="new-password" minLength={14} maxLength={200} required /></label>
        <button disabled={busy}>修改密码并退出</button>
      </form>
      {error && <p role="alert">{error}</p>}
      <button type="button" disabled={busy} onClick={() => {
        if (window.confirm('所有设备（包括本机）将立即退出，确定继续？')) void submit('logout-all', {});
      }}>退出所有设备</button>
    </div>
  </section>;
}

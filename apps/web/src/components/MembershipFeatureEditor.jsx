import React, { useEffect, useRef, useState } from 'react';
import { isGoogleMailKind, membershipKindLabel } from '@price-comparison/catalog/membership-policy';
import { requestJson } from '../api.js';
import ModalDialog from './ModalDialog.jsx';
import './membership-feature-editor.css';

const sourceLabel = (path, index) => path === 'name' ? '商品标题' : path === 'spec' ? '商品规格' : `商品原文第 ${index + 1} 段`;

export default function MembershipFeatureEditor({ productId, onClose, onSaved }) {
  const [context, setContext] = useState(null);
  const [kind, setKind] = useState('');
  const [source, setSource] = useState('0');
  const [quote, setQuote] = useState('');
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [conflict, setConflict] = useState('');
  const [confirmConflict, setConfirmConflict] = useState(false);
  const request = useRef(null);
  const mounted = useRef(true);
  const confirmButton = useRef(null);
  useEffect(() => { if (preview && !busy) confirmButton.current?.focus(); }, [preview, busy]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; request.current?.abort(); };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setContext(null); setPreview(null); setError(''); setStale(false); setConflict(''); setConfirmConflict(false);
    requestJson(`/api/admin/products/${productId}/membership-features`, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setContext(data); setKind(data.allowedKinds.includes(data.membershipKind) ? data.membershipKind : ''); setSource('0');
        setQuote(data.evidence[0]?.text.length <= 1000 ? data.evidence[0].text : '');
      })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [productId, reload]);
  const evidence = context?.evidence[Number(source)];
  const edit = action => { setPreview(null); action(); };
  const close = () => { if (!request.current) onClose(); };
  async function submit(event) {
    event.preventDefault();
    if (request.current || !context || stale) return;
    if (!context.allowedKinds.includes(kind) || !reason.trim()) return;
    if (!quote.trim() || !evidence?.text.includes(quote.trim())) {
      setError('引用内容必须来自所选原文'); return;
    }
    const correction = {
      mode: preview ? 'apply' : 'preview', reason: reason.trim(), membershipKind: kind,
      membershipEvidence: [{ path: evidence.path, quote: quote.trim() }],
      ...(preview ? { fingerprint: preview.fingerprint } : {}),
    };
    const controller = new AbortController();
    request.current = controller; setBusy(true); setError('');
    try {
      const result = await requestJson(`/api/admin/products/${productId}/standard-product`, {
        method: 'PUT', signal: controller.signal,
        body: JSON.stringify({ standardProductId: context.standardProduct.id,
          ...(confirmConflict ? { confirmEvidenceConflict: true } : {}), correction }),
      });
      if (!mounted.current) return;
      if (preview) {
        if (result?.mode !== 'apply') throw new Error('未收到保存确认，请重新读取当前分类');
        onSaved();
      } else {
        const before = result?.before?.product;
        if (result?.mode !== 'preview' || !/^[a-f0-9]{64}$/.test(result.fingerprint ?? '')
          || !/^[a-f0-9]{64}$/.test(context.contextFingerprint ?? '') || result.contextFingerprint !== context.contextFingerprint
          || String(result.before?.member?.standard_product_id) !== context.standardProduct.id
          || String(before?.content_version) !== context.version.contentVersion
          || before?.content_fingerprint !== context.version.fingerprint
          || String(before?.standardization_revision) !== context.version.revision) {
          setStale(true);
          throw new Error('商品资料或标准归属已变化，请重新读取后核对');
        }
        setPreview(result);
      }
    } catch (e) {
      if (mounted.current) {
        setError(e.message); setPreview(null);
        if (correction.mode === 'preview' && ['CATALOG_PUBLICATION_BLOCKED', 'STANDARD_PRODUCT_EVIDENCE_CONFLICT'].includes(e.data?.error?.code)) {
          setConflict(e.message); setConfirmConflict(false);
        } else if (e.status === 409 || correction.mode === 'apply') setStale(true);
      }
    } finally {
      request.current = null;
      if (mounted.current) setBusy(false);
    }
  }
  return <ModalDialog open onClose={close} className="management-dialog membership-feature-dialog" aria-labelledby="membership-editor-title">
    <form className="dialog-body" onSubmit={submit}>
      <div className="dialog-header">
        <h2 id="membership-editor-title">编辑特性</h2>
        <button type="button" aria-label="关闭特性编辑" disabled={busy} onClick={close}>×</button>
      </div>
      {error ? <p role="alert" className="admin-message">{error}</p> : null}
      {!context && !error ? <p role="status">正在读取商品资料…</p> : null}
      {context ? <>
        <p className="membership-editor-product">{context.name}</p>
        <p>标准商品：{context.standardProduct.name} · 当前特性：{membershipKindLabel(context.membershipKind ?? 'unclassified')}</p>
        <fieldset disabled={busy || stale}>
          <label>{isGoogleMailKind(context.membershipKind) ? '邮箱特性' : '会员特性'}<select value={kind} required onChange={e => edit(() => setKind(e.target.value))}>
            <option value="" disabled>请选择</option>
            {context.allowedKinds.map(value => <option key={value} value={value}>{membershipKindLabel(value)}</option>)}
          </select></label>
          <label>依据来源<select value={source} onChange={e => edit(() => {
            setSource(e.target.value);
            const text = context.evidence[Number(e.target.value)].text;
            setQuote(text.length <= 1000 ? text : '');
          })}>
            {context.evidence.map((item, index) => <option key={index} value={String(index)}>{sourceLabel(item.path, index)}</option>)}
          </select></label>
          <pre className="membership-editor-source">{evidence?.text}</pre>
          <label>引用内容<textarea required maxLength={1000} rows={3} value={quote}
            placeholder="从上方原文中摘录支持此次修改的内容" onChange={e => edit(() => setQuote(e.target.value))} /></label>
          <label>修改理由<textarea required maxLength={2000} rows={2} value={reason}
            onChange={e => edit(() => setReason(e.target.value))} /></label>
          {conflict ? <div className="membership-editor-conflict">
            <p>{conflict}</p>
            <label><input type="checkbox" checked={confirmConflict}
              onChange={e => edit(() => setConfirmConflict(e.target.checked))} />
              已核对原文冲突，确认保留当前标准并修改特性</label>
          </div> : null}
        </fieldset>
        {preview ? <p role="status" className="membership-editor-preview">
          {membershipKindLabel(context.membershipKind ?? 'unclassified')} → {membershipKindLabel(kind)}。标准商品与历史报价保持不变。
        </p> : null}
      </> : null}
      <div className="dialog-actions">
        <button type="button" className="reject" disabled={busy} onClick={close}>取消</button>
        {stale || (!context && error) ? <button type="button" disabled={busy} onClick={() => setReload(n => n + 1)}>重新读取</button>
          : <button ref={confirmButton} className="dialog-submit" disabled={busy || !context || !kind || kind === context.membershipKind || Boolean(conflict && !confirmConflict)}>
            {busy ? '处理中…' : preview ? '确认保存' : '预览修改'}
          </button>}
      </div>
    </form>
  </ModalDialog>;
}

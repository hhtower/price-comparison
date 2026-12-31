import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import ModalDialog from './components/ModalDialog.jsx';
import { trackUsage } from './analytics.js';
import { recordBehavior } from './behavior.js';

export function CommunityLinks({ communityOpen, onCommunityOpen }) {
  return <>
    <a className="community-trigger" href="https://github.com/hhtower/price-comparison" target="_blank" rel="noopener noreferrer" aria-label="GitHub 开源仓库">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
        <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
      </svg>
    </a>
    <button type="button" className="community-trigger" aria-label="QQ 交流群" aria-haspopup="dialog" aria-expanded={communityOpen} aria-controls="community-dialog" onClick={onCommunityOpen}>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
        <path d="M21.395 15.035a40 40 0 0 0-.803-2.264l-1.079-2.695c.001-.032.014-.562.014-.836C19.526 4.632 17.351 0 12 0S4.474 4.632 4.474 9.241c0 .274.013.804.014.836l-1.08 2.695a39 39 0 0 0-.802 2.264c-1.021 3.283-.69 4.643-.438 4.673.54.065 2.103-2.472 2.103-2.472 0 1.469.756 3.387 2.394 4.771-.612.188-1.363.479-1.845.835-.434.32-.379.646-.301.778.343.578 5.883.369 7.482.189 1.6.18 7.14.389 7.483-.189.078-.132.132-.458-.301-.778-.483-.356-1.233-.646-1.846-.836 1.637-1.384 2.393-3.302 2.393-4.771 0 0 1.563 2.537 2.103 2.472.251-.03.581-1.39-.438-4.673" />
      </svg>
    </button>
  </>;
}

export function DisclaimerDialog({ onClose }) {
  return createPortal(<ModalDialog open id="catalog-disclaimer-dialog" className="catalog-disclaimer-dialog" aria-labelledby="catalog-disclaimer-title" onClose={onClose}>
    <header className="dialog-header"><h2 id="catalog-disclaimer-title">免责声明</h2><button type="button" aria-label="关闭免责声明" onClick={onClose}>×</button></header>
    <p>本站汇总、整理和展示公开渠道及商家主动提交的商品、商家与报价信息，仅供用户查询和价格比较参考。本站不销售商品，不参与交易，不代收货款，也不提供交易担保或商品售后服务。</p>
    <p>信息可能存在更新延迟、缺失或偏差，商家提交的内容亦不代表已获本站认可或担保。商品价格、库存、规格、优惠条件及售后政策，请以商家最新说明及实际确认为准。信息的收录、展示或排序，不构成购买建议，也不代表本站对商家资质、商品质量或履约能力作出保证。</p>
    <p>如需购买，请自行核实商品信息、商家资质及交易条件。下单、付款、交付、退款及售后等事项，由您与商家直接沟通处理。</p>
    <p>如发现信息错误、链接失效、疑似违规内容或涉及您的合法权益，请通过对应报价的举报入口反馈，我们将核实处理。</p>
  </ModalDialog>, document.body);
}

async function readApiError(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function ShopSubmissionDialog({ onClose, onSuccess }) {
  return <ModalDialog className="shop-dialog" open onClose={onClose} aria-labelledby="shop-submit-title">
    <ShopSubmissionForm onSuccess={onSuccess}>
      <div className="dialog-header"><h2 id="shop-submit-title">提交商铺</h2><button type="button" aria-label="关闭" onClick={onClose}>×</button></div>
    </ShopSubmissionForm>
  </ModalDialog>;
}

export function ShopSubmissionForm({ children, url, onSuccess, onSubmittingChange }) {
  const [standardShop, setStandardShop] = useState(false);
  const [submittingShop, setSubmittingShop] = useState(false);
  const [error, setError] = useState('');
  const submitShop = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = Object.fromEntries(new FormData(form));
    delete formData.shopConnection;
    if (!standardShop || !formData.crawlKey) delete formData.crawlKey;
    setError('');
    setSubmittingShop(true);
    onSubmittingChange?.(true);
    try {
      const response = await fetch('/api/shop-submissions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(formData) });
      if (!response.ok) {
        const payload = await readApiError(response);
        const fallback = response.status === 409 ? '这个商铺已经提交过了，无需重复提交' : response.status === 400 ? '商铺信息格式不正确，请检查后重试' : '提交失败，请稍后重试';
        const message = payload?.error?.code === 'SHOP_SUBMISSION_EXISTS' ? '这个商铺已经提交过了，无需重复提交' : payload?.error?.message || fallback;
        throw new Error(message);
      }
      form.reset(); onSuccess();
      trackUsage('shop_submit', undefined, { control:'shop' });
    } catch (cause) {
      recordBehavior('failure', { control:'shop' });
      setError(cause instanceof Error ? cause.message : '提交失败，请稍后重试');
    } finally {
      setSubmittingShop(false);
      onSubmittingChange?.(false);
    }
  };

  return (
    <form onSubmit={submitShop}>
      {children}
      <div className="shop-connection">
        <fieldset className="shop-connection-mode" aria-label="接入方式" disabled={submittingShop}>
          <label><input type="radio" name="shopConnection" value="ordinary" checked={!standardShop} onChange={() => setStandardShop(false)} /><span>普通商铺</span></label>
          <label><input type="radio" name="shopConnection" value="standard" checked={standardShop} onChange={() => setStandardShop(true)} /><span>标准协议</span></label>
        </fieldset>
        {standardShop && <a className="shop-protocol-link" href="/assets/access/catalog-feed.html" target="_blank" rel="noopener noreferrer">查看接入协议 <span aria-hidden="true">↗</span></a>}
      </div>
      <label>商铺名称<input name="name" required /></label>
      {url ? <input name="url" type="hidden" value={url} /> : <label>商铺地址<input name="url" type="url" placeholder="https://" required /></label>}
      {standardShop && <label>采集密钥（选填）<input name="crawlKey" type="password" autoComplete="off" maxLength={514} placeholder="填写商家提供的密钥" /></label>}
      {error && <p role="alert">{error}</p>}
      <button className="dialog-submit" disabled={submittingShop}>{submittingShop ? '提交中…' : '提交审核'}</button>
    </form>
  );
}

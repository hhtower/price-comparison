import React, { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { requestJson } from './api.js';
import { formatMoney } from './money.js';

function sameConditions(a, b) {
  return a.productId === b.productId && a.contentVersion === b.contentVersion
    && a.quantity === b.quantity && a.paymentMethod === b.paymentMethod;
}

function HistoryPreview({ points, currency, startDate }) {
  const [hovered, setHovered] = useState(null);
  const prices = points.map(point => Number(point.price));
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const start = Date.parse(startDate);
  if (!Number.isFinite(start)) return null;
  const positions = points.map((point, index) => ({
    day: (Date.parse(point.date) - start) / 86400000,
    height: high === low ? 16 : 5 + 22 * (high - prices[index]) / (high - low),
  }));
  const offset = day => `${(day + 0.5) / 30 * 100}%`;
  return <span className="history-spark" aria-hidden="true" onPointerLeave={() => setHovered(null)}>
    <svg width="100%" height="32" fill="none">
      <line x2="100%" y1="30" y2="30" stroke="var(--catalog-line)" />
      {Array.from({ length: 30 }, (_, day) => <line key={day} x1={offset(day)} x2={offset(day)} y1="27" y2="30" stroke="var(--catalog-line)" />)}
      {positions.map(({ day, height }, index) => {
        const previous = positions[index - 1];
        const position = offset(day);
        return <g key={points[index].date} onPointerEnter={() => setHovered(index)} onPointerLeave={() => setHovered(null)}>
          {previous?.day === day - 1 && <line x1={offset(previous.day)} y1={previous.height} x2={position} y2={height} stroke="currentColor" strokeWidth="2" />}
          <line x1={position} y1={height} x2={position} y2="30" stroke="currentColor" strokeOpacity=".2" strokeWidth="3" />
          <circle cx={position} cy={height} r={index === hovered ? 4 : 2.5} fill="currentColor" />
          <rect x={`${day / 30 * 100}%`} width="3.333%" height="32" fill="transparent" />
        </g>;
      })}
    </svg>
    {points[hovered] && <span style={{ left: `clamp(60px, ${offset(positions[hovered].day)}, 100% - 60px)` }}>{points[hovered].date.slice(5)} · {formatMoney(points[hovered].price, currency)}</span>}
  </span>;
}

function HistoryChart({ points, currency, individual, startDate, endDate, wide }) {
  const start = Date.parse(startDate);
  const end = Date.parse(endDate);
  const prices = points.map(point => Number(point.price));
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const rawStep = Math.max((high - low || Math.max(high * 0.1, 0.02)) / 4, 0.01);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const step = [1, 2, 5, 10].find(value => value * magnitude >= rawStep) * magnitude;
  const bottom = Math.floor(low / step) * step;
  const top = Math.max(bottom + step, Math.ceil(high / step) * step);
  const priceTicks = Array.from({ length: Math.round((top - bottom) / step) + 1 }, (_, index) => bottom + index * step);
  const width = wide ? 1000 : 540;
  const x = date => 66 + (Date.parse(date) - start) / (end - start) * (width - 88);
  const y = price => 24 + (top - Number(price)) / (top - bottom) * 128;
  const label = individual ? '该报价每日最低结算单价走势' : '商品每日最低结算单价走势';
  return <svg className="price-history-chart" viewBox={`0 0 ${width} 190`} role="img" aria-label={label}>
    <title>{label}，最低 {formatMoney(low, currency)}，最高 {formatMoney(high, currency)}</title>
    {priceTicks.map(price => <g key={price}>
      <line x1="66" y1={y(price)} x2={width - 22} y2={y(price)} className="price-history-grid" />
      <text x="4" y={y(price) + 4}>{formatMoney(price, currency)}</text>
    </g>)}
    {[0, 7, 14, 21, 29].map((day, index) => {
      const date = new Date(start + day * 86400000).toISOString().slice(0, 10);
      return <g key={date}>
        <line x1={x(date)} y1="24" x2={x(date)} y2="157" className="price-history-grid" />
        <text x={x(date)} y="181" textAnchor={index === 0 ? 'start' : index === 4 ? 'end' : 'middle'}>{date.slice(5)}</text>
      </g>;
    })}
    {points.map((point, index) => {
      const previous = points[index - 1];
      const adjacent = previous && Date.parse(point.date) - Date.parse(previous.date) === 86400000;
      return <g key={point.date}>
        {adjacent && (!individual || sameConditions(previous, point)) ? <line className="price-history-segment" x1={x(previous.date)} y1={y(previous.price)} x2={x(point.date)} y2={y(point.price)} /> : null}
        <circle cx={x(point.date)} cy={y(point.price)} r="4"><title>{point.date} · {formatMoney(point.price, currency)} · {point.shop} · {point.name} · 按{point.quantity}件实测</title></circle>
      </g>;
    })}
  </svg>;
}

export default function PriceHistory({ standardProductId, productId, currency = 'CNY', quantity, checkoutKey, shopId, keyword, priceMin, priceMax, tags = [], membershipKinds = [], newcomer = false, compact = false, wide = false }) {
  const [open, setOpen] = useState(!productId && !compact);
  const id = useId();
  const params = new URLSearchParams({ currency, ...(productId ? { productId } : {}) });
  if (quantity) params.set('quantity', String(quantity));
  if (checkoutKey) params.set('checkoutKey', checkoutKey);
  if (shopId) params.set('shopId', shopId);
  if (keyword) params.set('q', keyword);
  if (priceMin) params.set('priceMin', priceMin);
  if (priceMax) params.set('priceMax', priceMax);
  for (const tag of tags) params.append('tag', tag);
  for (const kind of membershipKinds) params.append('membershipKind', kind);
  params.set('newcomer', String(newcomer && !membershipKinds.length));
  const url = `/api/catalog/products/${encodeURIComponent(standardProductId)}/price-history?${params}`;
  const query = useQuery({ queryKey: ['price-history', url], enabled: compact || open,
    queryFn: ({ signal }) => requestJson(url, { signal }), placeholderData: undefined, staleTime: 60000, retry: false });
  const points = query.data?.points || [];
  if (compact && query.isSuccess && !points.length) return null;
  const minimum = points.length ? formatMoney(Math.min(...points.map(point => Number(point.price))), currency) : null;
  const recordsOnly = (compact || productId) && points.length > 0 && points.length <= 2;
  const Records = recordsOnly ? 'div' : 'details';
  const individual = Boolean(productId);
  return <section className={`price-history${individual ? ' price-history-individual' : ''}`} aria-label={individual ? '商家报价价格历史' : '商品价格历史'}>
    <button type="button" className="price-history-toggle" aria-label={individual ? '价格历史' : undefined} title={individual ? '价格历史' : undefined} aria-expanded={open} aria-controls={id} onClick={event => {
      setOpen(value => !value);
      if (event.detail > 0) event.currentTarget.blur();
    }}>
      {individual ? <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 4v16h18M7 14l4-5 4 3 6-7" /></svg> : <>
        {compact && minimum ? <>
          <span className="history-preview">近30天最低 <strong>{minimum}</strong></span>
          {!open && !recordsOnly && <HistoryPreview points={points} currency={currency} startDate={query.data.startDate} />}
        </> : <span>近30天价格走势</span>}
        <span className="history-disclosure" aria-hidden="true">{!compact && (open ? '收起' : '展开')}</span>
      </>}
    </button>
    {open ? <div id={id} className="price-history-content">
      {query.isPending ? <p role="status">正在加载价格历史…</p> : query.isError ? <div role="alert">价格历史加载失败 <button type="button" className="text-button" onClick={() => query.refetch()}>重试</button></div>
        : !points.length ? <p>{quantity ? '近30天暂无同条件记录' : '近30天暂无价格记录'}</p> : <>
          {quantity && !recordsOnly && !individual && <p>{compact ? `同规格、同支付 · ${quantity} 件` : `按当前最低价的规格和支付方式比较，每次购买 ${quantity} 件。缺少核验记录的日期留空。`}</p>}
          {!compact && !recordsOnly && <div className="price-history-summary"><span>近30天最低 <strong>{minimum}</strong></span>{individual ? quantity > 1 && <span>按 {quantity} 件核价</span> : <span>{points.length} 天有记录 · {currency}</span>}</div>}
          {!recordsOnly && <HistoryChart points={points} currency={currency} individual={individual} startDate={query.data.startDate} endDate={query.data.endDate} wide={wide} />}
          <Records className={recordsOnly ? 'history-observations' : 'price-history-records'}>{!recordsOnly && <summary>查看每日记录</summary>}<div className="price-history-table"><table aria-label="每日价格记录">
            <thead><tr><th scope="col">日期</th><th scope="col">最低单价</th><th scope="col">对应报价与条件</th></tr></thead>
            <tbody>{points.map(point => {
              const source = `${point.shop} · ${point.name}`;
              const verification = <>按{point.quantity}件实测 · {point.paymentMethod}{point.spec ? ` · ${point.spec}` : ''}<br /><time dateTime={point.verifiedAt}>{new Date(point.verifiedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })} 核验</time></>;
              return <tr key={point.date}><td><time dateTime={point.date}>{point.date}</time></td><td>{formatMoney(point.price, currency)}</td>
                <td>{recordsOnly ? <details><summary>{individual ? '核价明细' : source}</summary>{individual && <>{source}<br /></>}{verification}</details> : <>{source}<br />{verification}</>}</td>
              </tr>;
            })}</tbody>
          </table></div></Records>
        </>}
    </div> : null}
  </section>;
}

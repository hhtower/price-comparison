import React, { useEffect, useRef, useState } from 'react';
import { requestJson } from './api.js';
import { Pagination } from './components/AdminControls.jsx';
import AnalyticsChannels from './AnalyticsChannels.jsx';
import { ANALYTICS_PAGES, ANALYTICS_ACTIONS, ANALYTICS_DEVICES, ANALYTICS_BROWSERS, ANALYTICS_SOURCES, ANALYTICS_TRAFFIC } from '../../api/src/analytics/analytics-contract.ts';
import { REFERENCE_APPS } from '../../api/src/official-reference/official-reference.catalog.ts';
import './visitor-analytics.css';

const number = value => Number(value).toLocaleString('zh-CN');
const duration = value => value < 1000 ? '0 秒' : value < 60000 ? Math.round(value / 1000) + ' 秒' : (value / 60000).toFixed(1) + ' 分钟';
const time = value => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(value));
const location = item => item.geoStatus === 'local' ? '内网 / 保留地址' : item.geoStatus === 'disabled' ? '归属地未启用' : item.geoStatus === 'resolved' ? [item.country, item.region, item.city].filter(Boolean).join(' / ') : item.ip ? '归属地暂不可用' : '未知归属地';
const referenceApps = Object.fromEntries(REFERENCE_APPS.map(app => [app.id, app.name]));

function useAnalyticsResource(path, revision) {
  const [state, setState] = useState({ data: null, loading: true, error: '' });
  useEffect(() => {
    if (!path) { setState({ data: null, loading: false, error: '' }); return undefined; }
    const controller = new AbortController();
    setState({ data: null, loading: true, error: '' });
    requestJson(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setState({ data, loading: false, error: '' });
    }).catch(error => {
      if (!controller.signal.aborted) setState({ data: null, loading: false, error: error.message });
    });
    return () => controller.abort();
  }, [path, revision]);
  return state;
}

function TrendChart({ rows }) {
  const chart = useRef(null);
  const [width, setWidth] = useState(760);
  useEffect(() => {
    if (!window.ResizeObserver) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(240, entry.contentRect.width)));
    observer.observe(chart.current);
    return () => observer.disconnect();
  }, []);
  const height = width < 500 ? 180 : 230;
  const max = Math.max(4, Math.ceil(Math.max(0, ...rows.map(row => row.pageViews)) / 4) * 4);
  const left = 12 + number(max).length * 8; const right = 20; const top = 14; const bottom = 30;
  const intervals = Math.min(rows.length - 1, 8, Math.floor((width - left - right) / 60));
  const x = index => rows.length < 2 ? width / 2 : left + index * (width - left - right) / (rows.length - 1);
  const y = value => height - bottom - value * (height - top - bottom) / max;
  return <section className="analytics-panel analytics-trend">
    <div className="analytics-panel-heading"><h2>访问趋势</h2><div className="analytics-legend"><span>浏览量 PV</span><span>独立访客 UV</span></div></div>
    <svg ref={chart} viewBox={'0 0 ' + width + ' ' + height} role="img" aria-label="访问趋势：浏览量与独立访客">
      <title>每日浏览量与独立访客，按北京时间统计</title>
      {[0, 1, 2, 3, 4].map(tick => <g key={tick}><line className="analytics-gridline" x1={left} x2={width - right} y1={y(max * tick / 4)} y2={y(max * tick / 4)} /><text x={left - 8} y={y(max * tick / 4) + 4} textAnchor="end">{number(max * tick / 4)}</text></g>)}
      {['pageViews', 'visitors'].map(metric => <g key={metric} className={'analytics-series ' + metric}>
        <polyline points={rows.map((row, index) => x(index) + ',' + y(row[metric])).join(' ')} />
        {rows.map((row, index) => <circle key={row.date} cx={x(index)} cy={y(row[metric])} r={rows.length > 30 ? 2 : 3} tabIndex={0} aria-label={row.date + ' ' + (metric === 'pageViews' ? '浏览量 ' : '独立访客 ') + row[metric]}><title>{row.date} · {metric === 'pageViews' ? 'PV' : 'UV'} {row[metric]}</title></circle>)}
      </g>)}
      {Array.from({ length: intervals + 1 }, (_, tick) => {
        const index = intervals ? Math.round(tick * (rows.length - 1) / intervals) : 0;
        return <text key={tick} x={x(index)} y={height - 8} textAnchor="middle">{rows[index].date.slice(5)}</text>;
      })}
    </svg>
    <details className="analytics-daily-data"><summary>每日数据</summary><div className="analytics-table-scroll"><table><caption>每日访问统计（北京时间）</caption><thead><tr><th>日期</th><th>浏览量</th><th>独立访客</th><th>会话</th></tr></thead><tbody>{rows.map(row => <tr key={row.date}><td>{row.date}</td><td>{number(row.pageViews)}</td><td>{number(row.visitors)}</td><td>{number(row.sessions)}</td></tr>)}</tbody></table></div></details>
  </section>;
}

function Distribution({ title, rows = [], labels = {}, showVisitors = false }) {
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  return <section className="analytics-panel analytics-distribution" aria-label={title}><h2>{title}</h2>
    {rows.length ? <ul>{rows.map(row => <li key={row.key}><div><span>{labels[row.key] || row.key}</span><span><strong>{number(row.count)}</strong><small>{showVisitors && Number.isFinite(row.visitors) ? number(row.visitors) + ' 位访客' : (100 * row.count / total).toFixed(1) + '%'}</small></span></div><div className="analytics-bar" aria-hidden="true"><span style={{ width: 100 * row.count / total + '%' }} /></div></li>)}</ul> : <p className="analytics-muted">暂无数据</p>}
  </section>;
}

function SearchRanking({ title, rows = [] }) {
  return <section className="analytics-panel" aria-label={title}><h2>{title} <small>TOP 20</small></h2>
    {rows.length ? <div className="analytics-table-scroll"><table><thead><tr><th>搜索词</th><th>搜索次数</th><th>访客数</th><th>零结果次数</th><th>零结果率</th></tr></thead><tbody>
      {rows.map(row => <tr key={row.term}><td>{row.term}</td><td>{number(row.count)}</td><td>{number(row.visitors)}</td><td>{number(row.empty)}</td><td>{(100 * row.empty / row.count).toFixed(1)}%</td></tr>)}
    </tbody></table></div> : <p className="analytics-muted">暂无记录</p>}
  </section>;
}

function UsageRankings({ actions = [], visitors = [] }) {
  const [sort, setSort] = useState('count');
  const ranked = [...actions].sort((a, b) => (b[sort] || 0) - (a[sort] || 0) || b.count - a.count || a.key.localeCompare(b.key));
  const total = actions.reduce((sum, row) => sum + row.count, 0);
  return <div className="analytics-grid analytics-rankings">
    <section className="analytics-panel" aria-label="功能使用排行">
      <div className="analytics-panel-heading"><h2>功能使用排行</h2><label className="analytics-ranking-sort">排序<select aria-label="功能排行排序" value={sort} onChange={event => setSort(event.target.value)}><option value="count">使用次数</option><option value="visitors">使用访客</option></select></label></div>
      {ranked.length ? <div className="analytics-table-scroll"><table><thead><tr><th>排名</th><th>功能</th><th>使用次数</th><th>使用访客</th><th>次数占比</th></tr></thead><tbody>
        {ranked.map((row, index) => <tr key={row.key}><td>{index + 1}</td><td>{ANALYTICS_ACTIONS[row.key] || row.key}</td><td>{number(row.count)}</td><td>{Number.isFinite(row.visitors) ? number(row.visitors) : '—'}</td><td>{(total ? 100 * row.count / total : 0).toFixed(1)}%</td></tr>)}
      </tbody></table></div> : <p className="analytics-muted">暂无功能使用记录</p>}
    </section>
    <section className="analytics-panel" aria-label="访客活跃排行"><h2>访客活跃排行 <small>TOP 20</small></h2>
      {visitors.length ? <div className="analytics-table-scroll"><table><thead><tr><th>排名</th><th>匿名访客</th><th>操作次数</th><th>浏览量</th><th>可见停留</th><th title="北京时间">最近活跃</th></tr></thead><tbody>
        {visitors.map((row, index) => <tr key={row.visitorId}><td>{index + 1}</td><td><span title={row.visitorId}>{row.visitorId.slice(0, 8)}</span></td><td>{number(row.actions)}</td><td>{number(row.pageViews)}</td><td>{duration(row.activeMs)}</td><td>{time(row.lastSeenAt)}</td></tr>)}
      </tbody></table></div> : <p className="analytics-muted">暂无活跃访客</p>}
    </section>
  </div>;
}

function ChannelComparison({ rows = [] }) {
  return <section className="analytics-panel analytics-comparison" aria-label="渠道对比">
    <h2>渠道对比</h2>
    {rows.length ? <div className="analytics-table-scroll"><table><thead><tr><th>渠道</th><th title="按访问或操作去重，跨渠道可重复">独立访客 UV</th><th>会话</th><th>浏览量 PV</th><th>商品浏览次数</th><th>出站访客</th><th title="出站访客 ÷ 渠道 UV，点击不代表订单">出站转化率</th></tr></thead><tbody>
      {rows.map(row => <tr key={row.channel ?? ''}><td>{row.channel == null ? '未标记渠道' : row.channelName ? <>{row.channelName}<small>{row.channel}</small></> : row.channel}</td><td>{number(row.visitors)}</td><td>{number(row.sessions)}</td><td>{number(row.pageViews)}</td><td>{number(row.productViews)}</td><td>{number(row.outboundVisitors)}</td><td>{row.visitors ? (100 * row.outboundVisitors / row.visitors).toFixed(1) : '0'}%</td></tr>)}
    </tbody></table></div> : <p className="analytics-muted">所选时段暂无渠道数据</p>}
  </section>;
}

function ReferenceUsage({ data, labels }) {
  const names = new Map((labels.data?.apps || []).flatMap(app => app.plans.map(plan => [app.id + ':' + plan.id, plan.name])));
  function identity(planId) { try { return JSON.parse(planId); } catch { return []; } }
  function periodLabel(period, kind) {
    if (kind === 'purchase') return '一次性';
    if (!period) return '未注明';
    const match = /^P([1-9][0-9]*)([DWMY])$/.exec(period);
    if (!match) return period;
    return '每' + (match[1] === '1' ? '' : match[1]) + ({ D: '天', W: '周', M: match[1] === '1' ? '月' : '个月', Y: '年' }[match[2]]);
  }
  return <section className="analytics-reference" aria-label="官网正价参考使用情况">
    <h2>官网正价参考</h2>
    <div className="analytics-reference-totals">{[['打开次数', data.opens], ['使用访客', data.visitors]].map(([label, count]) =>
      <article className="analytics-metric" key={label} aria-label={label}><span>{label}</span><strong>{number(count)}</strong></article>)}
    </div>
    <div className="analytics-grid analytics-reference-breakdowns">
      <Distribution title="产品切换排行" rows={data.products} labels={referenceApps} showVisitors />
      <section className="analytics-panel" aria-label="套餐选择排行"><h2>套餐选择排行</h2>
        {data.plans.length ? <div className="analytics-table-scroll"><table><thead><tr><th>产品</th><th>套餐</th><th>周期 / SKU</th><th>选择次数</th><th>独立访客</th></tr></thead>
          <tbody>{data.plans.map(row => { const [sku, kind, period] = identity(row.planId); return <tr key={row.appId + ':' + row.planId}>
            <td>{referenceApps[row.appId] || row.appId}</td><td>{names.get(row.appId + ':' + row.planId) || 'SKU ' + (sku || row.planId)}</td>
            <td>{periodLabel(period, kind)}<small>{sku}</small></td><td>{number(row.count)}</td><td>{number(row.visitors)}</td>
          </tr>; })}</tbody></table></div> : <p className="analytics-muted">暂无套餐选择记录</p>}
        {labels.error && <p className="analytics-muted">套餐名称暂不可用，显示 SKU</p>}
      </section>
    </div>
  </section>;
}

function ExcludedIps({ resource, onChange }) {
  const [ip, setIp] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const { data, loading } = resource;
  const ips = data?.ips ?? [];
  const currentIp = data?.currentIp;
  const currentExcluded = currentIp && ips.includes(currentIp);
  const busy = pending || loading || !data || Boolean(resource.error);
  async function change(method, suffix = '', body) {
    if (busy) return;
    setPending(true); setError(''); setMessage('');
    try {
      await requestJson('/api/admin/analytics/excluded-ips' + suffix, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (body) setIp('');
      setMessage(method === 'DELETE' ? '已移除排除 IP' : '已添加排除 IP');
      onChange();
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }
  return <section className="analytics-panel analytics-exclusions" aria-label="排除 IP" aria-busy={pending || loading}>
    <div className="analytics-panel-heading"><h2>排除 IP</h2><span className="analytics-exclusion-count">{loading ? '读取名单中' : data ? ips.length + ' 个已排除' : '名单暂不可用'}</span></div>
    <form className="analytics-exclusion-form" onSubmit={event => { event.preventDefault(); void change('POST', '', { ip: ip.trim() }); }}>
      <label>要排除的 IP<input value={ip} onChange={event => setIp(event.target.value)} placeholder="输入 IPv4 或 IPv6 地址" maxLength={64} required autoComplete="off" spellCheck={false} disabled={busy} /></label>
      <button type="submit" className="outline-button" disabled={busy || !ip.trim()}>添加排除</button>
      <button type="button" className="outline-button" onClick={() => void change('POST', '/current')} disabled={busy || !currentIp || currentExcluded}>{currentExcluded ? '当前 IP 已排除' : '排除当前 IP'}</button>
    </form>
    {data && <p className="analytics-exclusion-current">{currentIp ? '当前 IP：' + currentIp : '无法识别当前 IP，请手动添加'}<span>共享网络下将排除整个出口 IP</span></p>}
    {error && <p className="analytics-error" role="alert">{error}</p>}
    {message && <p className="analytics-exclusion-status" role="status">{message}</p>}
    {loading ? <p role="status" className="analytics-muted">正在加载排除 IP…</p> : data ? ips.length ? <ul className="analytics-exclusion-list">
      {ips.map(address => <li key={address}><code>{address}</code><button type="button" aria-label={'移除 ' + address} onClick={() => void change('DELETE', '/' + encodeURIComponent(address))} disabled={busy}>移除</button></li>)}
    </ul> : <p className="analytics-muted">暂无排除 IP</p> : null}
  </section>;
}

const visitColumns = [
  ['访问时间（北京时间）', item => time(item.startedAt)],
  ['流量类型', item => ANALYTICS_TRAFFIC[item.traffic]],
  ['匿名访客 / 会话', item => <><span title={item.visitorId}>{item.visitorId.slice(0, 8)}</span><small title={item.sessionId}>{item.sessionId.slice(0, 8)}</small></>],
  ['访客 IP', item => item.ip || '未记录 IP'],
  ['IP 归属地 / 运营商', item => <>{location(item)}<small>{item.isp || '未知运营商'}</small>{item.geoFromCache && <small title="按同 IP 最近一次成功解析补充，不代表访问当时的归属地">IP 缓存补充</small>}</>],
  ['页面', item => ANALYTICS_PAGES[item.page]],
  ['设备 / 浏览器', item => <>{ANALYTICS_DEVICES[item.device]}<small>{ANALYTICS_BROWSERS[item.browser]}</small></>],
  ['来源', item => ANALYTICS_SOURCES[item.source]],
  ['渠道', item => item.channel ?? '未标记渠道'],
  ['可见停留', item => duration(item.activeMs)],
  ['操作次数', item => number(item.actions)],
];

function VisitRecords({ resource, onPage }) {
  const { data, loading } = resource;
  if (loading) return <p role="status">正在加载访问记录…</p>;
  if (!data) return null;
  return <section className="analytics-panel analytics-records">
    <h2>访问明细 <small>共 {number(data.total)} 条</small></h2>
    {data.items.length ? <>
      <div className="analytics-table-scroll"><table>
        <thead><tr>{visitColumns.map(([label]) => <th key={label}>{label}</th>)}</tr></thead>
        <tbody>{data.items.map(item => <tr key={item.id}>
          {visitColumns.map(([label, render]) => <td key={label} data-label={label}>{render(item)}</td>)}
        </tr>)}</tbody>
      </table></div>
      <Pagination label="访问明细" total={data.total} page={data.page} pageSize={data.pageSize} onChange={onPage} />
    </> : <p className="analytics-muted">所选时段暂无访问记录</p>}
  </section>;
}

function Overview({ data }) {
  const metrics = [
    ['浏览量 PV', number(data.overview.pageViews)],
    ['独立访客 UV', number(data.overview.visitors)],
    ['访问会话', number(data.overview.sessions)],
    ['平均页面停留', duration(data.overview.avgActiveMs)],
    ['功能使用次数', number(data.overview.actions)],
  ];
  return <>
    <div className="analytics-metrics">{metrics.map(([label, value]) => <article className="analytics-metric" key={label} aria-label={label}><span>{label}</span><strong>{value}</strong></article>)}</div>
    <TrendChart rows={data.trend} />
    <div className="analytics-grid">
      <Distribution title="页面访问分布" rows={data.pages} labels={ANALYTICS_PAGES} />
      <Distribution title="访问来源" rows={data.sources} labels={ANALYTICS_SOURCES} />
    </div>
  </>;
}

const sections = ['数据概览', '访客分布', '行为分析', '推广渠道', '访问明细', '排除 IP'];

export default function VisitorAnalytics() {
  const [section, setSection] = useState(sections[0]);
  const content = useRef(null);
  const [{ days, page, traffic }, setFilter] = useState({ days: 7, page: 1, traffic: 'normal' });
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);
  const summary = useAnalyticsResource(`/api/admin/analytics/summary?days=${days}&traffic=${traffic}`, revision);
  const visits = useAnalyticsResource(section === '访问明细' ? `/api/admin/analytics/visits?days=${days}&page=${page}&limit=20&traffic=${traffic}` : null, revision);
  const exclusions = useAnalyticsResource(section === '排除 IP' ? '/api/admin/analytics/excluded-ips' : null, revision);
  const channels = useAnalyticsResource(section === '推广渠道' ? '/api/admin/analytics/channels' : null, revision);
  const data = summary.data;
  const referenceLabels = useAnalyticsResource(section === '行为分析' && data?.reference?.plans?.length ? '/api/official-reference/catalog' : null, revision);
  const report = section === '访问明细' ? visits : section === '排除 IP' ? exclusions : summary;
  return <section className="admin-section active-section visitor-analytics">
    <header className="analytics-header">
      <h1>访问统计</h1>
      <div className="analytics-controls">
        {section !== '排除 IP' && <>
          <select aria-label="流量类型" title="常规访问不含爬虫和疑似自动化；全部流量仍过滤排除 IP" value={traffic} onChange={event => setFilter({ days, traffic: event.target.value, page: 1 })}>
            {Object.entries(ANALYTICS_TRAFFIC).map(([key, label]) => <option key={key} value={key}>{label}</option>)}<option value="all">全部流量</option>
          </select>
          <select aria-label="统计范围" title="北京时间，含今天" value={days} onChange={event => setFilter({ days: Number(event.target.value), traffic, page: 1 })}>
            <option value="1">今天</option><option value="7">最近 7 天</option><option value="30">最近 30 天</option><option value="90">最近 90 天</option>
          </select>
        </>}
        <button type="button" className="outline-button" onClick={refresh} disabled={report.loading}>刷新</button>
      </div>
    </header>
    <div className="analytics-sections" role="group" aria-label="统计分区">
      {sections.map(name => <button type="button" key={name} aria-pressed={section === name} onClick={() => { setSection(name); content.current.scrollTop = 0; }}>{name}</button>)}
    </div>
    <div ref={content} className="analytics-content admin-scroll-area" aria-busy={report.loading}>
      {report.error && <div className="analytics-error" role="alert"><span>{report.error}</span><button type="button" onClick={refresh}>重试</button></div>}
      {report === summary && summary.loading && <p role="status">正在加载访问统计…</p>}
      {data && section === '数据概览' && <Overview data={data} />}
      {data && section === '访客分布' && <div className="analytics-grid analytics-distributions">
        <Distribution title="设备分布" rows={data.devices} labels={ANALYTICS_DEVICES} />
        <Distribution title="浏览器分布" rows={data.browsers} labels={ANALYTICS_BROWSERS} />
        <Distribution title="运营商分布" rows={data.isps} />
        <Distribution title="国家 / 地区分布" rows={data.countries} />
        <Distribution title="省份分布" rows={data.regions} />
        <Distribution title="城市分布" rows={data.cities} />
      </div>}
      {data && section === '行为分析' && <>
        <UsageRankings actions={data.actions} visitors={data.visitorRanking} />
        <div className="analytics-grid analytics-rankings">
          <SearchRanking title="热门搜索词" rows={data.searchTerms} />
          <SearchRanking title="零结果搜索词" rows={data.emptySearchTerms} />
        </div>
        {data.reference && <ReferenceUsage data={data.reference} labels={referenceLabels} />}
      </>}
      {data && section === '推广渠道' && <ChannelComparison rows={data.channels} />}
      <div hidden={section !== '推广渠道'}><AnalyticsChannels resource={channels} onChange={refresh} /></div>
      {section === '访问明细' && <VisitRecords resource={visits} onPage={next => setFilter({ days, traffic, page: next })} />}
      <div hidden={section !== '排除 IP'}><ExcludedIps resource={exclusions} onChange={() => { setFilter(value => ({ ...value, page: 1 })); refresh(); }} /></div>
    </div>
  </section>;
}

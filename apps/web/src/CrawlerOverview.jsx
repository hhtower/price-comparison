import React from 'react';
import { formatTime } from './api.js';
import './CrawlerOverview.css';

function duration(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '未知';
  const seconds = Math.round(Number(ms) / 1000);
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${seconds} 秒`;
}

function count(value) { return value == null ? '未知' : value.toLocaleString('zh-CN'); }
function percent(part, total) {
  if (part == null || !(total > 0)) return '暂无数据';
  return `${part < total ? Math.min(99.9, Math.round(part / total * 1000) / 10) : 100}%`;
}
function rate(value) {
  if (!Number.isFinite(value)) return '未知';
  return value > 0 && value < 0.001 ? '<0.001' : value.toLocaleString('zh-CN', { maximumFractionDigits: 3 });
}
const verificationLabels = {
  no_demand: '无核验需求',
  no_sample: '无近期核验证据',
  below_required: '观测低于所需',
  meeting_required: '观测达到所需',
};
const healthLabels = {
  fresh: '正常',
  partial: '列表部分更新，仍有商品待复查',
  no_history: '暂无成功记录',
  no_success: '超过两个目标周期无列表成功',
  majority_stale: '多数店铺未及时更新',
  stale_offers: '多数公开报价未及时更新',
};
function Metric({ label, value, detail, title }) {
  return <div title={title}><dt>{label}</dt><dd>{typeof value === 'string' ? value : count(value)}</dd>{detail ? <small>{detail}</small> : null}</div>;
}

export default function CrawlerOverview({ status, error, loading, onRefresh }) {
  const diagnostics = status?.diagnostics;
  const queue = status?.instances;
  const coverage = diagnostics?.coverage;
  const verification = diagnostics?.verification;
  const supplement = diagnostics?.settlementQueue;
  const health = diagnostics?.health;
  const alerts = health?.filter(item => item.status !== 'fresh') || [];
  const hasSupplement = supplement && Object.values(supplement).some(value => value > 0);
  const budgets = (diagnostics?.budgets || []).filter(item => item.sampledShops > 0)
    .sort((a, b) => (b.estimatedMs ?? -1) - (a.estimatedMs ?? -1) || a.host.localeCompare(b.host)).slice(0, 10);
  const heartbeat = status?.lastReportAt ? formatTime(new Date(status.lastReportAt).toISOString()) : null;
  return <section className="ai-task-panel crawler-panel">
    <section className="ai-task-card" aria-label="抓取任务" aria-busy={loading}>
      <header className="ai-card-header">
        <div className="crawler-heading"><h3>抓取监控</h3>
          <span className={`ai-status-badge is-${error ? 'attention' : !status ? 'neutral' : status.workerCount > 0 ? 'success' : 'attention'}`}>
            {error ? status ? '状态待确认' : '状态未知' : !status ? loading ? '正在读取…' : '状态未知'
              : status.workerCount > 0 ? `${count(status.workerCount)} 个进程在线` : '暂无进程上报'}
          </span>
        </div>
        <div className="crawler-actions">
          <span className="crawler-heartbeat" title={heartbeat || undefined}>{heartbeat ? `心跳 ${heartbeat.slice(11)}` : '暂无心跳'}</span>
          <button type="button" disabled={loading} onClick={onRefresh}>
            {loading ? <span className="crawler-spinner" aria-hidden="true" /> : null}{loading ? '刷新中…' : '刷新状态'}
          </button>
        </div>
      </header>
      {error ? <p className="ai-error crawler-error" role="alert">{error} {status ? '当前显示上次收到的数据。' : ''}</p> : null}
      {!status && loading ? <div className="crawler-loading" role="status" aria-label="读取抓取状态">
        <span className="crawler-spinner" aria-hidden="true" />正在读取抓取状态…
      </div> : <dl className="crawler-metrics">
        <Metric label="待执行" value={queue?.queued} />
        <Metric label="进行中" value={queue?.running} />
        <Metric label="延后执行" value={diagnostics?.deferred} title="包含域名冷却和重试退避" />
        <Metric label="最长排队" value={diagnostics?.oldestQueuedMs != null ? duration(diagnostics.oldestQueuedMs)
          : queue?.queued === 0 ? '无排队' : '未知'} />
        <Metric label="近1小时失败" value={queue?.failedRecent} title="含列表抓取与报价补采" />
        <Metric label="成功率（近1小时）" value={percent(diagnostics?.listSucceeded, diagnostics?.windowRuns)}
          detail={diagnostics?.windowRuns > 0 ? `${count(diagnostics.listSucceeded)} / ${count(diagnostics.windowRuns)}`
            : diagnostics?.windowRuns === 0 ? '暂无完成记录' : undefined}
          title="近1小时已结束的列表任务：成功数 / 总数" />
        <Metric label="报价覆盖率（当前）" value={percent(coverage?.verified, coverage?.eligible)}
          detail={coverage?.eligible > 0 ? `${count(coverage.verified)} / ${count(coverage.eligible)}`
            : coverage?.eligible === 0 ? '暂无在售商品' : undefined}
          title="整体严格核验率：当前已发布且有库存的商品中，支付价仍在核验有效期内的比例；不把预估计入核验" />
        <Metric label="可用价格" value={percent(coverage?.priced, coverage?.eligible)}
          detail={coverage?.eligible > 0 && coverage?.priced != null ? `${count(coverage.priced)} / ${count(coverage.eligible)}` : undefined}
          title="有可展示的有效价格，包含预估与已过期核验价；不代表支付价已新鲜核验" />
        <Metric label="支持核验范围内新鲜率" value={percent(coverage?.supportedVerified, coverage?.supported)}
          detail={coverage?.supported > 0 ? `${count(coverage.supportedVerified)} / ${count(coverage.supported)}`
            : coverage?.supported === 0 ? '无支持核验的在售商品' : undefined}
          title="在来源支持核验的在售商品中，支付价仍在有效期内的比例" />
      </dl>}
      {coverage?.estimated != null ? <section className="crawler-supplement crawler-quote-status" aria-label="报价状态">
        <h4>报价状态</h4>
        <dl>
          <Metric label="预估" value={coverage.estimated} />
          <Metric label="核验过期" value={coverage.expired} />
          <Metric label="缺少有效核验" value={coverage.missing} title="核验记录缺失或无效" />
          <Metric label="不支持核验" value={coverage.unsupported} title="来源不支持核验，或暂时无法识别其核验能力" />
        </dl>
        <p className="ai-field-help">报价覆盖率只统计有效期内的核验价。预估价可继续展示；不支持核验按来源统计，可能包含在预估数中，请勿相加。列表更新不代表重新核验。</p>
      </section> : null}
      {verification ? <section className="crawler-verification" aria-label="核验速率对照">
        <h4>核验速率对照</h4>
        <p className="ai-field-help">
          近 {duration(verification.windowMs)} 核验过的当前在售商品，每件只计一次。
          商品下架或资料变化可能使观测偏低；这是保守观测，不是平台极限。
        </p>
        <p className="ai-field-help">
          最低所需 = 支持核验商品数 / 有效期（{duration(verification.ttlMs)}），仍需预留列表抓取、重试和新增商品的余量。
          达到所需不保证全部报价持续新鲜。
        </p>
        {verification.hosts.length ? <div className="data-table-wrap">
          <table className="crawler-verification-table" aria-label="域名核验速率">
            <thead><tr>
              <th scope="col">域名 / 观测</th><th scope="col">新鲜 / 支持核验</th>
              <th scope="col">近期唯一商品</th><th scope="col">观测 / 最低所需（件/分）</th>
              <th scope="col">按观测估算一轮</th>
            </tr></thead>
            <tbody>{verification.hosts.map(item => <tr key={item.host}>
              <th scope="row">{item.host}
                <span className={`ai-status-badge is-${item.status === 'meeting_required' ? 'success'
                  : item.status === 'no_demand' ? 'neutral' : 'attention'}`}>{verificationLabels[item.status]}</span>
              </th>
              <td>{count(item.fresh)} / {count(item.supported)}<small>{percent(item.fresh, item.supported)}</small></td>
              <td>{count(item.recentlyVerified)}</td>
              <td>{rate(item.observedPerMinute)} / {rate(item.requiredPerMinute)}</td>
              <td>{item.status === 'no_demand' ? '无核验需求'
                : item.estimatedCycleMs == null ? '无法估算' : duration(item.estimatedCycleMs)}</td>
            </tr>)}</tbody>
          </table>
        </div> : <p className="ai-field-help">暂无核验域名</p>}
      </section> : null}
      {supplement ? <section className="crawler-supplement" aria-label="报价补采">
        <h4>报价补采</h4>
        {hasSupplement ? <dl>
          <Metric label="待执行" value={supplement.queued} />
          <Metric label="进行中" value={supplement.running} />
          <Metric label="延后执行" value={supplement.deferred} title="包含域名冷却和重试退避" />
          <Metric label="近1小时失败" value={supplement.failedRecent} />
        </dl> : <span className="ai-field-help">暂无补采任务</span>}
      </section> : null}
      {health ? <section className="crawler-health" aria-label="平台新鲜度">
        <h4>平台新鲜度</h4>
        <p className="ai-field-help">
          目标周期 {duration(diagnostics.targetIntervalMs)}；超过两个周期（{duration(diagnostics.staleAfterMs)}）视为过期。
          店铺完整成功与部分更新分开记录；覆盖率按两个周期内更新的公开在售报价计算，补采核验不刷新报价抓取时间。
        </p>
        {alerts.length ? <div className="ai-error crawler-health-alert" role="alert">
          {alerts.map(item => <p key={item.host}>{item.host}：{healthLabels[item.status]}</p>)}
        </div> : null}
        {health.length ? <div className="data-table-wrap">
          <table className="crawler-health-table" aria-label="平台抓取新鲜度">
            <thead><tr>
              <th scope="col">平台 / 域名</th><th scope="col">列表更新时间</th>
              <th scope="col">公开在售报价</th><th scope="col">近1小时结果与异常原因</th>
            </tr></thead>
            <tbody>{health.map(item => <tr key={item.host}>
              <th scope="row">{item.host}
                <span className={`ai-status-badge is-${item.status === 'fresh' ? 'success' : 'attention'}`}>{healthLabels[item.status]}</span>
                <small>启用 {count(item.activeShops)} · 过期 {count(item.staleShops)} · 从未成功 {count(item.neverSucceededShops)}</small>
              </th>
              <td>
                <span>最近成功：{item.lastSuccessAt ? <time dateTime={item.lastSuccessAt}>{formatTime(item.lastSuccessAt)}</time> : '暂无成功记录'}</span>
                {item.activeShops > 1 && <small>最早成功：{item.oldestSuccessAt ? <time dateTime={item.oldestSuccessAt}>{formatTime(item.oldestSuccessAt)}</time> : '暂无成功记录'}</small>}
                {item.lastPartialAt && <small>部分更新：<time dateTime={item.lastPartialAt}>{formatTime(item.lastPartialAt)}</time></small>}
                {item.lastFailureAt && <small>最近失败：<time dateTime={item.lastFailureAt}>{formatTime(item.lastFailureAt)}</time></small>}
              </td>
              <td>{item.publicOffers > 0 ? <span className={item.staleOffers > 0 ? 'crawler-health-stale' : undefined}>
                过期 {count(item.staleOffers)} / {count(item.publicOffers)}
                <small>更新覆盖率 {percent(item.publicOffers - item.staleOffers, item.publicOffers)}</small>
              </span> : '暂无公开在售报价'}</td>
              <td>
                <span>列表成功 {count(item.listSucceeded)} / 部分更新 {count(item.listPartial ?? 0)} / 失败 {count(item.listFailed)} · 补采失败 {count(item.settlementFailed)}</span>
                {item.topErrors.length ? item.topErrors.map(error => <small key={error.cause}>
                  {error.cause}：列表 {count(error.list)} / 补采 {count(error.settlement)}
                </small>) : <small>暂无失败</small>}
                {item.topErrors.length ? <small>仅显示最多三类失败原因</small> : null}
              </td>
            </tr>)}</tbody>
          </table>
        </div> : <p className="ai-field-help">暂无启用店铺</p>}
      </section> : null}
      {budgets.length ? <section className="crawler-hosts">
        <h4>域名负载</h4>
        {diagnostics?.targetIntervalMs ? <p className="ai-field-help">
          按最近成功列表样本估算列表一轮，与目标周期 {duration(diagnostics.targetIntervalMs)} 对比；
          不含核验工作和排队等待，仅作容量参考，不自动调整并发或限速。
        </p> : null}
        <div className="data-table-wrap"><table className="crawler-budget-table" aria-label="域名抓取负载">
          <thead><tr><th scope="col">域名</th><th scope="col">样本请求</th><th scope="col" aria-sort="descending">预计列表一轮 ↓</th></tr></thead>
          <tbody>{budgets.map(item => <tr key={item.host}>
            <td>{item.host}</td><td>{count(item.requests)}</td><td>{duration(item.estimatedMs)}
              {item.estimatedMs > diagnostics?.targetIntervalMs
                ? <span className="ai-status-badge is-attention">超出目标周期</span> : null}
            </td>
          </tr>)}</tbody>
        </table></div>
      </section> : null}
    </section>
  </section>;
}

import { Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Pool, QueryResultRow } from 'pg';
import { PG_POOL } from '../database/database.providers.js';
import { analyticsPeriod } from './analytics-input.js';
import type { AnalyticsCollection, AnalyticsQuery, AnalyticsTraffic } from './analytics-contract.js';
import { AnalyticsNetworkService, type AnalyticsNetwork } from './analytics-network.js';

const networkFields = `host(ip) as ip, country_code as "countryCode", country, region, city, isp, geo_status as "geoStatus"`;

type AnalyticsVisit = AnalyticsNetwork & {
  id: string; visitorId: string; sessionId: string; page: AnalyticsCollection['page'];
  device: AnalyticsCollection['device']; browser: AnalyticsCollection['browser']; source: AnalyticsCollection['source'];
  channel: string | null; traffic: AnalyticsTraffic;
  activeMs: number; startedAt: string; lastSeenAt: string; actions: number; geoFromCache: boolean;
};

// Filter reports, not stored events, so historical data follows the same rule.
const reportableVisit = `($3::text = 'all' or v.traffic = $3) and not exists (
  select 1 from (
    select ip from analytics_excluded_ips
    union all
    select ('::ffff:' || host(ip))::inet from analytics_excluded_ips where family(ip) = 4
  ) e where v.ip = e.ip
)`;

// Preserve original snapshots; annotate the current cache supplement separately.
const enrichedVisits = `select v.id, v.visitor_id, v.session_id, v.page, v.device, v.browser, v.source, v.channel, v.ip,
  v.active_ms, v.started_at, v.last_seen_at,
  coalesce(v.country_code, c."countryCode") as country_code, coalesce(v.country, c.country) as country,
  coalesce(v.region, c.region) as region, coalesce(v.city, c.city) as city, coalesce(v.isp, c.isp) as isp,
  case when c.ip is not null then 'resolved' else v.geo_status end as geo_status, c.ip is not null as geo_from_cache
  from analytics_visits v left join jsonb_to_recordset($4::jsonb)
    as c(ip inet, "countryCode" text, country text, region text, city text, isp text)
    on c.ip = v.ip and v.geo_status in ('unknown', 'unavailable')
  where v.started_at >= $1::timestamptz and v.started_at < $2::timestamptz and ${reportableVisit}`;

// Expressions are fixed below, never user input. Keep the nine largest buckets and
// combine the remainder so chart percentages still use every visit.
function geographicDistribution(expression: string): string {
  return `(select coalesce(jsonb_agg(jsonb_build_object('key', bucket.key, 'count', bucket.count) order by bucket.other, bucket.count desc, bucket.key), '[]'::jsonb) from (
    select case when rn > 9 then '其他' else key end as key, sum(count)::integer as count, bool_or(rn > 9) as other from (
      select groups.*, row_number() over (order by count desc, key) as rn from (
        select ${expression} as key, count(*)::integer as count from visits group by 1
      ) groups
    ) ranked group by 1
  ) bucket)`;
}

@Injectable()
export class AnalyticsRepository {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(AnalyticsNetworkService) private readonly network?: AnalyticsNetworkService) {}

  private async reportQuery<T extends QueryResultRow = QueryResultRow>(text: string, values: unknown[]) {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('begin read only');
      // Report JIT compilation costs more than execution; never change the pooled session default.
      await client.query('set local jit = off');
      const result = await client.query<T>(text, values);
      await client.query('commit');
      return result;
    } catch (error) {
      try { await client.query('rollback'); }
      catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async excludedIps(): Promise<string[]> {
    const result = await this.pool.query('select host(ip) as ip from analytics_excluded_ips order by ip');
    return result.rows.map(row => row.ip);
  }

  async addExcludedIp(ip: string): Promise<void> {
    await this.pool.query('insert into analytics_excluded_ips (ip) values ($1::inet) on conflict (ip) do nothing', [ip]);
  }

  async removeExcludedIp(ip: string): Promise<void> {
    await this.pool.query('delete from analytics_excluded_ips where ip = $1::inet', [ip]);
  }

  async channels(): Promise<{ code: string; name: string; enabled: boolean }[]> {
    return (await this.pool.query('select code, name, enabled from analytics_channels order by code')).rows;
  }

  async createChannel(input: { name: string }) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomBytes(3).toString('hex');
      const result = await this.pool.query(`insert into analytics_channels (code, name) values ($1,$2)
        on conflict (code) do nothing returning code, name, enabled`, [code, input.name]);
      if (result.rows.length) return result.rows[0];
    }
    throw new ServiceUnavailableException('渠道创建繁忙，请重试');
  }

  async updateChannel(code: string, input: { name: string; enabled: boolean }) {
    const result = await this.pool.query(`update analytics_channels set name=$2, enabled=$3
      where code=$1 returning code, name, enabled`, [code, input.name, input.enabled]);
    if (!result.rows.length) throw new NotFoundException('渠道不存在');
    return result.rows[0];
  }

  private async cachedNetworks(start: string, end: string, traffic: AnalyticsTraffic | 'all'): Promise<AnalyticsNetwork[]> {
    if (!this.network) return [];
    const result = await this.reportQuery(`select distinct host(ip) as ip from analytics_visits v
      where started_at >= $1::timestamptz and started_at < $2::timestamptz
        and ip is not null and geo_status in ('unknown', 'unavailable') and ${reportableVisit}`, [start, end, traffic]);
    return this.network.cached(result.rows.map(row => row.ip));
  }

  async visitNetwork(input: AnalyticsCollection): Promise<AnalyticsNetwork | undefined> {
    const result = await this.pool.query(`select ${networkFields} from analytics_visits
      where id = $1 and visitor_id = $2 and session_id = $3 and page = $4`, [input.visitId, input.visitorId, input.sessionId, input.page]);
    return result.rows[0];
  }

  async collect(input: AnalyticsCollection, network?: AnalyticsNetwork, traffic: AnalyticsTraffic = 'normal'): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      // Identity/page/network snapshot are immutable. Overlapping requests cannot decrease duration or
      // add the same action twice. Duration cannot exceed elapsed server time.
      const accepted = await client.query(`insert into analytics_visits (id, visitor_id, session_id, page, device, browser, source, ip, country_code, country, region, city, isp, geo_status, channel, traffic)
        values ($1,$2,$3,$4,$5,$6,$7,$9::inet,$10,$11,$12,$13,$14,$15,
          (select code from analytics_channels where code=$16 and enabled), $17) on conflict (id) do update set
        active_ms = greatest(analytics_visits.active_ms, least($8::integer, greatest(0, floor(extract(epoch from (clock_timestamp() - analytics_visits.started_at)) * 1000))::bigint)),
        last_seen_at = greatest(analytics_visits.last_seen_at, clock_timestamp())
        where analytics_visits.visitor_id = excluded.visitor_id and analytics_visits.session_id = excluded.session_id and analytics_visits.page = excluded.page
        returning id`, [input.visitId, input.visitorId, input.sessionId, input.page, input.device, input.browser, input.source, input.activeMs,
        network?.ip ?? null, network?.countryCode ?? null, network?.country ?? null, network?.region ?? null, network?.city ?? null, network?.isp ?? null, network?.geoStatus ?? 'unknown', input.channel ?? null, traffic]);
      if (accepted.rows.length && input.actions.length) {
        await client.query(`insert into analytics_actions (id, visit_id, name, reference_app_id, reference_plan_id, standard_product_id, feature, search_term, search_empty)
          select action.id::uuid, $1::uuid, action.name, action.reference->>'appId', action.reference->>'planId', action."standardProductId"::bigint,
            action.feature, action.search->>'term', (action.search->>'empty')::boolean
          from jsonb_to_recordset($2::jsonb) as action(id text, name text, reference jsonb, "standardProductId" text, feature text, search jsonb)
          where action."standardProductId" is null or exists (
            select 1 from standard_products p where p.id = action."standardProductId"::bigint
          )
          on conflict (id) do nothing`, [input.visitId, JSON.stringify(input.actions)]);
      }
      await client.query('commit');
    } catch (error) { await client.query('rollback'); throw error; } finally { client.release(); }
  }

  async summary(query: AnalyticsQuery) {
    const period = analyticsPeriod(query.days);
    const traffic = query.traffic ?? 'normal';
    const result = await this.reportQuery(`with visits as materialized (${enrichedVisits}), actions as materialized (
        select a.*, v.visitor_id, v.session_id, v.channel from analytics_actions a join analytics_visits v on v.id = a.visit_id
        where a.created_at >= $1::timestamptz and a.created_at < $2::timestamptz and ${reportableVisit}
      ), search_terms as (
        select search_term as term, count(*)::integer as count, count(distinct visitor_id)::integer as visitors,
          count(*) filter (where search_empty)::integer as empty
        from actions where search_term is not null group by search_term
      ), visit_usage as (
        select visitor_id, count(*)::integer as page_views, sum(active_ms)::double precision as active_ms, max(last_seen_at) as last_seen_at
        from visits group by visitor_id
      ), action_usage as (
        select visitor_id, count(*)::integer as actions, max(created_at) as last_seen_at from actions group by visitor_id
      ), daily as (
        select (started_at at time zone 'Asia/Shanghai')::date as day, count(*)::integer as pv, count(distinct visitor_id)::integer as uv, count(distinct session_id)::integer as sessions
        from visits group by 1
      ), channel_activity as (
        select channel, visitor_id, session_id, 1 as pv, 0 as product_view, false as outbound from visits
        union all
        select channel, visitor_id, session_id, 0, (name = 'product_view')::integer,
          name in ('outbound', 'assistant_outbound') from actions
      ), days as (select generate_series(($1::timestamptz at time zone 'Asia/Shanghai')::date, ($2::timestamptz at time zone 'Asia/Shanghai')::date - 1, interval '1 day')::date as day)
      select jsonb_build_object(
        'overview', (select jsonb_build_object('pageViews', count(*)::integer, 'visitors', count(distinct visitor_id)::integer, 'sessions', count(distinct session_id)::integer, 'avgActiveMs', coalesce(round(avg(active_ms)),0)::integer, 'actions', (select count(*)::integer from actions)) from visits),
        'trend', (select coalesce(jsonb_agg(jsonb_build_object('date', to_char(days.day,'YYYY-MM-DD'), 'pageViews', coalesce(daily.pv,0), 'visitors', coalesce(daily.uv,0), 'sessions', coalesce(daily.sessions,0)) order by days.day), '[]'::jsonb) from days left join daily using(day)),
        'pages', (select coalesce(jsonb_agg(row order by row.count desc, row.key), '[]'::jsonb) from (select page as key, count(*)::integer as count, count(distinct visitor_id)::integer as visitors, coalesce(round(avg(active_ms)),0)::integer as "avgActiveMs" from visits group by page) row),
        'devices', (select coalesce(jsonb_agg(row order by row.count desc, row.key), '[]'::jsonb) from (select device as key, count(*)::integer as count from visits group by device) row),
        'browsers', (select coalesce(jsonb_agg(row order by row.count desc, row.key), '[]'::jsonb) from (select browser as key, count(*)::integer as count from visits group by browser) row),
        'sources', (select coalesce(jsonb_agg(row order by row.count desc, row.key), '[]'::jsonb) from (select source as key, count(*)::integer as count from visits group by source) row),
        'channels', (select coalesce(jsonb_agg(row order by row.visitors desc, row.channel nulls last), '[]'::jsonb) from (
          select a.channel, c.name as "channelName", count(distinct a.visitor_id)::integer as visitors,
            count(distinct a.session_id)::integer as sessions, sum(a.pv)::integer as "pageViews",
            sum(a.product_view)::integer as "productViews",
            count(distinct a.visitor_id) filter (where a.outbound)::integer as "outboundVisitors"
          from channel_activity a left join analytics_channels c on c.code = a.channel group by a.channel, c.name
        ) row),
        'countries', ${geographicDistribution("coalesce(country, '未知')")},
        'regions', ${geographicDistribution("case when region is null then '未知' else concat_ws(' / ', country, region) end")},
        'cities', ${geographicDistribution("case when city is null then '未知' else concat_ws(' / ', country, region, city) end")},
        'isps', ${geographicDistribution("coalesce(isp, '未知')")},
        'actions', (select coalesce(jsonb_agg(row order by row.count desc, row.key), '[]'::jsonb) from (select name as key, count(*)::integer as count, count(distinct visitor_id)::integer as visitors from actions group by name) row),
        'searchTerms', (select coalesce(jsonb_agg(row order by row.count desc, row.term), '[]'::jsonb) from (
          select * from search_terms order by count desc, term limit 20
        ) row),
        'emptySearchTerms', (select coalesce(jsonb_agg(row order by row.empty desc, row.count desc, row.term), '[]'::jsonb) from (
          select * from search_terms where empty > 0 order by empty desc, count desc, term limit 20
        ) row),
        'visitorRanking', (select coalesce(jsonb_agg(row order by row.actions desc, row."pageViews" desc, row."activeMs" desc, row."visitorId"), '[]'::jsonb) from (
          select visitor_id as "visitorId", coalesce(v.page_views, 0) as "pageViews", coalesce(a.actions, 0) as actions,
            coalesce(v.active_ms, 0) as "activeMs", greatest(v.last_seen_at, a.last_seen_at) as "lastSeenAt"
          from visit_usage v full join action_usage a using (visitor_id)
          order by actions desc, "pageViews" desc, "activeMs" desc, "visitorId" limit 20
        ) row),
        'reference', jsonb_build_object(
          'opens', (select count(*)::integer from actions where name = 'reference_open'),
          'visitors', (select count(distinct visitor_id)::integer from actions where name = 'reference_open'),
          'products', (select coalesce(jsonb_agg(row order by row.count desc, row.key), '[]'::jsonb) from (
            select reference_app_id as key, count(*)::integer as count, count(distinct visitor_id)::integer as visitors
            from actions where name = 'reference_product' group by reference_app_id
          ) row),
          'plans', (select coalesce(jsonb_agg(row order by row.count desc, row."appId", row."planId"), '[]'::jsonb) from (
            select reference_app_id as "appId", reference_plan_id as "planId", count(*)::integer as count, count(distinct visitor_id)::integer as visitors
            from actions where name = 'reference_plan_select' group by reference_app_id, reference_plan_id
            order by count desc, reference_app_id, reference_plan_id limit 20
          ) row)
        )
      ) as data`, [period.start, period.end, traffic, JSON.stringify(await this.cachedNetworks(period.start, period.end, traffic))]);
    return { ...result.rows[0].data, period };
  }

  async visits(query: AnalyticsQuery) {
    const period = analyticsPeriod(query.days);
    const result = await this.reportQuery<{ data: { total: number; items: AnalyticsVisit[] } }>(`with page as materialized (
        select v.* from analytics_visits v
        where v.started_at >= $1::timestamptz and v.started_at < $2::timestamptz and ${reportableVisit}
        order by v.started_at desc, v.id desc limit $4 offset $5
      )
      select jsonb_build_object('total', (select count(*)::integer from analytics_visits v
        where v.started_at >= $1::timestamptz and v.started_at < $2::timestamptz and ${reportableVisit}),
        'items', (select coalesce(jsonb_agg(row order by row."startedAt" desc, row.id desc), '[]'::jsonb) from (
        select v.id, v.visitor_id as "visitorId", v.session_id as "sessionId", v.page, v.device, v.browser, v.source, v.channel, v.traffic, v.active_ms as "activeMs", v.started_at as "startedAt", v.last_seen_at as "lastSeenAt",
        host(v.ip) as ip, v.country_code as "countryCode", v.country, v.region, v.city, v.isp, v.geo_status as "geoStatus", false as "geoFromCache",
        (select count(*)::integer from analytics_actions a where a.visit_id = v.id and a.created_at < $2::timestamptz) as actions
        from page v
      ) row)) as data`, [period.start, period.end, query.traffic ?? 'normal', query.limit, (query.page - 1) * query.limit]);
    const data = result.rows[0].data;
    const addresses = [...new Set(data.items.flatMap(visit =>
      visit.ip && (visit.geoStatus === 'unknown' || visit.geoStatus === 'unavailable') ? [visit.ip] : []))];
    const cached = new Map((this.network && addresses.length ? await this.network.cached(addresses) : []).map(network => [network.ip, network]));
    const items = data.items.map(visit => {
      const supplement = visit.geoStatus === 'unknown' || visit.geoStatus === 'unavailable' ? cached.get(visit.ip) : undefined;
      if (!supplement) return visit;
      return { ...visit, countryCode: visit.countryCode ?? supplement.countryCode, country: visit.country ?? supplement.country,
        region: visit.region ?? supplement.region, city: visit.city ?? supplement.city, isp: visit.isp ?? supplement.isp,
        geoStatus: 'resolved' as const, geoFromCache: true };
    });
    return { ...data, items, page: query.page, pageSize: query.limit, period };
  }
}

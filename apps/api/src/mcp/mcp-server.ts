import { HttpException } from '@nestjs/common';
import { createRequire } from 'node:module';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { McpServer as McpServerInstance, CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { MEMBERSHIP_GROUPS } from '@price-comparison/catalog/membership-policy';
import { isFilterableProductTag, PRODUCT_TAG_RULES } from '@price-comparison/catalog/product-tag-policy';
import { MAX_DURATION_DAYS } from '@price-comparison/catalog/purchase-attributes';
import { CatalogService } from '../catalog/catalog.service.js';
import { McpAccess } from './mcp-access.js';

const require = createRequire(import.meta.url);
// Avoid the SDK ESM loader stall in Windows tsx watch.
const { McpServer } = require('@modelcontextprotocol/server') as typeof import('@modelcontextprotocol/server');
const { NodeStreamableHTTPServerTransport } = require('@modelcontextprotocol/node') as typeof import('@modelcontextprotocol/node');

const snapshotWarning = 'Prices and stock are captured snapshots, not live guarantees. Compare only the same currency and duration; check quantity, priceStatus, stale and capture/verification times before recommending a purchase.';
const id = z.string().regex(/^[1-9][0-9]{0,18}$/u).refine(value => BigInt(value) < 2n ** 63n, 'Invalid product ID');
const currency = z.string().regex(/^[A-Z]{3}$/u);
const money = z.string().regex(/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$/u);
const days = z.number().positive().max(MAX_DURATION_DAYS);
const tag = z.strictObject({
  name: z.enum(Object.keys(PRODUCT_TAG_RULES).filter(name => PRODUCT_TAG_RULES[name]!.filterable !== false) as [string, ...string[]]),
  value: z.union([
    z.string().trim().min(1).max(250),
    days,
    z.strictObject({ kind: z.literal('range'), min: days, max: days }),
    z.strictObject({ kind: z.enum(['min', 'max', 'approx']), days }),
    z.strictObject({ kind: z.literal('permanent') }),
  ]),
}).refine(isFilterableProductTag, 'Invalid tag field or value');
const filters = {
  currency: currency.optional(),
  priceMin: money.optional(),
  quantity: z.number().int().min(1).max(2147483647).optional().describe('Only verified checkouts for exactly this many units.'),
  priceMax: money.optional(),
  tags: z.array(tag).max(50).optional(),
  membershipKinds: z.array(z.enum(MEMBERSHIP_GROUPS)).min(1).max(MEMBERSHIP_GROUPS.length).optional()
    .describe('ChatGPT Team/Premium and Claude Team Standard/Premium use team_owner (subscription-protected owner account), team_seat (subscription-protected member seat), team_rotating (rotating or fixed-time temporary access), and team_non_rotating (explicit long-lived/non-rotating access). Other AI memberships use account, top_up, top_up_half_price, rental or short_term. Select both top_up and top_up_half_price for all top-ups. unclassified selects offers without a valid classification. Explicit groups override newcomer scope.'),
  newcomer: z.boolean().optional()
    .describe('When true, ChatGPT Team/Premium and Claude Team Standard/Premium must be team_owner or team_seat; other AI memberships must be account, top_up or top_up_half_price. Non-AI products are unaffected. No fallback to other categories.'),
};
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

const comparisonScope = {
  ...filters, currency: currency.default('CNY'), quantity: filters.quantity.unwrap().default(1),
};

function priceChange(first: string, last: string) {
  const scale = Math.max(first.split('.')[1]?.length ?? 0, last.split('.')[1]?.length ?? 0);
  const units = (price: string) => {
    const [whole, fraction = ''] = price.split('.');
    return BigInt(whole + fraction.padEnd(scale, '0'));
  };
  const delta = units(last) - units(first);
  if (!scale) return delta.toString();
  const digits = (delta < 0n ? -delta : delta).toString().padStart(scale + 1, '0');
  return `${delta < 0n ? '-' : ''}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function createServer(catalog: CatalogService, requestId: unknown, metrics: { outcome: string; count: number; bytes: number }): McpServerInstance {
  async function toolResult(load: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
    try {
      const data = await load();
      const structuredContent = { ...data, snapshotWarning };
      const text = JSON.stringify(structuredContent);
      const result: CallToolResult = { content: [{ type: 'text', text }], structuredContent };
      metrics.bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: requestId, result }));
      if (metrics.bytes > 256 * 1024 || Buffer.byteLength(text) > 128 * 1024) {
        metrics.outcome = 'too_large';
        return toolError('Result too large. Narrow the filters or reduce the page size.');
      }
      const rows = data.items ?? data.offers ?? data.points;
      metrics.count = Array.isArray(rows) ? rows.length : Number(data.offerCount ?? 0);
      metrics.outcome = metrics.count ? 'ok' : 'empty';
      return result;
    } catch (error) {
      const invalid = error instanceof HttpException && error.getStatus() === 400;
      metrics.outcome = invalid ? 'invalid_filters' : 'unavailable';
      return toolError(invalid ? 'Invalid catalog filters.' : 'Catalog data is unavailable. Try again later.');
    }
  }
  const server = new McpServer({ name: 'price-comparison', version: '1.0.0' }, { maxToolInputElements: 200 });
  server.registerTool('search_products', {
    description: `Search public products with cursor pagination. Use get_product_offers for full paginated quotes. ${snapshotWarning}`,
    annotations,
    inputSchema: z.strictObject({
      q: z.string().max(500).optional(),
      platform: z.string().max(100).optional(),
      cursor: z.string().max(2048).optional(),
      limit: z.number().int().min(1).max(50).default(20),
      ...filters,
    }),
  }, input => toolResult(async () => {
    const page = await catalog.getCatalog(input);
    return {
      items: page.items.map(({ id, name, platform, membershipGroups, standardProductId, shopCount, productCount, latestCapturedAt }) =>
        ({ id, name, platform, membershipGroups, standardProductId, shopCount, productCount, latestCapturedAt })),
      total: page.total, nextCursor: page.nextCursor ?? null,
      nextExpiryAt: page.nextExpiryAt, appliedQuery: page.appliedQuery,
    };
  }));
  server.registerTool('get_product_offers', {
    description: `Get complete public offers, not search previews. detailPage is zero-based (0 to 1000); pageSize is 1 to 50. Price filters default to CNY when currency is omitted. ${snapshotWarning}`,
    annotations,
    inputSchema: z.strictObject({
      standardProductId: id,
      detailPage: z.number().int().min(0).max(1000).default(0),
      pageSize: z.number().int().min(1).max(50).default(20),
      offerSort: z.enum(['price', 'priceDesc', 'updated']).optional(),
      ...filters,
    }),
  }, ({ standardProductId, detailPage, pageSize, ...filters }) => toolResult(async () => {
    const product = await catalog.getProduct(standardProductId);
    if (!product || product.mergedIntoId) throw new Error('Unavailable product');
    const publicProduct = ({ id, name, platform, kind }: typeof product) => ({ id, name, platform, kind });
    const page = await catalog.getCatalog({
      standardProductId, detailKind: 'offers', detailPage, detailPageSize: pageSize, limit: 1, ...filters,
    });
    const item = page.items[0];
    const detail = item?.detail;
    if (item && detail?.kind !== 'offers') throw new Error('Missing offer detail');
    return {
      product: publicProduct(product),
      offers: detail?.kind === 'offers' ? detail.entries : [],
      page: detailPage, pageSize, total: detail?.total ?? 0,
      nextPage: detail && (detailPage + 1) * pageSize < detail.total ? detailPage + 1 : null,
      nextExpiryAt: page.nextExpiryAt,
    };
  }));
  server.registerTool('get_price_history', {
    description: `Get 30 days of verified daily unit prices, optionally restricted to a source productId or membershipKinds. With quantity, match the current minimum's specification, checkout tags, current category and payment method. Missing evidence leaves gaps. Without quantity, daily minima can span different purchase conditions. Categories use current features, with unclassified for unknown AI memberships. Currency defaults to CNY. ${snapshotWarning}`,
    annotations,
    inputSchema: z.strictObject({ standardProductId: id, productId: id.optional(), currency: currency.default('CNY'),
      membershipKinds: filters.membershipKinds, newcomer: filters.newcomer, quantity: filters.quantity, tags: filters.tags }),
  }, ({ standardProductId, productId, currency, tags, ...scope }) => toolResult(async () => {
    const history = await catalog.getPriceHistory(standardProductId, productId, currency, { ...scope, tag: tags });
    if (!history) throw new Error('Unavailable product');
    return { ...history };
  }));
  server.registerTool('compare_offers', {
    description: `Compare verified offers by price for one product with identical currency, quantity, exact duration in days and supplied purchase filters. unitPremium is the unit price above the cheapest match. Check remaining differences in tags and payment methods. ${snapshotWarning}`,
    annotations,
    inputSchema: z.strictObject({ ...comparisonScope, standardProductId: id, durationDays: days,
      limit: z.number().int().min(2).max(10).default(3), tags: z.array(tag).max(49).optional()
        .refine(tags => !tags?.some(item => item.name === 'duration'), 'Use durationDays') }),
  }, ({ standardProductId, durationDays, limit, tags = [], ...scope }) => toolResult(async () => {
    const conditions = { ...scope, tags: [...tags, { name: 'duration', value: durationDays }] };
    const page = await catalog.getCatalog({ ...conditions, standardProductId, detailKind: 'offers',
      detailPage: 0, detailPageSize: limit, offerSort: 'price', limit: 1 });
    const detail = page.items[0]?.detail;
    if (page.items.length && detail?.kind !== 'offers') throw new Error('Missing offer detail');
    const offers = detail?.kind === 'offers' ? detail.entries : [];
    const lowest = offers[0]?.price;
    return { standardProductId, conditions, total: detail?.total ?? 0, nextExpiryAt: page.nextExpiryAt,
      offers: offers.map(offer => ({ ...offer, unitPremium: lowest && offer.price ? priceChange(lowest, offer.price) : null })) };
  }));
  server.registerTool('get_price_summary', {
    description: `Current verified minimum checkout total, offer and shop counts, and first and last available daily unit-price minima over 30 days. unitChange is last minus first, null with fewer than two days. Missing days are gaps, not zero. Set duration using tags. ${snapshotWarning}`,
    annotations, inputSchema: z.strictObject({ ...comparisonScope, standardProductId: id }),
  }, ({ standardProductId, ...scope }) => toolResult(async () => {
    const { currency, tags, ...filters } = scope;
    const history = await catalog.getPriceHistory(standardProductId, undefined, currency, { ...filters, tag: tags });
    if (!history) throw new Error('Unavailable product');
    const page = await catalog.getCatalog({ ...scope, standardProductId, limit: 1 });
    const item = page.items[0];
    const points = [...history.points].sort((left, right) => left.date.localeCompare(right.date));
    return { standardProductId, conditions: scope, minimumTotal: item?.minPrice ?? null, shopCount: item?.shopCount ?? 0,
      offerCount: item?.productCount ?? 0, nextExpiryAt: page.nextExpiryAt, history: {
        startDate: history.startDate, endDate: history.endDate, observedDays: points.length,
        first: points[0] ?? null, last: points.at(-1) ?? null,
        unitChange: points.length > 1 ? priceChange(points[0]!.price, points.at(-1)!.price) : null,
      } };
  }));
  return server;
}

function publicOrigin(): string | undefined {
  try {
    const url = new URL(process.env.PUBLIC_SITE_URL ?? '');
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
      ? url.origin : undefined;
  } catch { return undefined; }
}

function rpcError(message: string) {
  return { jsonrpc: '2.0', id: null, error: { code: -32000, message } };
}

export function registerMcpEndpoint(app: NestFastifyApplication): void {
  const fastify = app.getHttpAdapter().getInstance();
  const catalog = app.get(CatalogService);
  const access = app.get(McpAccess);
  const allowedOrigin = publicOrigin();
  const active = new Map<McpServerInstance, () => void>();
  // Fastify finishes in-flight HTTP handlers before this final drain and database shutdown.
  fastify.addHook('onClose', async () => { await access.beforeApplicationShutdown(); });
  fastify.addHook('preClose', async () => {
    await Promise.all([...active].map(async ([server, disconnect]) => {
      disconnect();
      await server.close();
    }));
  });
  fastify.all('/v1/mcp', {
    bodyLimit: 64 * 1024,
    logLevel: 'silent',
    onRequest: async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const origin = request.headers.origin;
      if (origin !== undefined && (!allowedOrigin || origin !== allowedOrigin)) {
        return reply.code(403).send(rpcError('Forbidden origin.'));
      }
      try {
        const key = await access.authenticate(request.headers.authorization);
        await access.admitKey(key.id, key.requestsPerMinute, reply);
      } catch (error) {
        const status = error instanceof HttpException ? error.getStatus() : 503;
        if (status === 401) reply.header('WWW-Authenticate', 'Bearer');
        return reply.code(status).send(rpcError(status === 401 ? 'Unauthorized.'
          : status === 429 ? 'Too many requests.' : 'Request unavailable.'));
      }
    },
    errorHandler: (error, _request, reply) => {
      const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
      void reply.code(status).header('Cache-Control', 'no-store').send(rpcError('Invalid MCP request.'));
    },
  }, async (request, reply) => {
    if (request.method !== 'POST') return reply.code(405).header('Allow', 'POST').send(rpcError('Method not allowed.'));
    // One request per transport keeps authentication and protocol state isolated.
    if (Array.isArray(request.body)) return reply.code(400).send(rpcError('Batch requests are not supported.'));
    const body = request.body as { id?: unknown; method?: unknown; params?: { name?: unknown } } | null;
    const metrics = { outcome: 'invalid_arguments', count: 0, bytes: 0 };
    const started = performance.now();
    const server = createServer(catalog, body?.id, metrics);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    let closing: Promise<void> | undefined;
    const close = () => {
      active.delete(server);
      return closing ??= server.close();
    };
    active.set(server, () => reply.raw.destroy());
    reply.raw.once('close', () => { void close().catch(() => {}); });
    try {
      await server.connect(transport);
      // Fastify consumed the body; the SDK must receive it explicitly.
      for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) reply.raw.setHeader(name, value);
      }
      reply.hijack();
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch {
      if (!reply.raw.headersSent && !reply.raw.destroyed) {
        reply.raw.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        reply.raw.end(JSON.stringify(rpcError('MCP service unavailable.')));
      } else if (!reply.raw.writableEnded) reply.raw.destroy();
    } finally {
      if (body?.method === 'tools/call') {
        const name = body.params?.name;
        const tool = typeof name === 'string' && ['search_products', 'get_product_offers', 'get_price_history',
          'compare_offers', 'get_price_summary'].includes(name) ? name : 'unknown';
        fastify.log.info({ event: 'mcp.tool', tool, ...metrics, durationMs: Math.round(performance.now() - started) });
      }
      await close();
    }
  });
}

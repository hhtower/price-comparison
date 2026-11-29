import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { createServer, loadConfigFromFile, type ViteDevServer } from 'vite';
import { registerPublicPages } from '../src/seo/public-pages.js';

test('Vite serves resource documents through the API instead of the SPA fallback', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'price-resource-proxy-'));
  const adapter = new FastifyAdapter();
  const backend = adapter.getInstance();
  let vite: ViteDevServer | undefined;
  t.after(async () => {
    await vite?.close();
    await backend.close();
    assert.equal(dirname(cacheDir), resolve(tmpdir()));
    assert.ok(basename(cacheDir).startsWith('price-resource-proxy-'));
    await rm(cacheDir, { recursive: true, force: true });
  });
  const requests: string[] = [];
  backend.addHook('onRequest', async request => { requests.push(request.url); });
  registerPublicPages(adapter, {
    template: '<html><head><title>API</title></head><body><div id="root"></div></body></html>',
    getCatalog: async () => ({ items: [], total: 0, platformFacets: [] }),
    getProducts: async () => ({ items: [] }), getProduct: async () => null,
    getOfficialReference: async () => ({ apps: [], updatedAt: null, exchangeDate: null }),
  });
  backend.get('/v1/catalog', async () => ({ from: 'existing-api-proxy' }));
  backend.get('/health', async () => ({ ok: true }));
  const target = await backend.listen({ host: '127.0.0.1', port: 0 });
  const loaded = await loadConfigFromFile({ command: 'serve', mode: 'test' },
    fileURLToPath(new URL('../../web/vite.config.js', import.meta.url)));
  assert.ok(loaded);
  // Keep the real route matchers and rewrites, replacing only the backend address.
  const proxy = Object.fromEntries(Object.entries(loaded.config.server?.proxy ?? {})
    .map(([path, options]) => [path, { ...(typeof options === 'string' ? {} : options), target }]));
  vite = await createServer({
    ...loaded.config, configFile: false, cacheDir, logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { ...loaded.config.server, host: '127.0.0.1', port: 0, hmr: false, watch: null, proxy },
  });
  await vite.listen();
  const address = vite.httpServer!.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  for (const path of ['/resources', '/resources?utm_source=test', '/resources/methodology']) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    const html = await response.text();
    assert.match(html, /<body class="resource-document">/, path);
    assert.match(html, /进入比价首页/, path);
    assert.doesNotMatch(html, /\/src\/main\.jsx|\/@vite\/client/, path);
  }
  const slash = await fetch(origin + '/resources/', { redirect: 'manual' });
  assert.equal(slash.status, 308);
  assert.equal(slash.headers.get('location'), '/resources');
  for (const path of ['/resources/prices/chatgpt', '/resources/prices/claude', '/resources/prices/gemini']) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 503, path);
    assert.match(response.headers.get('x-robots-tag')!, /noindex/);
    assert.match(await response.text(), /官方价格暂时不可用/);
  }
  assert.equal((await fetch(origin + '/resources/missing')).status, 404);
  for (const path of ['/', '/tools', '/resources-other']) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /\/src\/main\.jsx/);
    assert.ok(!requests.includes(path), 'existing SPA paths stay in Vite');
  }
  const css = await fetch(origin + '/assets/resources.css');
  assert.equal(css.status, 200);
  assert.match(await css.text(), /\.resource-header/);
  assert.ok(!requests.includes('/assets/resources.css'));
  assert.deepEqual(await (await fetch(origin + '/api/catalog')).json(), { from: 'existing-api-proxy' });
  assert.deepEqual(await (await fetch(origin + '/health')).json(), { ok: true });
});

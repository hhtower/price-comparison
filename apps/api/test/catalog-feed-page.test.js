import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { fileURLToPath } from 'node:url';
import { registerStaticAssets } from '../src/seo/static-assets.js';
import { catalogFeedSchema } from '../src/platforms/catalog-json-v1.js';
import { z } from 'zod';

test('merchant guide serves a self-contained, copyable protocol without requiring GitHub', async t => {
  const server = new FastifyAdapter().getInstance();
  registerStaticAssets(server, fileURLToPath(new URL('../../web/public/', import.meta.url)));
  t.after(() => server.close());
  const response = await server.inject('/assets/access/catalog-feed.html');
  assert.equal(response.statusCode, 200);
  assert.match(response.headers['content-type'], /^text\/html/);
  const dom = new JSDOM(response.body);
  t.after(() => dom.window.close());
  const document = dom.window.document;
  assert.equal(document.querySelector('h1').textContent, '标准采集协议 v1');
  assert.equal(document.querySelectorAll('a[download]').length, 1);
  assert.ok(!document.body.textContent.includes('JSON Schema'));
  assert.ok(!document.body.textContent.includes('AI Agent'));
  assert.equal(document.querySelector('.protocol-actions').children.length, 2);
  assert.equal(document.querySelectorAll('script').length, 1);
  assert.equal(document.querySelector('script').getAttribute('src'), '/assets/catalog-feed.js');
  assert.ok(document.getElementById('copy-protocol'));
  assert.equal(document.querySelectorAll('a[href*="github"]').length, 0);
  const example = JSON.parse(document.querySelector('pre[aria-label="商品目录响应示例"]').textContent);
  assert.equal(catalogFeedSchema.safeParse(example).success, true);
  const protocol = await server.inject('/assets/access/catalog-feed.txt');
  assert.equal(protocol.statusCode, 200);
  assert.match(protocol.headers['content-type'], /^text\/plain/);
  const examples = [...protocol.body.matchAll(/```json\n([\s\S]*?)\n```/g)];
  assert.ok(examples.length);
  for (const [, json] of examples) assert.equal(catalogFeedSchema.safeParse(JSON.parse(json)).success, true);
  const schema = z.toJSONSchema(catalogFeedSchema, { io: 'input' });
  for (const key of [...Object.keys(schema.properties), ...Object.keys(schema.properties.items.items.properties)]) {
    assert.ok(protocol.body.includes(key), `copy document omits ${key}`);
    assert.ok(document.body.textContent.includes(key), `page omits ${key}`);
  }
  for (const link of document.querySelectorAll('nav a')) {
    assert.ok(document.querySelector(link.getAttribute('href')), 'navigation target exists');
  }
  for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
    const css = await server.inject(link.getAttribute('href'));
    assert.equal(css.statusCode, 200);
    assert.match(css.headers['content-type'], /^text\/css/);
  }
});

for (const failure of [null, 'network', 'clipboard', 'html']) {
  test(`copy action copies the entire protocol or reports ${failure ?? 'success'} honestly`, async t => {
    const html = await readFile(new URL('../../web/public/assets/access/catalog-feed.html', import.meta.url), 'utf8');
    const text = await readFile(new URL('../../web/public/assets/access/catalog-feed.txt', import.meta.url), 'utf8');
    const script = await readFile(new URL('../../web/public/assets/catalog-feed.js', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
    t.after(() => dom.window.close());
    const copied = [];
    dom.window.fetch = async () => {
      if (failure === 'network') throw new Error('offline');
      return { ok: true, text: async () => failure === 'html' ? '<html>error</html>' : text };
    };
    Object.defineProperty(dom.window.navigator, 'clipboard', { value: { writeText: async value => {
      if (failure === 'clipboard') throw new Error('denied');
      copied.push(value);
    } } });
    dom.window.eval(script);
    const button = dom.window.document.getElementById('copy-protocol');
    assert.equal(button.hidden, false);
    button.click();
    assert.equal(button.disabled, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(button.disabled, false);
    const status = dom.window.document.getElementById('copy-status').textContent;
    if (failure) {
      assert.deepEqual(copied, []);
      assert.equal(status, '复制失败，请下载协议');
    } else {
      assert.deepEqual(copied, [text]);
      assert.equal(status, '已复制');
    }
  });
}

test('navigation follows scroll, reverse scroll, bottom, anchor and layout changes', async t => {
  const html = await readFile(new URL('../../web/public/assets/access/catalog-feed.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../../web/public/assets/catalog-feed.js', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const { window } = dom;
  const sections = [...window.document.querySelectorAll('.doc-section')];
  let positions = [300, 800, 2200, 2800], scrollY = 0, frame;
  Object.defineProperty(window, 'scrollY', { get: () => scrollY });
  Object.defineProperty(window, 'innerHeight', { value: 800 });
  Object.defineProperty(window.document.documentElement, 'scrollHeight', { value: 3500 });
  window.requestAnimationFrame = callback => { frame = callback; return 1; };
  sections.forEach((section, index) => {
    section.style.scrollMarginTop = '105px';
    section.getBoundingClientRect = () => ({ top: positions[index] - scrollY });
  });
  window.eval(script);
  const selected = () => [...window.document.querySelectorAll('.page-nav [aria-current="location"]')]
    .map(link => link.getAttribute('href'));
  const change = type => { window.dispatchEvent(new window.Event(type)); frame(); };
  assert.deepEqual(selected(), ['#request']);
  scrollY = 900; change('scroll');
  assert.deepEqual(selected(), ['#response']);
  scrollY = 2300; change('scroll');
  assert.deepEqual(selected(), ['#pricing']);
  scrollY = 0; change('scroll');
  assert.deepEqual(selected(), ['#request']);
  positions[3] = 3300;
  scrollY = 2700; change('scroll');
  assert.deepEqual(selected(), ['#sync']);
  scrollY = 2095; change('hashchange');
  assert.deepEqual(selected(), ['#pricing']);
  scrollY = 2050;
  sections[0].style.scrollMarginTop = '146px';
  change('resize');
  assert.deepEqual(selected(), ['#response']);
  positions[2] = 2100;
  window.document.querySelector('details').dispatchEvent(new window.Event('toggle'));
  frame();
  assert.deepEqual(selected(), ['#pricing']);
});

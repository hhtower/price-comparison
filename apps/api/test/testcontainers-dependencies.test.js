import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const containerRequire = createRequire(require.resolve('testcontainers'));
const tarFs = containerRequire('tar-fs');
const tar = containerRequire('tar-stream');

async function archiveFiles(directory, options) {
  const extract = tar.extract();
  const files = new Map();
  extract.on('entry', (header, stream, next) => {
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('error', next);
    stream.on('end', () => {
      if (header.type === 'file') files.set(header.name, Buffer.concat(chunks).toString());
      next();
    });
  });
  await pipeline(tarFs.pack(directory, options), extract);
  return files;
}

test('testcontainers archive dependencies preserve directory contents and selected entries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'testcontainers-archive-'));
  try {
    for (const name of ['nested', 'skip', '.hidden']) await mkdir(join(directory, name));
    const fixture = [
      ['one.txt', 'one'], ['nested/two.json', '{"two":2}'],
      ['skip/skip.txt', 'skip'], ['.hidden/hidden.txt', 'hidden'],
    ];
    for (const [name, content] of fixture) await writeFile(join(directory, name), content);
    const full = await archiveFiles(directory);
    for (const [name, content] of fixture) assert.equal(full.get(name), content);
    const filtered = await archiveFiles(directory, {
      entries: ['one.txt'], map: header => ({ ...header, name: 'selected/' + header.name }),
    });
    assert.deepEqual([...filtered.entries()], [['selected/one.txt', 'one']]);
  } finally {
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep)
      && basename(directory).startsWith('testcontainers-archive-'));
    await rm(directory, { recursive: true, force: true });
  }
});

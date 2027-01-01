import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { parseRelease, checkRelease, downloadRelease, releases } from '../src/main/updates.cjs';

const name = 'MokeStudio-v1.4.14-win32-x64-update.exe';
const bytes = Buffer.from('sample release');
const asset = {
  name, state: 'uploaded', size: bytes.length,
  digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  browser_download_url: releases + '/download/v1.4.14/' + name
};
const metadata = { tag_name: 'v1.4.14', assets: [asset] };
const release = parseRelease(metadata, '1.4.9');

test('checks the official stable release and compares all three version components numerically', async () => {
  const fetch = async url => {
    assert.equal(url, 'https://api.github.com/repos/ISHAOHAO/MokeStudio/releases/latest');
    return Response.json(metadata);
  };
  assert.equal((await checkRelease(fetch, '1.4.9')).version, '1.4.14');
  assert.equal(parseRelease(metadata, '1.4.14'), null);
  assert.equal(parseRelease(metadata, '1.5.0'), null);
  assert.equal(parseRelease(metadata, '2.0.0'), null);
  for (const patch of [{ draft: true }, { prerelease: true }, { tag_name: 'v1.4.15-beta' }, { tag_name: 'v1.x.0' }]) {
    assert.throws(() => parseRelease({ ...metadata, ...patch }, '1.4.9'));
  }
  await assert.rejects(checkRelease(async () => new Response('', { status: 403 }), '1.4.9'), /403/);
});

test('a missing, mismatched or unverifiable asset only offers a manual release', () => {
  for (const patch of [{ digest: null }, { digest: 'sha256:00' }, { name: 'other.zip' },
    { browser_download_url: 'https://example.org/update.zip' }, { state: 'new' }, { size: -1 }, { size: 2 ** 30 }]) {
    assert.deepEqual(parseRelease({ ...metadata, assets: [{ ...asset, ...patch }] }, '1.4.9'), { version: '1.4.14' });
  }
  assert.deepEqual(parseRelease({ tag_name: 'v1.4.14' }, '1.4.9'), { version: '1.4.14' });
});

test('streams a verified package, reuses only matching cache, discards broken downloads', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'moke-update-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'update.zip');
  const progress = [];
  const download = data => downloadRelease(async url => {
    assert.equal(url, asset.browser_download_url);
    return new Response(data);
  }, release, file, value => progress.push(value));
  for (const invalid of [bytes.subarray(1), Buffer.alloc(bytes.length), Buffer.alloc(bytes.length + 1)]) {
    await assert.rejects(download(invalid));
    assert.deepEqual(await fs.readdir(dir), []);
  }
  await fs.writeFile(file, Buffer.alloc(bytes.length));
  await download(bytes);
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.equal(progress.at(-1), 100);
  await downloadRelease(() => assert.fail('valid cache should avoid a second download'), release, file);
});

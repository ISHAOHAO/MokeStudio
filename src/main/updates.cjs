'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { spawn } = require('node:child_process');

const repo = 'ISHAOHAO/MokeStudio';
const releases = 'https://github.com/' + repo + '/releases';
const latest = 'https://api.github.com/repos/' + repo + '/releases/latest';
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

function parseRelease(data, current) {
  const tag = data?.tag_name;
  const version = typeof tag === 'string' && tag.startsWith('v') ? tag.slice(1) : '';
  if (data?.draft || data?.prerelease || !versionPattern.test(version) || !versionPattern.test(current)) {
    throw new Error('无法识别正式版本，请查看发布页。');
  }
  const local = current.split('.').map(Number);
  const diff = version.split('.').map((n, i) => Number(n) - local[i]).find(n => n !== 0);
  if (!(diff > 0)) return null;

  const name = 'MokeStudio-' + tag + '-win32-x64-update.exe';
  const url = releases + '/download/' + tag + '/' + name;
  const asset = data.assets?.find(a => a.name === name && a.state === 'uploaded' && a.browser_download_url === url);
  const digest = /^sha256:([a-f0-9]{64})$/i.exec(asset?.digest);
  const size = asset?.size;
  if (!digest || !Number.isSafeInteger(size) || size <= 0 || size > 512 * 1024 * 1024) {
    return { version };
  }
  return { version, size, url, sha256: digest[1].toLowerCase() };
}

async function checkRelease(fetch, current) {
  const response = await fetch(latest, {
    headers: { Accept: 'application/vnd.github+json' },
    credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error('GitHub 返回 HTTP ' + response.status + '，请稍后重试。');
  return parseRelease(await response.json(), current);
}

async function verified(file, release) {
  if ((await fs.promises.lstat(file).catch(() => null))?.size !== release.size) return false;
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === release.sha256;
}

async function downloadRelease(fetch, release, file, progress) {
  if (await verified(file, release)) return;
  const response = await fetch(release.url, { credentials: 'omit', signal: AbortSignal.timeout(15 * 60 * 1000) });
  if (response.status !== 200 || !response.body) throw new Error('下载失败，HTTP ' + response.status);
  const hash = createHash('sha256');
  let received = 0;
  let last = -1;
  const temp = file + '.part';
  try {
    await pipeline(response.body, async function* (chunks) {
      for await (const chunk of chunks) {
        received += chunk.length;
        if (received > release.size) throw new Error('更新包超过声明大小。');
        hash.update(chunk);
        const percent = Math.floor(received * 100 / release.size);
        if (percent !== last) {
          last = percent;
          progress(percent);
        }
        yield chunk;
      }
    }, fs.createWriteStream(temp));
    if (received !== release.size || hash.digest('hex') !== release.sha256) {
      throw new Error('更新包大小或 SHA-256 校验失败，请重新下载。');
    }
    await fs.promises.rename(temp, file);
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
}

// The renderer cannot supply a URL, executable, install directory or script.
// Only quit after the helper has verified and staged the complete new app.
async function prepareInstall({ release, file, executable, restart }) {
  const target = path.dirname(executable);
  const relative = path.relative(target, file);
  if (path.basename(executable) !== '墨刻Studio.exe' || target === path.parse(target).root ||
      (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) {
    throw new Error('请将便携版放在独立目录中，或从发布页手动更新。');
  }
  if (!await verified(file, release)) throw new Error('更新文件已改变，请重新检查并下载。');
  const work = await fs.promises.mkdtemp(path.join(path.dirname(target), 'MokeStudio-backup-'));
  const next = path.join(work, 'new');
  const child = spawn(file, [], {
    cwd: work, stdio: 'ignore',
    env: { ...process.env, MOKE_UPDATE_TARGET: target, MOKE_UPDATE_WORK: work,
      MOKE_UPDATE_VERSION: release.version, MOKE_UPDATE_RESTART: restart ? '1' : '0' }
  });
  let failure;
  child.once('error', err => { failure = err; });
  child.once('exit', () => { failure ||= new Error('更新程序已退出，请查看发布页或重新下载。'); });
  const deadline = Date.now() + 120000;
  try {
    while (!fs.existsSync(path.join(work, 'ready'))) {
      if (failure) throw failure;
      if (Date.now() > deadline) throw new Error('准备更新超时，请检查磁盘空间和写入权限。');
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const pkg = JSON.parse(await fs.promises.readFile(path.join(next, 'resources/app/package.json'), 'utf8'));
    if (pkg.name !== 'moke-studio' || pkg.version !== release.version ||
        !fs.existsSync(path.join(next, '墨刻Studio.exe'))) throw new Error('更新包版本或内容不匹配。');
    const files = new Set(await fs.promises.readdir(next));
    if ((await fs.promises.readdir(target)).some(name => !files.has(name))) {
      throw new Error('程序目录中有其他文件，请将便携版放在独立目录中再更新。');
    }
    if (failure) throw failure;
    await fs.promises.writeFile(path.join(work, 'install'), '');
  } catch (err) {
    await fs.promises.writeFile(path.join(work, 'cancel'), '').catch(() => {});
    throw err;
  } finally {
    child.unref();
  }
}

module.exports = { releases, parseRelease, checkRelease, downloadRelease, prepareInstall };

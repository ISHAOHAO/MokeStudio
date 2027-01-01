import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

/** @type {import('@electron/packager').Options} */
const options = {
  dir: root,
  name: '墨刻 Studio',
  executableName: '墨刻Studio',
  platform: 'win32',
  arch: 'x64',
  electronVersion: pkg.devDependencies.electron.replace(/^[^0-9]*/, ''),
  // Keep previous releases intact when packaging a new version.
  out: process.env.MOKE_PACK_OUT || path.join(root, 'dist', 'v' + pkg.version),
  overwrite: true,
  // Keep the bundled .gfont files and the serialport prebuild on disk. The
  // renderer never gets Node integration; this is only about native binaries.
  asar: false,
  prune: true,
  icon: path.join(root, 'assets', 'icon.ico'),
  appVersion: pkg.version,
  appCopyright: '本地复刻版 · 仅供个人学习使用',
  ignore: [
    /^\/test($|\/)/,
    /^\/scripts($|\/)/,
    /^\/dist($|\/)/,
    /^\/package-lock\.json$/,
    /^\/\.git($|\/)/,
    /^\/\.test-userdata-unused($|\/)/
  ],
  win32metadata: {
    CompanyName: 'Local build',
    ProductName: '墨刻 Studio',
    FileDescription: '墨刻 Studio — GRBL 书写机排版与控制',
    'requested-execution-level': 'asInvoker'
  }
};

// Public releases include only the expected application roots; exclude all
// local font binaries, regardless of their presence in the development copy.
if (process.env.MOKE_PUBLIC_BUILD === '1') {
  options.ignore.push(
    /^\/(?!src(?:\/|$)|assets(?:\/|$)|docs(?:\/|$)|fonts(?:\/|$)|node_modules(?:\/|$)|main\.js$|preload\.js$|README\.md$|LICENSE$|package\.json$)[^/]+/,
    /^\/fonts\/(?!README\.md$).+/i,
    /\.gfont$/i
  );
}
// Allows reproducible offline packaging when an Electron ZIP is already on hand.
if (process.env.ELECTRON_ZIP_DIR) options.electronZipDir = process.env.ELECTRON_ZIP_DIR;

const appPaths = await packager(options);
console.log(appPaths.join('\n'));

// Build the companion update asset only from a font-free public distribution.
if (process.env.MOKE_PUBLIC_BUILD === '1' && process.env.MAKENSIS_EXE) {
  const output = path.resolve(options.out, 'MokeStudio-v' + pkg.version + '-win32-x64-update.exe');
  execFileSync(process.env.MAKENSIS_EXE, [
    '/V2', '/DVERSION=' + pkg.version, '/DSOURCE=' + path.resolve(appPaths[0]),
    '/DOUTPUT=' + output, path.join(root, 'scripts', 'update.nsi')
  ], { stdio: 'inherit', windowsHide: true });
  console.log(output);
}

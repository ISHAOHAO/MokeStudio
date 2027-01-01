import fs from 'node:fs';
import path from 'node:path';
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
  // MOKE_PACK_OUT allows building a new version while the previous packaged
  // app is still open from dist\墨刻 Studio-win32-x64.
  out: process.env.MOKE_PACK_OUT || path.join(root, 'dist'),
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

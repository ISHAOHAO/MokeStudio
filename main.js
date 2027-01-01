'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu, shell, clipboard, screen, net } = require('electron');
const fs = require('fs');
const path = require('path');

const APP_NAME = '墨刻 Studio';
app.setName(APP_NAME);
// Isolated profile for automated verification without touching the user's
// saved session or the instance they already have open.
if (process.env.MOKE_USER_DATA_DIR) app.setPath('userData', path.resolve(process.env.MOKE_USER_DATA_DIR));

const { FontService } = require('./src/main/font-service.cjs');
const { readLegacyMachines } = require('./src/main/legacy.cjs');
const { GrblController } = require('./src/main/grbl-controller.cjs');
const { SerialTransport, listSerialPorts, loadSerialPort } = require('./src/main/serial-transport.cjs');
const { MockGrblTransport } = require('./src/main/mock-transport.cjs');
const { parseDocxBuffer } = require('./src/main/docx.cjs');
const { releases, checkRelease, downloadRelease, prepareInstall } = require('./src/main/updates.cjs');

const canUpdate = app.isPackaged && process.platform === 'win32' && process.arch === 'x64';
const updateFile = path.join(app.getPath('userData'), 'MokeStudio-update.exe');
let release = null;
let updating = false;
let installing = false;
let downloaded = false;
let updateOnExit = false;
let awaitingSave = false;

function deviceInUse() {
  return controller && (controller.job || controller.connected || controller.connecting);
}

let mainWindow = null;
let controller = null;
let fontService = null;
let legacyMachines = [];
let windowClosing = false;

const MACHINE_EVENTS = [
  'state', 'log', 'status', 'firmware', 'settings', 'jobState', 'jobProgress',
  'jobComplete', 'jobError', 'machineError', 'alarm'
];

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function initServices() {
  const userData = app.getPath('userData');
  const fontsDir = path.join(userData, 'fonts');
  fs.mkdirSync(fontsDir, { recursive: true });
  const extraDirs = [];
  for (const dir of ['D:\\奎享雕刻\\gcodeFonts', 'C:\\奎享雕刻\\gcodeFonts']) {
    if (fs.existsSync(dir)) extraDirs.push(dir);
  }
  fontService = new FontService({ appRoot: __dirname, userDataDir: userData, extraDirs });
  fontService.rescan();
  legacyMachines = readLegacyMachines();

  controller = new GrblController({
    windowBytes: 100,
    transportFactory: ({ mock, mockOptions }) => (
      mock ? new MockGrblTransport(mockOptions || {}) : new SerialTransport()
    )
  });
  for (const eventName of MACHINE_EVENTS) {
    controller.on(eventName, (payload) => {
      sendToRenderer('machine:event', { type: eventName, payload });
    });
  }
}

function createWindow() {
  const iconPath = path.join(__dirname, 'assets', 'icon.png');
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const windowOptions = {
    width: Math.min(1500, Math.max(1160, workArea.width - 24)),
    height: Math.min(980, Math.max(720, workArea.height - 24)),
    minWidth: 1160,
    minHeight: 740,
    center: true,
    show: false,
    frame: false,
    backgroundColor: '#F1F4F9',
    title: APP_NAME,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  };
  if (fs.existsSync(iconPath)) windowOptions.icon = iconPath;
  mainWindow = new BrowserWindow(windowOptions);
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });
  mainWindow.on('maximize', () => sendToRenderer('window:maximized', true));
  mainWindow.on('unmaximize', () => sendToRenderer('window:maximized', false));
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    if (key === 'f12' || (key === 'i' && input.control && input.shift)) {
      mainWindow.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
  mainWindow.on('close', (event) => {
    if (installing || awaitingSave) { event.preventDefault(); return; }
    if (updateOnExit && downloaded && !deviceInUse()) {
      event.preventDefault();
      updateOnExit = false;
      awaitingSave = true;
      sendToRenderer('updates:exit');
      return;
    }
    if (windowClosing) return;
    if (!controller) return;
    if (!controller.job && !controller.connected && !controller.connecting) return;
    event.preventDefault();
    windowClosing = true;
    Promise.resolve()
      .then(() => {
        if (controller.job) controller.stopJob();
        return new Promise((resolve) => setTimeout(resolve, 200));
      })
      .then(() => controller.disconnect())
      .catch(() => {})
      .finally(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
        else app.quit();
      });
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpc() {
  ipcMain.handle('updates:check', async () => {
    if (updating || installing) throw new Error('正在处理更新。');
    updating = true;
    try {
      release = await checkRelease(net.fetch, app.getVersion());
      downloaded = false;
      return release && { version: release.version, size: release.size };
    } finally { updating = false; }
  });
  ipcMain.handle('updates:download', async () => {
    if (!canUpdate || !release?.sha256 || updating || installing) throw new Error('当前无法下载更新。');
    updating = true;
    downloaded = false;
    try {
      await downloadRelease(net.fetch, release, updateFile, percent => sendToRenderer('updates:progress', percent));
      downloaded = true;
    } finally { updating = false; }
  });
  ipcMain.handle('updates:auto', (_event, enabled) => { updateOnExit = canUpdate && enabled === true; });
  ipcMain.handle('updates:cancelExit', () => { awaitingSave = false; });
  ipcMain.handle('updates:install', async (_event, restart) => {
    awaitingSave = false;
    if (!canUpdate || !downloaded || updating || installing || windowClosing) throw new Error('更新尚未就绪。');
    if (deviceInUse()) throw new Error('请先结束作业并断开设备。');
    installing = true;
    try {
      await prepareInstall({ release, file: updateFile, executable: process.execPath, restart: restart === true });
    } catch (err) {
      installing = false;
      throw err;
    }
    mainWindow.destroy();
  });
  ipcMain.handle('updates:releases', () => shell.openExternal(releases + '/latest'));
  ipcMain.handle('app:boot', async () => {
    awaitingSave = false;
    const updateFailed = fs.existsSync(updateFile + '.error');
    if (updateFailed) fs.promises.unlink(updateFile + '.error').catch(() => {});
    let serialAvailable = true;
    let serialError = null;
    try { loadSerialPort(); } catch (err) { serialAvailable = false; serialError = err.message; }
    return {
      appName: APP_NAME,
      version: app.getVersion(),
      canUpdate,
      updateFailed,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      platform: process.platform,
      arch: process.arch,
      userDataPath: app.getPath('userData'),
      fonts: fontService.list(),
      fontErrors: fontService.errors,
      legacyMachines,
      serial: { available: serialAvailable, error: serialError }
    };
  });

  ipcMain.handle('fonts:glyphs', (_event, payload) => {
    const fontFiles = payload && Array.isArray(payload.fontFiles) ? payload.fontFiles.map(String) : [];
    const codes = payload && Array.isArray(payload.codes) ? payload.codes : [];
    return fontService.getGlyphs(fontFiles, codes);
  });

  ipcMain.handle('fonts:import', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '导入 .gfont 字体',
      filters: [{ name: '奎享字体 (*.gfont)', extensions: ['gfont'] }],
      properties: ['openFile']
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const imported = fontService.importFont(result.filePaths[0]);
    return { canceled: false, ...imported, fontErrors: fontService.errors };
  });

  ipcMain.handle('session:load', () => {
    const file = path.join(app.getPath('userData'), 'session.json');
    try {
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
      return null;
    }
  });

  ipcMain.handle('session:save', (_event, data) => {
    const file = path.join(app.getPath('userData'), 'session.json');
    const text = JSON.stringify(data, null, 2);
    if (text.length > 50 * 1024 * 1024) throw new Error('项目过大，无法自动保存');
    const tmp = `${file}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, file);
    } catch (_) {
      fs.writeFileSync(file, text, 'utf8');
      try { fs.unlinkSync(tmp); } catch (_e) { /* ignore */ }
    }
    return { ok: true, savedAt: Date.now() };
  });

  const openKinds = {
    project: { title: '打开墨刻项目', filters: [{ name: '墨刻 Studio 项目 (*.json)', extensions: ['json'] }] },
    text: { title: '导入文本或 Word 文档', filters: [{ name: '文本与 Word (*.txt, *.md, *.docx, *.doc)', extensions: ['txt', 'md', 'docx', 'doc'] }] },
    svg: { title: '导入 SVG / 图形', filters: [{ name: 'SVG 图形 (*.svg)', extensions: ['svg'] }] },
    gcode: { title: '打开 G-code 文件', filters: [{ name: 'G-code (*.gcode, *.nc, *.tap, *.txt)', extensions: ['gcode', 'nc', 'tap', 'txt'] }] }
  };
  ipcMain.handle('file:open', async (_event, kind) => {
    const spec = openKinds[kind] || openKinds.project;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: spec.title, filters: spec.filters, properties: ['openFile']
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const filePath = result.filePaths[0];
    const stat = fs.statSync(filePath);
    if (stat.size > 50 * 1024 * 1024) throw new Error('文件过大（超过 50 MB）');
    if (kind === 'text') {
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.doc') throw new Error('旧版 .doc 暂时无法直接读取，请在 Word / WPS 中另存为 .docx 后再导入');
      if (ext === '.docx') {
        let parsed;
        try {
          parsed = parseDocxBuffer(fs.readFileSync(filePath));
        } catch (err) {
          throw new Error('Word 导入失败：' + (err && err.message ? err.message : String(err)));
        }
        return {
          canceled: false,
          kind: 'docx',
          path: filePath,
          name: path.basename(filePath),
          content: parsed.text,
          paragraphFormats: parsed.paragraphFormats,
          paragraphCount: parsed.paragraphCount,
          wordParagraphCount: parsed.wordParagraphCount,
          stats: parsed.stats,
          notes: parsed.notes
        };
      }
    }
    return {
      canceled: false,
      kind: 'text',
      path: filePath,
      name: path.basename(filePath),
      content: fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    };
  });

  const saveKinds = {
    project: { title: '保存墨刻项目', filters: [{ name: '墨刻 Studio 项目 (*.json)', extensions: ['json'] }], ext: '.json' },
    text: { title: '导出文本', filters: [{ name: '文本文件 (*.txt)', extensions: ['txt'] }], ext: '.txt' },
    gcode: { title: '导出 G-code', filters: [{ name: 'G-code (*.gcode)', extensions: ['gcode'] }], ext: '.gcode' }
  };
  ipcMain.handle('file:save', async (_event, payload = {}) => {
    const spec = saveKinds[payload.kind] || saveKinds.project;
    let defaultPath = payload.defaultPath || payload.suggestedName || '';
    if (defaultPath && !path.isAbsolute(defaultPath)) {
      defaultPath = path.join(app.getPath('documents'), defaultPath);
    }
    const result = await dialog.showSaveDialog(mainWindow, {
      title: spec.title,
      defaultPath: defaultPath || undefined,
      filters: spec.filters
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    let filePath = result.filePath;
    if (!path.extname(filePath)) filePath += spec.ext;
    fs.writeFileSync(filePath, String(payload.content ?? ''), 'utf8');
    return { canceled: false, path: filePath, name: path.basename(filePath) };
  });

  ipcMain.handle('file:write', async (_event, payload = {}) => {
    if (!payload.path) throw new Error('缺少保存路径');
    fs.writeFileSync(String(payload.path), String(payload.content ?? ''), 'utf8');
    return { ok: true, path: String(payload.path), name: path.basename(String(payload.path)) };
  });

  ipcMain.handle('file:savePages', async (_event, payload = {}) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择 G-code 导出文件夹',
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const dir = result.filePaths[0];
    const written = [];
    for (const file of Array.isArray(payload.files) ? payload.files : []) {
      let name = String(file.name || 'page.gcode')
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
        .trim();
      if (!name) name = 'page.gcode';
      if (!/\.gcode$/i.test(name)) name += '.gcode';
      const target = path.join(dir, name);
      fs.writeFileSync(target, String(file.content ?? ''), 'utf8');
      written.push({ name, path: target });
    }
    return { canceled: false, dir, files: written };
  });

  ipcMain.handle('serial:list', async () => {
    try {
      return { ports: await listSerialPorts(), error: null };
    } catch (err) {
      return { ports: [], error: err.message };
    }
  });

  ipcMain.handle('machine:state', () => (controller ? controller.snapshot() : null));
  ipcMain.handle('machine:connect', async (_event, payload) => {
    if (installing) throw new Error('正在安装更新。');
    return controller.connect(payload || {});
  });
  ipcMain.handle('machine:disconnect', async () => {
    await controller.disconnect();
    return true;
  });
  ipcMain.handle('machine:command', async (_event, payload = {}) => {
    return controller.sendCommand(payload.text, payload.timeout || 8000);
  });
  ipcMain.handle('machine:realtime', (_event, payload = {}) => {
    return controller.realtime(payload.action);
  });
  ipcMain.handle('machine:runJob', async (_event, payload = {}) => {
    return controller.runJob(payload);
  });
  ipcMain.handle('machine:pauseJob', () => controller.pauseJob());
  ipcMain.handle('machine:resumeJob', () => controller.resumeJob());
  ipcMain.handle('machine:stopJob', () => controller.stopJob());
  ipcMain.handle('machine:getSettings', () => controller.getSettings());

  ipcMain.handle('window:minimize', () => { if (mainWindow) mainWindow.minimize(); });
  ipcMain.handle('window:toggleMaximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('window:isMaximized', () => Boolean(mainWindow && mainWindow.isMaximized()));
  ipcMain.handle('window:close', () => { if (mainWindow) mainWindow.close(); });

  ipcMain.handle('shell:openPath', async (_event, target) => {
    if (!target) return false;
    return shell.openPath(String(target));
  });

  ipcMain.handle('clipboard:write', (_event, text) => {
    clipboard.writeText(String(text ?? ''));
    return true;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    initServices();
    registerIpc();
    createWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('before-quit', () => {
    if (controller && controller.job) {
      try { controller.stopJob(); } catch (_) { /* ignore */ }
    }
  });
}

module.exports = {};

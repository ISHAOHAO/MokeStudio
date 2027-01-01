/* 墨刻 Studio renderer — a modern re-creation of the 奎享雕刻 workflow. */

import {
  layoutText, computePageMetrics, countCharacters,
  normalizeParagraphFormats, remapParagraphFormats
} from './core/layout.mjs';
import { BUILTIN_TEMPLATE_DEFS } from './core/templates.mjs';
import { normalizeNaturalWriting, randomNaturalSeed } from './core/natural-writing.mjs';
import { initUpdates } from './updates.mjs';
import {
  buildJobPacket, gcodeText, penCommands, zeroCommand, jogCommand,
  sequenceStrokes, formatFloat, normalizeWritingRotation, orientWritingPage
} from './core/gcode.mjs';

const api = window.moke;

const LS_THEME = 'moke.theme.v1';
const LS_USER_TEMPLATES = 'moke.templates.v1';
const DEMO_PORT = '__demo__';
const TEMPLATE_KEYS = [
  'width', 'height', 'left', 'right', 'top', 'bottom',
  'lineMode', 'lineCount', 'lineHeight', 'fontSizePercent', 'charSpacing'
];

const DEFAULT_PAGE = {
  width: 190, height: 265, left: 16, right: 13, top: 35, bottom: 14.5,
  lineMode: 'lines', lineCount: 23, lineHeight: 9.37,
  fontSizePercent: 100, charSpacing: 1,
  alignment: 'left', firstLineAlign: 'inherit',
  autoParagraph: false, paragraphIndent: 2
};

const DEFAULT_MOTION = {
  feedRate: 4000, jogSpeed: 4000,
  toolOnDelay: 0, toolOffDelay: 0,
  autoSetZero: true, offsetX: 0, offsetY: 0, writingRotation: 0,
  startGcode: '', endGcode: '',
  penType: 'stepper',
  zUp: 0, zDown: 4, zSpeed: 10000,
  laserPower: 1000, penUpPos: 1000, penDownPos: 0
};

const DEFAULT_SAMPLE_TEXT = [
  '在学习和生活中，认真完成每一件小事，是慢慢进步的开始。遇到问题时先尝试自己解决，再向身边的人请教，往往能收获更多。',
  '每一天都值得用心对待，把计划落实到行动里，才能看见真正的变化。'
].join('\n');

const PEN_TYPE_LABELS = {
  stepper: '步进笔控（Z 轴）',
  servo: '舵机笔控',
  laser: '激光雕刻',
  servo_bachin: '舵机笔控 2'
};

const state = {
  ready: false,
  boot: null,
  fonts: [],
  fontInfoMap: new Map(),
  legacy: null,
  templateGroups: [],
  templateMap: new Map(),
  userTemplates: [],
  project: null,
  filePath: null,
  pageIndex: 0,
  layout: null,
  fontData: {},
  glyphAttempted: {},
  glyphSyncRunning: false,
  glyphSyncQueued: false,
  glyphTimer: null,
  textTimer: null,
  naturalTimer: null,
  view: { autoFit: true, scale: 0, panX: 0, panY: 0 },
  dragging: null,
  renderQueued: false,
  stageSize: { w: 0, h: 0 },
  theme: 'light',
  machine: {
    connected: false, connecting: false, port: null, baud: null,
    firmware: null, firmwareVersion: null, job: null, statusSeq: 0
  },
  machineBusy: false,
  ports: [],
  portsError: null,
  job: {
    active: false, state: 'idle', jobId: null,
    total: 0, sent: 0, acked: 0, percent: 0, elapsedMs: 0,
    pageIndex: null, estimateSeconds: 0, error: null, message: ''
  },
  logs: [],
  fontsDraft: [],
  fontsDialogOpen: false,
  saveState: 'idle',
  savedAt: 0,
  saveTimer: null,
  saveInFlight: null,
  dirty: false,
  lastToast: { text: '', time: 0 },
  pendingPrompt: null,
  pendingConfirm: null,
  calibration: { busy: false, penUp: false, error: '', timer: null, atReference: false, busyText: '' },
  stopInProgress: false,
  leftTab: 'content'
};

/* --------------------------------------------------------------------------
   Small utilities
   -------------------------------------------------------------------------- */
const $ = (id) => document.getElementById(id);

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function toNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampNumber(value, fallback, min, max) {
  return clamp(toNumber(value, fallback), min, max);
}

function clampInt(value, fallback, min, max) {
  return Math.round(clampNumber(value, fallback, min, max));
}

function formatInput(value, decimals = 3) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  return String(Number(n.toFixed(decimals)));
}

function formatTime(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function friendlyError(err) {
  let message = err && err.message ? String(err.message) : String(err);
  message = message.replace(/^Error invoking remote method '[^']+':\s*/i, '');
  message = message.replace(/^Error:\s*/i, '');
  return message || '未知错误';
}

function safeFileName(name, fallback = '未命名') {
  const text = String(name || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  return text || fallback;
}

function makeId(prefix) {
  return `${prefix}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
}

function iconSvg(name, cls = 'icon') {
  return `<svg class="${cls}"><use href="#i-${name}"></use></svg>`;
}

function setText(id, text) {
  const node = $(id);
  if (node) node.textContent = text == null ? '' : String(text);
}

function setValue(id, value) {
  const node = $(id);
  if (node && document.activeElement !== node) node.value = value == null ? '' : String(value);
}

function formatTimestamp(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const pad = (v) => String(v).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function isJobActive() {
  return Boolean(state.job && state.job.active);
}

function screenDialogOpen() {
  return Boolean(document.querySelector('dialog[open]'));
}

/* --------------------------------------------------------------------------
   Toasts, confirm and prompt dialogs
   -------------------------------------------------------------------------- */
function showToast(message, type = 'info', timeout = 3600) {
  const text = String(message ?? '');
  if (!text) return;
  const now = Date.now();
  if (state.lastToast.text === text && now - state.lastToast.time < 1100) return;
  state.lastToast = { text, time: now };
  const container = $('toasts');
  if (!container) return;
  const icon = type === 'success' ? 'check' : type === 'error' ? 'x' : 'info';
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.innerHTML = `${iconSvg(icon)}<span></span>`;
  node.querySelector('span').textContent = text;
  container.appendChild(node);
  while (container.children.length > 4) container.firstElementChild.remove();
  setTimeout(() => {
    node.classList.add('leaving');
    setTimeout(() => node.remove(), 230);
  }, timeout);
}

function openConfirm({ title = '确认', message = '', okText = '确定', cancelText = '取消', showCancel = true, danger = false } = {}) {
  const dialog = $('confirmDialog');
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  const ok = $('confirmOk');
  const cancel = $('confirmCancel');
  ok.textContent = okText;
  ok.className = `btn ${danger ? 'danger-soft' : 'primary'}`;
  cancel.textContent = cancelText;
  cancel.classList.toggle('hidden', !showCancel);
  return new Promise((resolve) => {
    state.pendingConfirm = { resolve, done: false };
    if (dialog.open) dialog.close();
    dialog.showModal();
  });
}

function settleConfirm(value) {
  const pending = state.pendingConfirm;
  if (!pending || pending.done) return;
  pending.done = true;
  state.pendingConfirm = null;
  const dialog = $('confirmDialog');
  if (dialog.open) dialog.close();
  pending.resolve(value);
}

async function openMessage(title, message, okText = '知道了') {
  await openConfirm({ title, message, okText, showCancel: false });
}

function openPrompt({ title = '输入', message = '', label = '名称', value = '', okText = '确定' } = {}) {
  const dialog = $('promptDialog');
  $('promptTitle').textContent = title;
  $('promptMessage').textContent = message;
  $('promptLabel').textContent = label;
  const input = $('promptInput');
  input.value = value;
  $('promptOk').textContent = okText;
  return new Promise((resolve) => {
    state.pendingPrompt = { resolve, done: false };
    if (dialog.open) dialog.close();
    dialog.showModal();
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  });
}

function settlePrompt(value) {
  const pending = state.pendingPrompt;
  if (!pending || pending.done) return;
  pending.done = true;
  state.pendingPrompt = null;
  const dialog = $('promptDialog');
  if (dialog.open) dialog.close();
  pending.resolve(value);
}

async function copyText(text, successMessage = '已复制') {
  try {
    await api.clipboard.write(String(text ?? ''));
    showToast(successMessage, 'success');
  } catch (err) {
    showToast('复制失败：' + friendlyError(err), 'error');
  }
}

/* --------------------------------------------------------------------------
   Normalisation / project model
   -------------------------------------------------------------------------- */
function normalizePage(raw = {}) {
  const width = clampNumber(raw.width ?? raw.pageWidth, 190, 20, 5000);
  const height = clampNumber(raw.height ?? raw.pageHeight, 265, 20, 5000);
  const left = clampNumber(raw.left ?? raw.leftGap, 16, 0, 5000);
  const right = clampNumber(raw.right ?? raw.rightGap, 13, 0, 5000);
  const top = clampNumber(raw.top ?? raw.topGap, 35, 0, 5000);
  const bottom = clampNumber(raw.bottom ?? raw.bottomGap, 14.5, 0, 5000);
  const innerHeight = Math.max(0.1, height - top - bottom);
  let lineMode = raw.lineMode === 'height' ? 'height' : 'lines';
  if (!raw.lineMode && raw.lineNum === 0) lineMode = 'height';

  let lineHeight = clampNumber(
    raw.lineHeight ?? raw.lineGap,
    innerHeight / clampInt(raw.lineCount ?? raw.lineNum, 23, 1, 2000),
    0.1, 1000
  );
  let lineCount = clampInt(raw.lineCount ?? raw.lineNum, 23, 1, 2000);
  if (raw.lineGapOffset) lineHeight = clampNumber(lineHeight + toNumber(raw.lineGapOffset, 0), lineHeight, 0.1, 1000);

  if (lineMode === 'lines') {
    lineHeight = clampNumber(innerHeight / lineCount, lineHeight, 0.1, 1000);
  } else {
    lineCount = Math.max(1, Math.floor(innerHeight / lineHeight));
  }

  const validAlign = ['left', 'center', 'right'];
  const validFirstAlign = ['inherit', 'left', 'center', 'right', 'indent'];
  const firstLineAlign = validFirstAlign.includes(raw.firstLineAlign) ? raw.firstLineAlign : 'inherit';

  return {
    width, height, left, right, top, bottom,
    lineMode, lineCount, lineHeight,
    fontSizePercent: clampNumber(raw.fontSizePercent ?? raw.fontSize, 100, 10, 300),
    charSpacing: clampNumber(raw.charSpacing ?? raw.space, 1, 0, 100),
    alignment: validAlign.includes(raw.alignment) ? raw.alignment : 'left',
    firstLineAlign,
    autoParagraph: raw.autoParagraph !== undefined ? Boolean(raw.autoParagraph) : Boolean(raw.autoGp),
    paragraphIndent: clampInt(raw.paragraphIndent ?? raw.gpNum, 2, 1, 5)
  };
}

function normalizeMotion(raw = {}) {
  const m = { ...DEFAULT_MOTION, ...(raw || {}) };
  let penType = String(m.penType ?? m.type ?? 'stepper').toLowerCase();
  if (penType === 'servo2') penType = 'servo_bachin';
  if (!PEN_TYPE_LABELS[penType]) penType = 'stepper';
  return {
    feedRate: clampNumber(m.feedRate, 4000, 1, 100000),
    jogSpeed: clampNumber(m.jogSpeed, 4000, 1, 100000),
    toolOnDelay: clampNumber(m.toolOnDelay, 0, 0, 100),
    toolOffDelay: clampNumber(m.toolOffDelay, 0, 0, 100),
    autoSetZero: m.autoSetZero !== undefined ? Boolean(m.autoSetZero) : Boolean(m.autoZero ?? true),
    writingRotation: normalizeWritingRotation(m.writingRotation),
    offsetX: clampNumber(m.offsetX, 0, -1000, 1000),
    offsetY: clampNumber(m.offsetY, 0, -1000, 1000),
    startGcode: String(m.startGcode ?? ''),
    endGcode: String(m.endGcode ?? ''),
    penType,
    zUp: clampNumber(m.zUp ?? m.zOff, 0, -1000, 1000),
    zDown: clampNumber(m.zDown ?? m.zOn, 4, -1000, 1000),
    zSpeed: clampNumber(m.zSpeed, 10000, 1, 1000000),
    laserPower: clampNumber(m.laserPower ?? m.laserS, 1000, 0, 1000000),
    penUpPos: clampNumber(m.penUpPos, 1000, 0, 1000000),
    penDownPos: clampNumber(m.penDownPos, 0, 0, 1000000)
  };
}

function normalizeMachine(raw = {}) {
  // v1.4.5: restored the v1.3.3 dynamic-origin workflow. A fixed machine
  // coordinate reference is intentionally not loaded or used; the pen tip at
  // calibration-confirm time is the temporary work zero for this job.
  return {
    port: raw.port ? String(raw.port) : null,
    baud: clampNumber(raw.baud, 115200, 300, 4000000),
    jogDist: clampNumber(raw.jogDist, 1, 0.01, 1000)
  };
}

function defaultFontFiles() {
  const legacyFiles = state.legacy && Array.isArray(state.legacy.fontFiles) ? state.legacy.fontFiles : [];
  const usable = [...new Set(legacyFiles)].filter((file) => state.fontInfoMap.has(file));
  if (usable.length) return usable;
  const preferred = [
    '东浩手迹·扩展版.gfont', '东浩手迹·原迹版.gfont',
    'blood8真迹_kvenjoy_blood8.gfont', '方正兰亭超细黑体_kvenjoy_奎享科技.gfont'
  ];
  for (const file of preferred) if (state.fontInfoMap.has(file)) return [file];
  return state.fonts.length ? [state.fonts[0].file] : [];
}

function sanitizeFontList(fonts) {
  const unique = [...new Set((Array.isArray(fonts) ? fonts : []).map(String))]
    .filter((file) => state.fontInfoMap.has(file));
  return unique.length ? unique : defaultFontFiles();
}

function normalizeProject(raw = {}) {
  const fonts = sanitizeFontList(raw.fonts || raw.fontFiles || []);
  const machine = normalizeMachine(raw.machine || {});
  let templateId = typeof raw.templateId === 'string' && raw.templateId ? raw.templateId : 'custom';
  let page = normalizePage(raw.page || {});
  // v1.4.9 restores the exact v1.3.3 preset together with its dynamic per-job
  // zero. Existing builtin:0 projects and the old custom page signatures
  // below (including v1.4.8's 22.39/25.89 state) migrate back to v1.3.3.
  // A previously saved fixed reference is ignored and dropped (normalizeMachine
  // no longer carries originRef).
  const near = (a, b) => Math.abs(Number(a) - b) < 0.011;
  const legacyCustomDeli = templateId === 'custom' && near(page.width, 190) && near(page.height, 265) && near(page.left, 10) && near(page.right, 10)
    && page.lineMode === 'lines' && near(page.fontSizePercent, 100) && near(page.charSpacing, 1)
    && (
      (near(page.top, 22.39) && near(page.bottom, 16.86))
      || (near(page.top, 31.42) && near(page.bottom, 16.86))
      || (near(page.top, 22.39) && near(page.bottom, 25.89))
      || (near(page.top, 34.38) && near(page.bottom, 13.9))
      || (near(page.top, 28.5) && near(page.bottom, 20) && page.lineCount === 24)
    );
  if ((templateId === 'builtin:0' || legacyCustomDeli) && BUILTIN_TEMPLATE_DEFS[0]) {
    const def = BUILTIN_TEMPLATE_DEFS[0];
    const merged = { ...(raw.page || {}) };
    for (const key of ['width', 'height', 'left', 'right', 'top', 'bottom', 'lineMode', 'lineCount', 'fontSizePercent', 'charSpacing']) {
      merged[key] = def[key];
    }
    page = normalizePage(merged);
    if (page.lineMode === 'lines') page.lineHeight = computePageMetrics(page).lineHeight;
    templateId = 'builtin:0';
  }
  return {
    version: 1,
    name: String(raw.name || '未命名文稿').trim().slice(0, 80) || '未命名文稿',
    text: String(raw.text ?? ''),
    paragraphFormats: normalizeParagraphFormats(raw.paragraphFormats || []),
    handwriting: normalizeNaturalWriting(raw.handwriting || {}),
    page,
    fonts,
    motion: normalizeMotion(raw.motion || {}),
    machine,
    templateId
  };
}

function createDefaultProject({ sample = true } = {}) {
  const legacy = state.legacy;
  const page = { ...DEFAULT_PAGE };
  if (legacy && legacy.content) {
    page.autoParagraph = Boolean(legacy.content.autoParagraph);
    page.paragraphIndent = clampInt(legacy.content.paragraphIndent, 2, 1, 5);
    const first = ['inherit', 'left', 'center', 'right', 'indent'].includes(legacy.content.firstLineAlign)
      ? legacy.content.firstLineAlign : 'inherit';
    page.firstLineAlign = first;
  }
  const motion = normalizeMotion({ ...DEFAULT_MOTION, ...(legacy && legacy.motion ? legacy.motion : {}) });
  const machine = normalizeMachine({
    port: legacy && legacy.port ? legacy.port : null,
    baud: legacy && legacy.baud ? legacy.baud : 115200,
    jogDist: legacy && legacy.jogDist ? legacy.jogDist : 1
  });
  return normalizeProject({
    version: 1,
    name: '未命名文稿',
    text: sample ? DEFAULT_SAMPLE_TEXT : '',
    page,
    fonts: defaultFontFiles(),
    motion,
    machine,
    templateId: 'custom'
  });
}

/* --------------------------------------------------------------------------
   Templates
   -------------------------------------------------------------------------- */
function normalizeTemplate(raw = {}, id, category, group) {
  const page = normalizePage(raw);
  const metrics = computePageMetrics(page);
  return {
    id: id || raw.id || makeId(category || 'template'),
    name: String(raw.name || '未命名模板').trim().slice(0, 60) || '未命名模板',
    category: category || raw.category || 'user',
    group: group || raw.group || '我的模板',
    width: page.width,
    height: page.height,
    left: page.left,
    right: page.right,
    top: page.top,
    bottom: page.bottom,
    lineMode: page.lineMode,
    lineCount: page.lineMode === 'height' ? metrics.lineCount : page.lineCount,
    lineHeight: page.lineMode === 'height' ? page.lineHeight : metrics.lineHeight,
    fontSizePercent: page.fontSizePercent,
    charSpacing: page.charSpacing
  };
}

function readUserTemplates() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_USER_TEMPLATES) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((t) => t && typeof t === 'object' && t.name)
      .map((t) => normalizeTemplate(t, t.id || makeId('user'), 'user', '我的模板'));
  } catch (_) {
    return [];
  }
}

function persistUserTemplates() {
  const data = state.userTemplates.map((t) => ({
    id: t.id, name: t.name, width: t.width, height: t.height,
    left: t.left, right: t.right, top: t.top, bottom: t.bottom,
    lineMode: t.lineMode, lineCount: t.lineCount, lineHeight: t.lineHeight,
    fontSizePercent: t.fontSizePercent, charSpacing: t.charSpacing
  }));
  try {
    localStorage.setItem(LS_USER_TEMPLATES, JSON.stringify(data));
  } catch (err) {
    showToast('保存模板失败：' + friendlyError(err), 'error');
  }
}

function rebuildTemplates() {
  const groups = [];
  const builtin = BUILTIN_TEMPLATE_DEFS.map((def, index) => normalizeTemplate(def, `builtin:${index}`, 'builtin', '内置版式'));
  groups.push({ label: '内置版式', templates: builtin });

  const machines = (state.boot && state.boot.legacyMachines) || [];
  machines.forEach((machine, machineIndex) => {
    const list = Array.isArray(machine.templates) ? machine.templates : [];
    if (!list.length) return;
    const seen = new Set();
    const templates = [];
    list.forEach((template, templateIndex) => {
      const raw = template || {};
      const name = String(raw.name || '导入模板').trim() || '导入模板';
      const key = `${name}|${raw.width}|${raw.height}|${raw.lineCount}|${raw.fontSizePercent}`;
      if (seen.has(key)) return;
      seen.add(key);
      templates.push(normalizeTemplate(raw, `legacy:${machineIndex}:${templateIndex}`, 'legacy', `原软件 · ${machine.name}`));
    });
    if (templates.length) groups.push({ label: `原软件 · ${machine.name}`, templates });
  });

  const user = state.userTemplates.slice();
  groups.push({ label: '我的模板', templates: user });

  state.templateGroups = groups;
  state.templateMap = new Map();
  for (const group of groups) for (const template of group.templates) state.templateMap.set(template.id, template);
}

function refreshTemplateSelect() {
  const select = $('templateSelect');
  if (!select || !state.project) return;
  const selected = state.templateMap.has(state.project.templateId) ? state.project.templateId : 'custom';
  select.innerHTML = '';
  const customOption = document.createElement('option');
  customOption.value = 'custom';
  customOption.textContent = '自定义（当前设置）';
  select.appendChild(customOption);
  for (const group of state.templateGroups) {
    if (!group.templates.length) continue;
    const optgroup = document.createElement('optgroup');
    optgroup.label = group.label;
    for (const template of group.templates) {
      const option = document.createElement('option');
      option.value = template.id;
      option.textContent = template.name;
      optgroup.appendChild(option);
    }
    select.appendChild(optgroup);
  }
  select.value = selected;
  if (state.project.templateId !== selected) state.project.templateId = selected;
  updateTemplateButtons();
}

function updateTemplateButtons() {
  const selected = state.project ? state.templateMap.get(state.project.templateId) : null;
  const isUser = Boolean(selected && selected.category === 'user');
  const saveBtn = $('btnSaveTemplate');
  const deleteBtn = $('btnDeleteTemplate');
  if (saveBtn) saveBtn.disabled = isJobActive();
  if (deleteBtn) {
    deleteBtn.disabled = isJobActive() || !isUser;
    deleteBtn.title = isUser ? '删除所选模板' : '内置模板和原软件模板不能删除';
  }
}

function applyTemplateById(id) {
  if (!state.project) return;
  if (id === 'custom') {
    state.project.templateId = 'custom';
    refreshTemplateSelect();
    return;
  }
  const template = state.templateMap.get(id);
  if (!template) {
    state.project.templateId = 'custom';
    refreshTemplateSelect();
    return;
  }
  for (const key of TEMPLATE_KEYS) {
    if (template[key] !== undefined) state.project.page[key] = template[key];
  }
  state.project.page = normalizePage(state.project.page);
  state.project.templateId = id;
  state.pageIndex = 0;
  state.view.autoFit = true;
  state.view.panX = 0;
  state.view.panY = 0;
  refreshTemplateSelect();
  syncPageInputs();
  updateComputedReadouts();
  runGlyphSync();
  scheduleSave();
  scheduleRender();
}

async function saveCurrentAsTemplate() {
  if (isJobActive()) {
    showToast('作业进行中，暂时不能修改模板', 'error');
    return;
  }
  const name = await openPrompt({ title: '保存为模板', message: '模板会保存当前的纸张尺寸、边距、行数和字号。', label: '模板名称', value: '我的版式', okText: '保存' });
  if (!name) return;
  const trimmed = String(name).trim().slice(0, 60);
  if (!trimmed) { showToast('请填写模板名称', 'error'); return; }
  let existing = state.userTemplates.find((t) => t.name === trimmed);
  if (existing) {
    const replace = await openConfirm({ title: '替换模板', message: `已经存在名为“${trimmed}”的模板，是否替换？`, okText: '替换', danger: true });
    if (!replace) return;
  }
  const base = normalizeTemplate({
    name: trimmed,
    ...state.project.page
  }, existing ? existing.id : makeId('user'), 'user', '我的模板');
  if (existing) {
    state.userTemplates = state.userTemplates.map((t) => (t.id === existing.id ? base : t));
  } else {
    state.userTemplates.push(base);
  }
  persistUserTemplates();
  rebuildTemplates();
  state.project.templateId = base.id;
  refreshTemplateSelect();
  scheduleSave();
  showToast(`模板“${trimmed}”已保存`, 'success');
}

async function deleteSelectedTemplate() {
  if (isJobActive()) { showToast('作业进行中，暂时不能修改模板', 'error'); return; }
  const selected = state.project ? state.templateMap.get(state.project.templateId) : null;
  if (!selected || selected.category !== 'user') {
    showToast('内置模板和原软件模板不能删除', 'info');
    return;
  }
  const ok = await openConfirm({ title: '删除模板', message: `确定删除模板“${selected.name}”吗？`, okText: '删除', danger: true });
  if (!ok) return;
  state.userTemplates = state.userTemplates.filter((t) => t.id !== selected.id);
  persistUserTemplates();
  rebuildTemplates();
  state.project.templateId = 'custom';
  refreshTemplateSelect();
  scheduleSave();
  showToast('模板已删除', 'success');
}

/* --------------------------------------------------------------------------
   Fonts and layout
   -------------------------------------------------------------------------- */
function rebuildFontInfo() {
  state.fontInfoMap = new Map((state.fonts || []).map((font) => [font.file, font]));
}

function ensureFontDataEntries() {
  if (!state.project) return;
  for (const file of state.project.fonts) {
    const info = state.fontInfoMap.get(file);
    if (!info) continue;
    if (!state.fontData[file]) state.fontData[file] = { em: info.em, glyphs: {} };
    else if (!state.fontData[file].em) state.fontData[file].em = info.em;
  }
}

function getLayoutFontSet() {
  return state.project.fonts
    .map((file) => {
      const info = state.fontInfoMap.get(file);
      const data = state.fontData[file];
      return {
        file,
        name: info ? info.name : file,
        em: data && data.em ? data.em : (info ? info.em : 0),
        glyphs: data && data.glyphs ? data.glyphs : {}
      };
    })
    .filter((font) => font.em > 0);
}

function uniqueTextCodes(text) {
  const codes = new Set();
  for (const ch of String(text || '')) {
    if (/\s/.test(ch)) continue;
    const code = ch.codePointAt(0);
    if (Number.isInteger(code)) codes.add(code);
  }
  return codes;
}

function buildGlyphRequests() {
  if (!state.project) return [];
  const codes = [...uniqueTextCodes(state.project.text)];
  if (!codes.length) return [];
  const requests = [];
  for (const file of state.project.fonts) {
    if (!state.fontInfoMap.has(file)) continue;
    const attempted = state.glyphAttempted[file] || new Set();
    const missing = codes.filter((code) => !attempted.has(code));
    if (missing.length) requests.push({ file, codes: missing });
  }
  return requests;
}

function fontNameFor(file) {
  const info = state.fontInfoMap.get(file);
  return info ? info.name : file;
}

function scheduleGlyphSync(delay = 90) {
  if (!state.ready) return;
  clearTimeout(state.glyphTimer);
  state.glyphTimer = setTimeout(() => {
    state.glyphTimer = null;
    runGlyphSync();
  }, delay);
}

async function runGlyphSync() {
  if (!state.ready || !state.project) return;
  if (state.glyphSyncRunning) {
    state.glyphSyncQueued = true;
    return;
  }
  state.glyphSyncRunning = true;
  try {
    do {
      state.glyphSyncQueued = false;
      const requests = buildGlyphRequests();
      if (requests.length) {
        const results = await Promise.all(requests.map(async (request) => {
          let response = null;
          let error = null;
          try {
            response = await api.fonts.glyphs([request.file], request.codes);
          } catch (err) {
            error = err;
          }
          return { request, response, error };
        }));
        for (const item of results) {
          const { request, response, error } = item;
          const attempted = state.glyphAttempted[request.file] || (state.glyphAttempted[request.file] = new Set());
          if (!error && response && Array.isArray(response.fonts)) {
            for (const font of response.fonts) {
              const info = state.fontInfoMap.get(font.file) || {};
              const existing = state.fontData[font.file] || { em: info.em || font.em || 0, glyphs: {} };
              existing.em = font.em || existing.em || info.em || 0;
              existing.glyphs = Object.assign(existing.glyphs || {}, font.glyphs || {});
              state.fontData[font.file] = existing;
            }
          } else if (error) {
            console.error('加载字形失败', error);
            showToast(`字体“${fontNameFor(request.file)}”字形加载失败：${friendlyError(error)}`, 'error', 6000);
          }
          for (const code of request.codes) attempted.add(code);
        }
      }
      recomputeLayout();
    } while (state.glyphSyncQueued || buildGlyphRequests().length > 0);
  } catch (err) {
    console.error(err);
    showToast('排版失败：' + friendlyError(err), 'error', 6000);
  } finally {
    state.glyphSyncRunning = false;
    if (state.glyphSyncQueued) {
      state.glyphSyncQueued = false;
      scheduleGlyphSync(0);
    }
  }
}

function recomputeLayout() {
  if (!state.project) return;
  let result;
  try {
      result = layoutText(state.project.text, state.project.page, getLayoutFontSet(), {
        paragraphFormats: state.project.paragraphFormats || [],
        natural: state.project.handwriting
      });
  } catch (err) {
    console.error(err);
    showToast('排版失败：' + friendlyError(err), 'error', 6000);
    return;
  }
  state.layout = result;
  const maxPage = Math.max(0, result.pages.length - 1);
  state.pageIndex = Math.min(Math.max(0, state.pageIndex), maxPage);
  updateLayoutSummary();
  updateWarnings();
  updateFontChips();
  scheduleRender();
  updateJobUi();
  updatePageControls();
}

function currentPageData() {
  if (!state.layout || !state.layout.pages.length) return null;
  return state.layout.pages[Math.min(state.pageIndex, state.layout.pages.length - 1)] || null;
}

function updateFontChips() {
  const container = $('fontCurrent');
  if (!container || !state.project) return;
  container.innerHTML = '';
  const row = document.createElement('div');
  row.className = 'font-chip-row';
  const validFonts = state.project.fonts.filter((file) => state.fontInfoMap.has(file));
  if (!validFonts.length) {
    const chip = document.createElement('span');
    chip.className = 'font-chip fallback';
    chip.textContent = '未选择字体';
    row.appendChild(chip);
  } else {
    validFonts.forEach((file, index) => {
      const info = state.fontInfoMap.get(file);
      const chip = document.createElement('span');
      chip.className = `font-chip${index === 0 ? '' : ' fallback'}`;
      chip.textContent = info ? info.name : file;
      chip.title = info ? `${info.name}${info.author ? ' · ' + info.author : ''}\n${info.desc || ''}` : file;
      if (index > 0) {
        const small = document.createElement('small');
        small.textContent = '回退';
        chip.appendChild(small);
      }
      row.appendChild(chip);
    });
  }
  container.appendChild(row);
  const meta = document.createElement('div');
  meta.className = 'font-meta';
  const missing = state.layout && state.layout.metrics ? state.layout.metrics.missingCount : 0;
  const parts = [`${validFonts.length} 种字体`, '按顺序回退'];
  if (missing > 0) parts.push(`缺字 ${missing} 个`);
  meta.textContent = parts.join(' · ');
  container.appendChild(meta);
}

function updateWarnings() {
  const area = $('warningArea');
  if (!area) return;
  area.innerHTML = '';
  const metrics = state.layout ? state.layout.metrics : null;
  if (!metrics) return;
  const addChip = (text, icon, onClick, title) => {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'warning-chip';
    if (title) node.title = title;
    node.innerHTML = `${iconSvg(icon)}<span></span>`;
    node.querySelector('span').textContent = text;
    if (onClick) node.addEventListener('click', onClick);
    area.appendChild(node);
  };
  if (metrics.missingCount > 0) {
    addChip(`缺字 ${metrics.missingCount} 个`, 'info', showMissingCharsDialog, '查看缺失字符');
  }
  if (!state.project.fonts.length) {
    addChip('未选择字体', 'type', openFontsDialog, '选择或导入 .gfont 字体');
  }
  const extraWarnings = (metrics.warnings || []).filter((text) => !/字体|字符/.test(text));
  for (const text of extraWarnings.slice(0, 3)) addChip(text, 'info', null, text);
  for (const fontError of (state.boot && state.boot.fontErrors) || []) {
    addChip('部分字体文件无法读取', 'info', null, fontError.message);
    break;
  }
}

async function showMissingCharsDialog() {
  if (!state.layout) return;
  const chars = state.layout.metrics.missingChars || [];
  if (!chars.length) {
    await openMessage('字体完整', '当前字体覆盖了文稿中的所有字符。');
    return;
  }
  const shown = chars.slice(0, 200).join(' ');
  const more = chars.length > 200 ? `\n……以及另外 ${chars.length - 200} 个字符` : '';
  await openMessage(
    `缺少 ${chars.length} 个字符`,
    `当前字体未覆盖以下字符：\n\n${shown}${more}\n\n这些字符不会出现在预览和 G-code 中。可以在“版式 → 管理字体”中选择覆盖更全的字体，或导入新的 .gfont 字体。`,
    '知道了'
  );
}

function updateLayoutSummary() {
  const layout = state.layout;
  if (!layout || !state.project) return;
  const metrics = layout.metrics;
  const page = state.project.page;
  setText('charCount', `${metrics.totalCharacters} 字`);
  setText('pageIndicator', `${state.pageIndex + 1} / ${metrics.pageCount}`);
  setText('pageDims', `${formatInput(page.width, 1)} × ${formatInput(page.height, 1)} mm`);
  setText('renderInfo', `${metrics.lineCount} 行/页 · ${metrics.totalLines} 行 · ${state.project.fonts.length} 种字体`);

  let previewStatus;
  if (!state.project.fonts.length) previewStatus = '尚未选择字体';
  else if (metrics.missingCount > 0) previewStatus = `排版完成，缺字 ${metrics.missingCount} 个`;
  else previewStatus = `排版完成 · ${metrics.pageCount} 页`;
  setText('previewStatus', previewStatus);

  const primary = state.project.fonts
    .map((file) => state.fontInfoMap.get(file))
    .find(Boolean);
  const chip = $('stageChip');
  if (chip) {
    const pieces = [`行高 ${metrics.lineHeight.toFixed(2)} mm`, `${metrics.lineCount} 行/页`];
    if (primary) pieces.push(primary.name);
    if (metrics.missingCount > 0) pieces.push(`缺字 ${metrics.missingCount}`);
    chip.textContent = pieces.join(' · ');
    chip.classList.toggle('warn', metrics.missingCount > 0 || !state.project.fonts.length);
    chip.classList.remove('hidden');
  }
  updateStageOverlay();
}

function updateStageOverlay() {
  const overlay = $('stageOverlay');
  if (!overlay || !state.project) return;
  let title = '';
  let hint = '';
  if (!state.project.fonts.length) {
    title = '还没有选择字体';
    hint = '请在左侧“版式 → 管理字体”中选择或导入 .gfont 字体。';
  } else if (state.layout && state.project.text.trim() && state.layout.pages.every((p) => !p.strokes.length)) {
    title = '当前字体没有可用字形';
    hint = '请选择覆盖当前文字的字体，或检查是否已导入字体文件。';
  }
  if (title) {
    overlay.innerHTML = `<div class="stage-overlay-inner"><strong></strong><span></span></div>`;
    overlay.querySelector('strong').textContent = title;
    overlay.querySelector('span').textContent = hint;
    overlay.classList.remove('hidden');
  } else {
    overlay.classList.add('hidden');
  }
}

function updatePageControls() {
  const layout = state.layout;
  if (!layout) return;
  const count = layout.pages.length;
  setText('pageIndicator', `${state.pageIndex + 1} / ${count}`);
  const prev = $('btnPrevPage');
  const next = $('btnNextPage');
  if (prev) prev.disabled = state.pageIndex <= 0;
  if (next) next.disabled = state.pageIndex >= count - 1;
}

function syncPageInputs() {
  const project = state.project;
  if (!project) return;
  const page = project.page;
  const metrics = computePageMetrics(page);
  const set = (id, value) => { const node = $(id); if (node) node.value = value; };
  set('pageWidth', formatInput(page.width, 3));
  set('pageHeight', formatInput(page.height, 3));
  set('pageLeft', formatInput(page.left, 3));
  set('pageRight', formatInput(page.right, 3));
  set('pageTop', formatInput(page.top, 3));
  set('pageBottom', formatInput(page.bottom, 3));
  set('lineCount', String(page.lineMode === 'height' ? metrics.lineCount : page.lineCount));
  set('lineHeight', formatInput(page.lineMode === 'height' ? page.lineHeight : metrics.lineHeight, 4));
  set('fontSizePercent', formatInput(page.fontSizePercent, 3));
  set('charSpacing', formatInput(page.charSpacing, 3));
  const alignmentSelect = $('firstLineAlign');
  if (alignmentSelect) alignmentSelect.value = page.firstLineAlign;
  const autoParagraph = $('autoParagraph');
  if (autoParagraph) autoParagraph.checked = Boolean(page.autoParagraph);
  const paragraphIndent = $('paragraphIndent');
  if (paragraphIndent) paragraphIndent.value = String(page.paragraphIndent);
  updateNaturalControls();
  for (const button of document.querySelectorAll('#lineModeSeg .seg-btn')) {
    button.classList.toggle('active', button.dataset.mode === page.lineMode);
  }
  for (const button of document.querySelectorAll('#alignSeg .seg-btn')) {
    button.classList.toggle('active', button.dataset.align === page.alignment);
  }
  updateComputedReadouts();
}

function updateNaturalControls() {
  const project = state.project;
  if (!project || !project.handwriting) return;
  const hw = project.handwriting;
  const enabled = $('naturalEnabled');
  if (enabled) enabled.checked = Boolean(hw.enabled);
  const strength = $('naturalStrength');
  if (strength) {
    strength.value = String(hw.strength);
    strength.disabled = !hw.enabled || isJobActive();
  }
  const seedButton = $('btnNaturalSeed');
  if (seedButton) seedButton.disabled = !hw.enabled || isJobActive();
  setText('naturalValue', hw.enabled ? `${hw.strength}%` : '关闭');
}

function updateComputedReadouts() {
  const project = state.project;
  if (!project) return;
  const page = project.page;
  const metrics = computePageMetrics(page);
  const countInput = $('lineCount');
  const heightInput = $('lineHeight');
  const badge = $('lineModeBadge');
  const formula = $('lineFormula');
  if (!countInput || !heightInput) return;
  if (page.lineMode === 'height') {
    countInput.readOnly = true;
    heightInput.readOnly = false;
    countInput.value = String(metrics.lineCount);
    if (badge) badge.textContent = '自动行数';
    if (formula) {
      const inner = Math.max(0, page.height - page.top - page.bottom);
      formula.textContent = inner > 0
        ? `行数 = ⌊(${formatInput(page.height, 2)} − ${formatInput(page.top, 2)} − ${formatInput(page.bottom, 2)}) ÷ ${formatInput(page.lineHeight, 3)}⌋ = ${metrics.lineCount}`
        : '可用高度不足，请检查页边距。';
    }
  } else {
    countInput.readOnly = false;
    heightInput.readOnly = true;
    heightInput.value = metrics.lineHeight.toFixed(3);
    if (badge) badge.textContent = '自动行高';
    if (formula) {
      const inner = Math.max(0, page.height - page.top - page.bottom);
      formula.textContent = inner > 0
        ? `行高 = (${formatInput(page.height, 2)} − ${formatInput(page.top, 2)} − ${formatInput(page.bottom, 2)}) ÷ ${metrics.lineCount} = ${metrics.lineHeight.toFixed(3)} mm`
        : '可用高度不足，请检查页边距。';
    }
  }
  for (const button of document.querySelectorAll('#lineModeSeg .seg-btn')) {
    button.classList.toggle('active', button.dataset.mode === page.lineMode);
  }
  for (const button of document.querySelectorAll('#alignSeg .seg-btn')) {
    button.classList.toggle('active', button.dataset.align === page.alignment);
  }
}

function goToPage(index) {
  if (!state.layout) return;
  const count = state.layout.pages.length;
  const next = clamp(index, 0, count - 1);
  if (next === state.pageIndex) return;
  state.pageIndex = next;
  updateLayoutSummary();
  updatePageControls();
  scheduleRender();
  updateJobUi();
}

/* --------------------------------------------------------------------------
   Preview canvas
   -------------------------------------------------------------------------- */
const travelCache = new WeakMap();
const ACTUAL_PX_PER_MM = 96 / 25.4;

function cssVar(name, fallback) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

function effectiveScale() {
  if (!state.project) return ACTUAL_PX_PER_MM;
  const { width, height } = state.project.page;
  const { w, h } = state.stageSize;
  const fit = Math.min((w - 72) / width, (h - 72) / height);
  if (state.view.autoFit || !state.view.scale) return Math.max(0.1, fit);
  return state.view.scale;
}

function scheduleRender() {
  if (state.renderQueued) return;
  state.renderQueued = true;
  requestAnimationFrame(() => {
    state.renderQueued = false;
    renderPreview();
  });
}

function ensureCanvasSize() {
  const canvas = $('pageCanvas');
  const stage = $('stage');
  if (!canvas || !stage) return null;
  const w = Math.max(1, stage.clientWidth);
  const h = Math.max(1, stage.clientHeight);
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  state.stageSize = { w, h };
  return { canvas, w, h, dpr };
}

function roundedRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function renderPreview() {
  const setup = ensureCanvasSize();
  if (!setup || !state.project) return;
  const { canvas, w, h, dpr } = setup;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const page = state.project.page;
  const layout = state.layout;
  const metrics = layout ? layout.metrics : computePageMetrics(page);
  const rotation = state.project.motion.writingRotation;
  const pageData = orientWritingPage(currentPageData(), page, rotation);
  const fitScale = Math.min((w - 72) / page.width, (h - 72) / page.height);
  const scale = Math.max(0.1, state.view.autoFit ? fitScale : state.view.scale);
  if (state.view.autoFit) {
    state.view.scale = scale;
    state.view.panX = 0;
    state.view.panY = 0;
  }
  const pageW = page.width * scale;
  const pageH = page.height * scale;
  const originX = (w - pageW) / 2 + state.view.panX;
  const originY = (h - pageH) / 2 + state.view.panY;

  const paper = cssVar('--paper', '#ffffff');
  const ink = cssVar('--ink', '#111827');
  const guide = cssVar('--guide', 'rgba(79,70,229,.17)');
  const travel = cssVar('--travel', 'rgba(245,158,11,.75)');
  const danger = cssVar('--danger', '#be123c');

  // Paper shadow and fill.
  ctx.save();
  ctx.shadowColor = 'rgba(15, 23, 42, 0.22)';
  ctx.shadowBlur = 30;
  ctx.shadowOffsetY = 12;
  roundedRectPath(ctx, originX, originY, pageW, pageH, 4);
  ctx.fillStyle = paper;
  ctx.fill();
  ctx.restore();

  ctx.save();
  roundedRectPath(ctx, originX, originY, pageW, pageH, 4);
  ctx.strokeStyle = cssVar('--border-strong', '#cfd9e8');
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();

  // Page guide lines.
  if ($('showGuides').checked) {
    ctx.save();
    ctx.beginPath();
    for (let i = 0; i <= metrics.lineCount; i++) {
      const guideY = metrics.top + i * metrics.lineHeight;
      const y = originY + (rotation === 180 ? page.height - guideY : guideY) * scale;
      const x1 = originX + (rotation === 180 ? metrics.right : metrics.left) * scale;
      const x2 = originX + (page.width - (rotation === 180 ? metrics.left : metrics.right)) * scale;
      ctx.moveTo(x1, y);
      ctx.lineTo(x2, y);
    }
    ctx.strokeStyle = guide;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  if (pageData && $('showTravel').checked) {
    let ordering = travelCache.get(pageData);
    if (!ordering) {
      ordering = sequenceStrokes(pageData.strokes || []);
      travelCache.set(pageData, ordering);
    }
    if (ordering.travelSegments.length) {
      ctx.save();
      ctx.beginPath();
      for (const seg of ordering.travelSegments) {
        ctx.moveTo(originX + seg[0] * scale, originY + seg[1] * scale);
        ctx.lineTo(originX + seg[2] * scale, originY + seg[3] * scale);
      }
      ctx.strokeStyle = travel;
      ctx.lineWidth = 1.1;
      ctx.setLineDash([4, 5]);
      ctx.stroke();
      ctx.restore();
    }
  }

  if (pageData && pageData.strokes && pageData.strokes.length) {
    ctx.save();
    ctx.beginPath();
    for (const stroke of pageData.strokes) {
      if (!stroke || stroke.length < 4) continue;
      ctx.moveTo(originX + stroke[0] * scale, originY + stroke[1] * scale);
      for (let i = 2; i + 1 < stroke.length; i += 2) {
        ctx.lineTo(originX + stroke[i] * scale, originY + stroke[i + 1] * scale);
      }
    }
    ctx.strokeStyle = ink;
    ctx.lineWidth = clamp(0.24 * scale, 0.55, 2.2);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  }

  if (pageData && pageData.missingMarks && pageData.missingMarks.length) {
    ctx.save();
    ctx.strokeStyle = danger;
    ctx.fillStyle = 'rgba(190, 18, 60, 0.06)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    for (const mark of pageData.missingMarks) {
      const x = originX + mark.x * scale;
      const y = originY + mark.y * scale;
      const mw = mark.w * scale;
      const mh = mark.h * scale;
      roundedRectPath(ctx, x, y, mw, mh, Math.max(1.5, Math.min(5, mw / 6)));
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  const zoomLabel = $('btnZoomLabel');
  if (zoomLabel) {
    zoomLabel.textContent = state.view.autoFit ? '适应' : `${Math.round((scale / ACTUAL_PX_PER_MM) * 100)}%`;
    zoomLabel.title = '点击切换：适应窗口 / 实际大小（100%）';
  }
}

function fitView() {
  state.view.autoFit = true;
  state.view.panX = 0;
  state.view.panY = 0;
  scheduleRender();
}

function zoomAt(factor, localX, localY) {
  const stage = $('stage');
  if (!stage || !state.project) return;
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  const page = state.project.page;
  const currentScale = effectiveScale();
  const fitScale = Math.max(0.1, Math.min((w - 72) / page.width, (h - 72) / page.height));
  const minScale = Math.max(0.08, fitScale * 0.35);
  const maxScale = Math.max(fitScale * 1.2, ACTUAL_PX_PER_MM * 10);
  const nextScale = clamp(currentScale * factor, minScale, maxScale);
  const panX = state.view.autoFit ? 0 : state.view.panX;
  const panY = state.view.autoFit ? 0 : state.view.panY;
  const worldX = page.width / 2 + (localX - w / 2 - panX) / currentScale;
  const worldY = page.height / 2 + (localY - h / 2 - panY) / currentScale;
  const nextPanX = localX - w / 2 - (worldX - page.width / 2) * nextScale;
  const nextPanY = localY - h / 2 - (worldY - page.height / 2) * nextScale;
  state.view.autoFit = false;
  state.view.scale = nextScale;
  state.view.panX = nextPanX;
  state.view.panY = nextPanY;
  scheduleRender();
}

function zoomBy(factor) {
  const stage = $('stage');
  if (!stage) return;
  zoomAt(factor, stage.clientWidth / 2, stage.clientHeight / 2);
}

function toggleActualSize() {
  if (state.view.autoFit) {
    state.view.autoFit = false;
    state.view.scale = ACTUAL_PX_PER_MM;
    state.view.panX = 0;
    state.view.panY = 0;
    scheduleRender();
  } else {
    fitView();
  }
}

/* --------------------------------------------------------------------------
   Machine connection and job control
   -------------------------------------------------------------------------- */
function idleJobState() {
  return {
    active: false, state: 'idle', jobId: null,
    total: 0, sent: 0, acked: 0, percent: 0, elapsedMs: 0,
    pageIndex: null, estimateSeconds: 0, error: null, message: ''
  };
}

function resetJobToIdle() {
  state.job = idleJobState();
  updateJobUi();
}

function updateMotionSummary() {
  if (!state.project) return;
  const motion = state.project.motion;
  let penExtra = '';
  if (motion.penType === 'stepper') penExtra = `抬/落 Z ${formatInput(motion.zUp, 2)} / ${formatInput(motion.zDown, 2)} mm`;
  else if (motion.penType === 'servo_bachin') penExtra = `抬/落 PWM ${motion.penUpPos} / ${motion.penDownPos}`;
  else penExtra = `落笔 PWM ${motion.laserPower}`;
  const summary = `${PEN_TYPE_LABELS[motion.penType]} · 进给 ${formatInput(motion.feedRate, 0)} mm/min · ${penExtra} · 零点${motion.autoSetZero ? '自动' : '手动'} · 书写 ${motion.writingRotation}°`;
  setText('motionSummary', summary);
  for (const button of document.querySelectorAll('#rotationSeg .seg-btn')) {
    button.setAttribute('aria-pressed', Number(button.dataset.rotation) === motion.writingRotation);
  }
}

function updateManualUi() {
  const connected = Boolean(state.machine.connected);
  const busy = Boolean(state.machineBusy);
  const jobActive = isJobActive();
  const enabled = connected && !jobActive && !busy;
  const ids = [
    'btnPenUp', 'btnPenDown', 'btnSetOrigin', 'btnGoHome',
    'btnMachineHome', 'btnUnlock', 'btnSleep', 'btnReset'
  ];
  for (const id of ids) {
    const node = $(id);
    if (node) node.disabled = !enabled;
  }
  for (const node of document.querySelectorAll('[data-jog]')) node.disabled = !enabled;
  const badge = $('manualBadge');
  if (badge) {
    if (!connected) {
      badge.textContent = '连接后可用';
      badge.className = 'soft-badge';
    } else if (jobActive) {
      badge.textContent = '作业中';
      badge.className = 'soft-badge busy';
    } else if (busy) {
      badge.textContent = '执行中';
      badge.className = 'soft-badge busy';
    } else if (state.machine.port === DEMO_PORT) {
      badge.textContent = '演示模式';
      badge.className = 'soft-badge info';
    } else {
      badge.textContent = '已就绪';
      badge.className = 'soft-badge good';
    }
  }
}

function updateConnectionUi() {
  if (!state.ready && !state.project) return;
  const machine = state.machine;
  const connecting = Boolean(machine.connecting);
  const connected = Boolean(machine.connected);
  const demo = machine.port === DEMO_PORT;
  const dot = $('connDot');
  const bottomDot = $('bottomDot');
  const dotClass = connecting ? 'connecting' : connected ? (demo ? 'demo' : 'connected') : '';
  if (dot) dot.className = `status-dot${dotClass ? ' ' + dotClass : ''}`;
  if (bottomDot) bottomDot.className = `status-dot${dotClass ? ' ' + dotClass : ''}`;
  const connectBtn = $('btnConnect');
  if (connectBtn) {
    const wrap = connectBtn.querySelector('span');
    if (wrap) wrap.textContent = connecting ? '连接中…' : connected ? '断开连接' : '连接设备';
    connectBtn.disabled = connecting;
    connectBtn.className = `btn full ${connected ? 'soft' : 'primary'}`;
    connectBtn.title = connecting ? '正在与控制器握手' : connected ? '断开当前连接' : '打开串口并等待 GRBL 启动';
  }
  setText('connStateText', connecting ? '正在连接…' : connected ? (demo ? '演示设备（模拟 GRBL 1.1）' : '已连接') : '未连接');
  const firmware = machine.firmwareVersion ? `GRBL ${machine.firmwareVersion}` : (machine.firmware || '—');
  const firmwareEl = $('firmwareText');
  if (firmwareEl) {
    firmwareEl.textContent = firmware;
    firmwareEl.title = machine.firmware || '';
  }
  setText('bottomConn', connecting ? '正在连接…' : connected ? (demo ? '演示设备' : '已连接') : '未连接');
  setText('bottomFirmware', firmware);
  const portSelect = $('portSelect');
  const baudSelect = $('baudSelect');
  if (portSelect) portSelect.disabled = connected || connecting;
  if (baudSelect) baudSelect.disabled = connected || connecting;
  const refreshBtn = $('btnRefreshPorts');
  if (refreshBtn) refreshBtn.disabled = connected || connecting;
  renderSerialWarning();
  updateManualUi();
}

function renderSerialWarning() {
  const node = $('serialWarning');
  if (!node) return;
  const serial = state.boot && state.boot.serial;
  let message = '';
  if (state.portsError) message = state.portsError;
  else if (serial && serial.available === false) message = serial.error || '串口模块不可用';
  if (message) {
    node.textContent = `串口不可用：${message}`;
    node.classList.remove('hidden');
  } else {
    node.textContent = '';
    node.classList.add('hidden');
  }
}

function renderPortOptions() {
  if (!state.project) return;
  const portSelect = $('portSelect');
  const baudSelect = $('baudSelect');
  if (!portSelect || !baudSelect) return;
  const desired = (state.machine.connected || state.machine.connecting)
    ? state.machine.port
    : (state.project.machine.port || null);
  portSelect.innerHTML = '';
  const realGroup = document.createElement('optgroup');
  realGroup.label = '串口设备';
  const realPorts = Array.isArray(state.ports) ? state.ports : [];
  const seen = new Set();
  for (const port of realPorts) {
    if (!port || !port.path || seen.has(port.path)) continue;
    seen.add(port.path);
    const option = document.createElement('option');
    option.value = port.path;
    const extra = port.friendlyName || port.manufacturer;
    option.textContent = extra && extra !== port.path ? `${port.path} · ${extra}` : port.path;
    realGroup.appendChild(option);
  }
  if (desired && desired !== DEMO_PORT && !seen.has(desired)) {
    const option = document.createElement('option');
    option.value = desired;
    option.textContent = `${desired}（上次使用）`;
    realGroup.appendChild(option);
    seen.add(desired);
  }
  if (realGroup.children.length) portSelect.appendChild(realGroup);
  const demoGroup = document.createElement('optgroup');
  demoGroup.label = '模拟设备';
  const demoOption = document.createElement('option');
  demoOption.value = DEMO_PORT;
  demoOption.textContent = '演示设备（模拟 GRBL 1.1，无需硬件）';
  demoGroup.appendChild(demoOption);
  portSelect.appendChild(demoGroup);

  let selected = desired;
  if (!selected || !Array.from(portSelect.options).some((o) => o.value === selected)) {
    const firstReal = realPorts.find((p) => p && p.path);
    selected = firstReal ? firstReal.path : DEMO_PORT;
  }
  portSelect.value = selected;

  baudSelect.innerHTML = '';
  const bauds = [9600, 57600, 115200, 230400, 250000, 1000000];
  const currentBaud = Number(state.project.machine.baud) || 115200;
  if (!bauds.includes(currentBaud)) bauds.push(currentBaud);
  bauds.sort((a, b) => a - b);
  for (const baud of bauds) {
    const option = document.createElement('option');
    option.value = String(baud);
    option.textContent = String(baud);
    baudSelect.appendChild(option);
  }
  const machineBaud = Number(state.machine.baud) || currentBaud;
  baudSelect.value = String(bauds.includes(machineBaud) ? machineBaud : currentBaud);
  baudSelect.disabled = state.machine.connected || state.machine.connecting;
}

async function refreshPorts() {
  let result;
  try {
    result = await api.serial.list();
  } catch (err) {
    result = { ports: [], error: friendlyError(err) };
  }
  state.ports = Array.isArray(result.ports) ? result.ports : [];
  state.portsError = result.error || null;
  renderPortOptions();
  updateConnectionUi();
}

function applyMachineSnapshot(snapshot) {
  if (!snapshot) return;
  const wasConnected = state.machine.connected;
  state.machine = {
    ...state.machine,
    ...snapshot,
    job: snapshot.job === undefined ? state.machine.job : snapshot.job
  };
  if (state.machine.connected) state.machine.connecting = false;
  if (state.machine.connecting) state.machine.connected = false;
  if (!state.machine.connected && state.machine.connecting === false && state.job.active) {
    const hadPage = state.job.pageIndex;
    const hadPercent = state.job.percent;
    state.job = {
      ...state.job,
      active: false,
      state: 'disconnected',
      pageIndex: hadPage,
      percent: hadPercent,
      error: '连接已断开'
    };
    showToast('连接已断开，书写作业停止', 'error', 6000);
  }
  updateConnectionUi();
  updateJobUi();
  if (wasConnected !== state.machine.connected) {
    renderPortOptions();
    updateConnectionUi();
  }
  if (!state.machine.connected && $('calibrationDialog')?.open) closeCalibrationDialog();
}

function updateJobUi() {
  if (!state.project) return;
  const job = state.job;
  const active = Boolean(job.active);
  const connected = Boolean(state.machine.connected);
  const badge = $('jobBadge');
  if (badge) {
    const labels = {
      idle: ['空闲', ''],
      starting: ['准备中', 'info'],
      running: ['书写中', 'busy'],
      pausing: ['暂停中', 'busy'],
      paused: ['已暂停', 'busy'],
      resuming: ['继续中', 'busy'],
      completed: ['完成', 'good'],
      stopped: ['已终止', ''],
      error: ['出错', 'danger'],
      disconnected: ['断开', 'danger']
    };
    const [label, cls] = labels[job.state] || labels.idle;
    badge.textContent = label;
    badge.className = `soft-badge${cls ? ' ' + cls : ''}`;
  }

  const pageTotal = state.layout ? state.layout.metrics.pageCount : 0;
  let pageText;
  if (job.pageIndex != null) {
    pageText = `第 ${job.pageIndex + 1} 页`;
    if (job.state === 'completed') pageText += ' · 完成';
  } else if (pageTotal > 0) {
    pageText = `当前页 ${state.pageIndex + 1} / ${pageTotal}`;
  } else {
    pageText = '当前页 —';
  }
  setText('jobPageText', pageText);

  let timeText = '预计 --';
  if (active && job.estimateSeconds > 0) timeText = `预计 ${formatTime(job.estimateSeconds)}`;
  else if (job.state === 'completed') timeText = `用时 ${formatTime((job.elapsedMs || 0) / 1000)}`;
  else if (job.state === 'stopped' || job.state === 'error' || job.state === 'disconnected') {
    timeText = `已用 ${formatTime((job.elapsedMs || 0) / 1000)}`;
  }
  setText('jobTimeText', timeText);

  const pct = clamp(Number(job.percent) || 0, 0, 1);
  const bar = $('jobProgressBar');
  if (bar) {
    bar.style.width = `${(pct * 100).toFixed(1)}%`;
    bar.classList.toggle('active', active && ['starting', 'running', 'resuming'].includes(job.state));
  }
  setText('jobPercentText', `${Math.round(pct * 100)}%`);
  setText('jobElapsedText', formatTime((job.elapsedMs || 0) / 1000));

  const startBtn = $('btnStartJob');
  const pageData = currentPageData();
  const hasStrokes = Boolean(pageData && pageData.strokes && pageData.strokes.length);
  const canStart = connected && !active && !state.machineBusy && hasStrokes;
  if (startBtn) {
    startBtn.disabled = !canStart;
    startBtn.title = !connected ? '请先连接设备' : active ? '作业进行中' : !hasStrokes ? '当前页没有可书写内容' : '开始书写当前页';
    const span = startBtn.querySelector('span');
    if (span) {
      span.textContent = !active ? '开始书写'
        : job.state === 'paused' ? '已暂停'
          : job.state === 'pausing' ? '暂停中…'
            : job.state === 'resuming' ? '继续中…'
              : job.state === 'starting' ? '准备中…'
                : '书写中…';
    }
  }

  const pauseBtn = $('btnPauseJob');
  const stopBtn = $('btnStopJob');
  if (pauseBtn) {
    pauseBtn.disabled = !active || !connected || state.stopInProgress || !['running', 'paused'].includes(job.state);
    const use = pauseBtn.querySelector('use');
    if (use) use.setAttribute('href', job.state === 'paused' ? '#i-play' : '#i-pause');
    const label = $('pauseLabel');
    if (label) {
      label.textContent = job.state === 'paused' ? '继续'
        : job.state === 'pausing' ? '暂停中'
          : job.state === 'resuming' ? '继续中'
            : '暂停';
    }
  }
  if (stopBtn) stopBtn.disabled = !active || !connected || state.stopInProgress || job.state === 'starting';

  let hint = '';
  let hintClass = '';
  if (!connected) hint = '连接机器后可开始书写';
  else if (!active && job.state === 'idle') hint = hasStrokes ? '点击“开始书写”：先完成任务前校准，再发送当前页' : '当前页没有可书写内容';
  else if (state.stopInProgress && active) hint = '正在安全停止：先停发并抬起笔，然后复位…';
  else if (job.state === 'starting') hint = '正在准备字体和 G-code…';
  else if (job.state === 'running') hint = '正在书写，收到控制器的 ok 后继续发送下一行';
  else if (job.state === 'pausing') hint = '正在暂停，已发送的行会执行完并抬起笔…';
  else if (job.state === 'paused') hint = '已暂停。按“继续”恢复书写。';
  else if (job.state === 'resuming') hint = '正在恢复落笔…';
  else if (job.state === 'completed') { hint = '本页书写完成。可以换纸后继续下一页。'; hintClass = 'success'; }
  else if (job.state === 'stopped') hint = '作业已终止，机器已复位。';
  else if (job.state === 'error') { hint = `作业出错：${job.error || '机器返回错误'}`; hintClass = 'error'; }
  else if (job.state === 'disconnected') { hint = '连接已断开，作业停止。'; hintClass = 'error'; }
  const hintEl = $('jobHint');
  if (hintEl) {
    hintEl.textContent = hint;
    hintEl.className = `job-hint${hintClass ? ' ' + hintClass : ''}`;
  }
  updateEditingAvailability();
  updateManualUi();
}

function updateEditingAvailability() {
  if (!state.project) return;
  const locked = isJobActive();
  const textInput = $('textInput');
  if (textInput) textInput.readOnly = locked;
  const ids = [
    'pageWidth', 'pageHeight', 'pageLeft', 'pageRight', 'pageTop', 'pageBottom',
    'lineCount', 'lineHeight', 'fontSizePercent', 'charSpacing', 'templateSelect',
    'btnSaveTemplate', 'btnImportText', 'btnClearText', 'btnParagraphFormat', 'btnOpenFonts',
    'autoParagraph', 'paragraphIndent', 'firstLineAlign', 'naturalEnabled',
    'btnNewProject', 'btnOpenProject', 'projectNameInput'
  ];
  for (const id of ids) {
    const node = $(id);
    if (node) node.disabled = locked;
  }
  for (const button of document.querySelectorAll('#lineModeSeg .seg-btn, #alignSeg .seg-btn, #rotationSeg .seg-btn')) {
    button.disabled = locked;
  }
  const natural = state.project.handwriting;
  if ($('naturalStrength')) $('naturalStrength').disabled = locked || !(natural && natural.enabled);
  if ($('btnNaturalSeed')) $('btnNaturalSeed').disabled = locked || !(natural && natural.enabled);
  updateTemplateButtons();
}

function setMachineBusy(busy) {
  state.machineBusy = Boolean(busy);
  updateManualUi();
  updateJobUi();
}

async function sendMachineCommands(commands, { timeout = 8000, successMessage = null } = {}) {
  if (!state.machine.connected) { showToast('请先连接设备', 'info'); return false; }
  if (isJobActive()) { showToast('作业进行中，暂时不能手动控制', 'info'); return false; }
  if (state.machineBusy) return false;
  setMachineBusy(true);
  try {
    for (const command of commands) await api.machine.command(command, timeout);
    if (successMessage) showToast(successMessage, 'success');
    return true;
  } catch (err) {
    showToast('机器命令失败：' + friendlyError(err), 'error', 6000);
    return false;
  } finally {
    setMachineBusy(false);
  }
}

function applyMachineSnapshotFromState() {
  updateConnectionUi();
  updateJobUi();
}

function handleMachineEvent(event) {
  if (!event || !event.type) return;
  const payload = event.payload;
  switch (event.type) {
    case 'state':
      applyMachineSnapshot(payload);
      break;
    case 'firmware':
      if (payload) {
        state.machine.firmware = payload.line || state.machine.firmware;
        state.machine.firmwareVersion = payload.version || state.machine.firmwareVersion;
        updateConnectionUi();
      }
      break;
    case 'status':
      if (payload) {
        state.machine.grblState = payload.state;
        state.machine.statusRaw = payload.raw || '';
        state.machine.statusSeq = (state.machine.statusSeq || 0) + 1;
        updateCalibrationStatusUi();
      }
      break;
    case 'settings':
      if (payload) state.machine.grblSettings = payload;
      break;
    case 'log':
      if (payload) recordLog(payload);
      break;
    case 'jobState':
      handleJobStateEvent(payload);
      break;
    case 'jobProgress':
      handleJobProgressEvent(payload);
      break;
    case 'jobComplete':
      handleJobCompleteEvent(payload);
      break;
    case 'jobError':
      handleJobErrorEvent(payload);
      break;
    case 'machineError':
      if (payload && payload.message) showToast(payload.message, 'error', 6000);
      break;
    case 'alarm':
      if (payload && payload.line) showToast(`控制器警报：${payload.line}`, 'error', 6000);
      break;
    default:
      break;
  }
}

function jobEventMatches(payload) {
  if (!payload || payload.jobId == null) return true;
  if (state.job.jobId == null) return true;
  return state.job.jobId === payload.jobId;
}

function handleJobStateEvent(payload) {
  if (!payload || !jobEventMatches(payload)) return;
  if (payload.jobId != null && state.job.jobId == null) state.job.jobId = payload.jobId;
  if (payload.total > 0) {
    state.job.total = payload.total;
    state.job.sent = payload.sent ?? state.job.sent;
    state.job.acked = payload.acked ?? state.job.acked;
    if (state.job.state === 'running' || state.job.state === 'paused' || state.job.state === 'pausing' || state.job.state === 'resuming' || payload.state === 'stopped') {
      state.job.percent = payload.percent != null ? payload.percent : (state.job.total ? state.job.acked / state.job.total : 0);
    }
  }
  if (payload.elapsedMs != null && payload.elapsedMs > 0) state.job.elapsedMs = payload.elapsedMs;
  const next = payload.state || 'running';
  const terminal = ['completed', 'stopped', 'error', 'disconnected'];
  state.job.state = next;
  state.job.active = !terminal.includes(next);
  if (next === 'completed') state.job.percent = 1;
  if (next === 'stopped') showToast('作业已终止', 'info');
  if (next === 'disconnected') showToast('连接已断开，作业停止', 'error', 6000);
  updateJobUi();
}

function handleJobProgressEvent(payload) {
  if (!payload || !jobEventMatches(payload)) return;
  if (payload.jobId != null && state.job.jobId == null) state.job.jobId = payload.jobId;
  if (payload.total != null) state.job.total = payload.total;
  if (payload.sent != null) state.job.sent = payload.sent;
  if (payload.acked != null) state.job.acked = payload.acked;
  if (payload.percent != null) state.job.percent = payload.percent;
  if (payload.elapsedMs != null && payload.elapsedMs > 0) state.job.elapsedMs = payload.elapsedMs;
  if (payload.state && !isJobActive()) {
    if (payload.state === 'paused' || payload.state === 'pausing' || payload.state === 'resuming' || payload.state === 'running') {
      state.job.state = payload.state;
    }
  }
  updateJobUi();
}

function handleJobCompleteEvent(payload) {
  if (payload && !jobEventMatches(payload)) return;
  if (payload && payload.jobId != null) state.job.jobId = payload.jobId;
  state.job.active = false;
  state.job.state = 'completed';
  state.job.percent = 1;
  state.job.total = payload && payload.total ? payload.total : state.job.total;
  state.job.sent = state.job.total;
  state.job.acked = state.job.total;
  state.job.elapsedMs = payload && payload.elapsedMs != null ? payload.elapsedMs : state.job.elapsedMs;
  updateJobUi();
  const pageLabel = state.job.pageIndex != null ? `第 ${state.job.pageIndex + 1} 页` : '当前页';
  showToast(`${pageLabel}书写完成，用时 ${formatTime((state.job.elapsedMs || 0) / 1000)}`, 'success', 5000);
}

function handleJobErrorEvent(payload) {
  if (payload && !jobEventMatches(payload)) return;
  const message = payload && payload.message ? payload.message : '机器返回错误';
  const id = state.job.jobId;
  state.job.active = false;
  state.job.state = 'error';
  state.job.error = message;
  if (state.job.jobId == null && payload && payload.jobId != null) state.job.jobId = payload.jobId;
  updateJobUi();
  showToast(`作业出错：${message}`, 'error', 7000);
  return id;
}

async function connectMachine() {
  if (!state.project || state.machine.connecting) return;
  if (state.machine.connected) {
    await disconnectMachine();
    return;
  }
  const port = $('portSelect').value;
  const baud = Number($('baudSelect').value) || 115200;
  if (!port) { showToast('没有可用的串口，请刷新或选择演示设备', 'error'); return; }
  if (port !== DEMO_PORT && state.boot && state.boot.serial && state.boot.serial.available === false) {
    showToast('串口模块不可用，可以使用“演示设备”体验，或修复 serialport 原生绑定', 'error', 6000);
    return;
  }
  state.machine.connecting = true;
  state.machine.port = port;
  state.machine.baud = baud;
  updateConnectionUi();
  try {
    const snapshot = await api.machine.connect({ port, baud, mock: port === DEMO_PORT });
    if (snapshot) applyMachineSnapshot(snapshot);
    state.project.machine.port = port;
    state.project.machine.baud = baud;
    scheduleSave();
    showToast(port === DEMO_PORT ? '已连接演示设备（模拟 GRBL 1.1）' : `已连接 ${port}`, 'success');
  } catch (err) {
    state.machine.connecting = false;
    updateConnectionUi();
    showToast(`连接失败：${friendlyError(err)}`, 'error', 9000);
  } finally {
    state.machine.connecting = false;
    updateConnectionUi();
    updateJobUi();
  }
}

async function disconnectMachine() {
  if (!state.machine.connected && !state.machine.connecting) return;
  if (isJobActive()) {
    const ok = await openConfirm({
      title: '断开会终止作业',
      message: '书写作业正在进行中。断开连接会终止作业并让机器复位，确定继续吗？',
      okText: '终止并断开', danger: true
    });
    if (!ok) return;
    try { await api.machine.stopJob(); } catch (_) { /* ignore */ }
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  try {
    await api.machine.disconnect();
    updateConnectionUi();
    updateJobUi();
    showToast('已断开连接', 'info');
  } catch (err) {
    showToast('断开连接失败：' + friendlyError(err), 'error', 6000);
  }
}

async function handleJog(direction) {
  if (!state.project) return;
  if (direction === 'home') {
    const pen = penCommands(state.project.motion);
    await sendMachineCommands([pen.up, 'G90G0 X0Y0'], { timeout: 12000, successMessage: '已回到工件原点' });
    return;
  }
  const distance = Number($('jogDistance').value) || state.project.machine.jogDist || 1;
  if (state.project.machine.jogDist !== distance) {
    state.project.machine.jogDist = distance;
    scheduleSave();
  }
  let dx = 0, dy = 0;
  if (direction === 'X+') dx = distance;
  else if (direction === 'X-') dx = -distance;
  else if (direction === 'Y+') dy = distance;
  else if (direction === 'Y-') dy = -distance;
  const command = jogCommand(dx, dy, 0, state.project.motion.jogSpeed);
  await sendMachineCommands([command], { timeout: 10000 });
}

async function handlePen(up) {
  if (!state.project) return;
  const pen = penCommands(state.project.motion);
  await sendMachineCommands([up ? pen.up : pen.down], { timeout: 10000, successMessage: up ? '已抬笔' : '已落笔' });
}

async function handleSetOrigin() {
  if (!state.project) return;
  await sendMachineCommands([zeroCommand(state.project.motion)], { timeout: 10000, successMessage: '已把当前位置设为工件原点' });
}

async function handleMachineHome() {
  await sendMachineCommands(['$H'], { timeout: 60000, successMessage: '回机械原点完成' });
}

async function handleUnlock() {
  const ok = await sendMachineCommands(['$X'], { timeout: 10000, successMessage: '警报已解除' });
  if (ok) api.machine.realtime('status').catch(() => {});
}

async function handleSleep() {
  await sendMachineCommands(['$SLP'], { timeout: 10000, successMessage: '已发送休眠/关闭电机命令' });
}

async function handleReset() {
  if (!state.machine.connected) { showToast('请先连接设备', 'info'); return; }
  if (isJobActive()) { showToast('作业进行中，请使用“终止”', 'info'); return; }
  if (state.machineBusy) return;
  setMachineBusy(true);
  try {
    await api.machine.realtime('reset');
    showToast('已发送复位', 'info');
  } catch (err) {
    showToast('复位失败：' + friendlyError(err), 'error', 6000);
  } finally {
    setMachineBusy(false);
  }
}

async function settleGlyphs() {
  if (!state.ready) return;
  if (state.textTimer) { clearTimeout(state.textTimer); state.textTimer = null; }
  if (state.glyphTimer) { clearTimeout(state.glyphTimer); state.glyphTimer = null; }
  while (state.glyphSyncRunning) {
    await new Promise((resolve) => setTimeout(resolve, 18));
  }
  await runGlyphSync();
}

function buildPageJob(pageData, { splitAutoZero = false, forceZero = false } = {}) {
  if (!pageData || !state.project) return null;
  // splitAutoZero separates the slow G10 work-offset write from the 100-byte
  // GRBL stream. The UI sends packet.preCommands with its own ok wait first.
  return buildJobPacket(pageData, state.project.motion, { splitAutoZero, forceZero, pageSize: state.project.page });
}

/* --------------------------------------------------------------------------
   Mandatory pre-job calibration
   There are no usable limit switches / position feedback on this machine.
   "Soft limits" cannot detect that the gantry was bumped. Every formal job
   therefore starts with a modal: raise the pen, let the user jog back to the
   fixed physical starting point, then zero the work coordinates at that point.
   -------------------------------------------------------------------------- */
function updateCalibrationStatusUi() {
  const dialog = $('calibrationDialog');
  if (!dialog || !dialog.open) return;
  const status = state.machine.grblState || '…';
  const label = state.machine.connected
    ? `GRBL ${state.machine.firmwareVersion || '1.1'} · ${status}`
    : '未连接';
  $('calibrationMachineState').textContent = label;
  const match = /MPos:\s*(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)/.exec(state.machine.statusRaw || '');
  $('calibrationPosition').textContent = match
    ? `MPos  X ${Number(match[1]).toFixed(3)}  Y ${Number(match[2]).toFixed(3)}  Z ${Number(match[3]).toFixed(3)} mm`
    : 'MPos —';
}

function updateCalibrationUi() {
  const dialog = $('calibrationDialog');
  if (!dialog || !dialog.open) return;
  const calib = state.calibration;
  const connected = Boolean(state.machine.connected && state.project);
  const canMove = connected && calib.penUp && !calib.busy;
  $('calibrationConfirm').disabled = !canMove;
  for (const button of document.querySelectorAll('[data-calibration-jog]')) button.disabled = !canMove;
  $('calibrationJogDistance').disabled = calib.busy || !connected;
  $('calibrationPenUp').disabled = calib.busy || !connected;
  $('calibrationSaveRef').disabled = true;
  $('calibrationGotoRef').disabled = true;
  $('calibrationClearRef').disabled = true;
  $('calibrationCancel').disabled = calib.busy;
  $('calibrationClose').disabled = calib.busy;
  setText('calibrationReference', '动态基准：以本次确认时的笔尖位置为零');
  const hint = $('calibrationHint');
  let text = '';
  let tone = 'busy';
  if (!connected) {
    text = '连接已断开，请取消并重新连接机器。';
    tone = 'error';
  } else if (calib.busy) {
    text = calib.busyText || (calib.penUp ? '正在执行机器命令…' : '正在抬笔，请稍候…');
    tone = 'busy';
  } else if (calib.error) {
    text = calib.error;
    tone = 'error';
  } else if (calib.penUp) {
    text = '已抬笔。请用点动把笔尖放到本次起始点，点击“校准并开始书写”会把该点设为零。';
    tone = 'success';
  } else {
    text = '正在准备抬笔…';
    tone = 'busy';
  }
  hint.textContent = text;
  hint.className = 'calibration-hint ' + tone;
  updateCalibrationStatusUi();
}

function stopCalibrationPolling() {
  if (state.calibration.timer) clearInterval(state.calibration.timer);
  state.calibration.timer = null;
}

function startCalibrationPolling() {
  stopCalibrationPolling();
  const tick = () => {
    if (!state.machine.connected) return;
    api.machine.realtime('status').catch(() => {});
  };
  state.calibration.timer = setInterval(tick, 500);
  tick();
}

function cleanupCalibrationDialog() {
  stopCalibrationPolling();
  state.calibration.busy = false;
  state.calibration.penUp = false;
  state.calibration.error = '';
  state.calibration.atReference = false;
  state.calibration.busyText = '';
}

function closeCalibrationDialog() {
  const dialog = $('calibrationDialog');
  if (dialog && dialog.open) dialog.close();
}

async function requestJobStart() {
  if (!state.ready || !state.project) return;
  if (!state.machine.connected) { showToast('请先连接机器', 'info'); return; }
  if (state.machine.grblState === 'Alarm') {
    showToast('控制器处于警报锁定状态。请先在右侧“手动控制”中点“解除警报”，再重新开始书写。', 'error', 7000);
    return;
  }
  if (isJobActive()) { showToast('作业正在进行中', 'info'); return; }
  if (state.machineBusy) { showToast('机器正在执行其他命令，请稍候', 'info'); return; }
  const pageData = currentPageData();
  if (!pageData || !pageData.strokes || !pageData.strokes.length) { showToast('当前页没有可书写内容', 'info'); return; }
  if ($('calibrationDialog').open) return;
  openCalibrationDialog();
}

function openCalibrationDialog() {
  const dialog = $('calibrationDialog');
  if (!dialog || dialog.open) return;
  state.calibration.busy = false;
  state.calibration.penUp = false;
  state.calibration.error = '';
  state.calibration.atReference = false;
  state.calibration.busyText = '';
  state.machine.statusRaw = '';
  $('calibrationJogDistance').value = '1';
  $('calibrationRotationNote').hidden = state.project.motion.writingRotation !== 180;
  dialog.showModal();
  startCalibrationPolling();
  updateCalibrationUi();
  primeCalibrationDialog();
}

async function primeCalibrationDialog() {
  // v1.3.3 dynamic origin: opening calibration only lifts the pen. The user
  // jogs to the physical start point manually; nothing moves to a stored
  // machine-coordinate reference.
  await raisePenForCalibration();
}

async function goToCalibrationReference() {
  const calib = state.calibration;
  const ref = state.project && state.project.machine ? state.project.machine.originRef : null;
  if (!ref || calib.busy || !calib.penUp || !state.machine.connected) {
    updateCalibrationUi();
    return false;
  }
  calib.busy = true;
  calib.busyText = '正在自动回到固定基准…';
  calib.error = '';
  calib.atReference = false;
  updateCalibrationUi();
  try {
    const jog = Math.max(1, Number(state.project.motion.jogSpeed) || 4000);
    // G53 makes this an absolute machine-coordinate move, independent of the
    // temporary work zero used for the page. Pen is already lifted.
    await api.machine.command(`G53 G0 X${Number(ref.x).toFixed(3)}Y${Number(ref.y).toFixed(3)}F${jog}`, 12000);
    const idle = await waitForGrblIdleFresh(15000, 120);
    if (!idle) throw new Error('没有等到 GRBL 回到 Idle，无法确认已到固定基准');
    calib.atReference = true;
    return true;
  } catch (err) {
    calib.error = '回到固定基准失败：' + friendlyError(err);
    showToast(calib.error, 'error', 6500);
    return false;
  } finally {
    calib.busy = false;
    calib.busyText = '';
    updateCalibrationUi();
    if (state.machine.connected) api.machine.realtime('status').catch(() => {});
  }
}

async function saveCalibrationReference() {
  const calib = state.calibration;
  if (calib.busy || !calib.penUp || !state.project || !state.machine.connected) {
    updateCalibrationUi();
    return;
  }
  calib.busy = true;
  calib.busyText = '正在保存固定基准…';
  calib.error = '';
  updateCalibrationUi();
  try {
    const seq = state.machine.statusSeq || 0;
    await api.machine.realtime('status');
    const responseDeadline = Date.now() + 1500;
    while ((state.machine.statusSeq || 0) === seq && Date.now() < responseDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const pos = parseGrblMpos(state.machine.statusRaw);
    if (!pos) throw new Error('还没有读到当前 MPos，请稍后再试');
    if (state.machine.grblState !== 'Idle') throw new Error('机器当前不在 Idle，不能保存基准');
    state.project.machine.originRef = {
      x: Math.round(pos.x * 1000) / 1000,
      y: Math.round(pos.y * 1000) / 1000
    };
    calib.atReference = true;
    scheduleSave();
    showToast(`已保存固定基准：MPos X ${state.project.machine.originRef.x.toFixed(3)}  Y ${state.project.machine.originRef.y.toFixed(3)}`, 'success', 5500);
  } catch (err) {
    calib.error = '保存固定基准失败：' + friendlyError(err);
    showToast(calib.error, 'error', 6500);
  } finally {
    calib.busy = false;
    calib.busyText = '';
    updateCalibrationUi();
  }
}

function clearCalibrationReference() {
  if (!state.project || state.calibration.busy) return;
  if (!state.project.machine.originRef) return;
  state.project.machine.originRef = null;
  state.calibration.atReference = false;
  scheduleSave();
  updateCalibrationUi();
  showToast('已清除固定基准，可以手动点动对位', 'info');
}

async function raisePenForCalibration() {
  const calib = state.calibration;
  if (!state.project || calib.busy || !state.machine.connected) {
    updateCalibrationUi();
    return false;
  }
  calib.busy = true;
  calib.busyText = '正在抬起笔…';
  calib.penUp = false;
  calib.error = '';
  updateCalibrationUi();
  try {
    await api.machine.command(penCommands(state.project.motion).up, 10000);
    calib.penUp = true;
    return true;
  } catch (err) {
    const reason = friendlyError(err);
    calib.error = /alarm/i.test(reason)
      ? '机器处于警报锁定：请取消本窗口，在右侧“手动控制”中点“解除警报”，再重新开始。'
      : '抬笔失败：' + reason;
    showToast(calib.error, 'error', 6000);
    return false;
  } finally {
    calib.busy = false;
    calib.busyText = '';
    updateCalibrationUi();
    if (state.machine.connected) api.machine.realtime('status').catch(() => {});
  }
}

async function calibrationJog(direction) {
  const calib = state.calibration;
  if (calib.busy || !calib.penUp || !state.machine.connected || !state.project) return;
  const distance = Number($('calibrationJogDistance').value) || 1;
  let dx = 0, dy = 0;
  if (direction === 'X+') dx = distance;
  else if (direction === 'X-') dx = -distance;
  else if (direction === 'Y+') dy = distance;
  else if (direction === 'Y-') dy = -distance;
  calib.busy = true;
  calib.busyText = '正在点动…';
  calib.error = '';
  updateCalibrationUi();
  try {
    await api.machine.command(jogCommand(dx, dy, 0, state.project.motion.jogSpeed), 10000);
  } catch (err) {
    calib.error = '点动失败：' + friendlyError(err);
    showToast(calib.error, 'error', 6000);
  } finally {
    calib.busy = false;
    calib.busyText = '';
    updateCalibrationUi();
    if (state.machine.connected) api.machine.realtime('status').catch(() => {});
  }
}

async function confirmCalibrationAndStart() {
  const calib = state.calibration;
  if (calib.busy) return;
  if (!state.machine.connected) {
    calib.error = '连接已断开，不能开始作业';
    updateCalibrationUi();
    return;
  }
  if (!calib.penUp) {
    calib.error = '请先等待抬笔成功';
    updateCalibrationUi();
    return;
  }
  closeCalibrationDialog();
  // startJob sends the G10 pre-command and waits for its own ok before it
  // streams the formal page. forceZero makes this calibration authoritative
  // even if the ordinary auto-zero preference is off.
  await startJob({ forceZero: true });
}

async function startJob({ forceZero = false } = {}) {
  if (!state.ready || !state.project) return;
  if (!state.machine.connected) { showToast('请先连接机器', 'info'); return; }
  if (isJobActive()) { showToast('作业正在进行中', 'info'); return; }
  if (state.machineBusy) { showToast('机器正在执行其他命令，请稍候', 'info'); return; }
  if (!currentPageData()) { showToast('当前页没有可书写内容', 'info'); return; }

  state.job = { ...idleJobState(), active: true, state: 'starting' };
  updateJobUi();
  try {
    await settleGlyphs();
    if (!state.machine.connected) throw new Error('连接已断开');
    const pageData = currentPageData();
    if (!pageData || !pageData.strokes || !pageData.strokes.length) throw new Error('当前页没有可书写内容');
    const marks = pageData.missingMarks || [];
    if (marks.length) {
      const chars = [...new Set(marks.map((m) => m.char))];
      const ok = await openConfirm({
        title: '当前页存在缺字',
        message: `当前页缺少 ${chars.length} 个字符：${chars.slice(0, 40).join(' ')}${chars.length > 40 ? ' …' : ''}\n\n这些字会被跳过。仍然开始书写吗？`,
        okText: '仍然开始',
        cancelText: '返回'
      });
      if (!ok) {
        state.job = idleJobState();
        updateJobUi();
        return;
      }
    }
    const jobData = buildPageJob(pageData, { splitAutoZero: true, forceZero });
    state.job = {
      ...idleJobState(),
      active: true,
      state: 'starting',
      pageIndex: state.pageIndex,
      total: jobData.lines.length,
      estimateSeconds: jobData.estimateSeconds
    };
    updateJobUi();
    for (const command of jobData.preCommands) {
      await api.machine.command(command, 5000);
    }
    const result = await api.machine.runJob(jobData.lines, {
      penUpLine: jobData.penUpLine,
      penDownLine: jobData.penDownLine,
      title: state.project.name
    });
    if (result && result.jobId != null) state.job.jobId = result.jobId;
    if (result && result.total != null) state.job.total = result.total;
    if (state.job.state === 'starting') state.job.state = 'running';
    updateJobUi();
  } catch (err) {
    const pageIndex = state.job.pageIndex;
    const total = state.job.total;
    state.job = {
      ...idleJobState(),
      state: 'error',
      pageIndex,
      total,
      error: friendlyError(err)
    };
    updateJobUi();
    showToast('无法开始作业：' + friendlyError(err), 'error', 7000);
  }
}

async function handlePauseResume() {
  if (!state.job.active) return;
  try {
    if (state.job.state === 'paused') {
      await api.machine.resumeJob();
    } else if (state.job.state === 'running') {
      await api.machine.pauseJob();
    }
  } catch (err) {
    showToast('暂停/继续失败：' + friendlyError(err), 'error', 6000);
  }
}

function parseGrblMpos(raw) {
  const match = /MPos:\s*(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)/.exec(raw || '');
  return match ? { x: Number(match[1]), y: Number(match[2]), z: Number(match[3]) } : null;
}

/**
 * Ask GRBL for a fresh status until it reports Idle. A serial `ok` for the
 * pen-up line only means it entered the planner, not that the motors finished.
 * A soft reset while the planner is still executing raises
 * `ALARM: Abort during cycle`, so wait for a fresh Idle before resetting.
 */
async function waitForGrblIdleFresh(timeoutMs = 12000, settleMs = 0) {
  if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const seq = state.machine.statusSeq || 0;
    try { await api.machine.realtime('status'); } catch (_) { /* disconnect handled below */ }
    const responseDeadline = Math.min(deadline, Date.now() + 900);
    while ((state.machine.statusSeq || 0) === seq && Date.now() < responseDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if ((state.machine.statusSeq || 0) === seq) continue;
    if (!state.machine.connected) return false;
    if (state.machine.grblState === 'Idle') return true;
    if (state.machine.grblState === 'Alarm' || state.machine.grblState === 'Check') return false;
    await new Promise((resolve) => setTimeout(resolve, 90));
  }
  return false;
}

async function handleStopJob() {
  if (!state.job.active || state.stopInProgress) return;
  state.stopInProgress = true;
  updateJobUi();
  try {
    const live = await api.machine.state();
    const phase = live && live.job ? live.job.state : null;
    if (!phase) return;
    if (phase === 'running' || phase === 'resuming') {
      // GRBL raises ALARM: Abort during cycle (and locks $ until $X) if a
      // soft reset arrives while axes are moving. Therefore "终止" first
      // performs the proven pause handshake: stop sending, wait for the
      // in-flight window, and lift the pen. Then wait for Idle and reset.
      await api.machine.pauseJob();
    } else if (phase !== 'paused' && phase !== 'pausing') {
      await api.machine.stopJob();
      return;
    }
    let paused = phase === 'paused';
    const deadline = Date.now() + 15000;
    while (!paused && Date.now() < deadline) {
      const snap = await api.machine.state();
      if (!snap || !snap.job) return; // completed or disconnected meanwhile
      if (snap.job.state === 'paused') { paused = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!paused) {
      showToast('暂停抬笔超时，未发送软复位。请检查机器状态后再操作。', 'error', 7000);
      return;
    }
    // `paused` from the controller only means the serial window drained and
    // the pen-up line was acknowledged. The planner may still be moving!
    const idle = await waitForGrblIdleFresh(12000, 120);
    if (!idle) {
      showToast('没有等到 GRBL 实际回到 Idle，未发送软复位（避免再次锁机）。请确认机器停止后再点“复位”。', 'error', 7000);
      return;
    }
    await api.machine.stopJob();
  } catch (err) {
    showToast('终止失败：' + friendlyError(err), 'error', 6000);
  } finally {
    state.stopInProgress = false;
    updateJobUi();
  }
}

async function handleExportCurrent() {
  await settleGlyphs();
  const pageData = currentPageData();
  if (!pageData || !pageData.strokes || !pageData.strokes.length) {
    showToast('当前页没有可书写内容', 'info');
    return;
  }
  const jobData = buildPageJob(pageData);
  const name = `${safeFileName(state.project.name, '墨刻')}_page_${state.pageIndex + 1}.gcode`;
  try {
    const result = await api.files.save({
      kind: 'gcode',
      content: gcodeText(jobData.lines),
      suggestedName: name
    });
    if (result && !result.canceled) showToast(`已导出 ${result.name}`, 'success');
  } catch (err) {
    showToast('导出失败：' + friendlyError(err), 'error', 6000);
  }
}

async function handleExportAll() {
  await settleGlyphs();
  if (!state.layout || !state.layout.pages.length) {
    showToast('没有可导出的页面', 'info');
    return;
  }
  const files = [];
  for (let i = 0; i < state.layout.pages.length; i++) {
    const pageData = state.layout.pages[i];
    if (!pageData.strokes || !pageData.strokes.length) continue;
    const jobData = buildPageJob(pageData);
    files.push({
      name: `${safeFileName(state.project.name, '墨刻')}_page_${i + 1}.gcode`,
      content: gcodeText(jobData.lines)
    });
  }
  if (!files.length) { showToast('没有可导出的内容', 'info'); return; }
  try {
    const result = await api.files.savePages({ files });
    if (result && !result.canceled) showToast(`已导出 ${result.files.length} 个文件到 ${result.dir}`, 'success', 5000);
  } catch (err) {
    showToast('导出失败：' + friendlyError(err), 'error', 6000);
  }
}

/* --------------------------------------------------------------------------
   Settings dialog
   -------------------------------------------------------------------------- */
function updatePenFieldGroups() {
  const penType = $('penType').value;
  $('stepperFields').classList.toggle('hidden', penType !== 'stepper');
  $('servoFields').classList.toggle('hidden', !(penType === 'servo' || penType === 'laser'));
  $('servoBachinFields').classList.toggle('hidden', penType !== 'servo_bachin');
}

function openSettingsDialog() {
  if (!state.project) return;
  const motion = state.project.motion;
  $('penType').value = motion.penType;
  $('writingRotation').value = String(motion.writingRotation);
  $('writingRotation').disabled = isJobActive();
  $('zUp').value = formatInput(motion.zUp, 3);
  $('zDown').value = formatInput(motion.zDown, 3);
  $('zSpeed').value = formatInput(motion.zSpeed, 0);
  $('laserPower').value = formatInput(motion.laserPower, 0);
  $('penUpPos').value = formatInput(motion.penUpPos, 0);
  $('penDownPos').value = formatInput(motion.penDownPos, 0);
  $('feedRate').value = formatInput(motion.feedRate, 1);
  $('jogSpeed').value = formatInput(motion.jogSpeed, 1);
  $('toolOnDelay').value = formatInput(motion.toolOnDelay, 3);
  $('toolOffDelay').value = formatInput(motion.toolOffDelay, 3);
  $('autoSetZero').checked = Boolean(motion.autoSetZero);
  $('offsetX').value = formatInput(motion.offsetX, 3);
  $('offsetY').value = formatInput(motion.offsetY, 3);
  $('startGcode').value = motion.startGcode || '';
  $('endGcode').value = motion.endGcode || '';
  updatePenFieldGroups();
  const dialog = $('settingsDialog');
  if (!dialog.open) dialog.showModal();
}

function formNumber(id, fallback) {
  const raw = $(id).value.trim();
  if (raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function applySettingsDialog() {
  if (!state.project) return;
  const current = state.project.motion;
  const updated = normalizeMotion({
    ...current,
    penType: $('penType').value,
    writingRotation: isJobActive() ? current.writingRotation : $('writingRotation').value,
    zUp: formNumber('zUp', current.zUp),
    zDown: formNumber('zDown', current.zDown),
    zSpeed: formNumber('zSpeed', current.zSpeed),
    laserPower: formNumber('laserPower', current.laserPower),
    penUpPos: formNumber('penUpPos', current.penUpPos),
    penDownPos: formNumber('penDownPos', current.penDownPos),
    feedRate: formNumber('feedRate', current.feedRate),
    jogSpeed: formNumber('jogSpeed', current.jogSpeed),
    toolOnDelay: formNumber('toolOnDelay', current.toolOnDelay),
    toolOffDelay: formNumber('toolOffDelay', current.toolOffDelay),
    autoSetZero: $('autoSetZero').checked,
    offsetX: formNumber('offsetX', current.offsetX),
    offsetY: formNumber('offsetY', current.offsetY),
    startGcode: $('startGcode').value,
    endGcode: $('endGcode').value
  });
  state.project.motion = updated;
  updateMotionSummary();
  scheduleRender();
  const dialog = $('settingsDialog');
  if (dialog.open) dialog.close();
  scheduleSave();
  updateJobUi();
  showToast(isJobActive() ? '运动参数已保存，将在下次作业生效' : '运动参数已保存', 'success');
}

/* --------------------------------------------------------------------------
   Fonts dialog
   -------------------------------------------------------------------------- */
function openFontsDialog() {
  if (!state.project) return;
  if (isJobActive()) {
    showToast('作业进行中，暂时不能切换字体', 'info');
    return;
  }
  state.fontsDraft = state.project.fonts.filter((file) => state.fontInfoMap.has(file));
  if (!state.fontsDraft.length) state.fontsDraft = defaultFontFiles();
  renderFontsDialog();
  const dialog = $('fontsDialog');
  if (!dialog.open) dialog.showModal();
}

function renderFontsDialog() {
  const stack = $('fontDraftStack');
  const list = $('fontList');
  if (!stack || !list) return;
  stack.innerHTML = '';
  if (!state.fontsDraft.length) {
    const hint = document.createElement('p');
    hint.className = 'hint-text';
    hint.textContent = '尚未选择字体。请在右侧勾选字体，或导入 .gfont 文件。';
    stack.appendChild(hint);
  } else {
    state.fontsDraft.forEach((file, index) => {
      const info = state.fontInfoMap.get(file);
      const item = document.createElement('div');
      item.className = 'font-stack-item';
      const badge = document.createElement('span');
      badge.className = 'font-stack-index';
      badge.textContent = String(index + 1);
      const name = document.createElement('span');
      name.className = 'font-stack-name';
      name.textContent = info ? info.name : file;
      name.title = file;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'icon-button small';
      remove.title = '移除';
      remove.innerHTML = iconSvg('x');
      remove.addEventListener('click', () => {
        if (state.fontsDraft.length <= 1) {
          showToast('至少保留一种字体', 'info');
          return;
        }
        state.fontsDraft = state.fontsDraft.filter((f) => f !== file);
        renderFontsDialog();
      });
      item.appendChild(badge);
      item.appendChild(name);
      item.appendChild(remove);
      stack.appendChild(item);
    });
  }

  list.innerHTML = '';
  if (!state.fonts.length) {
    const hint = document.createElement('p');
    hint.className = 'hint-text';
    hint.textContent = '还没有可用的 .gfont 字体。请点击左侧“导入 .gfont 字体”。';
    list.appendChild(hint);
    return;
  }
  for (const info of state.fonts) {
    const selectedIndex = state.fontsDraft.indexOf(info.file);
    const row = document.createElement('div');
    row.className = `font-row${selectedIndex >= 0 ? ' selected' : ''}`;
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selectedIndex >= 0;
    checkbox.setAttribute('aria-label', `选择字体 ${info.name}`);
    checkbox.addEventListener('change', () => toggleFontDraft(info.file));
    const main = document.createElement('div');
    main.className = 'font-row-main';
    const top = document.createElement('div');
    top.className = 'font-row-top';
    const name = document.createElement('span');
    name.className = 'font-row-name';
    name.textContent = info.name;
    top.appendChild(name);
    const tagType = document.createElement('span');
    tagType.className = 'font-tag';
    tagType.textContent = info.typeName || '字体';
    top.appendChild(tagType);
    const tagCount = document.createElement('span');
    tagCount.className = 'font-tag';
    tagCount.textContent = `${info.glyphCount} 字`;
    top.appendChild(tagCount);
    const sourceLabel = { bundled: '自带', user: '已导入', legacy: '原软件' }[info.source];
    if (sourceLabel) {
      const tagSource = document.createElement('span');
      tagSource.className = 'font-tag';
      tagSource.textContent = sourceLabel;
      top.appendChild(tagSource);
    }
    if (selectedIndex === 0) {
      const tagPrimary = document.createElement('span');
      tagPrimary.className = 'font-tag primary';
      tagPrimary.textContent = '首选';
      top.appendChild(tagPrimary);
    }
    main.appendChild(top);
    if (info.desc) {
      const desc = document.createElement('div');
      desc.className = 'font-row-desc';
      desc.textContent = info.desc;
      main.appendChild(desc);
    }
    const meta = document.createElement('div');
    meta.className = 'font-row-meta';
    const metaParts = [`${info.file}`, `em ${info.em}`, info.author ? `作者 ${info.author}` : ''].filter(Boolean);
    meta.textContent = metaParts.join(' · ');
    main.appendChild(meta);
    if (selectedIndex > 0) {
      const primaryBtn = document.createElement('button');
      primaryBtn.type = 'button';
      primaryBtn.className = 'font-primary-btn';
      primaryBtn.textContent = '设为首选';
      primaryBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        makeFontPrimary(info.file);
      });
      main.appendChild(primaryBtn);
    }
    row.appendChild(checkbox);
    row.appendChild(main);
    row.addEventListener('click', (event) => {
      if (event.target.closest('button, input')) return;
      toggleFontDraft(info.file);
    });
    list.appendChild(row);
  }
}

function toggleFontDraft(file) {
  const index = state.fontsDraft.indexOf(file);
  if (index >= 0) {
    if (state.fontsDraft.length <= 1) {
      showToast('至少保留一种字体', 'info');
      renderFontsDialog();
      return;
    }
    state.fontsDraft.splice(index, 1);
  } else if (state.fontInfoMap.has(file)) {
    state.fontsDraft.push(file);
  }
  renderFontsDialog();
}

function makeFontPrimary(file) {
  if (!state.fontsDraft.includes(file) || !state.fontInfoMap.has(file)) return;
  state.fontsDraft = [file, ...state.fontsDraft.filter((f) => f !== file)];
  renderFontsDialog();
}

async function importFontFile() {
  try {
    const result = await api.fonts.import();
    if (!result || result.canceled) return;
    state.fonts = Array.isArray(result.fonts) ? result.fonts : state.fonts;
    rebuildFontInfo();
    delete state.fontData[result.file];
    delete state.glyphAttempted[result.file];
    if (!state.fontsDraft.includes(result.file)) state.fontsDraft.push(result.file);
    renderFontsDialog();
    showToast(`已导入字体：${result.name}`, 'success');
  } catch (err) {
    showToast('导入字体失败：' + friendlyError(err), 'error', 7000);
  }
}

function applyFontsDialog() {
  if (!state.fontsDraft.length) {
    showToast('至少选择一种字体', 'info');
    return;
  }
  if (!state.project) return;
  state.project.fonts = sanitizeFontList(state.fontsDraft);
  ensureFontDataEntries();
  const dialog = $('fontsDialog');
  if (dialog.open) dialog.close();
  updateFontChips();
  runGlyphSync();
  updateJobUi();
  scheduleSave();
  showToast('字体顺序已更新', 'success');
}

function closeFontsDialog() {
  const dialog = $('fontsDialog');
  if (dialog && dialog.open) dialog.close();
}

/* --------------------------------------------------------------------------
   Log dialog
   -------------------------------------------------------------------------- */
function logPrefix(dir) {
  return dir === 'tx' ? '>>> ' : dir === 'rx' ? '<<< ' : '· ';
}

function formatLogLine(entry) {
  const time = formatTimestamp(entry.ts || Date.now());
  return `[${time}] ${logPrefix(entry.dir)}${entry.text}`;
}

function recordLog(entry) {
  if (!entry) return;
  const normalized = {
    dir: entry.dir === 'tx' || entry.dir === 'rx' ? entry.dir : 'sys',
    text: String(entry.text ?? ''),
    ts: entry.ts || Date.now()
  };
  state.logs.push(normalized);
  if (state.logs.length > 2000) state.logs.splice(0, state.logs.length - 2000);
  const dialog = $('logDialog');
  if (dialog && dialog.open) {
    const list = $('logList');
    if (list) {
      const empty = list.querySelector('.log-empty');
      if (empty) empty.remove();
      const line = document.createElement('span');
      line.className = `log-line ${normalized.dir}`;
      line.textContent = formatLogLine(normalized);
      list.appendChild(line);
      while (list.children.length > 2000) list.firstElementChild.remove();
      if ($('logAutoScroll') && $('logAutoScroll').checked) list.scrollTop = list.scrollHeight;
    }
  }
}

function renderLogDialog() {
  const list = $('logList');
  if (!list) return;
  list.innerHTML = '';
  if (!state.logs.length) {
    const empty = document.createElement('span');
    empty.className = 'log-empty';
    empty.textContent = '暂无日志。连接设备或开始作业后，这里会显示发送和接收的命令。';
    list.appendChild(empty);
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const entry of state.logs) {
    const line = document.createElement('span');
    line.className = `log-line ${entry.dir}`;
    line.textContent = formatLogLine(entry);
    fragment.appendChild(line);
  }
  list.appendChild(fragment);
  list.scrollTop = list.scrollHeight;
}

function openLogDialog() {
  const dialog = $('logDialog');
  if (!dialog || dialog.open) return;
  renderLogDialog();
  dialog.showModal();
}

async function copyLog() {
  const text = state.logs.length
    ? state.logs.map(formatLogLine).join('\n')
    : '暂无日志';
  await copyText(text, '命令日志已复制');
}

/* --------------------------------------------------------------------------
   Project persistence and file actions
   -------------------------------------------------------------------------- */
function updateSaveStateText() {
  const node = $('saveState');
  if (!node) return;
  let text = '尚未保存';
  if (state.saveState === 'saved') text = `已自动保存 ${formatTimestamp(state.savedAt)}`;
  else if (state.saveState === 'pending' || state.saveState === 'saving') text = '正在保存…';
  else if (state.saveState === 'error') text = '自动保存失败';
  node.textContent = text;
  node.title = state.filePath ? `当前项目文件：${state.filePath}` : '当前项目尚未保存为项目文件';
}

function scheduleSave({ dirty = true } = {}) {
  if (!state.project) return;
  if (dirty) state.dirty = true;
  state.saveState = 'pending';
  updateSaveStateText();
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    state.saveTimer = null;
    saveSessionNow();
  }, 450);
}

function saveSessionNow() {
  if (!state.project) return Promise.resolve();
  const snapshot = {
    version: 1,
    project: state.project,
    filePath: state.filePath,
    pageIndex: state.pageIndex
  };
  state.saveState = 'saving';
  updateSaveStateText();
  state.saveInFlight = (state.saveInFlight || Promise.resolve())
    .then(async () => {
      await api.session.save(snapshot);
      state.saveState = 'saved';
      state.savedAt = Date.now();
      updateSaveStateText();
    })
    .catch((err) => {
      state.saveState = 'error';
      console.error('自动保存失败', err);
      updateSaveStateText();
    });
  return state.saveInFlight;
}

function loadProjectIntoUi({ resetView = true } = {}) {
  if (!state.project) return;
  const project = state.project;
  if (!state.templateMap.has(project.templateId)) project.templateId = 'custom';
  ensureFontDataEntries();
  $('projectNameInput').value = project.name;
  $('textInput').value = project.text;
  setText('charCount', `${countCharacters(project.text)} 字`);
  state.layout = null;
  refreshTemplateSelect();
  syncPageInputs();
  updateMotionSummary();
  updateFontChips();
  updateWarnings();
  updateTemplateButtons();
  renderPortOptions();
  updateConnectionUi();
  updateJobUi();
  updateSaveStateText();
  updateStageOverlay();
  if (resetView) {
    state.view.autoFit = true;
    state.view.panX = 0;
    state.view.panY = 0;
    state.view.scale = 0;
  }
  scheduleRender();
}

async function newProject() {
  if (isJobActive()) { showToast('作业进行中，请先终止后再新建项目', 'info'); return; }
  if (state.dirty) {
    const ok = await openConfirm({
      title: '新建项目',
      message: '当前项目有尚未保存到项目文件的修改。新建项目会清空当前文稿，确定继续吗？',
      okText: '新建', danger: true
    });
    if (!ok) return;
  }
  const base = createDefaultProject({ sample: false });
  if (state.project) {
    base.page = normalizePage(state.project.page);
    base.fonts = sanitizeFontList(state.project.fonts);
    base.motion = normalizeMotion(state.project.motion);
    base.machine = normalizeMachine(state.project.machine);
    base.templateId = state.templateMap.has(state.project.templateId) ? state.project.templateId : 'custom';
  }
  base.name = '未命名文稿';
  base.text = '';
  state.project = base;
  state.filePath = null;
  state.pageIndex = 0;
  state.job = idleJobState();
  state.dirty = false;
  loadProjectIntoUi({ resetView: true });
  await runGlyphSync();
  await saveSessionNow();
  showToast('已新建空白文稿', 'success');
}

async function openProject() {
  if (isJobActive()) { showToast('作业进行中，请先终止后再打开项目', 'info'); return; }
  if (state.dirty) {
    const ok = await openConfirm({
      title: '打开项目',
      message: '当前项目有尚未保存到项目文件的修改。打开其它项目会替换当前文稿，确定继续吗？',
      okText: '继续打开', danger: true
    });
    if (!ok) return;
  }
  let file;
  try {
    file = await api.files.open('project');
  } catch (err) {
    showToast('打开项目失败：' + friendlyError(err), 'error', 6000);
    return;
  }
  if (!file || file.canceled) return;
  let parsed;
  try {
    parsed = JSON.parse(file.content);
  } catch (_) {
    showToast('无法打开：这不是有效的 JSON 项目文件', 'error', 6000);
    return;
  }
  const rawProject = parsed && parsed.project && typeof parsed.project === 'object' ? parsed.project : parsed;
  if (!rawProject || typeof rawProject !== 'object' || Array.isArray(rawProject)
      || !('page' in rawProject || 'text' in rawProject || 'fonts' in rawProject || 'motion' in rawProject)) {
    showToast('无法打开：不是墨刻 Studio 项目文件', 'error', 6000);
    return;
  }
  let project;
  try {
    project = normalizeProject(rawProject);
  } catch (err) {
    showToast('项目内容无效：' + friendlyError(err), 'error', 6000);
    return;
  }
  if (!state.templateMap.has(project.templateId)) project.templateId = 'custom';
  state.project = project;
  state.filePath = file.path;
  state.pageIndex = 0;
  state.job = idleJobState();
  state.dirty = false;
  loadProjectIntoUi({ resetView: true });
  await runGlyphSync();
  await saveSessionNow();
  showToast(`已打开 ${file.name}`, 'success');
}

async function saveProjectFile(forceDialog = false) {
  if (!state.project) return;
  const json = JSON.stringify(state.project, null, 2);
  if (state.filePath && !forceDialog) {
    try {
      await api.files.write(state.filePath, json);
      state.dirty = false;
      await saveSessionNow();
      showToast('项目已保存', 'success');
      return;
    } catch (err) {
      console.warn('直接保存失败，将弹出另存对话框', err);
    }
  }
  let result;
  try {
    result = await api.files.save({
      kind: 'project',
      content: json,
      suggestedName: `${safeFileName(state.project.name, '墨刻项目')}.json`
    });
  } catch (err) {
    showToast('保存项目失败：' + friendlyError(err), 'error', 6000);
    return;
  }
  if (!result || result.canceled) return;
  state.filePath = result.path;
  state.dirty = false;
  await saveSessionNow();
  showToast(`项目已保存：${result.name}`, 'success');
}

function paragraphDialogLines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').split(/\n|\f/);
}

function paragraphRowHasValue(row) {
  const first = row.querySelector('[data-pf="firstLineIndent"]');
  const left = row.querySelector('[data-pf="leftIndent"]');
  const align = row.querySelector('[data-pf="alignment"]');
  return Boolean((first && first.value.trim()) || (left && left.value.trim()) || (align && align.value));
}

function updateParagraphRowState(row) {
  if (!row) return;
  row.classList.toggle('is-overridden', paragraphRowHasValue(row));
  const overridden = document.querySelectorAll('#paragraphRows .paragraph-row.is-overridden').length;
  setText('paragraphSummary', `共 ${document.querySelectorAll('#paragraphRows .paragraph-row').length} 段 · 已单独设置 ${overridden} 段`);
}

function openParagraphDialog() {
  if (!state.ready || !state.project) return;
  if (isJobActive()) { showToast('作业进行中，请先终止后再设置逐段格式', 'info'); return; }
  const lines = paragraphDialogLines(state.project.text);
  const formats = normalizeParagraphFormats(state.project.paragraphFormats || []);
  const container = $('paragraphRows');
  container.replaceChildren();
  for (let i = 0; i < lines.length; i++) {
    const fmt = formats[i] || {};
    const line = lines[i];
    const row = document.createElement('div');
    row.className = 'paragraph-row';
    row.dataset.paragraphIndex = String(i);
    const index = document.createElement('span');
    index.className = 'paragraph-index';
    index.textContent = String(i + 1);
    const snippet = document.createElement('span');
    const preview = line.replace(/\t/g, ' ').trim();
    snippet.className = 'paragraph-snippet' + (preview ? '' : ' paragraph-empty');
    snippet.textContent = preview ? (preview.length > 52 ? preview.slice(0, 52) + '…' : preview) : '（空行）';
    snippet.title = line.slice(0, 300);
    const first = document.createElement('input');
    first.type = 'number';
    first.min = '0';
    first.step = '0.1';
    first.placeholder = '自动';
    first.dataset.pf = 'firstLineIndent';
    first.setAttribute('aria-label', `第 ${i + 1} 段首行缩进（毫米）`);
    if (fmt.firstLineIndent != null) first.value = String(fmt.firstLineIndent);
    const left = document.createElement('input');
    left.type = 'number';
    left.min = '0';
    left.step = '0.1';
    left.placeholder = '自动';
    left.dataset.pf = 'leftIndent';
    left.setAttribute('aria-label', `第 ${i + 1} 段整段左缩进（毫米）`);
    if (fmt.leftIndent != null) left.value = String(fmt.leftIndent);
    const align = document.createElement('select');
    align.dataset.pf = 'alignment';
    align.setAttribute('aria-label', `第 ${i + 1} 段对齐`);
    for (const [value, label] of [['', '沿用全局'], ['left', '左对齐'], ['center', '居中'], ['right', '右对齐']]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      align.appendChild(option);
    }
    if (fmt.alignment) align.value = fmt.alignment;
    row.append(index, snippet, first, left, align);
    if (paragraphRowHasValue(row)) row.classList.add('is-overridden');
    container.appendChild(row);
  }
  updateParagraphRowState(container.firstElementChild);
  $('paragraphDialog').showModal();
}

function closeParagraphDialog() {
  const dialog = $('paragraphDialog');
  if (dialog && dialog.open) dialog.close();
}

function resetParagraphDialogRows() {
  for (const row of document.querySelectorAll('#paragraphRows .paragraph-row')) {
    for (const input of row.querySelectorAll('input')) input.value = '';
    const align = row.querySelector('select');
    if (align) align.value = '';
    row.classList.remove('is-overridden');
  }
  updateParagraphRowState(null);
}

function applyParagraphDialog() {
  if (!state.project) return;
  const rows = [...document.querySelectorAll('#paragraphRows .paragraph-row')];
  const formats = [];
  let invalid = null;
  rows.forEach((row, i) => {
    const format = {};
    for (const [key, label] of [['firstLineIndent', '首行缩进'], ['leftIndent', '整段左缩进']]) {
      const input = row.querySelector(`[data-pf="${key}"]`);
      const raw = input ? input.value.trim() : '';
      if (!raw) continue;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0 || value > 2000) {
        invalid = invalid || `第 ${i + 1} 段的${label}必须是 0–2000 之间的数字（单位 mm）`;
        continue;
      }
      format[key] = Math.round(value * 1000) / 1000;
    }
    const align = row.querySelector('[data-pf="alignment"]');
    if (align && align.value) format.alignment = align.value;
    formats.push(Object.keys(format).length ? format : null);
  });
  if (invalid) { showToast(invalid, 'error', 6500); return; }
  state.project.paragraphFormats = normalizeParagraphFormats(formats);
  closeParagraphDialog();
  runGlyphSync();
  scheduleSave();
  showToast('逐段缩进与对齐已应用', 'success');
}

async function importText() {
  if (isJobActive()) { showToast('作业进行中，请先终止后再导入文本', 'info'); return; }
  let file;
  try {
    file = await api.files.open('text');
  } catch (err) {
    showToast('打开文本失败：' + friendlyError(err), 'error', 6000);
    return;
  }
  if (!file || file.canceled) return;
  if (state.project.text.trim()) {
    const ok = await openConfirm({
      title: '导入文本',
      message: '导入的文本会替换当前文稿内容，确定继续吗？',
      okText: '替换内容', danger: true
    });
    if (!ok) return;
  }
  const isWord = file.kind === 'docx';
  state.project.text = file.content;
  state.project.paragraphFormats = isWord ? normalizeParagraphFormats(file.paragraphFormats || []) : [];
  $('textInput').value = state.project.text;
  setText('charCount', `${countCharacters(state.project.text)} 字`);
  state.pageIndex = 0;
  state.view.autoFit = true;
  state.view.panX = 0;
  state.view.panY = 0;
  runGlyphSync();
  scheduleSave();
  if (isWord) {
    const stats = file.stats || {};
    const bits = [];
    if (stats.firstLineOrLeftIndented) bits.push(`${stats.firstLineOrLeftIndented} 段缩进`);
    if (stats.aligned) bits.push(`${stats.aligned} 段对齐`);
    showToast(`已导入 Word：${file.name}（${file.paragraphCount ?? file.wordParagraphCount ?? ''} 段${bits.length ? '；' + bits.join('、') : ''}）`, 'success', 7000);
  } else {
    showToast(`已导入 ${file.name}`, 'success');
  }
}

async function clearText() {
  if (isJobActive()) { showToast('作业进行中，请先终止后再清空文稿', 'info'); return; }
  if (!state.project.text.trim()) return;
  const ok = await openConfirm({
    title: '清空文稿',
    message: '确定清空当前文稿内容吗？该操作会保留版式设置。',
    okText: '清空', danger: true
  });
  if (!ok) return;
  state.project.text = '';
  state.project.paragraphFormats = [];
  $('textInput').value = '';
  setText('charCount', '0 字');
  state.pageIndex = 0;
  runGlyphSync();
  scheduleSave();
  showToast('文稿已清空', 'success');
}

/* --------------------------------------------------------------------------
   Theme, about and tabs
   -------------------------------------------------------------------------- */
function applyTheme() {
  document.documentElement.dataset.theme = state.theme;
  const sun = $('iconSun');
  const moon = $('iconMoon');
  if (sun) sun.classList.toggle('hidden', state.theme !== 'dark');
  if (moon) moon.classList.toggle('hidden', state.theme === 'dark');
  const button = $('btnTheme');
  if (button) button.title = state.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题';
  if (state.ready) scheduleRender();
}

function toggleTheme() {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem(LS_THEME, state.theme); } catch (_) { /* ignore */ }
  applyTheme();
}

function openAbout() {
  setText('aboutVersion', state.boot && state.boot.version ? state.boot.version : '1.0.0');
  const dialog = $('aboutDialog');
  if (!dialog.open) dialog.showModal();
}

function setLeftTab(tab) {
  const next = tab === 'layout' ? 'layout' : 'content';
  state.leftTab = next;
  $('tabContent').classList.toggle('active', next === 'content');
  $('tabLayout').classList.toggle('active', next === 'layout');
  $('tabContent').setAttribute('aria-selected', next === 'content' ? 'true' : 'false');
  $('tabLayout').setAttribute('aria-selected', next === 'layout' ? 'true' : 'false');
  $('paneContent').classList.toggle('hidden', next !== 'content');
  $('paneLayout').classList.toggle('hidden', next !== 'layout');
}

function markLayoutAsCustom() {
  if (state.project && state.project.templateId !== 'custom') {
    state.project.templateId = 'custom';
    refreshTemplateSelect();
  }
}

function hideExportMenu() {
  const menu = $('exportMenu');
  if (menu) menu.classList.add('hidden');
}

function updateWindowMaxIcon(maximized) {
  const svg = $('winMaxIcon');
  if (!svg) return;
  const use = svg.querySelector('use');
  if (use) use.setAttribute('href', maximized ? '#i-restore' : '#i-max');
}

function safeAsync(fn) {
  return (...args) => {
    Promise.resolve()
      .then(() => fn(...args))
      .catch((err) => {
        console.error(err);
        showToast(friendlyError(err), 'error', 6000);
      });
  };
}

/* --------------------------------------------------------------------------
   Events
   -------------------------------------------------------------------------- */
function bindNumericPageField(id, key, { integer = false, min, max }) {
  const input = $(id);
  if (!input) return;
  input.addEventListener('input', () => {
    if (!state.ready || !state.project || isJobActive()) return;
    const raw = input.value.trim();
    if (raw === '' || raw === '-' || raw === '.' || raw === '-.') return;
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    const value = integer ? Math.round(clamp(n, min, max)) : clamp(n, min, max);
    if (state.project.page[key] !== value) {
      state.project.page[key] = value;
      markLayoutAsCustom();
      updateComputedReadouts();
      runGlyphSync();
      scheduleSave();
    }
  });
  input.addEventListener('blur', () => {
    if (!state.ready || !state.project) return;
    const value = state.project.page[key];
    input.value = integer ? String(value) : formatInput(value, 3);
  });
}

function bindStaticEvents() {
  if (!api) return;

  $('winMin').addEventListener('click', () => { api.window.minimize(); });
  $('winMax').addEventListener('click', async () => {
    try {
      const maximized = await api.window.toggleMaximize();
      updateWindowMaxIcon(maximized);
    } catch (_) { /* ignore */ }
  });
  $('winClose').addEventListener('click', () => { api.window.close(); });
  $('titleDrag').addEventListener('dblclick', async (event) => {
    if (event.target.closest('button, input, select, textarea, .no-drag')) return;
    try {
      const maximized = await api.window.toggleMaximize();
      updateWindowMaxIcon(maximized);
    } catch (_) { /* ignore */ }
  });
  api.window.isMaximized().then(updateWindowMaxIcon).catch(() => {});
  api.onWindowMaximized(updateWindowMaxIcon);
  api.onMachineEvent(handleMachineEvent);

  $('btnTheme').addEventListener('click', toggleTheme);
  $('btnHelp').addEventListener('click', openAbout);
  $('btnNewProject').addEventListener('click', safeAsync(newProject));
  $('btnOpenProject').addEventListener('click', safeAsync(openProject));
  $('btnSaveProject').addEventListener('click', safeAsync(() => saveProjectFile(false)));

  $('btnExport').addEventListener('click', (event) => {
    event.stopPropagation();
    $('exportMenu').classList.toggle('hidden');
  });
  $('btnExportCurrent').addEventListener('click', () => {
    hideExportMenu();
    safeAsync(handleExportCurrent)();
  });
  $('btnExportAll').addEventListener('click', () => {
    hideExportMenu();
    safeAsync(handleExportAll)();
  });
  document.addEventListener('click', (event) => {
    if (!event.target.closest('.export-wrap')) hideExportMenu();
  });

  $('projectNameInput').addEventListener('input', (event) => {
    if (!state.ready || !state.project || isJobActive()) return;
    state.project.name = event.target.value.slice(0, 80);
    scheduleSave();
  });
  $('projectNameInput').addEventListener('blur', (event) => {
    if (!state.project) return;
    if (!event.target.value.trim()) {
      state.project.name = '未命名文稿';
      event.target.value = state.project.name;
      scheduleSave();
    }
  });

  $('tabContent').addEventListener('click', () => setLeftTab('content'));
  $('tabLayout').addEventListener('click', () => setLeftTab('layout'));

  $('textInput').addEventListener('input', (event) => {
    if (!state.ready || !state.project || isJobActive()) return;
    const nextText = event.target.value;
    state.project.paragraphFormats = remapParagraphFormats(state.project.text, nextText, state.project.paragraphFormats || []);
    state.project.text = nextText;
    setText('charCount', `${countCharacters(state.project.text)} 字`);
    clearTimeout(state.textTimer);
    state.textTimer = setTimeout(() => {
      state.textTimer = null;
      runGlyphSync();
    }, 110);
    scheduleSave();
  });
  $('btnImportText').addEventListener('click', safeAsync(importText));
  $('btnClearText').addEventListener('click', safeAsync(clearText));
  $('btnParagraphFormat').addEventListener('click', openParagraphDialog);
  $('paragraphClose').addEventListener('click', closeParagraphDialog);
  $('paragraphCancel').addEventListener('click', closeParagraphDialog);
  $('paragraphApply').addEventListener('click', applyParagraphDialog);
  $('paragraphResetAll').addEventListener('click', resetParagraphDialogRows);
  const onParagraphRowEdit = (event) => {
    const row = event.target && event.target.closest ? event.target.closest('.paragraph-row') : null;
    if (row) updateParagraphRowState(row);
  };
  $('paragraphRows').addEventListener('input', onParagraphRowEdit);
  $('paragraphRows').addEventListener('change', onParagraphRowEdit);

  bindNumericPageField('pageWidth', 'width', { min: 20, max: 5000 });
  bindNumericPageField('pageHeight', 'height', { min: 20, max: 5000 });
  bindNumericPageField('pageLeft', 'left', { min: 0, max: 5000 });
  bindNumericPageField('pageRight', 'right', { min: 0, max: 5000 });
  bindNumericPageField('pageTop', 'top', { min: 0, max: 5000 });
  bindNumericPageField('pageBottom', 'bottom', { min: 0, max: 5000 });
  bindNumericPageField('fontSizePercent', 'fontSizePercent', { min: 10, max: 300 });
  bindNumericPageField('charSpacing', 'charSpacing', { min: 0, max: 100 });

  function handleLineCountInput() {
    if (!state.ready || !state.project || isJobActive()) return;
    if (state.project.page.lineMode !== 'lines') return;
    const raw = $('lineCount').value.trim();
    if (!raw) return;
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    const value = Math.round(clamp(n, 1, 2000));
    if (state.project.page.lineCount !== value) {
      state.project.page.lineCount = value;
      markLayoutAsCustom();
      updateComputedReadouts();
      runGlyphSync();
      scheduleSave();
    }
  }
  function handleLineHeightInput() {
    if (!state.ready || !state.project || isJobActive()) return;
    if (state.project.page.lineMode !== 'height') return;
    const raw = $('lineHeight').value.trim();
    if (!raw) return;
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    const value = clamp(n, 0.1, 1000);
    if (state.project.page.lineHeight !== value) {
      state.project.page.lineHeight = value;
      markLayoutAsCustom();
      updateComputedReadouts();
      runGlyphSync();
      scheduleSave();
    }
  }
  $('lineCount').addEventListener('input', handleLineCountInput);
  $('lineCount').addEventListener('blur', () => {
    if (!state.project) return;
    if (state.project.page.lineMode === 'lines') $('lineCount').value = String(state.project.page.lineCount);
  });
  $('lineHeight').addEventListener('input', handleLineHeightInput);
  $('lineHeight').addEventListener('blur', () => {
    if (!state.project) return;
    if (state.project.page.lineMode === 'height') $('lineHeight').value = formatInput(state.project.page.lineHeight, 4);
  });

  $('lineModeSeg').addEventListener('click', (event) => {
    if (!state.ready || !state.project || isJobActive()) return;
    const button = event.target.closest('.seg-btn');
    if (!button) return;
    const mode = button.dataset.mode;
    const page = state.project.page;
    if (mode === page.lineMode) return;
    const metrics = computePageMetrics(page);
    if (mode === 'lines') {
      page.lineCount = metrics.lineCount;
      $('lineCount').value = String(page.lineCount);
    } else {
      page.lineHeight = Number(metrics.lineHeight.toFixed(4));
      $('lineHeight').value = formatInput(page.lineHeight, 4);
    }
    page.lineMode = mode;
    markLayoutAsCustom();
    updateComputedReadouts();
    runGlyphSync();
    scheduleSave();
  });

  $('alignSeg').addEventListener('click', (event) => {
    if (!state.ready || !state.project || isJobActive()) return;
    const button = event.target.closest('.seg-btn');
    if (!button) return;
    const align = button.dataset.align;
    if (!['left', 'center', 'right'].includes(align)) return;
    if (state.project.page.alignment === align) return;
    state.project.page.alignment = align;
    updateComputedReadouts();
    runGlyphSync();
    scheduleSave();
  });

  $('firstLineAlign').addEventListener('change', (event) => {
    if (!state.ready || !state.project || isJobActive()) return;
    state.project.page.firstLineAlign = event.target.value;
    runGlyphSync();
    scheduleSave();
  });
  $('autoParagraph').addEventListener('change', (event) => {
    if (!state.ready || !state.project || isJobActive()) return;
    state.project.page.autoParagraph = event.target.checked;
    runGlyphSync();
    scheduleSave();
  });
  $('paragraphIndent').addEventListener('change', (event) => {
    if (!state.ready || !state.project || isJobActive()) return;
    state.project.page.paragraphIndent = clampInt(Number(event.target.value), 2, 1, 5);
    runGlyphSync();
    scheduleSave();
  });
  $('naturalEnabled').addEventListener('change', (event) => {
    if (!state.ready || !state.project || isJobActive()) return;
    state.project.handwriting.enabled = event.target.checked;
    updateNaturalControls();
    runGlyphSync();
    scheduleSave();
  });
  $('naturalStrength').addEventListener('input', (event) => {
    if (!state.ready || !state.project || isJobActive()) return;
    const strength = clampInt(Number(event.target.value), 65, 0, 100);
    state.project.handwriting.strength = strength;
    setText('naturalValue', `${strength}%`);
    clearTimeout(state.naturalTimer);
    state.naturalTimer = setTimeout(() => {
      state.naturalTimer = null;
      runGlyphSync();
    }, 90);
    scheduleSave();
  });
  $('btnNaturalSeed').addEventListener('click', () => {
    if (!state.ready || !state.project || isJobActive()) return;
    state.project.handwriting.seed = randomNaturalSeed();
    state.project.handwriting.enabled = true;
    updateNaturalControls();
    runGlyphSync();
    scheduleSave();
    showToast('已换一种笔迹起伏', 'info');
  });

  $('templateSelect').addEventListener('change', (event) => {
    if (!state.ready || !state.project || isJobActive()) return;
    applyTemplateById(event.target.value);
  });
  $('btnSaveTemplate').addEventListener('click', safeAsync(saveCurrentAsTemplate));
  $('btnDeleteTemplate').addEventListener('click', safeAsync(deleteSelectedTemplate));
  $('btnOpenFonts').addEventListener('click', openFontsDialog);

  $('showGuides').addEventListener('change', scheduleRender);
  $('showTravel').addEventListener('change', scheduleRender);
  $('rotationSeg').addEventListener('click', (event) => {
    if (!state.ready || !state.project || isJobActive()) return;
    const button = event.target.closest('[data-rotation]');
    if (!button) return;
    const rotation = normalizeWritingRotation(button.dataset.rotation);
    if (rotation === state.project.motion.writingRotation) return;
    state.project.motion.writingRotation = rotation;
    updateMotionSummary();
    scheduleRender();
    scheduleSave();
  });

  $('btnPrevPage').addEventListener('click', () => goToPage(state.pageIndex - 1));
  $('btnNextPage').addEventListener('click', () => goToPage(state.pageIndex + 1));
  $('btnZoomIn').addEventListener('click', () => zoomBy(1.2));
  $('btnZoomOut').addEventListener('click', () => zoomBy(1 / 1.2));
  $('btnZoomLabel').addEventListener('click', toggleActualSize);
  $('btnZoomFit').addEventListener('click', fitView);

  const canvas = $('pageCanvas');
  const stage = $('stage');
  stage.addEventListener('wheel', (event) => {
    if (!state.project) return;
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const factor = Math.exp(-event.deltaY * 0.0015);
    zoomAt(clamp(factor, 0.75, 1.33), event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !state.project) return;
    const startScale = effectiveScale();
    state.dragging = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startPanX: state.view.autoFit ? 0 : state.view.panX,
      startPanY: state.view.autoFit ? 0 : state.view.panY,
      startScale,
      moved: false
    };
    try { canvas.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
  });
  canvas.addEventListener('pointermove', (event) => {
    const drag = state.dragging;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.abs(dx) + Math.abs(dy) < 3) return;
      drag.moved = true;
      state.view.autoFit = false;
      state.view.scale = drag.startScale;
      canvas.classList.add('dragging');
    }
    state.view.panX = drag.startPanX + dx;
    state.view.panY = drag.startPanY + dy;
    scheduleRender();
  });
  const endDrag = (event) => {
    const drag = state.dragging;
    if (!drag || drag.pointerId !== event.pointerId) return;
    state.dragging = null;
    canvas.classList.remove('dragging');
    try { canvas.releasePointerCapture(event.pointerId); } catch (_) { /* ignore */ }
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('dblclick', () => fitView());
  if (window.ResizeObserver) {
    new ResizeObserver(() => scheduleRender()).observe(stage);
  } else {
    window.addEventListener('resize', scheduleRender);
  }

  $('portSelect').addEventListener('change', (event) => {
    if (!state.ready || !state.project || state.machine.connected || state.machine.connecting) return;
    state.project.machine.port = event.target.value;
    scheduleSave();
  });
  $('baudSelect').addEventListener('change', (event) => {
    if (!state.ready || !state.project || state.machine.connected || state.machine.connecting) return;
    state.project.machine.baud = Number(event.target.value) || 115200;
    scheduleSave();
  });
  $('btnRefreshPorts').addEventListener('click', safeAsync(async () => {
    await refreshPorts();
    if (state.portsError) showToast('刷新串口失败：' + state.portsError, 'error', 6000);
  }));
  $('btnConnect').addEventListener('click', safeAsync(connectMachine));

  for (const button of document.querySelectorAll('[data-jog]')) {
    button.addEventListener('click', safeAsync(() => handleJog(button.dataset.jog)));
  }
  $('btnPenUp').addEventListener('click', safeAsync(() => handlePen(true)));
  $('btnPenDown').addEventListener('click', safeAsync(() => handlePen(false)));
  $('btnSetOrigin').addEventListener('click', safeAsync(handleSetOrigin));
  $('btnGoHome').addEventListener('click', safeAsync(() => handleJog('home')));
  $('btnMachineHome').addEventListener('click', safeAsync(handleMachineHome));
  $('btnUnlock').addEventListener('click', safeAsync(handleUnlock));
  $('btnSleep').addEventListener('click', safeAsync(handleSleep));
  $('btnReset').addEventListener('click', safeAsync(handleReset));

  $('btnStartJob').addEventListener('click', safeAsync(requestJobStart));
  $('btnPauseJob').addEventListener('click', safeAsync(handlePauseResume));
  $('btnStopJob').addEventListener('click', safeAsync(handleStopJob));
  $('btnOpenLog').addEventListener('click', openLogDialog);
  $('btnOpenSettings').addEventListener('click', openSettingsDialog);

  $('calibrationClose').addEventListener('click', closeCalibrationDialog);
  $('calibrationCancel').addEventListener('click', closeCalibrationDialog);
  $('calibrationConfirm').addEventListener('click', safeAsync(confirmCalibrationAndStart));
  $('calibrationPenUp').addEventListener('click', safeAsync(raisePenForCalibration));
  $('calibrationGotoRef').addEventListener('click', safeAsync(goToCalibrationReference));
  $('calibrationSaveRef').addEventListener('click', safeAsync(saveCalibrationReference));
  $('calibrationClearRef').addEventListener('click', clearCalibrationReference);
  $('calibrationDialog').addEventListener('cancel', (event) => {
    if (state.calibration.busy) event.preventDefault();
  });
  $('calibrationDialog').addEventListener('close', cleanupCalibrationDialog);
  for (const button of document.querySelectorAll('[data-calibration-jog]')) {
    button.addEventListener('click', safeAsync(() => calibrationJog(button.dataset.calibrationJog)));
  }

  $('settingsClose').addEventListener('click', () => { const d = $('settingsDialog'); if (d.open) d.close(); });
  $('settingsCancel').addEventListener('click', () => { const d = $('settingsDialog'); if (d.open) d.close(); });
  $('settingsApply').addEventListener('click', applySettingsDialog);
  $('settingsForm').addEventListener('submit', (event) => { event.preventDefault(); applySettingsDialog(); });
  $('penType').addEventListener('change', updatePenFieldGroups);

  $('fontsClose').addEventListener('click', closeFontsDialog);
  $('fontsCancel').addEventListener('click', closeFontsDialog);
  $('fontsApply').addEventListener('click', applyFontsDialog);
  $('btnImportFont').addEventListener('click', safeAsync(importFontFile));

  $('logClose').addEventListener('click', () => { const d = $('logDialog'); if (d.open) d.close(); });
  $('logCopy').addEventListener('click', safeAsync(copyLog));
  $('logClear').addEventListener('click', () => {
    state.logs = [];
    renderLogDialog();
  });
  $('logAutoScroll').addEventListener('change', () => {
    if ($('logAutoScroll').checked) {
      const list = $('logList');
      if (list) list.scrollTop = list.scrollHeight;
    }
  });

  $('aboutClose').addEventListener('click', () => { const d = $('aboutDialog'); if (d.open) d.close(); });
  $('aboutOk').addEventListener('click', () => { const d = $('aboutDialog'); if (d.open) d.close(); });

  $('promptForm').addEventListener('submit', (event) => {
    event.preventDefault();
    settlePrompt($('promptInput').value);
  });
  $('promptCancel').addEventListener('click', () => settlePrompt(null));
  $('promptDialog').addEventListener('close', () => settlePrompt(null));
  $('confirmOk').addEventListener('click', () => settleConfirm(true));
  $('confirmCancel').addEventListener('click', () => settleConfirm(false));
  $('confirmDialog').addEventListener('close', () => settleConfirm(false));

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      hideExportMenu();
      return;
    }
    if (screenDialogOpen()) return;
    const mod = event.ctrlKey || event.metaKey;
    if (!mod) return;
    const key = String(event.key || '').toLowerCase();
    if (key === 's') {
      event.preventDefault();
      safeAsync(() => saveProjectFile(false))();
    } else if (key === 'o') {
      event.preventDefault();
      safeAsync(openProject)();
    } else if (key === 'enter') {
      event.preventDefault();
      safeAsync(requestJobStart)();
    } else if (key === ',') {
      event.preventDefault();
      openSettingsDialog();
    }
  });
}

/* --------------------------------------------------------------------------
   Boot
   -------------------------------------------------------------------------- */
function showBootError(message) {
  const sub = $('bootSub');
  if (sub) {
    sub.textContent = `启动失败：${message}`;
    sub.style.color = 'var(--danger)';
  }
  const bar = document.querySelector('#bootOverlay .boot-bar');
  if (bar) bar.classList.add('hidden');
  console.error(message);
}

async function init() {
  if (!api) {
    showBootError('未找到 Electron preload 接口');
    return;
  }
  bindStaticEvents();
  try {
    const boot = await api.boot();
    state.boot = boot;
    state.fonts = Array.isArray(boot.fonts) ? boot.fonts : [];
    rebuildFontInfo();
    state.legacy = (boot.legacyMachines && boot.legacyMachines[0]) || null;
    state.theme = (() => {
      try { return localStorage.getItem(LS_THEME) === 'dark' ? 'dark' : 'light'; }
      catch (_) { return 'light'; }
    })();
    applyTheme();
    state.userTemplates = readUserTemplates();
    rebuildTemplates();

    let project = null;
    let filePath = null;
    let pageIndex = 0;
    try {
      const session = await api.session.load();
      if (session && session.project && typeof session.project === 'object') {
        project = normalizeProject(session.project);
        filePath = session.filePath || null;
        const n = Number(session.pageIndex);
        if (Number.isFinite(n) && n >= 0) pageIndex = Math.trunc(n);
      }
    } catch (err) {
      console.warn('读取会话失败', err);
    }
    if (!project) project = createDefaultProject({ sample: true });
    if (!state.templateMap.has(project.templateId)) project.templateId = 'custom';

    state.project = project;
    state.filePath = filePath;
    state.pageIndex = pageIndex;
    state.job = idleJobState();
    state.dirty = false;
    state.ready = true;
    setText('appVersion', `v${boot.version || '1.0.0'}`);
    setText('aboutVersion', boot.version || '1.0.0');

    loadProjectIntoUi({ resetView: true });
    await refreshPorts();
    await runGlyphSync();
    await saveSessionNow();
    updateEditingAvailability();
    $('bootOverlay').classList.add('hidden');
    initUpdates(boot, api.updates, async () => {
      if (isJobActive() || state.machineBusy || state.machine.connected || state.machine.connecting) {
        throw new Error('请先结束作业并断开设备，再安装更新。');
      }
      clearTimeout(state.saveTimer);
      await saveSessionNow();
      if (state.saveState !== 'saved') throw new Error('会话保存失败，已取消安装。请先保存项目。');
    });
    if (!state.fonts.length) {
      showToast('没有找到 .gfont 字体，请点击“版式 → 管理字体”导入', 'info', 6000);
    }
  } catch (err) {
    console.error(err);
    showBootError(friendlyError(err));
  }
}

init().catch((err) => {
  console.error(err);
  showBootError(friendlyError(err));
});

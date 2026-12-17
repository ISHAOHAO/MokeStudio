'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (_) {
    return null;
  }
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function mapTemplate(p) {
  const lineNum = numberOr(p.lineNum, 20);
  const lineMode = lineNum > 0 ? 'lines' : 'height';
  const width = numberOr(p.pageWidth, 190);
  const height = numberOr(p.pageHeight, 265);
  const left = numberOr(p.leftGap, 16);
  const right = numberOr(p.rightGap, 13);
  const top = numberOr(p.topGap, 35);
  const bottom = numberOr(p.bottomGap, 14.5);
  return {
    name: p.name || '导入模板',
    width, height, left, right, top, bottom,
    lineMode,
    lineCount: lineMode === 'lines' ? lineNum : Math.max(1, Math.round(((height - top - bottom) / Math.max(0.1, numberOr(p.lineGap, 9) + numberOr(p.lineGapOffset, 0))) || 20)),
    lineHeight: lineMode === 'height' ? Math.max(0.1, numberOr(p.lineGap, 9) + numberOr(p.lineGapOffset, 0)) : undefined,
    fontSizePercent: numberOr(p.fontSize, 95),
    charSpacing: numberOr(p.space, 1),
    alignment: 'left',
    firstLineAlign: 'inherit',
    autoParagraph: false,
    paragraphIndent: 1,
    fontFiles: Array.isArray(p.fontPath) ? p.fontPath.slice() : [],
    isDefault: Boolean(p.isDefault),
    source: 'legacy',
    raw: p
  };
}

function mapPenType(type) {
  switch (String(type || '').toLowerCase()) {
    case 'servo': return 'servo';
    case 'laser': return 'laser';
    case 'servo_bachin': return 'servo_bachin';
    case 'stepper':
    default: return 'stepper';
  }
}

/**
 * Reads the original application's per-machine JSON files from
 * %USERPROFILE%\.KenjoyDraw. Nothing is modified.
 */
function readLegacyMachines() {
  const root = path.join(os.homedir(), '.KenjoyDraw');
  const result = [];
  if (!fs.existsSync(root)) return result;
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (_) {
    return result;
  }
  for (const name of dirs) {
    const dir = path.join(root, name);
    const templatesRaw = readJson(path.join(dir, 'page_settings.json'));
    const wordData = readJson(path.join(dir, 'WordData.json'));
    const fontDialog = readJson(path.join(dir, 'FontsDialogData.json'));
    const settings = readJson(path.join(dir, 'settings.json'));
    const controller = readJson(path.join(dir, 'MachineControllerData.json'));
    const contentFormat = readJson(path.join(dir, 'WordContentFormat.json'));
    const advanced = readJson(path.join(dir, 'AdvancedViewData.json'));
    const grbl = readJson(path.join(dir, 'Grbl.json')) || readJson(path.join(dir, 'GrblSettings.json'));
    const hasData = templatesRaw || (wordData && wordData.pageInfos) || fontDialog || settings || controller || grbl;
    if (!hasData) continue;

    const templateList = [];
    if (Array.isArray(templatesRaw)) {
      for (const t of templatesRaw) templateList.push(mapTemplate(t));
    }
    if (wordData && Array.isArray(wordData.pageInfos)) {
      for (const t of wordData.pageInfos) {
        if (!templateList.some((x) => x.name === (t.name || '导入模板'))) templateList.push(mapTemplate(t));
      }
    }

    const motion = {
      feedRate: numberOr(settings && settings.feedRate, 4000),
      jogSpeed: numberOr(settings && settings.jogSpeed, 4000),
      toolOnDelay: numberOr(settings && settings.toolOnDelay, 0),
      toolOffDelay: numberOr(settings && settings.toolOffDelay, 0),
      autoSetZero: settings ? Boolean(settings.autoSetZero) : true,
      offsetX: numberOr(settings && settings.offsetX, 0),
      offsetY: numberOr(settings && settings.offsetY, 0),
      startGcode: advanced && advanced.startGcode ? String(advanced.startGcode) : '',
      endGcode: advanced && advanced.endGcode ? String(advanced.endGcode) : '',
      penType: mapPenType(grbl && grbl.type),
      zOn: numberOr(grbl && grbl.zOn, 4),
      zOff: numberOr(grbl && grbl.zOff, 0),
      zUp: numberOr(grbl && grbl.zOff, 0),
      zDown: numberOr(grbl && grbl.zOn, 4),
      zSpeed: numberOr(grbl && grbl.zSpeed, 10000),
      laserPower: numberOr(grbl && grbl.laserS, 1000),
      penUpPos: numberOr(grbl && grbl.penUpPos, 1000),
      penDownPos: numberOr(grbl && grbl.penDownPos, 0)
    };

    const content = {
      autoParagraph: contentFormat ? Boolean(contentFormat.autoGp) : true,
      paragraphIndent: numberOr(contentFormat && contentFormat.gpNum, 2),
      firstLineAlign: contentFormat && contentFormat.firstLineAlign
        ? String(contentFormat.firstLineAlign).toLowerCase() === 'tab' ? 'indent' : String(contentFormat.firstLineAlign).toLowerCase()
        : 'inherit'
    };

    result.push({
      name,
      dir,
      templates: templateList,
      fontFiles: fontDialog && Array.isArray(fontDialog.fontsName) ? fontDialog.fontsName.slice() : [],
      fontChances: fontDialog && Array.isArray(fontDialog.chance) ? fontDialog.chance.slice() : [],
      motion,
      content,
      port: controller && controller.port ? controller.port : null,
      baud: controller ? numberOr(controller.baud, 115200) : 115200,
      jogDist: numberOr(controller && controller.jogDist, 1),
      autoConnect: settings ? Boolean(settings.autoConnect) : false,
      updateStatus: settings ? Boolean(settings.updateStatus) : false,
      singleStep: settings ? Boolean(settings.singleStep) : false,
      grblSettings: grbl || null
    });
  }
  // Prefer a GRBL machine, then the most recently modified directory.
  result.sort((a, b) => {
    const ag = /grbl/i.test(a.name) || (a.grblSettings != null);
    const bg = /grbl/i.test(b.name) || (b.grblSettings != null);
    if (ag !== bg) return ag ? -1 : 1;
    return String(a.name).localeCompare(String(b.name), 'zh-CN');
  });
  return result;
}

module.exports = { readLegacyMachines };

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  computePageMetrics, layoutText, countCharacters, missingCharacters,
  remapParagraphFormats, normalizeParagraphFormats
} from '../src/core/layout.mjs';

const require = createRequire(import.meta.url);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { FontService } = require('../src/main/font-service.cjs');

function closeTo(actual, expected, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} to be close to ${expected}`);
}

function makeGlyph(overrides = {}) {
  return {
    strokes: [[0, 0, 100, 0, 100, 100]],
    advance: 600, offsetX: 0, width: 100, height: 100,
    minX: 0, minY: 0, maxX: 100, maxY: 100, pointCount: 3,
    ...overrides
  };
}

function makeFont(file, glyphs, { em = 1000 } = {}) {
  return { file, name: file, em, glyphs };
}

function basePage(overrides = {}) {
  return {
    width: 40, height: 30, left: 5, right: 5, top: 5, bottom: 5,
    lineMode: 'lines', lineCount: 2, fontSizePercent: 100, charSpacing: 0,
    autoParagraph: false, paragraphIndent: 2, firstLineAlign: 'inherit', alignment: 'left',
    ...overrides
  };
}

const A = 'A'.codePointAt(0);
const B = 'B'.codePointAt(0);
const primary = makeFont('primary', { [A]: makeGlyph() });

function minX(stroke) {
  let value = Infinity;
  for (let i = 0; i < stroke.length; i += 2) value = Math.min(value, stroke[i]);
  return value;
}

test('auto line height follows the original formula (lines mode)', () => {
  const metrics = computePageMetrics({
    width: 190, height: 265, left: 16, right: 13, top: 35, bottom: 14.5,
    lineMode: 'lines', lineCount: 23, fontSizePercent: 100, charSpacing: 1
  });
  assert.equal(metrics.innerWidth, 161);
  closeTo(metrics.innerHeight, 215.5);
  assert.equal(metrics.lineCount, 23);
  closeTo(metrics.lineHeight, 215.5 / 23);
  closeTo(metrics.glyphHeight, 215.5 / 23);
  assert.equal(metrics.charSpacing, 1);
  assert.deepEqual(metrics.warnings, []);
});

test('height mode derives line count from the usable height', () => {
  const metrics = computePageMetrics({
    width: 190, height: 265, left: 16, right: 13, top: 35, bottom: 14.5,
    lineMode: 'height', lineHeight: 10
  });
  assert.equal(metrics.lineMode, 'height');
  assert.equal(metrics.lineHeight, 10);
  assert.equal(metrics.lineCount, 21); // floor(215.5 / 10)
  assert.equal(metrics.glyphHeight, 10);
  assert.deepEqual(metrics.warnings, []);
});

test('page metrics validate margins and oversized rows', () => {
  const narrow = computePageMetrics({
    width: 30, height: 30, left: 20, right: 20, top: 40, bottom: 40,
    lineMode: 'height', lineHeight: 100
  });
  assert.equal(narrow.innerWidth, 0);
  assert.equal(narrow.innerHeight, 0);
  assert.equal(narrow.lineCount, 1);
  assert.ok(narrow.warnings.includes('页面左右边距超过页面宽度'));
  assert.ok(narrow.warnings.includes('页面上下边距超过页面高度'));
  assert.ok(narrow.warnings.includes('行高大于页面可用高度'));
});

test('a single glyph is placed on the 0.75 baseline in millimetres', () => {
  const result = layoutText('A', basePage(), [primary]);
  assert.equal(result.pages.length, 1);
  assert.equal(result.metrics.totalLines, 1);
  assert.equal(result.metrics.totalCharacters, 1);
  assert.equal(result.metrics.missingCount, 0);
  assert.equal(result.metrics.fontUsage.primary, 1);
  const line = result.pages[0].lines[0];
  closeTo(line.baselineY, 12.5);
  closeTo(line.startOffset, 0);
  const stroke = result.pages[0].strokes[0];
  assert.deepEqual(stroke, [5, 12.5, 6, 12.5, 6, 13.5]);
});

test('wrapping respects the inner width and paginates at the line limit', () => {
  const exactlyTen = layoutText('A'.repeat(10), basePage(), [primary]);
  assert.equal(exactlyTen.pages.length, 1);
  assert.equal(exactlyTen.metrics.totalLines, 2);
  assert.equal(exactlyTen.pages[0].strokes.length, 10);

  const result = layoutText('A'.repeat(11), basePage(), [primary]);
  assert.equal(result.metrics.totalLines, 3);
  assert.equal(result.metrics.pageCount, 2);
  assert.equal(result.pages[0].linesUsed, 2);
  assert.equal(result.pages[0].strokes.length, 10);
  assert.equal(result.pages[1].linesUsed, 1);
  assert.equal(result.pages[1].strokes.length, 1);
  assert.deepEqual(result.pages.map((p) => p.index), [0, 1]);
});

test('global alignment moves every line; first-line alignment moves only the first line', () => {
  const center = layoutText('A\nA', basePage({ alignment: 'center' }), [primary]);
  assert.deepEqual(center.pages[0].strokes.map(minX), [17, 17]);

  const right = layoutText('A\nA', basePage({ alignment: 'right' }), [primary]);
  assert.deepEqual(right.pages[0].strokes.map(minX), [29, 29]);

  const firstRight = layoutText('A\nA', basePage({ firstLineAlign: 'right' }), [primary]);
  assert.deepEqual(firstRight.pages[0].strokes.map(minX), [29, 5]);

  const firstCenter = layoutText('A\nA', basePage({ firstLineAlign: 'center' }), [primary]);
  assert.deepEqual(firstCenter.pages[0].strokes.map(minX), [17, 5]);

  const firstIndent = layoutText('A\nA', basePage({ firstLineAlign: 'indent', paragraphIndent: 2 }), [primary]);
  assert.deepEqual(firstIndent.pages[0].strokes.map(minX), [11, 5]);
});

test('auto paragraph prefixes every following input line with two tab stops', () => {
  const result = layoutText('A\nA', basePage({
    autoParagraph: true, paragraphIndent: 2, firstLineAlign: 'inherit'
  }), [primary]);
  const strokes = result.pages[0].strokes;
  assert.equal(strokes.length, 2);
  // Each tab is a whitespace advance of glyphHeight * 0.3 = 3 mm.
  assert.equal(minX(strokes[0]), 5);
  assert.equal(minX(strokes[1]), 11);
  closeTo(result.pages[0].lines[1].baselineY, 22.5);
});

test('char spacing is applied after each glyph advance', () => {
  const result = layoutText('AA', basePage({ charSpacing: 2 }), [primary]);
  assert.deepEqual(result.pages[0].strokes.map(minX), [5, 13]);
});

test('font fallback is used per character and usage is reported', () => {
  const fallback = makeFont('fallback', {
    [A]: makeGlyph({ advance: 1000 }),
    [B]: makeGlyph({ advance: 500 })
  });
  const result = layoutText('AB', basePage(), [primary, fallback]);
  assert.equal(result.metrics.missingCount, 0);
  assert.deepEqual(result.metrics.fontUsage, { primary: 1, fallback: 1 });
  assert.deepEqual(result.pages[0].strokes.map(minX), [5, 11]);
});

test('missing characters become placeholder marks without breaking layout', () => {
  const font = makeFont('primary', { [A]: makeGlyph() });
  const result = layoutText('A☃', basePage(), [font]);
  assert.equal(result.metrics.totalCharacters, 2);
  assert.equal(result.metrics.missingCount, 1);
  assert.deepEqual(result.metrics.missingChars, ['☃']);
  assert.equal(result.pages[0].missingMarks.length, 1);
  assert.equal(result.pages[0].missingMarks[0].char, '☃');
  assert.equal(result.pages[0].strokes.length, 1);
  assert.ok(result.metrics.warnings.some((w) => w.includes('当前字体缺少 1 个字符')));

  const noFonts = layoutText('A', basePage(), []);
  assert.equal(noFonts.metrics.missingCount, 1);
  assert.ok(noFonts.metrics.warnings.includes('尚未加载字体'));
});

test('countCharacters and missingCharacters ignore line breaks and whitespace', () => {
  assert.equal(countCharacters('你好\n世界\r\n！'), 5);
  assert.equal(countCharacters(''), 0);
  assert.deepEqual(missingCharacters('A A☃\nA', [primary]), ['☃']);
});

const fontSkip = fs.existsSync(path.join(projectRoot, 'fonts', '东浩手迹·原迹版.gfont')) &&
  fs.existsSync(path.join(projectRoot, 'fonts', '东浩手迹·扩展版.gfont'))
  ? false
  : 'bundled sample fonts are not present';

test('real .gfont data lays out the bundled sample without missing glyphs', { skip: fontSkip }, () => {
  const service = new FontService({
    appRoot: projectRoot,
    userDataDir: path.join(os.tmpdir(), 'moke-studio-layout-test-userdata'),
    extraDirs: []
  });
  const fonts = service.list();
  const original = fonts.find((f) => f.file === '东浩手迹·原迹版.gfont');
  const extended = fonts.find((f) => f.file === '东浩手迹·扩展版.gfont');
  assert.ok(original, 'bundled original-handwriting font is present');
  assert.ok(extended, 'bundled extended-handwriting font is present');
  assert.ok(original.glyphCount > 500);
  assert.ok(extended.glyphCount > 9000);

  const text = '在学习和生活中，认真完成每一件小事，是慢慢进步的开始。遇到问题时先尝试自己解决，再向身边的人请教，往往能收获更多。\n每一天都值得用心对待，把计划落实到行动里，才能看见真正的变化。';
  const codes = Array.from(new Set(Array.from(text).filter((ch) => !/\s/.test(ch)).map((ch) => ch.codePointAt(0))));
  const glyphs = service.getGlyphs([original.file, extended.file], codes);
  assert.equal(glyphs.fonts.length, 2);
  const result = layoutText(text, {
    width: 190, height: 265, left: 16, right: 13, top: 35, bottom: 14.5,
    lineMode: 'lines', lineCount: 23, fontSizePercent: 100, charSpacing: 1,
    autoParagraph: true, paragraphIndent: 2, firstLineAlign: 'right', alignment: 'left'
  }, glyphs.fonts);
  assert.equal(result.metrics.missingCount, 0);
  assert.ok(result.pages.length >= 1);
  assert.ok(result.metrics.totalLines >= 3);
  assert.ok(result.pages[0].strokes.length > 50);
  assert.ok(original.file in result.metrics.fontUsage || extended.file in result.metrics.fontUsage);
});

test('per-paragraph first-line and left indents shift only their own text', () => {
  const page = basePage({ height: 40, lineCount: 3 });
  const result = layoutText('A\nA\nA', page, [primary], {
    paragraphFormats: [
      { firstLineIndent: 3 },
      { firstLineIndent: 3, leftIndent: 2 },
      { firstLineIndent: 0, leftIndent: 2 }
    ]
  });
  assert.deepEqual(result.pages[0].strokes.map(minX), [8, 10, 7]);
  assert.equal(result.pages[0].lines[0].startOffset, 3);
});

test('per-paragraph first-line indent changes the available width for that line only', () => {
  const indented = layoutText('A'.repeat(9), basePage(), [primary], {
    paragraphFormats: [{ firstLineIndent: 6 }]
  });
  assert.equal(indented.metrics.totalLines, 2);
  assert.deepEqual(indented.pages[0].strokes.map(minX), [11, 17, 23, 29, 5, 11, 17, 23, 29]);

  const noIndent = layoutText('A'.repeat(9), basePage(), [primary]);
  assert.deepEqual(noIndent.pages[0].strokes.map(minX), [5, 11, 17, 23, 29, 5, 11, 17, 23]);
});

test('left indent applies to all wrapped lines and reduces their width', () => {
  const result = layoutText('A'.repeat(6), basePage(), [primary], {
    paragraphFormats: [{ leftIndent: 12, firstLineIndent: 0 }]
  });
  assert.equal(result.metrics.totalLines, 2);
  assert.deepEqual(result.pages[0].strokes.map(minX), [17, 23, 29, 17, 23, 29]);

  const center = layoutText('A', basePage(), [primary], {
    paragraphFormats: [{ alignment: 'center', leftIndent: 2, firstLineIndent: 1 }]
  });
  // left 5 + leftIndent 2 + firstLine 1 + (30 - 2 - 1 - content 6) / 2 = 18.5
  assert.equal(center.pages[0].strokes[0][0], 18.5);
});

test('explicit paragraph formats replace auto-paragraph tabs only where set', () => {
  const auto = layoutText('A\nA', basePage({ autoParagraph: true, paragraphIndent: 2 }), [primary]);
  assert.deepEqual(auto.pages[0].strokes.map(minX), [5, 11]);

  const firstOnly = layoutText('A\nA', basePage({ autoParagraph: true, paragraphIndent: 2 }), [primary], {
    paragraphFormats: [{ firstLineIndent: 4 }]
  });
  assert.deepEqual(firstOnly.pages[0].strokes.map(minX), [9, 11]);

  const secondExplicit = layoutText('A\nA', basePage({ autoParagraph: true, paragraphIndent: 2 }), [primary], {
    paragraphFormats: [null, { firstLineIndent: 0 }]
  });
  assert.deepEqual(secondExplicit.pages[0].strokes.map(minX), [5, 5]);
});

test('paragraph formats survive typing and line insertion by remapping indices', () => {
  const old = 'A\nB\nC';
  const formats = [{ firstLineIndent: 1 }, null, { leftIndent: 2 }];
  assert.deepEqual(remapParagraphFormats(old, 'A\nBB\nC', formats), formats);
  assert.deepEqual(remapParagraphFormats(old, 'A\nB\nC\nD', formats), formats);
  assert.deepEqual(remapParagraphFormats(old, 'A\nNEW\nB\nC', formats), [{ firstLineIndent: 1 }, null, null, { leftIndent: 2 }]);
  assert.deepEqual(normalizeParagraphFormats([null, {}, { firstLineIndent: -2, alignment: 'center' }, { leftIndent: '3.5' }]), [null, null, { firstLineIndent: 0, alignment: 'center' }, { leftIndent: 3.5 }]);
});

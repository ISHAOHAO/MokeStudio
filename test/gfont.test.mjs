import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fontDir = path.join(projectRoot, 'fonts');
const { GFont, TEA_KEY, decodeTea, readFontHeader, parseGlyphRecord } = require('../src/main/gfont.cjs');
const { FontService } = require('../src/main/font-service.cjs');

const fontFiles = fs.existsSync(fontDir)
  ? fs.readdirSync(fontDir).filter((f) => f.toLowerCase().endsWith('.gfont')).sort()
  : [];
const fontSkip = fontFiles.length >= 2 ? false : 'bundled .gfont files are not present';
const bundledSkip = fontFiles.includes('东浩手迹·原迹版.gfont') && fontFiles.includes('东浩手迹·扩展版.gfont')
  ? false
  : 'bundled sample fonts are not present';
const encryptedSkip = fontFiles.includes('44971fc5-8b41-419a-970c-208b822e63d5.gfont')
  ? false
  : 'bundled sample font is not present';

test('bundled .gfont files parse and expose stable metadata', { skip: fontSkip }, () => {
  assert.ok(fontFiles.length >= 2, 'bundled fonts are available for the tests');
  for (const file of fontFiles) {
    const font = new GFont(path.join(fontDir, file), fs);
    assert.ok(font.name, `${file} has a name`);
    assert.ok(font.em > 0, `${file} has a positive em`);
    assert.ok(font.glyphCount > 0, `${file} has glyph count`);
    assert.ok([1, 2, 3, 4, 5].includes(font.version), `${file} version is supported`);
  }
  const original = readFontHeader(path.join(fontDir, '东浩手迹·原迹版.gfont'), fs);
  assert.equal(original.version, 3);
  assert.equal(original.name, '东浩手迹·原迹版');
  assert.equal(original.em, 650);
  assert.equal(original.glyphCount, 578);
  assert.equal(original.type, 4);
  const extended = readFontHeader(path.join(fontDir, '东浩手迹·扩展版.gfont'), fs);
  assert.equal(extended.name, '东浩手迹·扩展版');
  assert.equal(extended.em, 650);
  assert.equal(extended.glyphCount, 9771);
});

test('version 5 encrypted metadata decodes to the readable font name', { skip: encryptedSkip }, () => {
  const file = '44971fc5-8b41-419a-970c-208b822e63d5.gfont';
  const buffer = fs.readFileSync(path.join(fontDir, file));
  assert.equal(buffer.readInt32BE(0), 5);
  const encLen = buffer.readUInt32BE(4);
  const enc = buffer.subarray(8, 8 + encLen);
  const plain = decodeTea(enc, TEA_KEY);
  assert.ok(Buffer.isBuffer(plain));
  assert.ok(plain.includes(Buffer.from('陈继世6', 'utf8')));
  const header = readFontHeader(path.join(fontDir, file), fs);
  assert.equal(header.name, '陈继世6');
  assert.equal(header.em, 600);
  assert.equal(header.glyphCount, 6909);
});

test('glyph records decode points, strokes and bounds', () => {
  const floats = [0, 0, 100, 0, 100, 100];
  const record = Buffer.alloc(6 + floats.length * 4 + 4 + 3);
  record.writeUInt16BE(65, 0);
  record.writeInt32BE(floats.length, 2);
  let p = 6;
  for (const n of floats) { record.writeFloatBE(n, p); p += 4; }
  record.writeInt32BE(3, p); p += 4;
  record.set([0, 1, 1], p);
  const glyph = parseGlyphRecord(record);
  assert.equal(glyph.code, 65);
  assert.equal(glyph.pointCount, 3);
  assert.equal(glyph.strokes.length, 1);
  assert.deepEqual(Array.from(glyph.strokes[0]), floats);
  assert.equal(glyph.width, 100);
  assert.equal(glyph.height, 100);
  assert.equal(glyph.minX, 0);
  assert.equal(glyph.advance, 100);
  assert.equal(glyph.offsetX, 0);
  const empty = Buffer.alloc(10);
  empty.writeInt32BE(0, 6);
  assert.equal(parseGlyphRecord(empty).strokes.length, 0);
});

test('original and extended fonts load strokes and the extension fills missing characters', { skip: bundledSkip }, () => {
  const original = new GFont(path.join(fontDir, '东浩手迹·原迹版.gfont'), fs);
  const extended = new GFont(path.join(fontDir, '东浩手迹·扩展版.gfont'), fs);
  const yi = original.glyph('一'.codePointAt(0));
  assert.ok(yi);
  assert.equal(yi.strokes.length, 1);
  assert.equal(yi.strokes[0].length, yi.pointCount * 2);
  assert.ok(yi.strokes[0].every(Number.isFinite));
  assert.ok(yi.pointCount >= 2);
  assert.ok(yi.advance > 0);
  assert.ok(yi.advance >= yi.width);
  const de = original.glyph('的'.codePointAt(0));
  assert.ok(de);
  assert.ok(de.strokes.length >= 1);
  assert.equal(de.pointCount, de.strokes.reduce((n, s) => n + s.length / 2, 0));

  const missingCode = '啊'.codePointAt(0);
  assert.equal(original.hasChar(missingCode), false);
  assert.equal(extended.hasChar(missingCode), true);
  const a = extended.glyph(missingCode);
  assert.ok(a);
  assert.ok(a.strokes.length >= 5);
  assert.ok(a.pointCount > 20);

  for (const font of [original, extended]) {
    assert.equal(font.glyph(0x10ffff), null);
    assert.equal(font.hasChar(0x10ffff), false);
  }
});

test('FontService summaries and glyph payloads match the parser', { skip: bundledSkip }, () => {
  const service = new FontService({
    appRoot: projectRoot,
    userDataDir: path.join(projectRoot, '.test-userdata-unused'),
    extraDirs: []
  });
  const list = service.list();
  assert.ok(list.length >= 2);
  for (const item of list) {
    assert.ok(item.file && item.name && item.typeName);
    assert.ok(item.em > 0 && item.glyphCount > 0);
  }
  const originalFile = '东浩手迹·原迹版.gfont';
  const extendedFile = '东浩手迹·扩展版.gfont';
  const codes = ['一', '啊'].map((ch) => ch.codePointAt(0));
  const payload = service.getGlyphs([originalFile, extendedFile], codes);
  assert.deepEqual(payload.missingFonts, []);
  assert.equal(payload.fonts.length, 2);
  assert.ok(payload.fonts[0].glyphs[codes[0]], 'original font has 一');
  assert.equal(payload.fonts[0].glyphs[codes[1]], undefined, 'original font does not have 啊');
  assert.ok(payload.fonts[1].glyphs[codes[1]], 'extended font does have 啊');
  const glyph = payload.fonts[0].glyphs[codes[0]];
  for (const key of ['strokes', 'advance', 'offsetX', 'width', 'height', 'minX', 'minY', 'maxX', 'maxY', 'pointCount']) {
    assert.ok(key in glyph, `glyph payload includes ${key}`);
  }
  assert.ok(Array.isArray(glyph.strokes));
  assert.equal(service.getGlyphs(['not-there.gfont'], codes).missingFonts[0], 'not-there.gfont');
});

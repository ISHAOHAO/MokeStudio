import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText } from '../src/core/layout.mjs';
import { normalizeNaturalWriting, randomNaturalSeed } from '../src/core/natural-writing.mjs';

function glyph() {
  return {
    strokes: [
      [0, -100, 100, -100, 200, -100, 300, -100],
      [50, -200, 100, -100, 150, -50]
    ],
    advance: 600, offsetX: 0, width: 300, height: 200, minX: 0, minY: -200, maxX: 300, maxY: 0, pointCount: 7
  };
}
const A = 'A'.codePointAt(0);
const font = { file: 'natural-test', name: 'natural-test', em: 1000, glyphs: { [A]: glyph() } };
const page = {
  width: 100, height: 80, left: 10, right: 10, top: 10, bottom: 10,
  lineMode: 'lines', lineCount: 4, fontSizePercent: 100, charSpacing: 1,
  autoParagraph: false, paragraphIndent: 2, firstLineAlign: 'inherit', alignment: 'left'
};
const text = 'A'.repeat(12) + '\n' + 'A'.repeat(12);

test('natural-writing defaults and seed normalization are bounded', () => {
  const defaults = normalizeNaturalWriting();
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.strength, 80);
  assert.ok(defaults.seed > 0);
  assert.equal(normalizeNaturalWriting({ enabled: false, strength: 999, seed: -3 }).enabled, false);
  assert.equal(normalizeNaturalWriting({ strength: 999 }).strength, 100);
  assert.equal(normalizeNaturalWriting({ strength: -4 }).strength, 0);
  assert.ok(randomNaturalSeed() > 0);
});

test('natural strokes are deterministic for a seed and strength 0 is a no-op', () => {
  const off = layoutText(text, page, [font]);
  const a = layoutText(text, page, [font], { natural: { enabled: true, strength: 65, seed: 12345 } });
  const b = layoutText(text, page, [font], { natural: { enabled: true, strength: 65, seed: 12345 } });
  assert.deepEqual(a.pages[0].strokes, b.pages[0].strokes);
  assert.notDeepEqual(a.pages[0].strokes, off.pages[0].strokes);
  const zero = layoutText(text, page, [font], { natural: { enabled: true, strength: 0, seed: 12345 } });
  assert.deepEqual(zero.pages[0].strokes, off.pages[0].strokes);
  const disabled = layoutText(text, page, [font], { natural: { enabled: false, strength: 65, seed: 12345 } });
  assert.deepEqual(disabled.pages[0].strokes, off.pages[0].strokes);
  const different = layoutText(text, page, [font], { natural: { enabled: true, strength: 65, seed: 54321 } });
  assert.notDeepEqual(different.pages[0].strokes, a.pages[0].strokes);
});

test('natural writing keeps glyph identity, order and line geometry but varies each instance', () => {
  const off = layoutText(text, page, [font]);
  const a = layoutText(text, page, [font], { natural: { enabled: true, strength: 65, seed: 12345 } });
  assert.equal(a.pages[0].strokes.length, off.pages[0].strokes.length);
  assert.deepEqual(a.pages[0].strokes.map((s) => s.length), off.pages[0].strokes.map((s) => s.length));
  assert.equal(a.metrics.totalLines, off.metrics.totalLines);
  assert.deepEqual(a.pages[0].lines.map((l) => l.baselineY), off.pages[0].lines.map((l) => l.baselineY));
  assert.deepEqual(a.pages[0].lines.map((l) => l.startOffset), off.pages[0].lines.map((l) => l.startOffset));

  // The first two strokes belong to two different copies of the same glyph.
  // Their local shapes should no longer be exact copies of one another.
  const shape = (s) => s.map((v, i) => Math.round((v - s[i % 2 === 0 ? 0 : 1]) * 1000) / 1000);
  assert.notDeepEqual(shape(a.pages[0].strokes[0]), shape(a.pages[0].strokes[2]));
  assert.notDeepEqual(shape(a.pages[0].strokes[1]), shape(a.pages[0].strokes[3]));

  let maxDx = 0, maxDy = 0;
  for (let si = 0; si < off.pages[0].strokes.length; si++) {
    const s0 = off.pages[0].strokes[si];
    const s1 = a.pages[0].strokes[si];
    for (let i = 0; i < s0.length; i += 2) {
      maxDx = Math.max(maxDx, Math.abs(s1[i] - s0[i]));
      maxDy = Math.max(maxDy, Math.abs(s1[i + 1] - s0[i + 1]));
    }
  }
  // Variation must be visible but stay inside a normal line (not shuffle text).
  assert.ok(maxDx > 0.05 && maxDx < 1.8, `dx=${maxDx}`);
  assert.ok(maxDy > 0.03 && maxDy < 1.2, `dy=${maxDy}`);
});

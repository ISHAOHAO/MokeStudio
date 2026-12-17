import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_TEMPLATE_DEFS } from '../src/core/templates.mjs';
import { computePageMetrics } from '../src/core/layout.mjs';

test('Deli 3427 single-line letter paper is a built-in preset', () => {
  const preset = BUILTIN_TEMPLATE_DEFS.find((t) => t.name === '得力 3427 单线信稿纸');
  assert.ok(preset, 'Deli 3427 preset is present');
  assert.equal(preset.width, 190);
  assert.equal(preset.height, 266);
  // v1.4.12: official Deli 3427 size is 190×266 mm. Keep the empirically
  // corrected printing area/line positions: bottom grows by 1 mm with height.
  assert.equal(preset.left, 10.9);
  assert.equal(preset.right, 9.1);
  assert.equal(preset.top, 34.42);
  assert.equal(preset.bottom, 14.86);
  assert.equal(preset.lineMode, 'lines');
  assert.equal(preset.lineCount, 24);
  assert.equal(preset.fontSizePercent, 100);
  assert.equal(preset.charSpacing, 1);

  const metrics = computePageMetrics(preset);
  assert.equal(metrics.lineCount, 24);
  assert.equal(metrics.innerWidth, 170);
  assert.ok(Math.abs(metrics.innerHeight - 216.72) < 1e-9);
  assert.ok(Math.abs(metrics.lineHeight - 9.03) < 1e-9);
  const firstBaseline = metrics.top + 0.75 * metrics.lineHeight;
  assert.ok(Math.abs(firstBaseline - 41.1925) < 1e-6);
  const lastBaseline = metrics.top + (metrics.lineCount - 1 + 0.75) * metrics.lineHeight;
  assert.ok(Math.abs(lastBaseline - 248.8825) < 1e-6);
  assert.deepEqual(metrics.warnings, []);
});

test('existing built-in page presets remain available', () => {
  const names = BUILTIN_TEMPLATE_DEFS.map((t) => t.name);
  for (const expected of ['A4 普通边距', 'A4 窄边距', 'A4 适中边距', 'A4 宽边距', '16开 普通边距', '16开 窄边距', 'A5 窄边距']) {
    assert.ok(names.includes(expected), expected);
  }
  assert.equal(new Set(names).size, names.length);
});

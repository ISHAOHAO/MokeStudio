import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { layoutText } from '../src/core/layout.mjs';
import {
  formatFloat, zeroCommand, jogCommand, penCommands, orderStrokes, sequenceStrokes,
  generatePageGcode, gcodeText, estimateJobSeconds, buildJobPacket, orientWritingPage, normalizeWritingRotation
} from '../src/core/gcode.mjs';

const require = createRequire(import.meta.url);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { FontService } = require('../src/main/font-service.cjs');

const stepper = {
  penType: 'stepper', zUp: 0, zDown: 4, zSpeed: 10000,
  feedRate: 4000, jogSpeed: 4000, autoSetZero: true,
  startGcode: '', endGcode: ''
};
const page = {
  strokes: [
    [0, 0, 1, 0, 2, 0],
    [10, 0, 11, 0]
  ]
};

function closeTo(actual, expected, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} to be close to ${expected}`);
}

test('pen commands mirror the original GRBL pen types', () => {
  assert.deepEqual(penCommands(stepper), {
    up: 'G1G90 Z0.0F10000',
    down: 'G1G90 Z4.0F10000'
  });
  assert.deepEqual(penCommands({ penType: 'stepper', zUp: -0.5, zDown: 2.25, zSpeed: 8000 }), {
    up: 'G1G90 Z-0.5F8000',
    down: 'G1G90 Z2.25F8000'
  });
  assert.deepEqual(penCommands({ penType: 'servo', laserPower: 1000 }), { up: 'M5', down: 'M3S1000' });
  assert.deepEqual(penCommands({ penType: 'laser', laserPower: 1200 }), { up: 'M5', down: 'M3S1200' });
  assert.deepEqual(penCommands({ penType: 'servo_bachin', penUpPos: 1000, penDownPos: 0 }), {
    up: 'M3S1000', down: 'M3S0'
  });
});

test('jog, zero and float formatting use the expected GRBL words', () => {
  assert.equal(formatFloat(4000), '4000.0');
  assert.equal(formatFloat(1.25), '1.25');
  assert.equal(formatFloat(0), '0.0');
  assert.equal(zeroCommand(), 'G10 P0 L20 X0.0Y0.0Z0');
  assert.equal(zeroCommand({ offsetX: 1.5, offsetY: -2 }), 'G10 P0 L20 X1.5Y-2.0Z0');
  assert.equal(jogCommand(1, 0, 0, 4000), '$J=G21G91X1.0Y0.0Z0.0F4000.0');
  assert.equal(jogCommand(0, -2, 0, 3000), '$J=G21G91X0.0Y-2.0Z0.0F3000.0');
});

test('stroke ordering is greedy by start point and never reverses a stroke', () => {
  const first = [10, 0, 20, 0];
  const second = [1, 0, 2, 0];
  const result = orderStrokes([first, second], [0, 0]);
  assert.equal(result.ordered[0], second);
  assert.equal(result.ordered[1], first);
  assert.equal(result.travelDistance, 9);
  assert.equal(result.drawDistance, 11);
  assert.equal(result.travelSegments.length, 2);
  assert.deepEqual(result.travelSegments[0], [0, 0, 1, 0]);
  assert.deepEqual(result.travelSegments[1], [2, 0, 10, 0]);

  const reversedTest = orderStrokes([[10, 0, 20, 0]], [100, 0]);
  assert.deepEqual(reversedTest.ordered[0], [10, 0, 20, 0]);
  assert.equal(reversedTest.travelSegments[0][2], 10);
});

test('machine jobs keep layout order line by line instead of nearest-stroke hopping', () => {
  const orderedPage = { strokes: [[10, 0, 11, 0], [0, 0, 1, 0, 2, 0]] };
  const stats = sequenceStrokes(orderedPage.strokes);
  assert.equal(stats.ordered[0][0], 10);
  assert.equal(stats.ordered[1][0], 0);
  assert.equal(stats.travelDistance, 21);
  assert.equal(stats.drawDistance, 3);
  closeTo(estimateJobSeconds(orderedPage, stepper), (3 / 4000 + 21 / 4000) * 60);

  const gcode = generatePageGcode(orderedPage, stepper);
  const first = gcode.lines.indexOf('G0 X10.000Y0.000F4000.0');
  const second = gcode.lines.indexOf('G0 X0.000Y0.000F4000.0');
  assert.ok(first >= 0 && second > first, 'first-listed stroke is still written first');
});

test('generated page preserves pen-up, jog, pen-down and draw structure', () => {
  const result = generatePageGcode(page, stepper, { includeAutoZero: true });
  assert.deepEqual(result.lines, [
    'G10 P0 L20 X0.0Y0.0Z0',
    'G21',
    'G90',
    'F4000.0',
    'G1G90 Z0.0F10000',
    'G1G90 Z0.0F10000',
    'G0 X0.000Y0.000F4000.0',
    'G1G90 Z4.0F10000',
    'G1 X1.000Y0.000F4000.0',
    'G1 X2.000Y0.000F4000.0',
    'G1G90 Z0.0F10000',
    'G0 X10.000Y0.000F4000.0',
    'G1G90 Z4.0F10000',
    'G1 X11.000Y0.000F4000.0',
    'G1G90 Z0.0F10000',
    'G90G0 X0Y0'
  ]);
  assert.equal(result.stats.commandCount, 16);
  assert.equal(result.stats.strokeCount, 2);
  assert.equal(result.stats.autoZeroIncluded, true);
  assert.equal(result.stats.penType, 'stepper');
  assert.equal(result.stats.drawDistance, 3);
  assert.equal(result.stats.travelDistance, 8);
  assert.equal(gcodeText(result.lines), result.lines.join('\n') + '\n');
  assert.equal(result.lines.some((l) => l.includes('-0.000')), false);
});

test('machine G-code mirrors page Y like the original NotePanel', () => {
  const mirrored = generatePageGcode({ strokes: [[0, 1, 1, 1, 2, 1]] }, stepper, { includeAutoZero: false });
  assert.ok(mirrored.lines.includes('G0 X0.000Y-1.000F4000.0'));
  assert.ok(mirrored.lines.includes('G1 X1.000Y-1.000F4000.0'));
  assert.ok(mirrored.lines.includes('G1 X2.000Y-1.000F4000.0'));
  assert.equal(mirrored.lines.some((l) => l.includes('Y1.000')), false);
  assert.equal(mirrored.lines.at(-1), 'G90G0 X0Y0');

  const unmirrored = generatePageGcode({ strokes: [[0, 1, 1, 1]] }, stepper, { includeAutoZero: false, flipY: false });
  assert.ok(unmirrored.lines.includes('G0 X0.000Y1.000F4000.0'));
});

test('auto zero can be omitted and optional tool delays are inserted', () => {
  const withoutZero = generatePageGcode({ strokes: [[0, 0, 1, 0]] }, stepper);
  assert.equal(withoutZero.lines[0], 'G21');
  assert.equal(withoutZero.lines.includes('G10 P0 L20 X0.0Y0.0Z0'), false);
  assert.equal(withoutZero.stats.autoZeroIncluded, false);
  assert.equal(withoutZero.lines.filter((l) => l === 'G1G90 Z4.0F10000').length, 1);
  assert.equal(withoutZero.lines.at(-1), 'G90G0 X0Y0');

  const delayed = generatePageGcode({ strokes: [[0, 0, 1, 0]] }, {
    ...stepper, toolOnDelay: 0.2, toolOffDelay: 0.1
  });
  assert.equal(delayed.lines.filter((l) => l === 'G4 P0.2').length, 1);
  assert.equal(delayed.lines.filter((l) => l === 'G4 P0.1').length, 2);
  const onIndex = delayed.lines.indexOf('G4 P0.2');
  assert.equal(delayed.lines[onIndex - 1], 'G1G90 Z4.0F10000');
  assert.match(delayed.lines[onIndex + 1], /^G1 X/);
});

test('machine job packets isolate G10 while export packets keep it inline', () => {
  const machine = buildJobPacket(page, stepper, { splitAutoZero: true });
  assert.deepEqual(machine.preCommands, ['G10 P0 L20 X0.0Y0.0Z0']);
  assert.equal(machine.lines.some((l) => l.startsWith('G10 ')), false);
  assert.equal(machine.lines[0], 'G21');
  assert.equal(machine.lines.at(-1), 'G90G0 X0Y0');
  assert.equal(machine.penUpLine, 'G1G90 Z0.0F10000');
  assert.equal(machine.penDownLine, 'G1G90 Z4.0F10000');
  assert.ok(machine.estimateSeconds > 0);

  const exported = buildJobPacket(page, stepper);
  assert.deepEqual(exported.preCommands, []);
  assert.equal(exported.lines[0], 'G10 P0 L20 X0.0Y0.0Z0');
  assert.equal(exported.lines[1], 'G21');

  const noZero = buildJobPacket(page, { ...stepper, autoSetZero: false }, { splitAutoZero: true });
  assert.deepEqual(noZero.preCommands, []);
  assert.equal(noZero.lines.some((l) => l.startsWith('G10 ')), false);
  // Mandatory pre-job calibration still zeroes at the confirmed start point,
  // even when the ordinary "auto zero" preference is off.
  const calibrated = buildJobPacket(page, { ...stepper, autoSetZero: false }, { splitAutoZero: true, forceZero: true });
  assert.equal(calibrated.preCommands.length, 1);
  assert.match(calibrated.preCommands[0], /^G10 P0 L20 /);
  assert.equal(calibrated.lines.some((l) => l.startsWith('G10 ')), false);
  assert.equal(buildJobPacket(null, stepper, { splitAutoZero: true }), null);
});

test('user start/end G-code is split into commands around the generated page', () => {
  const result = generatePageGcode({ strokes: [[0, 0, 1, 0]] }, {
    ...stepper, startGcode: 'G17 ; select XY plane\nM8', endGcode: '; pen done\nM9'
  }, { includeAutoZero: true });
  assert.equal(result.lines[0], 'G10 P0 L20 X0.0Y0.0Z0');
  assert.deepEqual(result.lines.slice(1, 3), ['G17', 'M8']);
  assert.equal(result.lines[3], 'G21');
  assert.equal(result.lines.at(-2), 'G90G0 X0Y0');
  assert.equal(result.lines.at(-1), 'M9');
});

test('laser and servo modes use the same motion structure with M3/M5 pen controls', () => {
  const laser = generatePageGcode(page, { ...stepper, penType: 'laser', laserPower: 1000, autoSetZero: false });
  assert.ok(laser.lines.includes('M5'));
  assert.ok(laser.lines.includes('M3S1000'));
  assert.equal(laser.lines.includes('G1G90 Z0.0F10000'), false);
  assert.equal(laser.lines.at(-1), 'G90G0 X0Y0');
  const servo = generatePageGcode({ strokes: [[0, 0, 1, 0]] }, {
    ...stepper, penType: 'servo_bachin', penUpPos: 1000, penDownPos: 0
  });
  assert.ok(servo.lines.includes('M3S1000'));
  assert.ok(servo.lines.includes('M3S0'));
});

test('estimated duration uses draw distance at feed and travel at jog speed', () => {
  closeTo(estimateJobSeconds(page, stepper), (3 / 4000 + 8 / 4000) * 60);
});

const fontSkip = fs.existsSync(path.join(projectRoot, 'fonts', '东浩手迹·扩展版.gfont'))
  ? false
  : 'bundled sample font is not present';

test('real font layout produces a valid G-code page', { skip: fontSkip }, () => {
  const service = new FontService({
    appRoot: projectRoot,
    userDataDir: path.join(projectRoot, '.test-userdata-unused'),
    extraDirs: []
  });
  const text = '每一天都值得用心对待，把计划落实到行动里。';
  const codes = Array.from(new Set(Array.from(text).map((ch) => ch.codePointAt(0))));
  const file = '东浩手迹·扩展版.gfont';
  const glyphs = service.getGlyphs([file], codes);
  const layout = layoutText(text, {
    width: 190, height: 265, left: 16, right: 13, top: 35, bottom: 14.5,
    lineMode: 'lines', lineCount: 23, fontSizePercent: 100, charSpacing: 1,
    autoParagraph: true, paragraphIndent: 2, firstLineAlign: 'inherit', alignment: 'left'
  }, glyphs.fonts);
  assert.equal(layout.metrics.missingCount, 0);
  assert.ok(layout.pages[0].strokes.length > 0);
  const result = generatePageGcode(layout.pages[0], stepper, { includeAutoZero: true });
  assert.equal(result.lines[0], 'G10 P0 L20 X0.0Y0.0Z0');
  assert.equal(result.lines.at(-1), 'G90G0 X0Y0');
  assert.equal(result.stats.strokeCount, layout.pages[0].strokes.filter((s) => s.length >= 4).length);
  assert.equal(result.stats.commandCount, result.lines.length);
  assert.ok(result.stats.drawDistance > 0);
  assert.ok(result.lines.some((l) => l.startsWith('G1 X')));
});

test('180° rotates asymmetric page strokes and missing marks about the sheet center without mutation', () => {
  const pageSize = { width: 100, height: 70 };
  const source = { strokes: [[10,15,25,15,25,30], [0,0,100,70]], missingMarks: [{ x: 4, y: 9, w: 6, h: 7, char: 'A' }] };
  const original = structuredClone(source);
  const rotated = orientWritingPage(source, pageSize, 180);
  assert.deepEqual(rotated.strokes, [[90,55,75,55,75,40], [100,70,0,0]]);
  assert.deepEqual(rotated.missingMarks, [{ x: 90, y: 54, w: 6, h: 7, char: 'A' }]);
  assert.deepEqual(source, original);
  for (const stroke of rotated.strokes) for (let i=0; i<stroke.length; i+=2) {
    assert.ok(stroke[i]>=0 && stroke[i]<=pageSize.width);
    assert.ok(stroke[i+1]>=0 && stroke[i+1]<=pageSize.height);
  }
  assert.deepEqual(orientWritingPage(rotated, pageSize, 180), source);
  assert.equal(orientWritingPage(source, null, 0), source);
  assert.throws(() => orientWritingPage(source, {width:0,height:70},180), /纸张/);
});

test('rotation is opt-in and serialized project values normalize to a safe default', () => {
  assert.equal(normalizeWritingRotation(JSON.parse(JSON.stringify({ writingRotation:180 })).writingRotation), 180);
  assert.equal(normalizeWritingRotation('180'), 180);
  for (const value of [undefined, null, 0, '0', 90, -180, true, 'invalid']) {
    assert.equal(normalizeWritingRotation(value),0);
    assert.deepEqual(generatePageGcode(page, {...stepper, writingRotation:value}), generatePageGcode(page,stepper));
  }
});

test('180° packet uses the same transformed geometry for live and export while retaining calibration and pen settings', () => {
  const pageSize = { width:100, height:70 };
  const source = { strokes:[[10,15,25,15,25,30]] };
  const motion = {...stepper, writingRotation:180, offsetX:2, offsetY:-1, startGcode:'G17', endGcode:'M9'};
  const live = buildJobPacket(source,motion,{pageSize,splitAutoZero:true,forceZero:true});
  const exported = buildJobPacket(source,motion,{pageSize});
  assert.deepEqual(live.preCommands,['G10 P0 L20 X2.0Y-1.0Z0']);
  assert.deepEqual(exported.lines.slice(1),live.lines);
  assert.deepEqual(live.lines.filter(l=>/^G[01] X/.test(l)),['G0 X90.000Y-55.000F4000.0','G1 X75.000Y-55.000F4000.0','G1 X75.000Y-40.000F4000.0']);
  assert.equal(live.penUpLine,'G1G90 Z0.0F10000');
  assert.equal(live.penDownLine,'G1G90 Z4.0F10000');
  assert.equal(live.lines[0],'G17');
  assert.deepEqual(live.lines.slice(-2),['G90G0 X0Y0','M9']);
  closeTo(live.estimateSeconds,estimateJobSeconds(source,motion,{pageSize}));
});

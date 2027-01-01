/**
 * G-code generation for the Moke Studio clone.
 *
 * The emitted commands mirror the original Grbl driver in
 * com.kenjoy.kenjoycnc.machine.grbl.b and the Grbl G-code builder:
 *   G21 / G90 / F<feed>
 *   pen up   (Stepper: G1G90 Z<zOff>F<zSpeed>)
 *   per stroke: pen up, G0 X..Y..F<jog>, pen down, G1 X..Y..F<feed> ...
 *   end: pen up, G90G0 X0Y0
 *
 * Coordinates are formatted with 3 decimals; feed values keep one decimal
 * when integral, matching Java Float.toString() for the values used by the
 * original software.
 */

const EPS = 1e-9;

function floatString(value, fallback = 0) {
  const n = Number(value);
  const v = Number.isFinite(n) ? n : fallback;
  let s = String(v);
  if (!s.includes('.') && !s.includes('e') && !s.includes('E')) s += '.0';
  return s;
}

function coord(value) {
  const n = Number(value);
  return (Number.isFinite(n) ? n : 0).toFixed(3);
}

function splitUserGcode(text) {
  if (!text) return [];
  return String(text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      // A semicolon starts a GRBL inline comment. Strip it instead of
      // sending comment text to the controller as if it were a command.
      const comment = line.indexOf(';');
      return (comment >= 0 ? line.slice(0, comment) : line).trim();
    })
    .filter(Boolean);
}

export function formatFloat(value, fallback = 0) {
  return floatString(value, fallback);
}

export function zeroCommand(motion = {}) {
  return `G10 P0 L20 X${floatString(motion.offsetX ?? 0)}Y${floatString(motion.offsetY ?? 0)}Z0`;
}

export function jogCommand(dx, dy, dz, jogSpeed) {
  return `$J=G21G91X${floatString(dx ?? 0)}Y${floatString(dy ?? 0)}Z${floatString(dz ?? 0)}F${floatString(jogSpeed ?? 4000)}`;
}

export function penCommands(motion = {}) {
  const type = motion.penType || 'stepper';
  if (type === 'servo' || type === 'laser') {
    return {
      up: 'M5',
      down: `M3S${Number(motion.laserPower ?? 1000)}`
    };
  }
  if (type === 'servo_bachin' || type === 'servo2') {
    return {
      up: `M3S${Number(motion.penUpPos ?? 1000)}`,
      down: `M3S${Number(motion.penDownPos ?? 0)}`
    };
  }
  return {
    up: `G1G90 Z${floatString(motion.zUp ?? 0)}F${Number(motion.zSpeed ?? 10000)}`,
    down: `G1G90 Z${floatString(motion.zDown ?? 4)}F${Number(motion.zSpeed ?? 10000)}`
  };
}

function strokeStart(stroke) {
  return [stroke[0], stroke[1]];
}

function strokeEnd(stroke) {
  return [stroke[stroke.length - 2], stroke[stroke.length - 1]];
}

function strokeLength(stroke) {
  let d = 0;
  for (let i = 2; i + 1 < stroke.length; i += 2) {
    const dx = stroke[i] - stroke[i - 2];
    const dy = stroke[i + 1] - stroke[i - 1];
    d += Math.hypot(dx, dy);
  }
  return d;
}

/**
 * Greedy nearest-start ordering. It does not reverse strokes, so the
 * original writing direction of every stroke is preserved.
 */
export function orderStrokes(strokes, start = [0, 0]) {
  const candidates = [];
  for (const s of strokes || []) {
    if (!s || s.length < 4) continue;
    candidates.push(s);
  }
  const n = candidates.length;
  const used = new Uint8Array(n);
  const starts = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) {
    starts[i * 2] = candidates[i][0];
    starts[i * 2 + 1] = candidates[i][1];
  }
  const ordered = [];
  const travelSegments = [];
  let cx = Number(start[0]) || 0;
  let cy = Number(start[1]) || 0;
  let travelDistance = 0;
  let drawDistance = 0;

  for (let count = 0; count < n; count++) {
    let best = -1;
    let bestDist = Infinity;
    // O(n^2) is fine for the stroke counts of a normal handwritten page.
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      const dx = starts[i * 2] - cx;
      const dy = starts[i * 2 + 1] - cy;
      const d = dx * dx + dy * dy;
      if (d < bestDist) { bestDist = d; best = i; }
    }
    if (best < 0) break;
    used[best] = 1;
    const stroke = candidates[best];
    const sx = stroke[0];
    const sy = stroke[1];
    const ts = Math.sqrt(bestDist);
    travelDistance += ts;
    if (ts > EPS) travelSegments.push([cx, cy, sx, sy]);
    ordered.push(stroke);
    drawDistance += strokeLength(stroke);
    cx = stroke[stroke.length - 2];
    cy = stroke[stroke.length - 1];
  }
  return { ordered, travelSegments, travelDistance, drawDistance };
}

/**
 * Keep the layout order exactly as generated: page → line → character →
 * stroke. This mirrors the original writer (one line finishes before the next
 * begins) and is the default for machine jobs and exports. We still collect
 * the travel segments/distances so the preview and ETA reflect the real path.
 */
export function sequenceStrokes(strokes, start = [0, 0]) {
  const ordered = [];
  const travelSegments = [];
  let cx = Number(start[0]) || 0;
  let cy = Number(start[1]) || 0;
  let travelDistance = 0;
  let drawDistance = 0;
  for (const stroke of strokes || []) {
    if (!stroke || stroke.length < 4) continue;
    ordered.push(stroke);
    const sx = stroke[0];
    const sy = stroke[1];
    const dx = sx - cx;
    const dy = sy - cy;
    const distance = Math.sqrt(dx * dx + dy * dy);
    travelDistance += distance;
    if (distance > EPS) travelSegments.push([cx, cy, sx, sy]);
    drawDistance += strokeLength(stroke);
    cx = stroke[stroke.length - 2];
    cy = stroke[stroke.length - 1];
  }
  return { ordered, travelSegments, travelDistance, drawDistance };
}

/** Only the explicitly supported rotation is applied. Older projects use 0°. */
export function normalizeWritingRotation(value) {
  return value === 180 || value === '180' ? 180 : 0;
}

/**
 * Rotate page geometry around the center of the physical sheet, without
 * changing stroke order, calibration, or the page-to-machine Y conversion.
 * A 0° page is returned unchanged (including legacy pages with no dimensions).
 */
export function orientWritingPage(page, pageSize, rotation) {
  if (!page || normalizeWritingRotation(rotation) === 0) return page;
  const width = Number(pageSize?.width);
  const height = Number(pageSize?.height);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new Error('180° 书写需要有效的纸张宽度和高度');
  }
  const strokes = (page.strokes || []).map((stroke) => {
    if (!stroke || stroke.length < 2) return stroke;
    const out = stroke.slice();
    for (let i = 0; i + 1 < out.length; i += 2) {
      out[i] = width - Number(out[i]);
      out[i + 1] = height - Number(out[i + 1]);
    }
    return out;
  });
  const missingMarks = (page.missingMarks || []).map((mark) => ({
    ...mark, x: width - mark.x - mark.w, y: height - mark.y - mark.h
  }));
  return { ...page, strokes, missingMarks };
}

/**
 * Build the G-code lines for one laid-out page.
 *
 * @param {{strokes: Array}} page
 * @param {object} motion
 * @param {{includeAutoZero?: boolean}} [options]
 */
export function generatePageGcode(page, motion = {}, options = {}) {
  const lines = [];
  page = orientWritingPage(page, options.pageSize, motion.writingRotation);
  const pen = penCommands(motion);
  const feed = motion.feedRate ?? 4000;
  const jog = motion.jogSpeed ?? feed;
  const toolOnDelay = Number(motion.toolOnDelay) || 0;
  const toolOffDelay = Number(motion.toolOffDelay) || 0;
  const autoZero = options.includeAutoZero ?? false;

  if (autoZero) {
    lines.push(zeroCommand(motion));
  }
  for (const line of splitUserGcode(motion.startGcode)) lines.push(line);
  lines.push('G21');
  lines.push('G90');
  lines.push(`F${floatString(feed)}`);
  lines.push(pen.up);

  // The original NotePanel converts canvas paths to machine coordinates with
  // AffineTransform.scale(1, -1) before the G-code writer sees them. Page Y
  // runs down the page, machine Y runs the opposite way. Real-hardware test
  // confirmed that omitting this mirror writes the text vertically mirrored.
  const flipY = options.flipY !== false;
  const machineStrokes = flipY
    ? (page.strokes || []).map((stroke) => {
        if (!stroke || stroke.length < 2) return stroke;
        const out = stroke.slice();
        for (let i = 1; i < out.length; i += 2) {
          const y = -Number(out[i]);
          out[i] = Object.is(y, -0) ? 0 : y;
        }
        return out;
      })
    : (page.strokes || []);
  // The original writes in layout order: one line after another, character
  // after character, stroke after stroke. Do not globally reorder strokes by
  // nearest start — on a multi-line Word document that visibly hops around
  // the page and looks like random writing.
  const { ordered, travelDistance, drawDistance } = sequenceStrokes(machineStrokes);
  for (const stroke of ordered) {
    lines.push(pen.up);
    if (toolOffDelay > 0) lines.push(`G4 P${floatString(toolOffDelay)}`);
    lines.push(`G0 X${coord(stroke[0])}Y${coord(stroke[1])}F${floatString(jog)}`);
    lines.push(pen.down);
    if (toolOnDelay > 0) lines.push(`G4 P${floatString(toolOnDelay)}`);
    for (let i = 2; i + 1 < stroke.length; i += 2) {
      lines.push(`G1 X${coord(stroke[i])}Y${coord(stroke[i + 1])}F${floatString(feed)}`);
    }
  }

  lines.push(pen.up);
  if (toolOffDelay > 0) lines.push(`G4 P${floatString(toolOffDelay)}`);
  lines.push('G90G0 X0Y0');
  for (const line of splitUserGcode(motion.endGcode)) lines.push(line);

  const commandCount = lines.length;
  return {
    lines,
    stats: {
      commandCount,
      strokeCount: ordered.length,
      travelDistance,
      drawDistance,
      autoZeroIncluded: autoZero,
      penType: motion.penType || 'stepper'
    }
  };
}

/** Build a file body with LF line endings and one trailing newline. */
export function gcodeText(lines) {
  return `${lines.join('\n')}\n`;
}

/** Tiny helper used by the UI for estimated job time. */
export function estimateJobSeconds(page, motion = {}, options = {}) {
  const oriented = orientWritingPage(page, options.pageSize, motion.writingRotation);
  const { travelDistance, drawDistance } = sequenceStrokes(oriented.strokes || []);
  const feed = Math.max(1, Number(motion.feedRate) || 4000); // mm/min
  const jog = Math.max(1, Number(motion.jogSpeed) || feed);
  return (drawDistance / feed + travelDistance / jog) * 60;
}

/**
 * Build one machine job or export packet.
 *
 * GRBL 1.1f holds its parser for ~170 ms while G10 P0 L20 stores the work
 * offset. Real-hardware testing showed that streaming the page behind G10
 * corrupts the following commands ("error: Bad number format"). Machine jobs
 * therefore split G10 into preCommands, which the UI sends and acknowledges
 * one at a time before calling runJob. Export packets keep G10 inline so the
 * saved .gcode file is self-contained.
 */
export function buildJobPacket(page, motion = {}, options = {}) {
  if (!page) return null;
  const splitAutoZero = Boolean(options.splitAutoZero);
  const autoZero = Boolean(motion.autoSetZero);
  // forceZero is used by the mandatory pre-job calibration flow: the user has
  // just confirmed the physical starting point, so G10 must run separately
  // even when the normal automatic-zero preference is disabled.
  const forceZero = Boolean(options.forceZero);
  const includeInlineZero = autoZero && !splitAutoZero && !forceZero;
  const usePreZero = forceZero || (splitAutoZero && autoZero);
  const gcode = generatePageGcode(page, motion, { includeAutoZero: includeInlineZero, pageSize: options.pageSize });
  const pen = penCommands(motion);
  const feed = Math.max(1, Number(motion.feedRate) || 4000);
  const jog = Math.max(1, Number(motion.jogSpeed) || feed);
  const estimateSeconds = (gcode.stats.drawDistance / feed + gcode.stats.travelDistance / jog) * 60;
  return {
    ...gcode,
    estimateSeconds,
    preCommands: usePreZero ? [zeroCommand(motion)] : [],
    penUpLine: pen.up,
    penDownLine: pen.down
  };
}

import { normalizeNaturalWriting, createNaturalRng } from './natural-writing.mjs';

/**
 * Text layout engine for the Moke Studio clone.
 *
 * The geometry deliberately mirrors the layout loop in the original
 * com.kenjoy.kenjoycnc.g.a class:
 *   - linePitch = usableHeight / lineCount
 *   - glyph scale = linePitch * fontSizePercent / 100 / font.em
 *   - glyph advance = bboxWidth + max(0, bboxMinX), scaled, plus char spacing
 *   - baseline = top margin + lineIndex * linePitch + 0.75 * linePitch
 *   - a glyph is shifted right by -minX when minX is negative
 *
 * Units are millimetres throughout. The page origin is the top-left corner,
 * with Y increasing downwards, exactly like the original exported G-code.
 */

export const CLOSING_PUNCTUATION = new Set(
  Array.from(',，;；.。!！?？>》}】]】)）丶、…”“°%：:')
);

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Compute auto line metrics from the page settings.
 *
 * lineMode = 'lines':  lineCount is authoritative, lineHeight is automatic.
 * lineMode = 'height': lineHeight is authoritative, lineCount is automatic.
 */
export function computePageMetrics(page) {
  const width = Math.max(0, asNumber(page.width));
  const height = Math.max(0, asNumber(page.height));
  const left = Math.max(0, asNumber(page.left));
  const right = Math.max(0, asNumber(page.right));
  const top = Math.max(0, asNumber(page.top));
  const bottom = Math.max(0, asNumber(page.bottom));
  const innerWidth = Math.max(0, width - left - right);
  const innerHeight = Math.max(0, height - top - bottom);
  const warnings = [];

  const mode = page.lineMode === 'height' ? 'height' : 'lines';
  let lineCount;
  let lineHeight;
  if (mode === 'height') {
    lineHeight = Math.max(0.1, asNumber(page.lineHeight, 8));
    lineCount = Math.max(1, Math.floor(innerHeight / lineHeight));
    if (lineHeight > innerHeight) warnings.push('行高大于页面可用高度');
  } else {
    lineCount = Math.max(1, Math.round(asNumber(page.lineCount, 20)));
    lineHeight = innerHeight / lineCount;
  }
  if (innerWidth <= 0) warnings.push('页面左右边距超过页面宽度');
  if (innerHeight <= 0) warnings.push('页面上下边距超过页面高度');

  const fontSizePercent = clamp(asNumber(page.fontSizePercent, 100), 10, 400);
  const glyphHeight = lineHeight * fontSizePercent / 100;
  const charSpacing = Math.max(0, asNumber(page.charSpacing, 0));
  const baselineFactor = clamp(asNumber(page.baselineFactor, 0.75), 0, 1.2);

  return {
    width, height, left, right, top, bottom,
    innerWidth, innerHeight,
    lineMode: mode,
    lineCount, lineHeight,
    fontSizePercent, glyphHeight,
    charSpacing, baselineFactor,
    warnings
  };
}

function tokenizeText(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  const tokens = [];
  let current = '';
  for (const ch of source) {
    if (ch === '\n') {
      tokens.push({ type: 'paragraph', text: current });
      current = '';
    } else if (ch === '\f') {
      tokens.push({ type: 'paragraph', text: current });
      current = '';
      tokens.push({ type: 'pagebreak' });
    } else {
      current += ch;
    }
  }
  tokens.push({ type: 'paragraph', text: current });
  return tokens;
}

function applyParagraphFormatting(text, page) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!page.autoParagraph) return source;
  const tabs = '\t'.repeat(Math.max(0, Math.min(10, Math.round(asNumber(page.paragraphIndent, 1)))));
  const lines = source.split('\n');
  for (let i = 1; i < lines.length; i++) lines[i] = tabs + lines[i];
  return lines.join('\n');
}

function paragraphLines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').split(/\n|\f/);
}

/**
 * Optional per-paragraph layout overrides. Indents are millimetres:
 *   firstLineIndent - extra offset for the paragraph's first wrapped line.
 *   leftIndent      - offset applied to every wrapped line of the paragraph.
 *   alignment       - 'left' | 'center' | 'right' (undefined = global alignment).
 * An explicit firstLineIndent (including 0) replaces the global automatic
 * paragraph tabs for that paragraph.
 */
export function normalizeParagraphFormat(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  const first = raw.firstLineIndent;
  if (first !== undefined && first !== null && first !== '') {
    const n = Number(first);
    if (Number.isFinite(n)) out.firstLineIndent = Math.max(0, Math.round(n * 1000) / 1000);
  }
  const left = raw.leftIndent;
  if (left !== undefined && left !== null && left !== '') {
    const n = Number(left);
    if (Number.isFinite(n)) out.leftIndent = Math.max(0, Math.round(n * 1000) / 1000);
  }
  if (['left', 'center', 'right'].includes(raw.alignment)) out.alignment = raw.alignment;
  return Object.keys(out).length ? out : null;
}

export function normalizeParagraphFormats(raw) {
  if (!Array.isArray(raw)) return [];
  const result = raw.map(normalizeParagraphFormat);
  while (result.length && !result[result.length - 1]) result.pop();
  return result;
}

/**
 * Keep per-paragraph overrides attached to the right lines while the user
 * types in the textarea. Unchanged paragraphs are mapped by common prefix /
 * suffix; when an edited paragraph splits or merges, the first changed line
 * keeps the old override (other new lines follow the global layout).
 */
export function remapParagraphFormats(oldText, newText, formats) {
  const source = normalizeParagraphFormats(formats || []);
  if (!source.length) return [];
  const a = paragraphLines(oldText);
  const b = paragraphLines(newText);
  if (a.length === b.length) return normalizeParagraphFormats(source.slice(0, b.length));
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let oldEnd = a.length - 1;
  let newEnd = b.length - 1;
  while (oldEnd >= pre && newEnd >= pre && a[oldEnd] === b[newEnd]) { oldEnd--; newEnd--; }
  const result = new Array(b.length).fill(null);
  for (let i = 0; i < pre; i++) result[i] = source[i] || null;
  const suffixCount = a.length - 1 - oldEnd;
  for (let k = 1; k <= suffixCount; k++) result[b.length - k] = source[a.length - k] || null;
  if (pre <= oldEnd && pre <= newEnd) result[pre] = source[pre] || null;
  // Preserve untouched lines inside an otherwise changed block, if any.
  const consumed = new Set();
  for (let i = pre + 1; i <= newEnd; i++) {
    for (let j = pre; j <= oldEnd; j++) {
      if (!consumed.has(j) && a[j] === b[i]) {
        consumed.add(j);
        result[i] = source[j] || null;
        break;
      }
    }
  }
  return normalizeParagraphFormats(result);
}

function glyphLookup(fonts) {
  return function lookup(codePoint) {
    for (const font of fonts) {
      const glyph = font.glyphs && font.glyphs[codePoint];
      if (glyph) return { font, glyph };
    }
    return null;
  };
}

function glyphScale(font, metrics) {
  const em = Number(font.em) || 0;
  if (!em || !Number.isFinite(em)) return 0;
  return metrics.glyphHeight / em;
}

function newLine(indent = 0, indentChars = 0) {
  return {
    items: [],
    width: indent,
    indent,
    indentChars,
    hasItems: false,
    hasGlyph: false
  };
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

/**
 * @param {string} text
 * @param {object} page
 * @param {{fonts?: Array}|Array} fontSet  fonts[].glyphs maps Unicode code point -> glyph
 * @param {{yieldBetweenPages?: boolean}} [options]
 */
export function layoutText(text, page, fontSet, options = {}) {
  const metrics = computePageMetrics(page);
  const fonts = Array.isArray(fontSet) ? fontSet : (fontSet && fontSet.fonts) || [];
  const lookup = glyphLookup(fonts.filter((f) => f && f.glyphs));
  const warnings = [...metrics.warnings];
  const missing = new Map();
  const fontUsage = new Map();
  const paragraphFormats = normalizeParagraphFormats(options.paragraphFormats);
  const naturalConfig = options.natural ? normalizeNaturalWriting(options.natural) : null;
  const naturalOn = Boolean(naturalConfig && naturalConfig.enabled && naturalConfig.strength > 0);
  const naturalAmount = naturalOn ? naturalConfig.strength / 100 : 0;
  const naturalRng = naturalOn ? createNaturalRng(naturalConfig.seed) : null;
  let paragraphs;
  if (paragraphFormats.some(Boolean)) {
    // Per-paragraph formatting path: explicit firstLineIndent replaces the
    // global automatic tab prefix for that paragraph; paragraphs without an
    // override keep the original behavior.
    paragraphs = tokenizeText(text);
    const tabs = '\t'.repeat(Math.max(0, Math.min(10, Math.round(asNumber(page.paragraphIndent, 1)))));
    let paragraphIndex = 0;
    for (const token of paragraphs) {
      if (token.type !== 'paragraph') continue;
      const format = paragraphFormats[paragraphIndex] || null;
      token.format = format;
      if (page.autoParagraph && paragraphIndex > 0 && !(format && format.firstLineIndent != null)) token.text = tabs + token.text;
      paragraphIndex++;
    }
  } else {
    paragraphs = tokenizeText(applyParagraphFormatting(text, page));
  }
  const pages = [];
  let current = { strokes: [], missingMarks: [], linesUsed: 0, lines: [] };
  let lineIndex = 0;
  let totalLines = 0;
  let totalCharacters = 0;
  const paragraphIndent = Math.max(0, Math.min(10, Math.round(asNumber(page.paragraphIndent, 1))));
  let firstLineOffsetOverride = null;

  function newPage() {
    return { strokes: [], missingMarks: [], linesUsed: 0, lines: [] };
  }

  function flushCurrent() {
    if (current.linesUsed > 0 || pages.length === 0) {
      pages.push(current);
      current = newPage();
      lineIndex = 0;
    }
  }

  function addLogicalLine(line, isLastLineOfParagraph) {
    if (lineIndex >= metrics.lineCount) {
      pages.push(current);
      current = newPage();
      lineIndex = 0;
    }
    const lineInfo = placeLine(line, isLastLineOfParagraph && line.lineBreak === 'paragraph', totalLines === 0);
    current.lines.push({ lineIndex, ...lineInfo });
    current.linesUsed = lineIndex + 1;
    totalLines++;
    lineIndex++;
  }

  function placeLine(line, isParagraphEnd, isFirstLine) {
    const trailingSpacing = line.items.length > 0 ? metrics.charSpacing : 0;
    const contentWidth = Math.max(0, line.width - trailingSpacing);
    let startOffset = 0;
    const lineFormat = line.format || null;
    if (lineFormat) {
      const leftIndent = Math.max(0, Math.min(metrics.innerWidth, Number(lineFormat.leftIndent) || 0));
      const firstExtra = line.firstOfParagraph && lineFormat.firstLineIndent != null
        ? Math.max(0, Math.min(metrics.innerWidth - leftIndent, Number(lineFormat.firstLineIndent) || 0))
        : 0;
      const usable = Math.max(0, metrics.innerWidth - leftIndent - firstExtra);
      const align = lineFormat.alignment || (page.alignment === 'center' || page.alignment === 'right' ? page.alignment : 'left');
      let contentOffset = 0;
      if (align === 'center') contentOffset = Math.max(0, (usable - contentWidth) / 2);
      else if (align === 'right') contentOffset = Math.max(0, usable - contentWidth);
      startOffset = leftIndent + firstExtra + contentOffset;
    } else {
      let align = page.alignment === 'center' || page.alignment === 'right' ? page.alignment : 'left';
      const firstAlign = page.firstLineAlign || 'inherit';
      if (isFirstLine && firstAlign !== 'inherit') align = firstAlign === 'indent' ? 'indent' : firstAlign;
      if (align === 'center') startOffset = (metrics.innerWidth - contentWidth) / 2;
      else if (align === 'right') startOffset = metrics.innerWidth - contentWidth;
      else if (align === 'indent') startOffset = paragraphIndent * (metrics.glyphHeight * 0.3 + metrics.charSpacing);
      if (isFirstLine && firstLineOffsetOverride != null) startOffset = firstLineOffsetOverride;
    }
    startOffset = Math.max(0, startOffset);
    const baseX = metrics.left + startOffset;
    const baselineY = metrics.top + (lineIndex + metrics.baselineFactor) * metrics.lineHeight;
    // Per-line slow wander/tilt for natural handwriting. All values are
    // generated from the document seed, never from Math.random(), so preview,
    // G-code export and the machine job see exactly the same strokes.
    const naturalWaveAmp = naturalOn ? 0.22 * naturalAmount : 0;
    const naturalWaveLength = naturalOn ? 60 + naturalRng.random() * 50 : 1;
    const naturalWavePhase = naturalOn ? naturalRng.random() * Math.PI * 2 : 0;
    const naturalLineTilt = naturalOn
      ? clamp(naturalRng.gaussian() * 0.0024 * naturalAmount, -0.006 * naturalAmount, 0.006 * naturalAmount)
      : 0;
    let naturalDriftX = 0;

    for (const item of line.items) {
      if (item.type === 'space') continue;
      if (item.type === 'missing') {
        const size = metrics.glyphHeight * 0.45;
        if (size > 0) {
          current.missingMarks.push({
            x: round4(baseX + item.x + size * 0.25),
            y: round4(baselineY - metrics.glyphHeight * 0.68),
            w: round4(size),
            h: round4(size),
            char: item.ch
          });
        }
        continue;
      }
      const font = item.font;
      const glyph = item.glyph;
      const scale = glyphScale(font, metrics);
      if (!scale) continue;
      const usageKey = font.file || font.name || 'unknown';
      fontUsage.set(usageKey, (fontUsage.get(usageKey) || 0) + 1);
      const offsetX = Number(glyph.offsetX) || 0;
      if (naturalOn) {
        const advanceMm = (Number(glyph.advance) || 0) * scale;
        const sizeX = 1 + clamp(naturalRng.gaussian() * 0.028 * naturalAmount, -0.065 * naturalAmount, 0.065 * naturalAmount);
        const sizeY = 1 + clamp(naturalRng.gaussian() * 0.032 * naturalAmount, -0.075 * naturalAmount, 0.075 * naturalAmount);
        const rotation = clamp(naturalRng.gaussian() * 0.022 * naturalAmount, -0.05 * naturalAmount, 0.05 * naturalAmount);
        const shear = clamp(naturalRng.gaussian() * 0.020 * naturalAmount, -0.05 * naturalAmount, 0.05 * naturalAmount);
        naturalDriftX = clamp(
          naturalDriftX + naturalRng.gaussian() * 0.085 * naturalAmount,
          -0.35 * naturalAmount,
          0.35 * naturalAmount
        );
        const xJitter = naturalRng.gaussian() * 0.16 * naturalAmount + naturalDriftX;
        const yJitter = naturalRng.gaussian() * 0.18 * naturalAmount;
        const centerX = baseX + item.x + advanceMm / 2;
        const wave = naturalWaveAmp * Math.sin(((centerX - baseX) / naturalWaveLength) * Math.PI * 2 + naturalWavePhase);
        const tilt = naturalLineTilt * (centerX - baseX);
        const gx = baseX + item.x + offsetX * scale + xJitter;
        const gy = baselineY + yJitter + wave + tilt;
        const pivotX = advanceMm * sizeX * 0.5;
        const pivotY = -metrics.glyphHeight * sizeY * 0.36;
        const cos = Math.cos(rotation);
        const sin = Math.sin(rotation);
        for (const stroke of glyph.strokes || []) {
          if (!stroke || stroke.length < 2) continue;
          const out = new Array(stroke.length);
          const strokePhase = naturalRng.random() * Math.PI * 2;
          const tremorAmp = 0.05 * naturalAmount * (0.55 + naturalRng.random() * 0.8);
          const freq1 = 0.7 + naturalRng.random() * 1.4;
          const freq2 = 0.5 + naturalRng.random() * 1.3;
          for (let i = 0; i + 1 < stroke.length; i += 2) {
            let lx = (Number(stroke[i]) + offsetX) * scale * sizeX;
            let ly = Number(stroke[i + 1]) * scale * sizeY;
            lx += shear * ly;
            const dx = lx - pivotX;
            const dy = ly - pivotY;
            lx = pivotX + dx * cos - dy * sin;
            ly = pivotY + dx * sin + dy * cos;
            const u = stroke.length > 2 ? i / (stroke.length - 2) : 0;
            const tremorX = tremorAmp * (
              Math.sin(u * Math.PI * 2 * freq1 + strokePhase) * 0.7 +
              Math.sin(u * Math.PI * 2 * freq2 + strokePhase * 0.63) * 0.3
            );
            const tremorY = tremorAmp * 0.8 * Math.sin(u * Math.PI * 2 * freq2 + strokePhase + 1.3);
            out[i] = round4(gx + lx + tremorX);
            out[i + 1] = round4(gy + ly + tremorY);
          }
          current.strokes.push(out);
        }
        continue;
      }
      const gx = baseX + item.x + offsetX * scale;
      for (const stroke of glyph.strokes || []) {
        if (!stroke || stroke.length < 2) continue;
        const out = new Array(stroke.length);
        for (let i = 0; i + 1 < stroke.length; i += 2) {
          out[i] = round4(gx + stroke[i] * scale);
          out[i + 1] = round4(baselineY + stroke[i + 1] * scale);
        }
        current.strokes.push(out);
      }
    }
    return {
      startOffset: round4(startOffset),
      contentWidth: round4(contentWidth),
      baselineY: round4(baselineY),
      items: line.items.length
    };
  }

  function wrapParagraph(paragraphText, lineFormat = null) {
    const lines = [];
    const leftIndent = lineFormat ? Math.max(0, Math.min(metrics.innerWidth, Number(lineFormat.leftIndent) || 0)) : 0;
    const firstExtra = lineFormat && lineFormat.firstLineIndent != null
      ? Math.max(0, Math.min(metrics.innerWidth - leftIndent, Number(lineFormat.firstLineIndent) || 0))
      : 0;
    const bodyWidth = Math.max(0, metrics.innerWidth - leftIndent);
    let allowedWidth = Math.max(0, bodyWidth - firstExtra);
    if (paragraphText.length === 0) {
      const empty = newLine(0, 0);
      empty.lineBreak = 'paragraph';
      lines.push(empty);
      return lines;
    }
    let line = newLine(0, 0);

    const pushLine = () => {
      lines.push(line);
      line = newLine(0, 0);
      allowedWidth = bodyWidth;
    };

    for (const ch of paragraphText) {
      totalCharacters++;
      const codePoint = ch.codePointAt(0);
      const isWhitespace = /\s/.test(ch);
      const closing = CLOSING_PUNCTUATION.has(ch);
      let baseAdvance;
      let item = null;

      if (isWhitespace) {
        baseAdvance = metrics.glyphHeight * 0.3;
        item = { type: 'space', x: line.width, advance: baseAdvance };
      } else {
        const found = lookup(codePoint);
        if (!found) {
          missing.set(codePoint, ch);
          baseAdvance = metrics.glyphHeight * 0.3;
          item = { type: 'missing', x: line.width, advance: baseAdvance, ch };
        } else {
          const scale = glyphScale(found.font, metrics);
          baseAdvance = (Number(found.glyph.advance) || 0) * scale;
          item = {
            type: 'glyph',
            x: line.width,
            advance: baseAdvance,
            font: found.font,
            glyph: found.glyph,
            ch
          };
        }
      }

      if (line.hasItems && line.width + baseAdvance > allowedWidth + 1e-7 && !closing) {
        pushLine();
        item.x = line.width;
      }
      // Leading indentation alone should never cause an empty line to be emitted.
      if (!line.hasItems && line.width + baseAdvance > allowedWidth + 1e-7 && line.width > 0) {
        line.width = 0;
        line.indent = 0;
        line.indentChars = 0;
        item.x = 0;
      }

      if (item.x == null) item.x = line.width;
      line.items.push(item);
      line.width += baseAdvance + metrics.charSpacing;
      line.hasItems = true;
      if (item.type === 'glyph' || item.type === 'missing') line.hasGlyph = true;
    }
    line.lineBreak = 'paragraph';
    lines.push(line);
    return lines;
  }

  let firstParagraphHandled = false;
  let paragraphCounter = 0;
  for (const token of paragraphs) {
    if (token.type === 'pagebreak') {
      if (current.linesUsed > 0) {
        pages.push(current);
        current = newPage();
        lineIndex = 0;
      }
      continue;
    }
    const format = paragraphFormats[paragraphCounter] || null;
    paragraphCounter++;
    const lines = wrapParagraph(token.text, format);
    if (!firstParagraphHandled) {
      firstParagraphHandled = true;
      const firstAlign = page.firstLineAlign || 'inherit';
      if (firstAlign !== 'inherit') {
        // The original measures the first input paragraph once and uses that
        // offset for the very first rendered line. Using the widest line of
        // the paragraph approximates that behavior and avoids a hard shift
        // when a normal first paragraph wraps.
        let maxWidth = 0;
        for (const line of lines) {
          const w = Math.max(0, line.width - (line.items.length ? metrics.charSpacing : 0));
          if (w > maxWidth) maxWidth = w;
        }
        if (firstAlign === 'center') firstLineOffsetOverride = Math.max(0, (metrics.innerWidth - maxWidth) / 2);
        else if (firstAlign === 'right') firstLineOffsetOverride = Math.max(0, metrics.innerWidth - maxWidth);
        else if (firstAlign === 'indent') firstLineOffsetOverride = paragraphIndent * (metrics.glyphHeight * 0.3 + metrics.charSpacing);
        else firstLineOffsetOverride = 0;
      }
    }
    lines.forEach((line, idx) => {
      line.format = format;
      line.firstOfParagraph = idx === 0;
      addLogicalLine(line, idx === lines.length - 1);
    });
  }

  // Finalize the last page. If the last paragraph filled a page exactly, the
  // page is still current and must be emitted here.
  if (current.linesUsed > 0) {
    pages.push(current);
  } else if (pages.length === 0) {
    pages.push(current);
  }
  pages.forEach((p, idx) => { p.index = idx; });

  const missingChars = Array.from(missing.values());
  if (missingChars.length > 0) {
    warnings.push(`当前字体缺少 ${missingChars.length} 个字符：${missingChars.slice(0, 12).join('')}${missingChars.length > 12 ? '…' : ''}`);
  }
  if (fonts.length === 0) warnings.push('尚未加载字体');
  if (metrics.lineCount <= 0) warnings.push('页面无法排下任何行');

  return {
    pages,
    metrics: {
      ...metrics,
      pageCount: pages.length,
      totalLines,
      totalCharacters,
      missingChars,
      missingCount: missingChars.length,
      fontUsage: Object.fromEntries(fontUsage.entries()),
      warnings
    }
  };
}

/** Text helper: count code points excluding line breaks. */
export function countCharacters(text) {
  let n = 0;
  for (const ch of String(text ?? '')) {
    if (ch !== '\n' && ch !== '\r' && ch !== '\f') n++;
  }
  return n;
}

/** For UI validation: return true when the fonts contain every non-space char. */
export function missingCharacters(text, fonts) {
  const set = new Set();
  for (const ch of String(text ?? '')) {
    if (/\s/.test(ch)) continue;
    const code = ch.codePointAt(0);
    if (!fonts.some((f) => f.glyphs && f.glyphs[code])) set.add(ch);
  }
  return Array.from(set);
}

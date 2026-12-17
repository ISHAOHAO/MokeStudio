'use strict';

/**
 * Minimal, dependency-free .docx reader for 墨刻 Studio.
 *
 * Only what matters to handwriting layout is imported:
 *   - paragraph text, blank paragraphs and tabs / soft line breaks
 *   - paragraph alignment (left / center / right; justified -> left)
 *   - paragraph first-line and left indents (twips or Word character units)
 * Character styling (font, bold, colour), images, tables, fields and headers
 * are intentionally not represented. This is not a complete OOXML engine.
 */

const zlib = require('zlib');

const TWIP_TO_MM = 25.4 / 1440;
const MAX_XML_BYTES = 24 * 1024 * 1024;

function bad(message) {
  throw new Error(message);
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

/** Read the central directory only, then decompress the parts we need. */
function openZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) bad('文件太小，不是有效的 .docx');
  if (buf.readUInt32LE(0) === 0xd0cf11e0) {
    bad('这是旧版 .doc 或加密的 Word 文件。请在 Word / WPS 中另存为未加密的 .docx 后再导入');
  }
  const eocd = findEocd(buf);
  if (eocd < 0) bad('不是有效的 .docx（找不到 ZIP 目录）。旧版 .doc 请先另存为 .docx');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) bad('暂不支持 ZIP64 格式的 .docx');
  if (cdOffset + cdSize > buf.length) bad('.docx 文件目录不完整');
  const entries = new Map();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) bad('.docx 文件目录损坏');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen > buf.length) bad('.docx 文件目录损坏');
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen).replace(/\\/g, '/').replace(/^\//, '');
    entries.set(name, { flags, method, compressedSize, uncompressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return {
    has(name) { return entries.has(name); },
    read(name) {
      const entry = entries.get(name);
      if (!entry) return null;
      if (entry.flags & 1) bad('Word 文档已加密，无法读取。请取消密码后再导入');
      if (entry.uncompressedSize > MAX_XML_BYTES) bad('Word 文档内容过大，无法导入');
      const hp = entry.localOffset;
      if (hp + 30 > buf.length || buf.readUInt32LE(hp) !== 0x04034b50) bad('.docx 文件内容损坏');
      const nameLen = buf.readUInt16LE(hp + 26);
      const extraLen = buf.readUInt16LE(hp + 28);
      const start = hp + 30 + nameLen + extraLen;
      const end = start + entry.compressedSize;
      if (start < 0 || end > buf.length) bad('.docx 文件内容不完整');
      const data = buf.subarray(start, end);
      if (entry.method === 0) return Uint8Array.from(data);
      if (entry.method !== 8) bad('Word 文档使用了不支持的压缩方式');
      try {
        const out = zlib.inflateRawSync(data, { maxOutputLength: MAX_XML_BYTES + 1 });
        if (out.length > MAX_XML_BYTES) bad('Word 文档内容过大，无法导入');
        return out;
      } catch (err) {
        if (err && /内容过大/.test(String(err.message))) throw err;
        bad('无法解压 Word 文档（文件可能已损坏）');
      }
      return null;
    }
  };
}

function decodeXml(text) {
  return String(text).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    const cp = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return whole;
    try { return String.fromCodePoint(cp); } catch (_) { return whole; }
  });
}

function parseAttrs(tag) {
  const attrs = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(tag))) attrs[m[1]] = decodeXml(m[2] !== undefined ? m[2] : m[3]);
  return attrs;
}

function localAttr(attrs, name) {
  for (const key of Object.keys(attrs)) {
    const local = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key;
    if (local === name) return attrs[key];
  }
  return undefined;
}

function numberAttr(attrs, names) {
  for (const name of names) {
    const value = localAttr(attrs, name);
    if (value !== undefined && value !== '' && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
}

function hasOwn(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }
function hasFirst(props) {
  return ['firstLine', 'firstLineChars', 'hanging', 'hangingChars'].some((k) => hasOwn(props, k));
}
function hasLeft(props) { return hasOwn(props, 'left') || hasOwn(props, 'leftChars'); }

function extractPprProps(pprXml) {
  if (!pprXml) return {};
  const out = {};
  const jcTag = /<w:jc\b[^>]*>/.exec(pprXml);
  if (jcTag) {
    const value = localAttr(parseAttrs(jcTag[0]), 'val');
    if (value) out.jc = value;
  }
  const indTag = /<w:ind\b[^>]*\/?>/.exec(pprXml);
  if (indTag) {
    const attrs = parseAttrs(indTag[0]);
    const left = numberAttr(attrs, ['left', 'start']);
    const leftChars = numberAttr(attrs, ['leftChars', 'startChars']);
    if (left !== undefined) out.left = left;
    if (leftChars !== undefined) out.leftChars = leftChars;
    const firstLine = numberAttr(attrs, ['firstLine']);
    const firstLineChars = numberAttr(attrs, ['firstLineChars']);
    const hanging = numberAttr(attrs, ['hanging']);
    const hangingChars = numberAttr(attrs, ['hangingChars']);
    if (firstLine !== undefined) out.firstLine = firstLine;
    if (firstLineChars !== undefined) out.firstLineChars = firstLineChars;
    if (hanging !== undefined) out.hanging = hanging;
    if (hangingChars !== undefined) out.hangingChars = hangingChars;
  }
  // The paragraph mark rPr is the effective paragraph font size for Word's
  // "firstLineChars" character-based indent unit.
  const markRpr = /<w:rPr\b[^>]*>([\s\S]*?)<\/w:rPr>/.exec(pprXml);
  if (markRpr) {
    const szTag = /<w:sz\b[^>]*>/.exec(markRpr[1]);
    if (szTag) {
      const value = numberAttr(parseAttrs(szTag[0]), ['val']);
      if (value !== undefined && value > 0) out.sz = value;
    }
  }
  return out;
}

/** Merge one OOXML property level over a base level. */
function mergeProps(base, add) {
  const out = { ...base };
  if (hasOwn(add, 'jc')) out.jc = add.jc;
  if (hasOwn(add, 'sz')) out.sz = add.sz;
  if (hasLeft(add)) {
    delete out.left; delete out.leftChars;
    if (hasOwn(add, 'left')) out.left = add.left;
    if (hasOwn(add, 'leftChars')) out.leftChars = add.leftChars;
  }
  if (hasFirst(add)) {
    delete out.firstLine; delete out.firstLineChars; delete out.hanging; delete out.hangingChars;
    for (const key of ['firstLine', 'firstLineChars', 'hanging', 'hangingChars']) {
      if (hasOwn(add, key)) out[key] = add[key];
    }
  }
  return out;
}

function pprBlock(xml) {
  const m = /<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/.exec(xml || '');
  return m ? m[1] : '';
}

function parseStyles(stylesXml) {
  const defaults = {};
  const styles = new Map();
  let defaultParagraphStyle = null;
  if (!stylesXml) return { defaults, styles, defaultParagraphStyle };
  const defaultsBlock = /<w:docDefaults\b[^>]*>([\s\S]*?)<\/w:docDefaults>/.exec(stylesXml);
  if (defaultsBlock) {
    const ppr = pprBlock(defaultsBlock[1]);
    Object.assign(defaults, extractPprProps(ppr));
  }
  const styleRe = /<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g;
  let m;
  while ((m = styleRe.exec(stylesXml))) {
    const attrs = parseAttrs(m[1]);
    if (localAttr(attrs, 'type') !== 'paragraph') continue;
    const id = localAttr(attrs, 'styleId');
    if (!id) continue;
    const body = m[2];
    const basedOnTag = /<w:basedOn\b[^>]*>/.exec(body);
    const basedOn = basedOnTag ? localAttr(parseAttrs(basedOnTag[0]), 'val') || null : null;
    const props = extractPprProps(pprBlock(body));
    styles.set(id, { basedOn, props });
    const isDefault = localAttr(attrs, 'default');
    if (isDefault === '1' || isDefault === 'true' || isDefault === 'on') defaultParagraphStyle = id;
  }
  return { defaults, styles, defaultParagraphStyle };
}

function styleChainProps(styleId, parsedStyles) {
  const { defaults, styles } = parsedStyles;
  const chain = [];
  const seen = new Set();
  let id = styleId;
  while (id && !seen.has(id) && styles.has(id)) {
    seen.add(id);
    chain.push(styles.get(id));
    id = styles.get(id).basedOn;
  }
  chain.reverse();
  let props = { ...defaults };
  for (const item of chain) props = mergeProps(props, item.props);
  return props;
}

function alignmentFrom(props) {
  const jc = props.jc;
  if (jc === 'center') return 'center';
  if (jc === 'right' || jc === 'end') return 'right';
  if (jc === 'left' || jc === 'start' || jc === 'both' || jc === 'distribute') return 'left';
  return undefined;
}

function round3(n) { return Math.round(n * 1000) / 1000; }

function formatFromProps(props) {
  const format = {};
  if (hasOwn(props, 'jc')) {
    const align = alignmentFrom(props);
    if (align) format.alignment = align;
  }
  const fontPt = props.sz ? props.sz / 2 : 10.5;
  const mmPerChar = fontPt * 25.4 / 72;
  if (hasLeft(props)) {
    const twips = Number(props.left) || 0;
    const chars = props.leftChars !== undefined ? Number(props.leftChars) : null;
    const mm = chars !== null ? chars / 100 * mmPerChar : twips * TWIP_TO_MM;
    format.leftIndent = round3(Math.max(0, mm));
  }
  if (hasFirst(props)) {
    let mm;
    if (hasOwn(props, 'firstLineChars') || hasOwn(props, 'hangingChars')) {
      mm = ((Number(props.firstLineChars) || 0) - (Number(props.hangingChars) || 0)) / 100 * mmPerChar;
    } else {
      mm = ((Number(props.firstLine) || 0) - (Number(props.hanging) || 0)) * TWIP_TO_MM;
    }
    format.firstLineIndent = round3(Math.max(0, mm));
  }
  return Object.keys(format).length ? format : null;
}

function extractParagraphText(innerXml) {
  const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>/g;
  let out = '';
  let m;
  while ((m = tokenRe.exec(innerXml))) {
    if (m[1] !== undefined) out += decodeXml(m[1]);
    else if (/^<w:tab\b/.test(m[0])) out += '\t';
    else out += '\n';
  }
  return out;
}

/**
 * @param {Buffer} buffer
 * @returns {{text:string, paragraphFormats:Array<object|null>, paragraphCount:number, stats:object}}
 */
function parseDocxBuffer(buffer) {
  const zip = openZip(buffer);
  const docBuf = zip.read('word/document.xml');
  if (!docBuf) bad('找不到 word/document.xml，不是有效的 .docx 文件');
  const stylesBuf = zip.read('word/styles.xml');
  let documentXml = Buffer.from(docBuf).toString('utf8');
  const stylesXml = stylesBuf ? Buffer.from(stylesBuf).toString('utf8') : '';
  // Text boxes can contain nested w:p elements. They are not part of the main
  // handwriting flow; stripping them keeps the paragraph extraction simple.
  documentXml = documentXml.replace(/<w:txbxContent\b[^>]*>[\s\S]*?<\/w:txbxContent>/g, '');
  const parsedStyles = parseStyles(stylesXml);
  const lines = [];
  const formats = [];
  let alignedCount = 0;
  let indentedCount = 0;
  let blankCount = 0;
  const pRe = /<w:p\b[^>]*\/>|<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
  let pm;
  let paragraphCount = 0;
  while ((pm = pRe.exec(documentXml))) {
    const inner = pm[1] || '';
    const ppr = pprBlock(inner);
    const styleTag = /<w:pStyle\b[^>]*>/.exec(ppr);
    const styleId = styleTag ? localAttr(parseAttrs(styleTag[0]), 'val') || null : null;
    let props = styleChainProps(styleId || parsedStyles.defaultParagraphStyle, parsedStyles);
    props = mergeProps(props, extractPprProps(ppr));
    const format = formatFromProps(props);
    const extracted = extractParagraphText(inner).replace(/\r\n?/g, '\n');
    const pieces = extracted.split('\n');
    paragraphCount++;
    if (!extracted.replace(/\s/g, '')) blankCount++;
    for (let i = 0; i < pieces.length; i++) {
      let lineFormat = format;
      if (i > 0) {
        // A soft line break continues the same Word paragraph: it must not
        // receive the first-line indent a second time.
        lineFormat = format ? { ...format, firstLineIndent: 0 } : { firstLineIndent: 0 };
      }
      // Imported paragraphs always carry an explicit first-line indent (0 if
      // Word has none). Otherwise the app's global auto-paragraph tab prefix
      // would be added on top of the Word formatting and shift the paragraph.
      lineFormat = { ...(lineFormat || {}) };
      if (lineFormat.firstLineIndent === undefined) lineFormat.firstLineIndent = 0;
      lines.push(pieces[i]);
      formats.push(lineFormat);
      if (lineFormat && hasOwn(lineFormat, 'alignment')) alignedCount++;
      if (lineFormat && ((lineFormat.firstLineIndent || 0) > 0 || (lineFormat.leftIndent || 0) > 0)) indentedCount++;
    }
  }
  if (!lines.some((line) => line.trim())) bad('Word 文档中没有可导入的文字');
  return {
    text: lines.join('\n'),
    paragraphFormats: formats,
    paragraphCount: lines.length,
    wordParagraphCount: paragraphCount,
    stats: { lines: lines.length, blankLines: blankCount, firstLineOrLeftIndented: indentedCount, aligned: alignedCount },
    notes: [
      '已保留段落/换行、首行缩进、整段左缩进和段落对齐（居中/右对齐）。',
      'Word 的字体、字号、粗体、颜色、图片、表格样式、页眉页脚等不会导入。',
      '“两端对齐”按左对齐处理；悬挂缩进按首行不缩进处理。'
    ]
  };
}

module.exports = { parseDocxBuffer };

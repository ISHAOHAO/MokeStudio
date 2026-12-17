'use strict';

/**
 * Native Kvenjoy .gfont reader.
 *
 * File layout:
 *   int32 version
 *   [version >= 5] int32 encryptedMetadataLength + encrypted metadata blob
 *   [version < 5]  plain metadata
 *   int32 embeddedGlyphCount + embeddedGlyphCount glyph records
 *   ZIP archive with one entry per glyph, named by decimal character code
 *
 * The metadata blob (version >= 5) is encrypted with the same 16-round
 * TEA-like cipher as com.kenjoy.cnc.encrypt.a.a in the original application.
 * Glyph records are not encrypted.
 */

const zlib = require('zlib');

const TEA_KEY = [1, 9, 8, 9, 0, 8, 2, 6, 1, 9, 9, 2, 0, 8, 2, 8];
const TEA_DELTA = 0x9e3779b9;
const RANDOM_LOOPS = 2;
const FILLED_LOOPS = 7;

function intToBytesBE(v) {
  return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
}

function wordsFromBytes(bytes) {
  const words = new Array(bytes.length >> 2);
  for (let i = 0; i < bytes.length; i += 4) {
    words[i >> 2] = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) | 0;
  }
  return words;
}

function blockDecryptBytes(bytes8, keyBytes) {
  const w = wordsFromBytes(bytes8);
  const k = wordsFromBytes(keyBytes);
  let v0 = w[0] | 0;
  let v1 = w[1] | 0;
  let sum = (TEA_DELTA << 4) | 0;
  for (let i = 0; i < 16; i++) {
    v1 = (v1 - ((((v0 << 4) + k[2] | 0) ^ (v0 + sum | 0) ^ ((v0 >>> 5) + k[3] | 0)) | 0)) | 0;
    v0 = (v0 - ((((v1 << 4) + k[0] | 0) ^ (v1 + sum | 0) ^ ((v1 >>> 5) + k[1] | 0)) | 0)) | 0;
    sum = (sum - TEA_DELTA) | 0;
  }
  // The Java implementation writes swapped words and reverses the 8 bytes;
  // that is equivalent to big-endian v0 followed by big-endian v1.
  return [...intToBytesBE(v0), ...intToBytesBE(v1)];
}

function decodeTea(cipher, key) {
  const L = cipher.length;
  let state = blockDecryptBytes(Array.from(cipher.subarray(0, 8)), key || TEA_KEY);
  const out = [];
  const pad = state[0] & 7;
  const dataLen = L - 1 - pad - RANDOM_LOOPS - FILLED_LOOPS;
  let previous = new Array(8).fill(0);
  let nextChunk = cipher;
  let n = 8;
  let at = pad + 1;

  let j = 1;
  while (j <= RANDOM_LOOPS) {
    if (at < 8) { at++; j++; continue; }
    if (at !== 8) continue;
    previous = Array.from(nextChunk);
    nextChunk = cipher.subarray(n, n + 8);
    state = state.map((v, i) => v ^ cipher[n + i]);
    state = blockDecryptBytes(state, key);
    n += 8;
    at = 0;
  }
  let remaining = dataLen;
  while (remaining > 0) {
    if (at < 8) {
      out.push(state[at] ^ previous[at]);
      at++;
      remaining--;
      continue;
    }
    if (at !== 8) continue;
    previous = Array.from(nextChunk);
    nextChunk = cipher.subarray(n, n + 8);
    state = state.map((v, i) => v ^ cipher[n + i]);
    state = blockDecryptBytes(state, key);
    n += 8;
    at = 0;
  }
  let filled = 1;
  while (filled <= FILLED_LOOPS) {
    if (at < 8) { at++; filled++; continue; }
    if (at !== 8) continue;
    state = state.map((v, i) => v ^ cipher[n + i]);
    state = blockDecryptBytes(state, key);
    n += 8;
    at = 0;
  }
  return Buffer.from(out);
}

class Reader {
  constructor(buffer, offset = 0) {
    this.buffer = buffer;
    this.offset = offset;
  }
  int32() {
    if (this.offset + 4 > this.buffer.length) throw new Error('gfont truncated (int32)');
    const v = this.buffer.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }
  uint32() {
    if (this.offset + 4 > this.buffer.length) throw new Error('gfont truncated (uint32)');
    const v = this.buffer.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }
  utf() {
    if (this.offset + 2 > this.buffer.length) throw new Error('gfont truncated (utf length)');
    const len = this.buffer.readUInt16BE(this.offset);
    this.offset += 2;
    if (this.offset + len > this.buffer.length) throw new Error('gfont truncated (utf data)');
    const text = this.buffer.subarray(this.offset, this.offset + len).toString('utf8');
    this.offset += len;
    return text;
  }
}

function parseMetadata(reader, version) {
  const id = reader.utf();
  const type = reader.int32();
  const name = reader.utf();
  const author = reader.utf();
  const desc = reader.utf();
  const em = reader.int32();
  const glyphCount = reader.int32();
  let sample = '';
  let catalog = '';
  if (version >= 2) sample = reader.utf();
  if (version >= 4) catalog = reader.utf();
  return { id, type, name, author, desc, em, glyphCount, sample, catalog };
}

/** Read only the header (fast) — used to populate the font picker. */
function readFontHeader(filePath, fs) {
  const buffer = fs.readFileSync(filePath);
  const reader = new Reader(buffer, 0);
  const version = reader.int32();
  if (version < 1 || version > 5) throw new Error(`unsupported gfont version ${version}`);
  let metaBuffer;
  let meta;
  if (version >= 5) {
    const encLen = reader.uint32();
    if (encLen < 0 || reader.offset + encLen > buffer.length) throw new Error('bad encrypted metadata length');
    const enc = buffer.subarray(reader.offset, reader.offset + encLen);
    reader.offset += encLen;
    metaBuffer = decodeTea(enc, TEA_KEY);
    meta = parseMetadata(new Reader(metaBuffer, 0), version);
  } else {
    meta = parseMetadata(reader, version);
  }
  return {
    file: require('path').basename(filePath),
    path: filePath,
    version,
    ...meta,
    metadataBytes: metaBuffer ? metaBuffer.length : 0,
    recordsOffset: reader.offset
  };
}

function parseGlyphRecord(record) {
  const r = new Reader(record, 0);
  // The char field is present in the record, but the archive entry name is
  // authoritative. Read it only for compatibility with odd files.
  const code = record.readUInt16BE(0);
  const floatsCount = record.readInt32BE(2);
  const floats = new Array(floatsCount);
  let p = 6;
  for (let i = 0; i < floatsCount; i++, p += 4) floats[i] = record.readFloatBE(p);
  if (p + 4 > record.length) throw new Error('truncated glyph command count');
  const commandCount = record.readInt32BE(p);
  p += 4;
  if (p + commandCount > record.length) throw new Error('truncated glyph commands');
  const commands = record.subarray(p, p + commandCount);

  const strokes = [];
  let current = null;
  const pointCount = Math.min(commandCount, floatsCount >> 1);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pointCount; i++) {
    const x = floats[i * 2];
    const y = floats[i * 2 + 1];
    const cmd = commands[i];
    if (cmd === 0 || current === null) {
      current = [];
      strokes.push(current);
    }
    current.push(x, y);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const empty = pointCount === 0;
  if (empty) { minX = 0; maxX = 0; minY = 0; maxY = 0; }
  return {
    code,
    strokes,
    pointCount,
    width: maxX - minX,
    height: maxY - minY,
    minX, minY, maxX, maxY,
    advance: (maxX - minX) + Math.max(0, minX),
    offsetX: minX < 0 ? -minX : 0
  };
}

function parseEmbeddedRecords(fs, filePath, meta, recordsOffset, count) {
  const buffer = fs.readFileSync(filePath);
  const reader = new Reader(buffer, recordsOffset);
  const embeddedCount = reader.uint32();
  const glyphs = new Map();
  for (let i = 0; i < embeddedCount; i++) {
    const charCode = reader.buffer.readUInt16BE(reader.offset);
    reader.offset += 2;
    const floatsCount = reader.int32();
    if (floatsCount < 0 || reader.offset + floatsCount * 4 > buffer.length) break;
    const recStart = reader.offset - 6;
    reader.offset += floatsCount * 4;
    const commandCount = reader.int32();
    if (commandCount < 0 || reader.offset + commandCount > buffer.length) break;
    reader.offset += commandCount;
    try {
      const glyph = parseGlyphRecord(buffer.subarray(recStart, reader.offset));
      glyphs.set(charCode, glyph);
    } catch (_) { /* ignore malformed optional records */ }
  }
  return { embeddedCount, glyphs, zipOffset: reader.offset };
}

class MiniZip {
  constructor(buffer) {
    this.buffer = buffer;
    this.entries = new Map();
    this._parse();
  }
  _parse() {
    const buf = this.buffer;
    let eocd = -1;
    const min = Math.max(0, buf.length - 22 - 65535);
    for (let i = buf.length - 22; i >= min; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('ZIP end-of-central-directory not found');
    const count = buf.readUInt16LE(eocd + 10);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    let p = cdOffset;
    for (let i = 0; i < count; i++) {
      if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad ZIP central directory');
      const method = buf.readUInt16LE(p + 10);
      const compSize = buf.readUInt32LE(p + 20);
      const uncompSize = buf.readUInt32LE(p + 24);
      const nameLen = buf.readUInt16LE(p + 28);
      const extraLen = buf.readUInt16LE(p + 30);
      const commentLen = buf.readUInt16LE(p + 32);
      const localOffset = buf.readUInt32LE(p + 42);
      const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
      p += 46 + nameLen + extraLen + commentLen;
      if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
        throw new Error(`bad ZIP local header for ${name}`);
      }
      const localNameLen = buf.readUInt16LE(localOffset + 26);
      const localExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataOffset = localOffset + 30 + localNameLen + localExtraLen;
      if (dataOffset + compSize > buf.length) throw new Error(`bad ZIP data for ${name}`);
      this.entries.set(name, { method, compSize, uncompSize, dataOffset });
    }
  }
  names() { return Array.from(this.entries.keys()); }
  has(name) { return this.entries.has(name); }
  read(name) {
    const e = this.entries.get(name);
    if (!e) return null;
    const data = this.buffer.subarray(e.dataOffset, e.dataOffset + e.compSize);
    if (e.method === 0) return Buffer.from(data);
    if (e.method === 8) return zlib.inflateRawSync(data);
    throw new Error(`unsupported ZIP compression method ${e.method}`);
  }
}

class GFont {
  constructor(filePath, fs) {
    this.path = filePath;
    this.file = require('path').basename(filePath);
    this.fs = fs;
    this.size = fs.statSync(filePath).size;
    this.mtimeMs = fs.statSync(filePath).mtimeMs;
    const header = readFontHeader(filePath, fs);
    Object.assign(this, header);
    const parsed = parseEmbeddedRecords(fs, filePath, this, this.recordsOffset, this.glyphCount);
    this.embeddedCount = parsed.embeddedCount;
    this.embedded = parsed.glyphs;
    this.zipOffset = parsed.zipOffset;
    const buffer = fs.readFileSync(filePath);
    if (this.zipOffset < buffer.length && buffer.readUInt32LE(this.zipOffset) === 0x04034b50) {
      this.zip = new MiniZip(buffer.subarray(this.zipOffset));
    } else {
      this.zip = null;
    }
    this.glyphCache = new Map();
  }
  hasChar(code) {
    if (this.embedded.has(code)) return true;
    if (!this.zip) return false;
    if (this.zip.has(String(code))) return true;
    // Version 1/2 archives use the character itself as the entry name.
    return code >= 0 && code <= 0xFFFF && this.zip.has(String.fromCharCode(code));
  }
  glyph(code) {
    if (this.glyphCache.has(code)) return this.glyphCache.get(code);
    let g = this.embedded.get(code) || null;
    if (!g && this.zip) {
      const raw = this.zip.read(String(code));
      if (!raw && code >= 0 && code <= 0xFFFF) {
        const raw2 = this.zip.read(String.fromCharCode(code));
        if (raw2) g = parseGlyphRecord(raw2);
      }
      if (raw) g = parseGlyphRecord(raw);
    }
    this.glyphCache.set(code, g);
    return g;
  }
}

module.exports = {
  TEA_KEY,
  decodeTea,
  readFontHeader,
  GFont,
  MiniZip,
  parseGlyphRecord
};

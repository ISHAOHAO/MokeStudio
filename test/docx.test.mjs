import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseDocxBuffer } = require('../src/main/docx.cjs');

function makeZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const compressed = zlib.deflateRawSync(data);
    const crc = zlib.crc32 ? zlib.crc32(data) : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, compressed);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, ...central, eocd]);
}

function document(body) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
}

function docxWith(body, styles = '') {
  const files = { 'word/document.xml': document(body) };
  if (styles) files['word/styles.xml'] = styles;
  return makeZip(files);
}

test('DOCX import extracts paragraphs, blank lines, alignment and indents', () => {
  const body = [
    '<w:p><w:pPr><w:jc w:val="center"/><w:ind w:firstLine="420" w:left="210"/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p>',
    '<w:p><w:r><w:t xml:space="preserve">第一段</w:t></w:r></w:p>',
    '<w:p><w:pPr><w:jc w:val="both"/><w:ind w:firstLine="420"/></w:pPr><w:r><w:t>首行缩进</w:t></w:r></w:p>',
    '<w:p></w:p>',
    '<w:p><w:pPr><w:ind w:left="420" w:hanging="420"/></w:pPr><w:r><w:t>悬挂</w:t></w:r></w:p>'
  ].join('');
  const result = parseDocxBuffer(docxWith(body));
  assert.equal(result.text, '标题\n第一段\n首行缩进\n\n悬挂');
  assert.equal(result.paragraphCount, 5);
  assert.equal(result.wordParagraphCount, 5);
  assert.deepEqual(result.paragraphFormats[0], { alignment: 'center', leftIndent: 3.704, firstLineIndent: 7.408 });
  assert.deepEqual(result.paragraphFormats[1], { firstLineIndent: 0 });
  assert.deepEqual(result.paragraphFormats[2], { alignment: 'left', firstLineIndent: 7.408 });
  assert.deepEqual(result.paragraphFormats[3], { firstLineIndent: 0 });
  assert.deepEqual(result.paragraphFormats[4], { leftIndent: 7.408, firstLineIndent: 0 });
  assert.equal(result.stats.blankLines, 1);
  assert.equal(result.stats.firstLineOrLeftIndented, 3);
  assert.equal(result.stats.aligned, 2);
});

test('DOCX import follows paragraph style inheritance and direct overrides', () => {
  const styles = `<?xml version="1.0" encoding="UTF-8"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:ind w:firstLine="420"/></w:pPr></w:style>
      <w:style w:type="paragraph" w:styleId="Title"><w:basedOn w:val="Normal"/><w:pPr><w:jc w:val="center"/></w:pPr></w:style>
    </w:styles>`;
  const body = [
    '<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>默认样式</w:t></w:r></w:p>',
    '<w:p><w:pPr><w:ind w:firstLine="0"/></w:pPr><w:r><w:t>取消缩进</w:t></w:r></w:p>',
    '<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>右对齐</w:t></w:r></w:p>'
  ].join('');
  const result = parseDocxBuffer(docxWith(body, styles));
  assert.equal(result.text, '标题\n默认样式\n取消缩进\n右对齐');
  assert.deepEqual(result.paragraphFormats[0], { firstLineIndent: 7.408, alignment: 'center' });
  assert.deepEqual(result.paragraphFormats[1], { firstLineIndent: 7.408 });
  assert.deepEqual(result.paragraphFormats[2], { firstLineIndent: 0 });
  assert.deepEqual(result.paragraphFormats[3], { firstLineIndent: 7.408, alignment: 'right' });
});

test('DOCX import decodes entities, tabs, soft line breaks and character-based indents', () => {
  const body = '<w:p><w:pPr><w:ind w:firstLineChars="200"/><w:rPr><w:sz w:val="24"/></w:rPr></w:pPr><w:r><w:t>第一</w:t><w:tab/><w:t>A &amp; B</w:t><w:br/><w:t>续行</w:t></w:r></w:p>';
  const result = parseDocxBuffer(docxWith(body));
  assert.equal(result.text, '第一\tA & B\n续行');
  assert.equal(result.paragraphCount, 2);
  assert.equal(result.wordParagraphCount, 1);
  assert.deepEqual(result.paragraphFormats[0], { firstLineIndent: 8.467 });
  assert.deepEqual(result.paragraphFormats[1], { firstLineIndent: 0 });
});

test('DOCX import rejects legacy .doc, broken files and documents without text', () => {
  const ole = Buffer.alloc(64);
  ole.writeUInt32LE(0xd0cf11e0, 0);
  assert.throws(() => parseDocxBuffer(ole), /旧版 \.doc/);
  assert.throws(() => parseDocxBuffer(Buffer.from('not a zip at all')), /文件太小|不是有效/);
  assert.throws(() => parseDocxBuffer(docxWith('<w:p/><w:p/>')), /没有可导入的文字/);
});

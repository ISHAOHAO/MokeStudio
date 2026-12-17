'use strict';

const fs = require('fs');
const path = require('path');
const { GFont, readFontHeader } = require('./gfont.cjs');

const TYPE_NAMES = {
  0: '中文2500字库',
  1: 'English',
  2: '中文3500字库',
  3: 'none',
  4: '中文6900字库'
};

/**
 * Discovers .gfont files and serves glyph data to the renderer on demand.
 * Fonts are read from the app bundle, from the user's imported-font directory,
 * and optionally from the original 奎享雕刻 installation.
 */
class FontService {
  constructor({ appRoot, userDataDir, extraDirs = [] }) {
    this.appRoot = appRoot;
    this.userDataDir = userDataDir;
    this.extraDirs = extraDirs;
    this.entries = new Map(); // file name -> metadata
    this.fontObjects = new Map(); // absolute path -> GFont
    this.errors = [];
    this.dirs = this._buildDirs();
    this.scanned = false;
  }

  _buildDirs() {
    return [
      { dir: path.join(this.userDataDir, 'fonts'), source: 'user' },
      { dir: path.join(this.appRoot, 'fonts'), source: 'bundled' },
      ...this.extraDirs.map((dir) => ({ dir, source: 'legacy' }))
    ];
  }

  rescan() {
    this.entries.clear();
    this.errors = [];
    for (const { dir, source } of this.dirs) {
      if (!fs.existsSync(dir)) continue;
      let files = [];
      try {
        files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.gfont'));
      } catch (err) {
        this.errors.push({ dir, message: err.message });
        continue;
      }
      for (const file of files) {
        if (this.entries.has(file)) continue; // user fonts override bundled duplicates
        const fullPath = path.join(dir, file);
        try {
          const header = readFontHeader(fullPath, fs);
          this.entries.set(file, {
            file,
            path: fullPath,
            source,
            name: header.name || file.replace(/\.gfont$/i, ''),
            author: header.author || '',
            desc: header.desc || '',
            em: header.em,
            glyphCount: header.glyphCount,
            version: header.version,
            type: header.type,
            typeName: TYPE_NAMES[header.type] || `类型 ${header.type}`
          });
        } catch (err) {
          this.errors.push({ file: fullPath, message: err.message });
        }
      }
    }
    this.scanned = true;
    // Drop cached fonts that are no longer in the current directory set.
    const activePaths = new Set(Array.from(this.entries.values()).map((e) => e.path));
    for (const key of Array.from(this.fontObjects.keys())) {
      if (!activePaths.has(key)) this.fontObjects.delete(key);
    }
    return this.list();
  }

  list() {
    if (!this.scanned) this.rescan();
    return Array.from(this.entries.values())
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN'))
      .map((e) => ({
        file: e.file, name: e.name, author: e.author, desc: e.desc,
        em: e.em, glyphCount: e.glyphCount, version: e.version,
        type: e.type, typeName: e.typeName, source: e.source
      }));
  }

  _getFontFile(file) {
    if (!this.scanned) this.rescan();
    const meta = this.entries.get(file);
    if (!meta) return null;
    if (!this.fontObjects.has(meta.path)) {
      this.fontObjects.set(meta.path, new GFont(meta.path, fs));
    }
    return { meta, font: this.fontObjects.get(meta.path) };
  }

  /**
   * Return glyph data for a set of code points. The renderer caches glyphs
   * itself and only asks for characters it has not seen in each font.
   */
  getGlyphs(fontFiles, codes) {
    const resultFonts = [];
    const missingFonts = [];
    const wanted = Array.from(new Set((codes || []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)));
    for (const file of fontFiles || []) {
      const entry = this._getFontFile(file);
      if (!entry) { missingFonts.push(file); continue; }
      const { meta, font } = entry;
      const glyphs = {};
      for (const code of wanted) {
        let glyph = null;
        try { glyph = font.glyph(code); } catch (_) { glyph = null; }
        if (!glyph) continue;
        glyphs[code] = {
          strokes: glyph.strokes,
          advance: glyph.advance,
          offsetX: glyph.offsetX,
          width: glyph.width,
          height: glyph.height,
          minX: glyph.minX, minY: glyph.minY, maxX: glyph.maxX, maxY: glyph.maxY,
          pointCount: glyph.pointCount
        };
      }
      resultFonts.push({ file, name: meta.name, em: font.em, glyphs });
    }
    return { fonts: resultFonts, missingFonts };
  }

  importFont(sourcePath) {
    if (!sourcePath || !/\.gfont$/i.test(sourcePath)) throw new Error('请选择 .gfont 字体文件');
    const header = readFontHeader(sourcePath, fs); // validates the file before copying
    const targetDir = path.join(this.userDataDir, 'fonts');
    fs.mkdirSync(targetDir, { recursive: true });
    const file = path.basename(sourcePath);
    const target = path.join(targetDir, file);
    if (path.resolve(target) !== path.resolve(sourcePath)) fs.copyFileSync(sourcePath, target);
    this.scanned = false;
    const fonts = this.rescan();
    return { file, name: header.name || file, fonts };
  }
}

module.exports = { FontService, TYPE_NAMES };

'use strict';

/**
 * In-memory GRBL 1.1 simulator used by the "演示设备" port.
 *
 * It understands just enough of the protocol used by the app: banner,
 * $$ settings, ? status, $J, $X, $H, $SLP, real-time reset, and G0/G1/Z
 * movement. Responses are delayed according to the requested feed speed so
 * that the modern UI's progress display behaves like a real job.
 */

const DEFAULT_SETTINGS = {
  0: 10, 1: 25, 2: 0, 3: 2, 4: 0, 5: 0, 6: 0, 10: 3, 11: 0.01, 12: 0.002, 13: 1,
  20: 0, 21: 0, 22: 0, 23: 0, 24: 500, 25: 500, 26: 25, 27: 1,
  30: 1000, 31: 0, 32: 1, 35: 1,
  100: 160, 101: 160, 102: 140,
  110: 8000, 111: 8000, 112: 8000,
  120: 2000, 121: 3000, 122: 7000,
  130: 200, 131: 200, 132: 200
};

class MockGrblTransport {
  constructor(options = {}) {
    this.timeScale = Number(options.timeScale) > 0 ? Number(options.timeScale) : 1;
    this.minDelay = options.minDelay ?? 6;
    this.handlers = null;
    this.isOpen = false;
    this.queue = [];
    this.busy = false;
    this.timer = null;
    this.lineBuffer = '';
    this.x = 0;
    this.y = 0;
    this.z = 0;
    this.feed = 4000;
    this.absolute = true;
    this.settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
    this.statusOverride = null;
    this.closed = false;
    this.pendingUntil = 0;
    this._bannerScheduled = false;
  }

  async open(port, baud, handlers) {
    this.handlers = handlers;
    this.isOpen = true;
    this.closed = false;
    this.lineBuffer = '';
    // A real USB-serial board often resets when the port is opened. The
    // controller explicitly sends 0x18 right after opening, but scheduling an
    // initial banner here as well makes the simulator friendlier.
    setTimeout(() => this._emit("Grbl 1.1f ['$' for help]\r\n"), 30);
  }

  async close() {
    this.closed = true;
    this.isOpen = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
    this.busy = false;
  }

  _emit(text) {
    if (this.closed || !this.handlers || !this.handlers.onData) return;
    this.handlers.onData(text);
  }

  _reset() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
    this.busy = false;
    this.lineBuffer = '';
    this.x = 0; this.y = 0; this.z = 0;
    this.feed = 4000;
    this.absolute = true;
    this.statusOverride = null;
    if (this.closed) return;
    setTimeout(() => {
      if (!this.closed) this._emit("Grbl 1.1f ['$' for help]\r\n");
    }, 30);
  }

  write(data) {
    if (!this.isOpen || this.closed) throw new Error('模拟设备未打开');
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'latin1');
    for (const byte of buf) {
      if (byte === 0x18) {
        this._reset();
        continue;
      }
      if (byte === 0x3f) {
        // Real-time status report.
        this._emit(this._statusLine() + '\r\n');
        continue;
      }
      if (byte === 0x21 || byte === 0x7e) {
        // Feed hold / cycle start are accepted silently by emulation.
        continue;
      }
      if (byte === 0x0a) {
        const line = this.lineBuffer.replace(/\r/g, '').trim();
        this.lineBuffer = '';
        if (line) this._enqueue(line);
      } else if (byte !== 0x0d) {
        this.lineBuffer += String.fromCharCode(byte);
      }
    }
  }

  _statusLine() {
    const busy = this.busy || this.queue.length > 0;
    const state = busy ? 'Run' : 'Idle';
    return `<${state}|MPos:${this.x.toFixed(3)},${this.y.toFixed(3)},${this.z.toFixed(3)}|FS:${busy ? this.feed.toFixed(0) : '0'},0>`;
  }

  _enqueue(line) {
    this.queue.push(line);
    this._start();
  }

  _start() {
    if (this.busy || this.queue.length === 0 || this.closed) return;
    const line = this.queue.shift();
    this.busy = true;
    const result = this._simulate(line);
    const duration = Math.max(this.minDelay, result.durationMs * this.timeScale);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.closed) return;
      this._emit(result.output);
      this.busy = false;
      this._start();
    }, duration);
  }

  _number(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  _parseWords(line) {
    const words = {};
    const re = /([A-Za-z])\s*(-?\d+(?:\.\d+)?)/g;
    let m;
    while ((m = re.exec(line)) !== null) words[m[1].toUpperCase()] = Number(m[2]);
    return words;
  }

  _simulate(line) {
    const trimmed = line.trim();
    if (trimmed === '?') {
      return { durationMs: 1, output: this._statusLine() + '\r\n' };
    }
    if (trimmed === '$$') {
      const lines = Object.keys(this.settings)
        .sort((a, b) => Number(a) - Number(b))
        .map((key) => `$${key}=${Number(this.settings[key]).toFixed(3)}\r\n`)
        .join('');
      return { durationMs: 12, output: lines + 'ok\r\n' };
    }
    if (trimmed.startsWith('$J=')) {
      const words = this._parseWords(trimmed.slice(3));
      const feed = this._number(words.F ?? 1000);
      const dx = this.absolute ? (words.X ?? this.x) - this.x : (words.X ?? 0);
      const dy = this.absolute ? (words.Y ?? this.y) - this.y : (words.Y ?? 0);
      const dz = this.absolute ? (words.Z ?? this.z) - this.z : (words.Z ?? 0);
      const distance = Math.hypot(dx, dy, dz);
      this.x += dx; this.y += dy; this.z += dz;
      return { durationMs: this._duration(distance, feed), output: 'ok\r\n' };
    }
    if (trimmed === '$X' || trimmed === '$H' || trimmed === '$SLP' || trimmed.startsWith('$')) {
      if (trimmed === '$H') {
        this.x = 0; this.y = 0; this.z = 0;
      }
      return { durationMs: trimmed === '$H' ? 600 : 20, output: 'ok\r\n' };
    }
    if (/^G4\b/i.test(trimmed)) {
      const words = this._parseWords(trimmed);
      const seconds = Math.max(0, this._number(words.P));
      return { durationMs: Math.min(10000, seconds * 1000), output: 'ok\r\n' };
    }
    // M-codes / unknown non-motion commands: accept instantly.
    // Match G0/G1/G00/G01 anywhere in the line, but not the G10 setting
    // command or G21/G90/G91.
    const motion = /G0?[01](?![0-9])/i.test(trimmed);
    if (motion) {
      const words = this._parseWords(trimmed);
      if (words.G !== undefined) {
        if (trimmed.includes('G90')) this.absolute = true;
        if (trimmed.includes('G91')) this.absolute = false;
      }
      const feed = this._number(words.F ?? this.feed);
      if (words.F !== undefined) this.feed = feed;
      const dx = words.X === undefined ? 0 : (this.absolute ? words.X - this.x : words.X);
      const dy = words.Y === undefined ? 0 : (this.absolute ? words.Y - this.y : words.Y);
      const dz = words.Z === undefined ? 0 : (this.absolute ? words.Z - this.z : words.Z);
      const distance = Math.hypot(dx, dy, dz);
      this.x += dx; this.y += dy; this.z += dz;
      return { durationMs: this._duration(distance, feed), output: 'ok\r\n' };
    }
    // Modal lines, G21/G90, M3/M5, G10 and comments.
    const words = this._parseWords(trimmed);
    if (words.G !== undefined) {
      if (trimmed.includes('G90')) this.absolute = true;
      if (trimmed.includes('G91')) this.absolute = false;
    }
    return { durationMs: 10, output: 'ok\r\n' };
  }

  _duration(distance, feed) {
    if (!distance || !feed) return this.minDelay;
    return Math.max(this.minDelay, (distance / feed) * 60000);
  }
}

module.exports = { MockGrblTransport, DEFAULT_SETTINGS };

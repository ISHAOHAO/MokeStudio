'use strict';

const { EventEmitter } = require('events');

/**
 * GRBL 1.1 controller with the same 100-byte character-counting window used
 * by the original 奎享雕刻 sender.
 *
 * Events emitted:
 *   state        { connected, connecting, port, baud, firmware, job }
 *   log          { dir: 'tx' | 'rx' | 'sys', text, ts }
 *   status       { raw, state, line }
 *   firmware     { line, version }
 *   jobState     { jobId, state, total, sent, acked, elapsedMs, ... }
 *   jobProgress  { jobId, total, sent, acked, percent, elapsedMs }
 *   jobComplete  { jobId, total, elapsedMs }
 *   jobError     { jobId, message }
 *   machineError { message, fatal? }
 *   alarm        { line }
 */

class GrblController extends EventEmitter {
  constructor(options = {}) {
    super();
    this.transportFactory = options.transportFactory;
    this.windowBytes = options.windowBytes ?? 100;
    if (typeof this.transportFactory !== 'function') {
      throw new Error('GrblController requires a transportFactory');
    }
    this.transport = null;
    this.connected = false;
    this.connecting = false;
    this.port = null;
    this.baud = null;
    this.firmware = null;
    this.firmwareVersion = null;
    this.settings = {};
    this.lineBuffer = '';
    this.inflight = [];
    this.job = null;
    this._jobSeq = 0;
    this._bannerWaiters = [];
    this._intentionalClose = false;
    this._lastActivityAt = 0;
    this._watchdog = null;
    this._lastPumpAt = 0;
  }

  snapshot() {
    return {
      connected: this.connected,
      connecting: this.connecting,
      port: this.port,
      baud: this.baud,
      firmware: this.firmware,
      firmwareVersion: this.firmwareVersion,
      job: this.job ? {
        jobId: this.job.id,
        state: this.job.paused ? (this.job.pausePending ? 'pausing' : 'paused') : (this.job.resumePending ? 'resuming' : 'running'),
        total: this.job.total,
        sent: this.job.sent,
        acked: this.job.acked,
        percent: this.job.total ? this.job.acked / this.job.total : 0
      } : null
    };
  }

  _emitState() {
    this.emit('state', this.snapshot());
  }

  _log(dir, text) {
    this.emit('log', { dir, text: String(text), ts: Date.now() });
  }

  _writeRaw(data, logText) {
    if (!this.transport) throw new Error('串口未连接');
    if (logText) this._log('tx', logText);
    this.transport.write(data);
  }

  _waitForBanner(timeoutMs) {
    return new Promise((resolve) => {
      const waiter = { resolve, done: false, timer: null };
      waiter.timer = setTimeout(() => {
        if (waiter.done) return;
        waiter.done = true;
        this._bannerWaiters = this._bannerWaiters.filter((w) => w !== waiter);
        resolve(null);
      }, timeoutMs);
      this._bannerWaiters.push(waiter);
    });
  }

  _resolveBanners(line) {
    const waiters = this._bannerWaiters;
    this._bannerWaiters = [];
    for (const waiter of waiters) {
      if (waiter.done) continue;
      waiter.done = true;
      clearTimeout(waiter.timer);
      waiter.resolve(line);
    }
  }

  async connect({ port, baud, mock = false, mockOptions = {} } = {}) {
    if (this.connected || this.connecting) throw new Error('已经连接或正在连接');
    if (!port) throw new Error('请选择串口');
    this.connecting = true;
    this._intentionalClose = false;
    this.lineBuffer = '';
    this.settings = {};
    this.firmware = null;
    this.firmwareVersion = null;
    this.port = port;
    this.baud = Number(baud) || 115200;
    this._emitState();

    const bannerPromise = this._waitForBanner(4000);
    let transport;
    try {
      transport = this.transportFactory({ mock, port, baud: this.baud, mockOptions });
      this.transport = transport;
      await transport.open(port, this.baud, {
        onData: (data) => this._onData(data),
        onError: (err) => this._onTransportError(err),
        onClose: (err) => this._onTransportClose(err)
      });
      // Soft reset, exactly like the original driver on connection.
      this._writeRaw(Buffer.from([0x18]), '0x18 (soft reset)');
      await bannerPromise;
      // Read GRBL settings. Even if no banner arrived, a working GRBL board
      // will answer $$ with $-settings and ok.
      await this._sendGeneral('$$', 6000, { allowWhileConnecting: true, collectSettings: true });
      this.connecting = false;
      this.connected = true;
      this._lastActivityAt = Date.now();
      this._emitState();
      this.emit('settings', { ...this.settings });
      return this.snapshot();
    } catch (err) {
      this.connecting = false;
      this.connected = false;
      // Clean up any waiter that is still pending.
      for (const waiter of this._bannerWaiters) {
        if (!waiter.done) {
          waiter.done = true;
          clearTimeout(waiter.timer);
          waiter.resolve(null);
        }
      }
      this._bannerWaiters = [];
      const t = this.transport;
      this.transport = null;
      if (t) {
        try { await t.close(); } catch (_) { /* ignore */ }
      }
      this.port = null;
      this.baud = null;
      this._emitState();
      throw this._friendlyOpenError(err, port);
    }
  }

  _friendlyOpenError(err, port) {
    const message = err && err.message ? err.message : String(err);
    if (/access denied|busy|in use|resource busy/i.test(message)) {
      return new Error(`无法打开 ${port}：端口可能被其他程序占用（例如原版奎享雕刻）。请先断开原软件后再连接。原始信息：${message}`);
    }
    return new Error(`连接 ${port} 失败：${message}`);
  }

  async disconnect() {
    this._intentionalClose = true;
    this._cancelAllInflight('连接已断开');
    this._cancelJobInternal('disconnected');
    const transport = this.transport;
    this.transport = null;
    this.connected = false;
    this.connecting = false;
    this.lineBuffer = '';
    this.firmware = null;
    this.firmwareVersion = null;
    this.settings = {};
    if (transport) {
      try { await transport.close(); } catch (_) { /* ignore */ }
    }
    this.port = null;
    this.baud = null;
    this._emitState();
  }

  _onTransportClose(err) {
    if (this._intentionalClose) return;
    const wasConnected = this.connected;
    this.connected = false;
    this.connecting = false;
    this.transport = null;
    this._cancelAllInflight('串口连接已关闭');
    this._cancelJobInternal('disconnected');
    this._emitState();
    if (wasConnected) {
      this.emit('machineError', { message: `串口连接意外关闭：${err ? err.message : '设备已断开'}` });
    }
  }

  _onTransportError(err) {
    const message = err && err.message ? err.message : String(err);
    this.emit('machineError', { message: `串口错误：${message}` });
  }

  _onData(data) {
    this._lastActivityAt = Date.now();
    this.lineBuffer += String(data);
    if (this.lineBuffer.length > 131072) {
      // Protect against a device that never sends newlines.
      this.lineBuffer = this.lineBuffer.slice(-4096);
    }
    let index;
    while ((index = this.lineBuffer.indexOf('\n')) >= 0) {
      const raw = this.lineBuffer.slice(0, index);
      this.lineBuffer = this.lineBuffer.slice(index + 1);
      const line = raw.replace(/\r$/, '');
      this._handleLine(line);
    }
  }

  _handleLine(line) {
    if (!line) return;
    this._log('rx', line);
    if (line.startsWith('Grbl')) {
      this.firmware = line;
      const m = /Grbl\s+(\d+\.\d+)/i.exec(line);
      this.firmwareVersion = m ? m[1] : null;
      this.emit('firmware', { line, version: this.firmwareVersion });
      this._resolveBanners(line);
      this._emitState();
      return;
    }
    if (line.startsWith('<')) {
      const m = /^<([^|>]+)/.exec(line);
      const state = m ? m[1] : '';
      this.emit('status', { raw: line, state, line });
      return;
    }
    if (/^\$\d+=/.test(line)) {
      const m = /^\$(\d+)=([^\s]+)/.exec(line);
      if (m) {
        const value = Number(m[2]);
        if (Number.isFinite(value)) this.settings[m[1]] = value;
      }
      return;
    }
    if (line === 'ok' || line.startsWith('ok ')) {
      this._handleOk();
      return;
    }
    if (/^error/i.test(line)) {
      this._handleError(line);
      return;
    }
    if (line.startsWith('ALARM')) {
      this.emit('alarm', { line });
      return;
    }
  }

  _sendGeneral(text, timeoutMs = 8000, options = {}) {
    if (!this.transport) return Promise.reject(new Error('串口未连接'));
    if (this.job && !options.allowWhileJob) return Promise.reject(new Error('作业进行中，不能发送其他命令'));
    const command = String(text).trim();
    if (!command) return Promise.reject(new Error('命令为空'));
    return new Promise((resolve, reject) => {
      const entry = {
        kind: 'general',
        text: command,
        len: command.length + 1,
        resolve,
        reject,
        settled: false,
        timer: null,
        collectSettings: Boolean(options.collectSettings)
      };
      this.inflight.push(entry);
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        reject(new Error(`命令响应超时：${command}`));
        this.emit('machineError', { message: `命令响应超时：${command}` });
      }, timeoutMs);
      try {
        this._writeRaw(`${command}\n`, command);
      } catch (err) {
        entry.settled = true;
        clearTimeout(entry.timer);
        this.inflight = this.inflight.filter((e) => e !== entry);
        reject(err);
      }
    });
  }

  /** Public command API. Returns a Promise resolved on the next ok. */
  async sendCommand(text, timeoutMs = 8000) {
    if (!this.connected) throw new Error('机器未连接');
    if (this.job) throw new Error('作业进行中，请先暂停/终止');
    return this._sendGeneral(text, timeoutMs);
  }

  realtime(action) {
    if (!this.transport) throw new Error('机器未连接');
    if (action === 'status') {
      this._writeRaw('?', '?');
      return true;
    }
    if (action === 'feedHold') {
      this._writeRaw(Buffer.from([0x21]), '0x21 (feed hold)');
      return true;
    }
    if (action === 'cycleStart') {
      this._writeRaw(Buffer.from([0x7e]), '0x7e (cycle start)');
      return true;
    }
    if (action === 'reset') {
      if (this.job) return this.stopJob();
      this.lineBuffer = '';
      this._writeRaw(Buffer.from([0x18]), '0x18 (soft reset)');
      return true;
    }
    throw new Error(`未知的实时动作：${action}`);
  }

  _sendAux(text, kind, jobId, timeoutMs = 6000) {
    if (!this.transport) return;
    const command = String(text).trim();
    if (!command) return;
    const entry = { kind, text: command, len: command.length + 1, jobId, settled: false, timer: null };
    this.inflight.push(entry);
    entry.timer = setTimeout(() => {
      if (entry.settled) return;
      entry.settled = true;
      this.emit('machineError', { message: `${kind === 'pausePen' ? '暂停抬笔' : '继续落笔'}命令响应超时` });
      const job = this.job;
      if (!job || job.id !== jobId) return;
      if (kind === 'pausePen') {
        job.pausePending = false;
        job.penLifted = false;
        job.paused = true;
        this._emitJobState('paused');
      } else if (kind === 'resumePen') {
        job.resumePending = false;
        job.paused = true;
        this._emitJobState('paused');
        this.emit('jobError', { jobId: job.id, message: '恢复落笔命令超时' });
      }
    }, timeoutMs);
    try {
      this._writeRaw(`${command}\n`, command);
    } catch (err) {
      entry.settled = true;
      clearTimeout(entry.timer);
      this.inflight = this.inflight.filter((e) => e !== entry);
      this.emit('machineError', { message: `写入串口失败：${err.message}` });
    }
  }

  _handleOk() {
    const entry = this.inflight.shift();
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.settled) return;

    if (entry.kind === 'job') {
      entry.settled = true;
      const job = this.job;
      if (!job || job.id !== entry.jobId) return;
      job.bytesInFlight = Math.max(0, job.bytesInFlight - entry.len);
      job.acked++;
      if (entry.penDown) job.penDown = true;
      if (entry.penUp) job.penDown = false;
      this._emitJobProgress();
      this._maybeCompleteJob();
      this._maybeFinishPause();
      if (this.job && !this.job.paused && !this.job.pausePending && !this.job.resumePending) {
        this._pumpJob();
      }
      return;
    }

    entry.settled = true;
    if (entry.kind === 'general') {
      entry.resolve({ ok: true, text: entry.text });
      if (entry.collectSettings) this.emit('settings', { ...this.settings });
      return;
    }
    if (entry.kind === 'pausePen') {
      const job = this.job;
      if (job && job.id === entry.jobId) {
        job.penDown = false;
        job.penLifted = true;
        job.pausePending = false;
        job.pauseAuxSent = false;
        if (job.resumeRequested) {
          job.resumeRequested = false;
          job.paused = true;
          job.resumePending = true;
          this._emitJobState('resuming');
          if (job.meta && job.meta.penDownLine) {
            this._sendAux(job.meta.penDownLine, 'resumePen', job.id);
          } else {
            job.resumePending = false;
            job.paused = false;
            this._emitJobState('running');
            this._pumpJob();
          }
        } else {
          job.paused = true;
          this._emitJobState('paused');
        }
      }
      return;
    }
    if (entry.kind === 'resumePen') {
      const job = this.job;
      if (job && job.id === entry.jobId) {
        job.penDown = true;
        job.penLifted = false;
        job.resumePending = false;
        job.paused = false;
        this._emitJobState('running');
        this._pumpJob();
      }
    }
  }

  _handleError(line) {
    const entry = this.inflight.shift();
    if (entry && entry.timer) clearTimeout(entry.timer);
    const message = line.replace(/^error/i, 'error').trim();
    if (!entry) {
      this.emit('machineError', { message: `控制器报错：${message}` });
      return;
    }
    if (entry.kind === 'job') {
      if (entry.settled) return;
      entry.settled = true;
      const job = this.job;
    if (job && job.id === entry.jobId) {
        const id = job.id;
        this.emit('machineError', { message: `机器报错：${message}` });
        this._cancelJobInternal('error', message);
        this.emit('jobError', { jobId: id, message });
        this.lineBuffer = '';
        try { this._writeRaw(Buffer.from([0x18]), '0x18 (soft reset after error)'); } catch (_) { /* ignore */ }
      }
      return;
    }
    if (entry.kind === 'general') {
      entry.settled = true;
      entry.reject(new Error(message));
      return;
    }
    if (entry.kind === 'pausePen') {
      entry.settled = true;
      const job = this.job;
      if (job && job.id === entry.jobId) {
        job.pausePending = false;
        job.penLifted = false;
        job.paused = true;
        this._emitJobState('paused');
      }
      this.emit('machineError', { message: `暂停抬笔失败：${message}` });
      return;
    }
    if (entry.kind === 'resumePen') {
      entry.settled = true;
      const job = this.job;
      if (job && job.id === entry.jobId) {
        job.resumePending = false;
        job.paused = true;
        this._emitJobState('paused');
      }
      this.emit('machineError', { message: `恢复落笔失败：${message}` });
    }
  }

  _emitJobProgress() {
    const job = this.job;
    if (!job) return;
    this.emit('jobProgress', {
      jobId: job.id,
      total: job.total,
      sent: job.sent,
      acked: job.acked,
      percent: job.total ? job.acked / job.total : 0,
      elapsedMs: Date.now() - job.startedAt,
      state: job.paused ? (job.pausePending ? 'pausing' : 'paused') : (job.resumePending ? 'resuming' : 'running')
    });
  }

  _emitJobState(state) {
    const job = this.job;
    if (!job) {
      this.emit('jobState', { state });
      return;
    }
    this.emit('jobState', {
      jobId: job.id,
      state: state || (job.paused ? (job.pausePending ? 'pausing' : 'paused') : (job.resumePending ? 'resuming' : 'running')),
      total: job.total,
      sent: job.sent,
      acked: job.acked,
      percent: job.total ? job.acked / job.total : 0,
      elapsedMs: Date.now() - job.startedAt
    });
  }

  _maybeCompleteJob() {
    const job = this.job;
    if (!job) return;
    if (job.queue.length > 0 || job.acked < job.total) return;
    const jobInflight = this.inflight.some((e) => e.kind === 'job' && e.jobId === job.id);
    if (jobInflight) return;
    const summary = { jobId: job.id, total: job.total, elapsedMs: Date.now() - job.startedAt };
    this.job = null;
    this._stopWatchdog();
    this.emit('jobProgress', {
      jobId: summary.jobId, total: summary.total, sent: summary.total, acked: summary.total, percent: 1, elapsedMs: summary.elapsedMs, state: 'completed'
    });
    this.emit('jobState', { ...summary, state: 'completed', percent: 1, sent: summary.total, acked: summary.total });
    this.emit('jobComplete', summary);
    this._emitState();
  }

  _maybeFinishPause() {
    const job = this.job;
    if (!job || !job.pausePending) return;
    if (job.pauseAuxSent) return;
    if (this.inflight.some((e) => e.kind === 'job' && e.jobId === job.id)) return;
    if (job.penDown && job.meta && job.meta.penUpLine) {
      job.pauseAuxSent = true;
      this._sendAux(job.meta.penUpLine, 'pausePen', job.id);
      return;
    }
    job.pausePending = false;
    job.paused = true;
    this._emitJobState('paused');
  }

  _pumpJob() {
    const job = this.job;
    if (!job || !this.transport || !this.connected) return;
    if (job.paused || job.pausePending || job.resumePending) return;
    const windowBytes = this.windowBytes;
    let wrote = false;
    while (job.queue.length > 0) {
      const command = job.queue[0];
      const len = command.length + 1;
      if (job.bytesInFlight > 0 && job.bytesInFlight + len > windowBytes) break;
      job.queue.shift();
      const entry = {
        kind: 'job',
        jobId: job.id,
        text: command,
        len,
        settled: false,
        timer: null,
        penDown: job.meta && job.meta.penDownLine === command,
        penUp: job.meta && job.meta.penUpLine === command
      };
      this.inflight.push(entry);
      job.bytesInFlight += len;
      job.sent++;
      try {
        this._writeRaw(`${command}\n`, command);
      } catch (err) {
        entry.settled = true;
        this.inflight = this.inflight.filter((e) => e !== entry);
        job.bytesInFlight = Math.max(0, job.bytesInFlight - len);
        this.emit('machineError', { message: `写入串口失败：${err.message}` });
        break;
      }
      wrote = true;
    }
    if (wrote) {
      this._lastPumpAt = Date.now();
      this._ensureWatchdog();
    }
  }

  _ensureWatchdog() {
    if (this._watchdog) return;
    this._watchdog = setInterval(() => {
      const job = this.job;
      if (!job || !this.connected) {
        this._stopWatchdog();
        return;
      }
      if (job.paused || job.pausePending || job.resumePending) return;
      if (Date.now() - (this._lastActivityAt || job.startedAt) > 30000) {
        this.emit('machineError', { message: '机器超过 30 秒没有响应，作业已停止' });
        const id = job.id;
        this._cancelJobInternal('error', 'timeout');
        this.emit('jobError', { jobId: id, message: '机器响应超时' });
        this.lineBuffer = '';
        try { this._writeRaw(Buffer.from([0x18]), '0x18 (soft reset after timeout)'); } catch (_) { /* ignore */ }
      }
    }, 1000);
    if (this._watchdog.unref) this._watchdog.unref();
  }

  _stopWatchdog() {
    if (this._watchdog) clearInterval(this._watchdog);
    this._watchdog = null;
  }

  _cancelAllInflight(reason) {
    const entries = this.inflight;
    this.inflight = [];
    for (const entry of entries) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.settled) continue;
      entry.settled = true;
      if (entry.kind === 'general') {
        try { entry.reject(new Error(reason)); } catch (_) { /* ignore */ }
      }
    }
    this._stopWatchdog();
  }

  _cancelJobInternal(state, message) {
    if (!this.job) return;
    const id = this.job.id;
    this.job = null;
    this._stopWatchdog();
    // Remove any queued auxiliary/job entries belonging to the cancelled job.
    for (const entry of this.inflight) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.settled = true;
    }
    this.inflight = [];
    this.emit('jobState', { jobId: id, state: state || 'stopped', total: 0, sent: 0, acked: 0, percent: 0, elapsedMs: 0 });
    this._emitState();
  }

  /** Start a job. lines is an array of G-code without line terminators. */
  async runJob({ lines, meta = {} } = {}) {
    if (!this.connected) throw new Error('机器未连接');
    if (this.job) throw new Error('已有作业正在运行');
    if (this.inflight.length > 0) throw new Error('机器正在执行其他命令，请稍候再开始');
    const commands = (lines || []).map((s) => String(s).trim()).filter(Boolean);
    if (commands.length === 0) throw new Error('没有可发送的指令');
    const job = {
      id: ++this._jobSeq,
      total: commands.length,
      queue: commands.slice(),
      commands,
      sent: 0,
      acked: 0,
      bytesInFlight: 0,
      paused: false,
      pausePending: false,
      penLifted: false,
      resumePending: false,
      pauseAuxSent: false,
      resumeRequested: false,
      penDown: false,
      meta: {
        penUpLine: meta.penUpLine ? String(meta.penUpLine).trim() : null,
        penDownLine: meta.penDownLine ? String(meta.penDownLine).trim() : null,
        title: meta.title || ''
      },
      startedAt: Date.now()
    };
    this.job = job;
    this._emitJobState('running');
    this._pumpJob();
    return { jobId: job.id, total: job.total };
  }

  pauseJob() {
    const job = this.job;
    if (!job || job.paused || job.resumePending) return false;
    job.paused = true;
    job.pausePending = true;
    this._emitJobState('pausing');
    this._maybeFinishPause();
    return true;
  }

  resumeJob() {
    const job = this.job;
    if (!job) return false;
    if (job.pausePending || job.pauseAuxSent) {
      // Pause is still draining the already-sent window or waiting for the
      // pen-up ack. Remember the request and finish the handshake cleanly.
      const wasAuxSent = job.pauseAuxSent;
      job.pausePending = false;
      job.paused = false;
      job.resumeRequested = wasAuxSent;
      if (!wasAuxSent) {
        this._emitJobState('running');
        this._pumpJob();
      }
      return true;
    }
    if (!job.paused) return false;
    if (job.penLifted && job.meta.penDownLine) {
      job.resumePending = true;
      this._emitJobState('resuming');
      this._sendAux(job.meta.penDownLine, 'resumePen', job.id);
      return true;
    }
    job.paused = false;
    this._emitJobState('running');
    this._pumpJob();
    return true;
  }

  stopJob() {
    const job = this.job;
    if (!job) return false;
    const id = job.id;
    this.job = null;
    this._cancelAllInflight('作业已终止');
    try {
      if (this.transport) this._writeRaw(Buffer.from([0x18]), '0x18 (soft reset after stop)');
    } catch (_) { /* ignore */ }
    this.lineBuffer = '';
    this.emit('jobState', { jobId: id, state: 'stopped', total: job.total, sent: job.sent, acked: job.acked, percent: job.total ? job.acked / job.total : 0, elapsedMs: Date.now() - job.startedAt });
    this._emitState();
    return true;
  }

  /** Fetch current firmware settings after a previous connect/$$ read. */
  getSettings() {
    return { ...this.settings };
  }
}

module.exports = { GrblController };

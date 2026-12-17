'use strict';

const { execFileSync } = require('child_process');

/**
 * Minimal transport wrapper around the native serialport package.
 * The module is loaded lazily so the app still runs (in demo mode) on a
 * machine where the native binding cannot be loaded.
 */

let cachedModule;
let cachedError;

function loadSerialPort() {
  if (cachedModule || cachedError) {
    if (cachedError) throw cachedError;
    return cachedModule;
  }
  try {
    // eslint-disable-next-line global-require
    cachedModule = require('serialport');
    return cachedModule;
  } catch (err) {
    cachedError = new Error(
      '串口模块不可用（serialport 未正确载入）。仍可使用“演示设备”体验软件；' +
      '真实串口控制需要先安装/重建 Electron 对应的原生绑定。原始错误：' + err.message
    );
    cachedError.cause = err;
    throw cachedError;
  }
}

async function listSerialPorts() {
  const sp = loadSerialPort();
  let ports = [];
  try {
    ports = await sp.SerialPort.list();
  } catch (_) {
    ports = [];
  }
  // SerialPort.list() uses SetupAPI in its native addon. Under some Electron
  // builds it returns an empty list even though the binding itself can open
  // ports. Fall back to the canonical Windows SERIALCOMM registry key.
  if (!ports.length && process.platform === 'win32') {
    try {
      const output = execFileSync('reg', ['query', 'HKLM\\HARDWARE\\DEVICEMAP\\SERIALCOMM'], {
        encoding: 'latin1', windowsHide: true, timeout: 5000
      });
      const seen = new Set();
      for (const line of String(output).split(/\r?\n/)) {
        const match = /\s(COM\d+)\s*$/i.exec(line);
        if (!match) continue;
        const path = match[1].toUpperCase();
        if (seen.has(path)) continue;
        seen.add(path);
        ports.push({
          path, manufacturer: '', serialNumber: '', vendorId: '', productId: '',
          friendlyName: path
        });
      }
    } catch (_) {
      // Keep the empty list; the renderer still offers the demo device.
    }
  }
  return ports
    .map((p) => ({
      path: p.path,
      manufacturer: p.manufacturer || '',
      serialNumber: p.serialNumber || '',
      vendorId: p.vendorId || '',
      productId: p.productId || '',
      friendlyName: p.friendlyName || p.manufacturer || p.path
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

class SerialTransport {
  constructor() {
    this.port = null;
    this.handlers = null;
  }

  async open(path, baud, handlers) {
    const sp = loadSerialPort();
    this.handlers = handlers;
    this.port = new sp.SerialPort({ path, baudRate: baud, autoOpen: false });
    this.port.on('data', (buf) => {
      if (this.handlers && this.handlers.onData) this.handlers.onData(buf.toString('latin1'));
    });
    this.port.on('error', (err) => {
      if (this.handlers && this.handlers.onError) this.handlers.onError(err);
    });
    this.port.on('close', (err) => {
      if (this.handlers && this.handlers.onClose) this.handlers.onClose(err);
    });
    await new Promise((resolve, reject) => {
      this.port.open((err) => (err ? reject(err) : resolve()));
    });
    // The original app opens the port with RTS and DTR asserted. GRBL
    // controllers built on Arduino boards may reset when DTR is toggled; the
    // controller then explicitly sends 0x18 anyway.
    try {
      await new Promise((resolve) => this.port.set({ dtr: true, rts: true }, () => resolve()));
    } catch (_) {
      // Some USB chips do not support modem control lines.
    }
  }

  write(data) {
    if (!this.port || !this.port.isOpen) throw new Error('串口未打开');
    this.port.write(data, (err) => {
      if (err && this.handlers && this.handlers.onError) this.handlers.onError(err);
    });
  }

  async close() {
    if (!this.port) return;
    const port = this.port;
    this.port = null;
    if (!port.isOpen) return;
    await new Promise((resolve) => port.close(() => resolve()));
  }
}

module.exports = { SerialTransport, listSerialPorts, loadSerialPort };

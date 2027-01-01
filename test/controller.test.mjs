import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildJobPacket } from '../src/core/gcode.mjs';

const require = createRequire(import.meta.url);
const { GrblController } = require('../src/main/grbl-controller.cjs');
const { MockGrblTransport } = require('../src/main/mock-transport.cjs');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeTransport {
  constructor() {
    this.writes = [];
    this.handlers = null;
    this.autoAck = true;
    this.bannerSent = false;
    this.closed = false;
  }
  async open(port, baud, handlers) {
    this.handlers = handlers;
  }
  async close() {
    this.closed = true;
  }
  emit(text) {
    this.handlers.onData(text);
  }
  write(data) {
    const buf = Buffer.from(data);
    this.writes.push(buf);
    if (buf.length === 1 && buf[0] === 0x18) {
      if (!this.bannerSent) {
        this.bannerSent = true;
        queueMicrotask(() => this.emit("Grbl 1.1f ['$' for help]\r\n"));
      }
      return;
    }
    if (!this.autoAck) return;
    const text = buf.toString('utf8');
    for (const line of text.split('\n').filter(Boolean)) {
      queueMicrotask(() => {
        if (line.trim() === '$$') this.emit('$100=160.000\r\n$110=8000.000\r\nok\r\n');
        else this.emit('ok\r\n');
      });
    }
  }
  texts(start = 0) {
    return this.writes.slice(start).map((buf) => {
      if (buf.length === 1 && buf[0] === 0x18) return '<0x18>';
      return buf.toString('utf8').replace(/\n$/, '');
    });
  }
}

function setup(windowBytes = 100) {
  const fake = new FakeTransport();
  const controller = new GrblController({ windowBytes, transportFactory: () => fake });
  const events = {
    jobState: [], jobProgress: [], jobComplete: [], jobError: [], machineError: [], state: [], log: []
  };
  for (const name of Object.keys(events)) {
    controller.on(name, (payload) => events[name].push(payload));
  }
  return { fake, controller, events };
}

async function connectFake(ctx) {
  const snapshot = await ctx.controller.connect({ port: 'FAKE', baud: 115200 });
  await tick();
  ctx.fake.autoAck = false;
  return snapshot;
}

test('connect performs a soft reset, reads $$ and records the GRBL banner', async () => {
  const ctx = setup();
  try {
    const snapshot = await connectFake(ctx);
    assert.equal(snapshot.connected, true);
    assert.equal(snapshot.port, 'FAKE');
    assert.equal(snapshot.baud, 115200);
    assert.equal(ctx.controller.connected, true);
    assert.equal(ctx.controller.firmwareVersion, '1.1');
    assert.equal(ctx.controller.settings['100'], 160);
    assert.equal(ctx.controller.settings['110'], 8000);
    assert.ok(ctx.fake.writes.some((b) => b.length === 1 && b[0] === 0x18), 'soft reset was written');
    assert.ok(ctx.fake.writes.some((b) => b.toString() === '$$\n'), '$$ was written');
    assert.ok(ctx.events.state.some((s) => s.connected && s.connecting === false));
    assert.ok(ctx.events.log.some((l) => l.dir === 'rx' && l.text.startsWith('Grbl 1.1')));
    assert.ok(ctx.events.log.some((l) => l.dir === 'tx' && l.text === '$$'));
  } finally {
    await ctx.controller.disconnect();
    assert.equal(ctx.controller.connected, false);
    assert.equal(ctx.fake.closed, true);
  }
});

test('a job keeps the 100-byte character window and completes after every ok', async () => {
  const ctx = setup(100);
  try {
    await connectFake(ctx);
    const commands = Array.from({ length: 20 }, () => 'G1 X1.000Y1.000F4000.0');
    const startIndex = ctx.fake.writes.length;
    await ctx.controller.runJob({ lines: commands });
    await tick();
    assert.equal(ctx.fake.writes.length - startIndex, 4, 'four 23-byte commands fit in 100 bytes');
    assert.equal(ctx.controller.job.sent, 4);
    assert.equal(ctx.controller.job.acked, 0);

    ctx.fake.emit('ok\r\n');
    await tick();
    assert.equal(ctx.controller.job.acked, 1);
    assert.equal(ctx.controller.job.sent, 5, 'one more command is pumped after the ok');
    assert.equal(ctx.fake.writes.length - startIndex, 5);

    let guard = 0;
    while (ctx.controller.job && guard++ < 100) {
      ctx.fake.emit('ok\r\n');
      await tick();
    }
    assert.equal(ctx.controller.job, null);
    assert.equal(ctx.events.jobComplete.length, 1);
    assert.equal(ctx.events.jobComplete[0].total, 20);
    assert.equal(ctx.events.jobComplete[0].total, ctx.events.jobProgress.at(-1).acked);
    assert.equal(ctx.fake.writes.length - startIndex, 20);
    assert.equal(ctx.events.jobState.at(-1).state, 'completed');
    assert.equal(ctx.events.jobState.at(-1).percent, 1);
  } finally {
    await ctx.controller.disconnect();
  }
});

test('pause drains the window, lifts the pen, and resume puts it back down', async () => {
  const ctx = setup(20);
  try {
    await connectFake(ctx);
    const lines = [
      'PEN_UP', 'G0 X1.0Y1.0F4000.0', 'PEN_DOWN', 'G1 X2.0Y2.0F4000.0',
      'G0 X3.0Y3.0F4000.0', 'PEN_UP', 'G90G0 X0Y0'
    ];
    const startIndex = ctx.fake.writes.length;
    await ctx.controller.runJob({ lines, meta: { penUpLine: 'PEN_UP', penDownLine: 'PEN_DOWN' } });
    await tick();

    let guard = 0;
    while (ctx.controller.job && !ctx.controller.job.penDown && guard++ < 20) {
      ctx.fake.emit('ok\r\n');
      await tick();
    }
    assert.ok(ctx.controller.job);
    assert.equal(ctx.controller.job.penDown, true);
    assert.deepEqual(ctx.fake.texts(startIndex), [
      'PEN_UP', 'G0 X1.0Y1.0F4000.0', 'PEN_DOWN', 'G1 X2.0Y2.0F4000.0'
    ]);

    assert.equal(ctx.controller.pauseJob(), true);
    assert.equal(ctx.events.jobState.at(-1).state, 'pausing');
    guard = 0;
    while (ctx.controller.job && ctx.controller.job.pausePending && guard++ < 20) {
      ctx.fake.emit('ok\r\n');
      await tick();
    }
    assert.equal(ctx.controller.job.paused, true);
    assert.equal(ctx.controller.job.pausePending, false);
    assert.equal(ctx.events.jobState.at(-1).state, 'paused');
    assert.deepEqual(ctx.fake.texts(startIndex).slice(-1), ['PEN_UP']);
    const pausedWrites = ctx.fake.writes.length;
    await tick();
    assert.equal(ctx.fake.writes.length, pausedWrites, 'no commands are written while paused');

    assert.equal(ctx.controller.resumeJob(), true);
    await tick();
    assert.equal(ctx.events.jobState.at(-1).state, 'resuming');
    assert.deepEqual(ctx.fake.texts(startIndex).slice(-1), ['PEN_DOWN']);
    ctx.fake.emit('ok\r\n');
    await tick();
    assert.equal(ctx.events.jobState.at(-1).state, 'running');
    assert.deepEqual(ctx.fake.texts(startIndex).slice(-1), ['G0 X3.0Y3.0F4000.0']);

    guard = 0;
    while (ctx.controller.job && guard++ < 50) {
      ctx.fake.emit('ok\r\n');
      await tick();
    }
    assert.equal(ctx.controller.job, null);
    assert.equal(ctx.events.jobComplete.length, 1);
    assert.deepEqual(ctx.fake.texts(startIndex), [
      'PEN_UP', 'G0 X1.0Y1.0F4000.0', 'PEN_DOWN', 'G1 X2.0Y2.0F4000.0',
      'PEN_UP', 'PEN_DOWN', 'G0 X3.0Y3.0F4000.0', 'PEN_UP', 'G90G0 X0Y0'
    ]);
  } finally {
    await ctx.controller.disconnect();
  }
});

test('stopJob resets immediately, reports stopped, and clears the queue', async () => {
  const ctx = setup();
  try {
    await connectFake(ctx);
    const commands = Array.from({ length: 10 }, () => 'G1 X1.000Y1.000F4000.0');
    const startIndex = ctx.fake.writes.length;
    await ctx.controller.runJob({ lines: commands });
    await tick();
    assert.ok(ctx.controller.job);
    assert.equal(ctx.controller.stopJob(), true);
    assert.equal(ctx.controller.job, null);
    assert.equal(ctx.events.jobState.at(-1).state, 'stopped');
    assert.equal(ctx.events.jobState.at(-1).total, 10);
    assert.equal(ctx.events.jobComplete.length, 0);
    assert.ok(ctx.fake.texts(startIndex).includes('<0x18>'));
    const writesAfterStop = ctx.fake.writes.length;
    ctx.fake.emit('ok\r\n');
    await tick();
    assert.equal(ctx.fake.writes.length, writesAfterStop, 'late ok lines do not pump a stopped job');
    assert.equal(ctx.controller.stopJob(), false);
  } finally {
    await ctx.controller.disconnect();
  }
});

test('a controller error terminates the job and writes a soft reset', async () => {
  const ctx = setup();
  try {
    await connectFake(ctx);
    const startIndex = ctx.fake.writes.length;
    await ctx.controller.runJob({
      lines: Array.from({ length: 10 }, () => 'G1 X1.000Y1.000F4000.0')
    });
    await tick();
    ctx.fake.emit('error:9\r\n');
    await tick();
    assert.equal(ctx.controller.job, null);
    assert.equal(ctx.events.jobError.length, 1);
    assert.equal(ctx.events.jobError[0].message, 'error:9');
    assert.equal(ctx.events.jobState.at(-1).state, 'error');
    assert.ok(ctx.events.machineError.some((e) => e.message.includes('error:9')));
    assert.ok(ctx.fake.texts(startIndex).includes('<0x18>'));
  } finally {
    await ctx.controller.disconnect();
  }
});

test('sendCommand is rejected while a job is active', async () => {
  const ctx = setup();
  try {
    await connectFake(ctx);
    await ctx.controller.runJob({ lines: ['G1 X1.000Y1.000F4000.0', 'G1 X2.000Y2.000F4000.0'] });
    await assert.rejects(() => ctx.controller.sendCommand('$$'), /作业进行中/);
    ctx.fake.emit('ok\r\n');
    await tick();
    ctx.fake.emit('ok\r\n');
    await tick();
    assert.equal(ctx.controller.job, null);
    ctx.fake.autoAck = true;
    const result = await ctx.controller.sendCommand('$$');
    assert.equal(result.ok, true);
    assert.equal(ctx.controller.job, null);
  } finally {
    await ctx.controller.disconnect();
  }
});

test('MockGrblTransport completes a short job end to end', async () => {
  const controller = new GrblController({
    windowBytes: 100,
    transportFactory: () => new MockGrblTransport({ timeScale: 0.002, minDelay: 1 })
  });
  const errors = [];
  controller.on('jobError', (e) => errors.push(e));
  try {
    await controller.connect({ port: 'DEMO', baud: 115200, mock: true });
    const lines = [
      'G21', 'G90', 'F4000.0', 'G1G90 Z0.0F10000', 'G0 X1.000Y1.000F4000.0',
      'G1G90 Z4.0F10000', 'G1 X2.000Y2.000F4000.0', 'G1G90 Z0.0F10000', 'G90G0 X0Y0'
    ];
    const completed = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('mock job timed out')), 6000);
      timer.unref?.();
      controller.once('jobComplete', (summary) => {
        clearTimeout(timer);
        resolve(summary);
      });
      controller.runJob({
        lines,
        meta: { penUpLine: 'G1G90 Z0.0F10000', penDownLine: 'G1G90 Z4.0F10000' }
      }).catch(reject);
    });
    assert.equal(completed.total, lines.length);
    assert.deepEqual(errors, []);
    await sleep(5);
    assert.equal(controller.job, null);
  } finally {
    await controller.disconnect();
  }
});

test('demo transport completes an opt-in rotated writing packet', async () => {
  const controller = new GrblController({
    windowBytes:100, transportFactory:() => new MockGrblTransport({timeScale:0.002,minDelay:1})
  });
  try {
    await controller.connect({port:'DEMO', baud:115200,mock:true});
    const packet = buildJobPacket({strokes:[[10,15,25,15,25,30]]},{writingRotation:180},{pageSize:{width:100,height:70},forceZero:true,splitAutoZero:true});
    assert.ok(packet.lines.includes('G0 X90.000Y-55.000F4000.0'));
    for (const command of packet.preCommands) await controller.sendCommand(command);
    const completed = await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('rotated mock job timed out')),6000);
      controller.once('jobComplete',summary=>{clearTimeout(timer);resolve(summary);});
      controller.once('jobError',error=>{clearTimeout(timer);reject(error);});
      controller.runJob({lines:packet.lines,meta:{penUpLine:packet.penUpLine,penDownLine:packet.penDownLine}}).catch(error=>{clearTimeout(timer);reject(error);});
    });
    assert.equal(completed.total,packet.lines.length);
  } finally { await controller.disconnect(); }
});

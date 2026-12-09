// XBloomClient against a fake machine. Mirrors the safety guarantees of the Python
// client: loading never sends a brew opcode; start() only sends 0x46 to a machine
// stalled in awaiting-confirm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc16Kermit } from '../src/protocol.js';
import { XBloomClient } from '../src/client.js';

const RECIPE = {
  name: 't',
  dose_g: 15,
  grind: 50,
  pours: [
    { ml: 45, temp_c: 92, pattern: 'spiral', pause_s: 30, rpm: 100 },
    { ml: 180, temp_c: 92, pattern: 'spiral', pause_s: 0, rpm: 100 },
  ],
};

/** A `58 02 07` notification. */
function notif(type, payload) {
  const body = [0x58, 0x02, 0x07, type, 0x1f, 0, 0, 0, 0, 0xc1, ...payload];
  const total = body.length + 2;
  body[5] = total & 0xff;
  const crc = crc16Kermit(Uint8Array.from(body));
  return Uint8Array.from([...body, crc & 0xff, crc >> 8]);
}
const status = (s) => notif(0x57, [s, 0, 0, 0]);
const water = (g) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, g * 1000, true);
  return notif(0x4b, [...b]);
};

/** Fake machine: records written opcodes; `react(op)` returns notifications to emit. */
function fakeMachine(react = () => []) {
  const t = {
    connected: true,
    ops: [],
    cb: null,
    async subscribe(cb) {
      t.cb = cb;
    },
    async write(frame) {
      const op = frame[3];
      t.ops.push(op);
      for (const n of react(op)) queueMicrotask(() => t.cb(n));
    },
    emit(n) {
      t.cb(n);
    },
  };
  return t;
}

const noSleep = async () => {};

test('loadRecipe sends a4, 56, a6, a8, 41 and resolves on armed; no brew opcodes', async () => {
  const m = fakeMachine((op) => (op === 0x41 ? [status(0x1d), status(0x1f)] : []));
  const c = new XBloomClient(m, { sleep: noSleep });
  const ev = await c.loadRecipe(RECIPE);
  assert.equal(ev.stateName, 'armed');
  assert.deepEqual(m.ops, [0xa4, 0x56, 0xa6, 0xa8, 0x41]);
});

test('loadRecipe with grinder off uses 0x44', async () => {
  const m = fakeMachine((op) => (op === 0x44 ? [status(0x1f)] : []));
  const c = new XBloomClient(m, { sleep: noSleep });
  await c.loadRecipe({ ...RECIPE, grind: 0 });
  assert.deepEqual(m.ops, [0xa4, 0x56, 0xa6, 0xa8, 0x44]);
});

test('loadRecipe rejects an invalid recipe before writing anything', async () => {
  const m = fakeMachine();
  const c = new XBloomClient(m, { sleep: noSleep });
  await assert.rejects(c.loadRecipe({ ...RECIPE, dose_g: 30 }), /dose_g 30/);
  assert.deepEqual(m.ops, []);
});

test('loadRecipe times out when the machine never arms', async () => {
  const m = fakeMachine();
  const c = new XBloomClient(m, { sleep: noSleep, ackTimeout: 50 });
  await assert.rejects(c.loadRecipe(RECIPE), /timed out waiting for state 0x1f/);
  assert.ok(!m.ops.some((op) => [0x42, 0x46, 0x47].includes(op)));
});

test('start: machine proceeds on its own → commit only, no 0x46', async () => {
  const m = fakeMachine((op) => (op === 0x42 ? [status(0x1e), status(0x22)] : []));
  const c = new XBloomClient(m, { sleep: noSleep });
  const ev = await c.start({ settle: 200 });
  assert.equal(ev.stateName, 'starting');
  assert.deepEqual(m.ops, [0x42]);
});

test('start: stalled in awaiting-confirm → nudges with 0x46', async () => {
  const m = fakeMachine((op) => (op === 0x42 ? [status(0x1e)] : op === 0x46 ? [status(0x3b)] : []));
  const c = new XBloomClient(m, { sleep: noSleep });
  const ev = await c.start({ settle: 50 });
  assert.equal(ev.stateName, 'brewing');
  assert.deepEqual(m.ops, [0x42, 0x46]);
});

test('start: water already flowing → no 0x46 even if the state byte says pre-brew', async () => {
  const m = fakeMachine((op) => (op === 0x42 ? [status(0x1e), water(0.2), water(5.0)] : []));
  const c = new XBloomClient(m, { sleep: noSleep });
  await c.start({ settle: 50 });
  assert.deepEqual(m.ops, [0x42]);
});

test('start: grinder moved → no 0x46, asks for a press on the machine', async () => {
  const m = fakeMachine((op) => (op === 0x42 ? [status(0x1e), notif(0x39, [1]), notif(0x4e, [1])] : []));
  const c = new XBloomClient(m, { sleep: noSleep });
  const ev = await c.start({ settle: 50 });
  assert.equal(ev.stateName, 'awaiting_confirm');
  assert.deepEqual(m.ops, [0x42]);
});

test('start: refused for no water → no 0x46', async () => {
  const m = fakeMachine((op) => (op === 0x42 ? [status(0x0c)] : []));
  const c = new XBloomClient(m, { sleep: noSleep });
  const ev = await c.start({ settle: 200 });
  assert.equal(ev.stateName, 'no_water');
  assert.deepEqual(m.ops, [0x42]);
});

test('saveSlots writes a4, PRO, three slots, AUTO; never a brew opcode', async () => {
  let slots = 0;
  const m = fakeMachine((op) => {
    if (op === 0xf7 && slots === 0) return [status(0x01)];
    if (op === 0xf6 && ++slots === 3) return [status(0x43), status(0x25)];
    return [];
  });
  const c = new XBloomClient(m, { sleep: noSleep });
  await c.saveSlots([RECIPE, RECIPE, RECIPE]);
  // byte 3 of the long-header frames is the low byte of 0x2cf7 / 0x2cf6
  assert.deepEqual(m.ops, [0xa4, 0xf7, 0xf6, 0xf6, 0xf6, 0xf7]);
});

test('streamTelemetry stops at the ready beep and skips nothing it should report', async () => {
  const m = fakeMachine();
  const c = new XBloomClient(m, { sleep: noSleep });
  const seen = [];
  const done = c.streamTelemetry((ev) => seen.push(ev.stateName), { duration: 2000 });
  await new Promise((r) => setTimeout(r, 10));
  for (const n of [status(0x10), water(12), status(0x24), status(0x01)]) m.emit(n);
  await done;
  assert.deepEqual(seen, ['brewing', 'scale', 'ready']);
});

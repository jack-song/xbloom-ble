// Machine (src/machine.js): the BLE link across runs. A remembered machine is reused
// without the picker; one that no longer answers is forgotten and the picker scans again.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Machine } from '../src/machine.js';

/** A transport whose connect() succeeds, fails, or never settles (out of range). */
function fakeTransport(name, connectMode = 'ok') {
  return {
    name,
    connected: true,
    disconnects: 0,
    connect() {
      if (connectMode === 'ok') { this.connected = true; return Promise.resolve(); }
      if (connectMode === 'fail') return Promise.reject(new Error('out of range'));
      return new Promise(() => {});                              // 'hang'
    },
    async disconnect() { this.disconnects += 1; },
  };
}

function machineWith(transports) {
  const picked = [];
  const machine = new Machine({
    reconnectMs: 20,
    request: async () => { const t = transports.shift(); picked.push(t.name); return t; },
  });
  return { machine, picked };
}

test('a connected machine is reused without the picker', async () => {
  const { machine, picked } = machineWith([fakeTransport('A')]);
  const c1 = await machine.connect();
  assert.equal(await machine.connect(), c1);
  assert.deepEqual(picked, ['A']);
});

test('a dropped machine still in range reconnects without the picker', async () => {
  const { machine, picked } = machineWith([fakeTransport('A')]);
  await machine.connect();
  machine.transport.connected = false;
  await machine.connect();
  assert.deepEqual(picked, ['A']);
  assert.equal(machine.name, 'A');
});

for (const mode of ['fail', 'hang']) {
  test(`a machine out of range (${mode}) is forgotten and the picker scans again`, async () => {
    const gone = fakeTransport('A', mode);
    const { machine, picked } = machineWith([gone, fakeTransport('B')]);
    await machine.connect();
    gone.connected = false;
    await machine.connect();
    assert.deepEqual(picked, ['A', 'B']);
    assert.equal(machine.name, 'B');
    assert.equal(gone.disconnects, 1);
  });
}

test('a cancelled picker leaves nothing remembered, so the next press scans again', async () => {
  const gone = fakeTransport('A', 'fail');
  const transports = [gone];
  const machine = new Machine({
    reconnectMs: 20,
    request: async () => {
      const t = transports.shift();
      if (!t) throw new Error('User cancelled the requestDevice() chooser.');
      return t;
    },
  });
  await machine.connect();
  gone.connected = false;
  await assert.rejects(machine.connect(), /cancelled/);
  assert.equal(machine.transport, null);
});

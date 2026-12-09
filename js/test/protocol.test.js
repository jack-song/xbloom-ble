// The JS builders must reproduce the Python package byte for byte (test/vectors.json).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as P from '../src/protocol.js';
import { Recipe } from '../src/recipe.js';

const V = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url)));

test('crc16 kermit', () => {
  for (const { data, crc } of V.crc) assert.equal(P.crc16Kermit(P.fromHex(data)), crc, data);
});

test('constant frames', () => {
  const c = V.constants;
  assert.equal(P.toHex(P.buildSessionStart()), c.session_start);
  assert.equal(P.toHex(P.buildStatusQuery()), c.status_query);
  assert.equal(P.toHex(P.buildCommit()), c.commit);
  assert.equal(P.toHex(P.buildStart()), c.start);
  assert.equal(P.toHex(P.buildCancel()), c.cancel);
  assert.equal(P.toHex(P.buildSetMode(true)), c.set_mode_pro);
  assert.equal(P.toHex(P.buildSetMode(false)), c.set_mode_auto);
});

for (const v of V.loads) {
  test(`load + slot frames: ${v.name}`, () => {
    const pd = Recipe.fromObject(v.recipe).toProtocolDict();
    assert.deepEqual(P.buildLoadFrames(pd).map(P.toHex), v.load);
    const slots = [[0, true], [1, false], [2, true]].map(([s, sc]) => P.toHex(P.buildSaveSlot(pd, s, sc)));
    assert.deepEqual(slots, v.slots);
  });
}

// SAFETY: loading is load-only (mirrors tests/test_protocol.py).
test('load frames never carry commit/start/cancel', () => {
  for (const v of V.loads) {
    const frames = P.buildLoadFrames(Recipe.fromObject(v.recipe).toProtocolDict());
    for (const f of frames) assert.ok(![0x42, 0x46, 0x47].includes(f[3]), `${v.name}: ${P.toHex(f)}`);
  }
});

test('load frame opcode order is a4, a6, a8, pours', () => {
  for (const v of V.loads) {
    const r = Recipe.fromObject(v.recipe);
    const ops = P.buildLoadFrames(r.toProtocolDict()).map((f) => f[3]);
    assert.deepEqual(ops, [0xa4, 0xa6, 0xa8, r.noGrind ? 0x44 : 0x41], v.name);
  }
});

test('pyRound is half-to-even', () => {
  assert.deepEqual([0.5, 1.5, 2.5, 32.5, 157.5, 156.25, -0.5].map(P.pyRound), [0, 2, 2, 32, 158, 156, 0]);
});

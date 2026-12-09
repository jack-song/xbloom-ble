import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fromHex } from '../src/protocol.js';
import { parseNotification } from '../src/telemetry.js';

const V = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url)));

test('notifications decode like the Python package', () => {
  for (const { raw, event } of V.notifications) {
    const ev = parseNotification(fromHex(raw));
    if (event === null) {
      assert.equal(ev, null, raw);
      continue;
    }
    assert.deepEqual(
      { state: ev.state, state_name: ev.stateName, water_g: ev.waterG, coffee_g: ev.coffeeG, is_terminal: ev.isTerminal },
      event,
      raw,
    );
  }
});

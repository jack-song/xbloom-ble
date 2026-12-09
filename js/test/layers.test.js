// The three layers stay apart: protocol logic (protocol, telemetry, recipe, client)
// never touches a browser API, and the Web Bluetooth transport knows nothing of the
// client state machine. A UI sits on top and imports both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as P from '../src/protocol.js';

const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const BROWSER = /\b(navigator|window|document|localStorage|requestDevice)\b/;

for (const f of ['protocol.js', 'telemetry.js', 'recipe.js', 'client.js']) {
  test(`${f} uses no browser API`, () => {
    const code = src(f).replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(code, BROWSER);
  });
}

test('web-bluetooth.js imports only GATT ids from protocol.js', () => {
  const imports = [...src('web-bluetooth.js').matchAll(/from '(.+?)'/g)].map((m) => m[1]);
  assert.deepEqual(imports, ['./protocol.js']);
});

test('GATT identifiers match the Python client', () => {
  const V = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url)));
  assert.deepEqual(
    { service: P.SERVICE_UUID, command: P.CHAR_COMMAND, status: P.CHAR_STATUS, aux: P.CHAR_AUX, name_prefix: P.NAME_PREFIX },
    V.gatt,
  );
});

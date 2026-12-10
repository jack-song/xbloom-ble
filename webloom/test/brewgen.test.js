// src/brewgen.js against the Python generator's outputs (test/brewgen-vectors.json,
// written by scripts/gen-webloom-vectors.py). Python is the reference.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as B from '../src/brewgen.js';

const V = JSON.parse(readFileSync(new URL('./brewgen-vectors.json', import.meta.url), 'utf8'));
const params = (p) => (p ? p.asDict() : null);

test('plans', () => {
  for (const { data, plan } of V.plans) {
    const got = B.plan(B.BrewParams.fromMapping(data), { today: V.today });
    assert.deepEqual(got, plan, JSON.stringify(data));
  }
});

test('parameter errors', () => {
  for (const { data, error } of V.param_errors) {
    let got = null;
    try {
      B.BrewParams.fromMapping(data);
    } catch (e) {
      got = e.message;
    }
    assert.equal(got, error, JSON.stringify(data));
  }
});

test('reading stored recipes back', () => {
  for (const [k, t] of Object.entries(V.texts)) {
    assert.deepEqual(params(B.paramsFromYaml(t.text)), t.params, `${k} params`);
    assert.deepEqual(params(B.legacyParams(t.text)), t.legacy, `${k} legacy`);
    assert.equal(B.cachedColor(t.text), t.color, `${k} color`);
    assert.equal(B.cachedNameFrom(t.text), t.name, `${k} name`);
    assert.equal(B.fingerprint(t.text), t.fingerprint, `${k} fingerprint`);
    assert.deepEqual(B.describe(t.text), t.describe, `${k} describe`);
    assert.equal(B.withColor(t.text, '#123456'), t.with_color, `${k} with_color`);
    assert.equal(B.withColor(t.text, null), t.without_color, `${k} without_color`);
  }
  assert.equal(B.migrateText(V.texts.stale.text), V.migrated_stale);
});

test('filenames, slugs, colours', () => {
  for (const { data, file } of V.filenames) {
    assert.equal(B.cacheFilename(B.BrewParams.fromMapping(data), V.today), file);
  }
  for (const [s, slug] of Object.entries(V.slugs)) assert.equal(B.nameSlug(s), slug);
  for (const { in: [h, l], hex } of V.hsl) assert.equal(B.hslHex(h, l), hex, `${h},${l}`);
});

test('save and rename rewrite the text like the Python cache did', () => {
  const p = B.BrewParams.fromMapping({ dose: 12 });
  assert.equal(B.saveText(V.texts['named-colored'].text, p), V.save_text);
  assert.equal(B.saveText(V.texts.generated.text, p), V.save_text_derived);
  assert.equal(B.renameText(V.texts['named-colored'].text, 'Weekend'), V.rename_text);
});

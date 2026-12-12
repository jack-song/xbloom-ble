// The in-browser API (src/api.js): the safety gate the Python web UI's tests guarded
// (tests/test_webui.py), plus the recipe routes over a memory store.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Api } from '../src/api.js';
import * as Backup from '../src/backup.js';
import { strFromU8, strToU8, unzipSync, zipSync } from '../vendor/fflate/fflate.mjs';
import { memoryStore } from '../src/store.js';

/** A client that records which calls reached it, and a machine that hands it out. */
function fakeMachine() {
  const calls = [];
  const client = {
    transport: { name: 'XBLOOM-TEST' },
    log: () => {},
    loadRecipe: async () => (calls.push('loadRecipe'), { stateName: 'armed' }),
    start: async () => (calls.push('start'), { stateName: 'brewing' }),
    cancelBrew: async () => calls.push('cancelBrew'),
    streamTelemetry: async () => calls.push('streamTelemetry'),
  };
  return { calls, name: null, connect: async () => (calls.push('connect'), client) };
}

const settle = () => new Promise((r) => setTimeout(r, 10));
const fixedNow = () => new Date(2026, 8, 4, 12, 0, 0);

function setup(records) {
  const machine = fakeMachine();
  const api = new Api({ store: memoryStore(records), machine, now: fixedNow });
  return { api, machine };
}

test('load never starts a brew', async () => {
  const { api, machine } = setup();
  const d = await api.post('/api/load', { params: {}, acknowledge: true, name: 'x' });
  await settle();
  assert.equal(d.run.started_brew, false);
  assert.ok(machine.calls.includes('loadRecipe'));
  assert.ok(!machine.calls.includes('start'), machine.calls.join());
});

test('start requires the acknowledgement', async () => {
  const { api, machine } = setup();
  await assert.rejects(api.post('/api/start', { params: {}, name: 'x' }), /acknowledgement/);
  await assert.rejects(api.post('/api/start', { params: {}, name: 'x', acknowledge: 'yes' }),
    /acknowledgement/);
  assert.deepEqual(machine.calls, []);           // refused before the machine is touched
});

test('start requires a name', async () => {
  const { api, machine } = setup();
  await assert.rejects(api.post('/api/start', { params: {}, acknowledge: true, name: ' ' }),
    /name this brew/);
  assert.deepEqual(machine.calls, []);
});

test('an acknowledged start loads, then starts', async () => {
  const { api, machine } = setup();
  const d = await api.post('/api/start', { params: {}, acknowledge: true, name: 'Morning' });
  await settle();
  assert.equal(d.run.started_brew, true);
  assert.deepEqual(machine.calls.slice(0, 3), ['connect', 'loadRecipe', 'start']);
  const run = (await api.get('/api/run')).run;
  assert.ok(run.lines.some((l) => l.startsWith('🔥 Starting the brew remotely')));
});

test('a one-off brew is not saved as a recipe', async () => {
  const { api } = setup();
  await api.post('/api/start', { params: {}, acknowledge: true, name: 'Once' });
  await settle();
  assert.deepEqual((await api.get('/api/recent')).brews, []);
});

test('create, rename, notes, fork, delete', async () => {
  const { api } = setup();
  const made = await api.post('/api/create', { params: { dose: 15 }, name: 'House' });
  assert.equal(made.name, 'House');
  assert.match(made.color, /^#[0-9a-f]{6}$/);
  const renamed = await api.post('/api/rename', { file: made.file, name: 'House 2' });
  assert.equal(renamed.file, '2026-09-04-house2.yaml');
  await api.post('/api/notes', { file: renamed.file, notes: 'bright' });
  const forked = await api.post('/api/fork', { params: { dose: 15 }, name: 'House 2',
    file: renamed.file });
  assert.equal(forked.name, 'House 2 copy');
  assert.equal((await api.get('/api/recipe?file=' + forked.file)).notes, 'bright');
  await api.post('/api/delete', { file: renamed.file });
  const files = (await api.get('/api/recent')).brews.map((b) => b.file);
  assert.deepEqual(files, [forked.file]);
});

test('starting a saved recipe marks it brewed', async () => {
  const { api } = setup();
  const made = await api.post('/api/create', { params: {}, name: 'Daily' });
  await api.post('/api/start', { file: made.file, acknowledge: true, name: 'Daily' });
  await settle();
  const [b] = (await api.get('/api/recent')).brews;
  assert.equal(b.brewed, true);
});

test('import refuses an unreadable recipe and never overwrites', async () => {
  const { api } = setup();
  await assert.rejects(api.post('/api/import', { files: [{ name: 'bad.yaml', text: 'x: 1' }] }));
  const made = await api.post('/api/create', { params: {}, name: 'A' });
  const text = (await api.post('/api/export')).recipes[0].text;
  const { added } = await api.post('/api/import',
    { files: [{ name: made.file, text }] });
  assert.notEqual(added[0], made.file);
});

async function brewedWithNotes(api) {
  const made = await api.post('/api/create', { params: {}, name: 'Daily' });
  await api.post('/api/notes', { file: made.file, notes: 'nutty\nfiner next time' });
  await api.post('/api/start', { file: made.file, acknowledge: true, name: 'Daily' });
  await settle();
  return made;
}

for (const [kind, write] of [
  ['webloom YAML', (rs) => ({ name: 'webloom-backup.yaml', text: Backup.toYaml(rs) })],
  ['xbloom-ble zip', (rs) => ({ name: 'xbloom-ble.zip', bytes: Backup.toXbloomBle(rs) })],
  ['webloom JSON (v1)', (rs) => ({ name: 'webloom-backup.json', text: JSON.stringify(
    { format: 'webloom-backup', version: 1, recipes: rs }) })],
]) {
  test(`a ${kind} backup restores every record exactly; re-importing adds nothing`, async () => {
    const { api } = setup();
    const made = await brewedWithNotes(api);
    const backup = await api.post('/api/export');
    assert.equal(backup.recipes[0].notes, 'nutty\nfiner next time');
    assert.ok(backup.recipes[0].brewedAt);

    const fresh = setup().api;
    const file = write(backup.recipes);
    assert.deepEqual((await fresh.post('/api/import', { files: [file] })).added, [made.file]);
    assert.deepEqual(await fresh.post('/api/export'), backup);
    assert.deepEqual((await fresh.post('/api/import', { files: [file] })).added, []);
  });
}

test('the xbloom-ble zip is recipes/*.yaml plus metadata.json', async () => {
  const { api } = setup();
  const made = await brewedWithNotes(api);
  const { recipes: [r] } = await api.post('/api/export');
  const zip = unzipSync(Backup.toXbloomBle([r]));
  assert.deepEqual(Object.keys(zip).sort(), ['metadata.json', `recipes/${made.file}`]);
  assert.equal(strFromU8(zip[`recipes/${made.file}`]), r.text);
  const meta = JSON.parse(strFromU8(zip['metadata.json']))[made.file];
  assert.equal(meta.notes, r.notes);
  assert.equal(Date.parse(meta.brewed_at), r.brewedAt);
});

test("an xbloom-ble recipe's own note: becomes its notes", async () => {
  const { api } = setup();
  const text = 'name: Washed\ndose_g: 16\ngrind: 62\nnote: clean, balanced\npours:\n' +
    '  - {ml: 45, temp_c: 93, pattern: spiral, rpm: 80}\n  - {ml: 195, temp_c: 91, pattern: spiral, rpm: 80}\n';
  const bytes = zipSync({ 'recipes/washed.yaml': strToU8(text) });
  await api.post('/api/import', { files: [{ name: 'x.zip', bytes }] });
  await api.post('/api/import', { files: [{ name: 'loose.yaml', text }] });
  const notes = (await api.post('/api/export')).recipes.map((r) => r.notes);
  assert.deepEqual(notes, ['clean, balanced', 'clean, balanced']);
});

test('a backup never overwrites a different recipe under the same file', async () => {
  const { api } = setup();
  const made = await api.post('/api/create', { params: {}, name: 'A' });
  const { recipes } = await api.post('/api/export');
  recipes[0].text += '# edited\n';
  const { added } = await api.post('/api/import',
    { files: [{ name: 'b.yaml', text: Backup.toYaml(recipes) }] });
  assert.notEqual(added[0], made.file);
  assert.equal((await api.post('/api/export')).recipes.length, 2);
});

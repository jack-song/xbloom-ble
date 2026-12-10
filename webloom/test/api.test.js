// The in-browser API (src/api.js): the safety gate the Python web UI's tests guarded
// (tests/test_webui.py), plus the recipe routes over a memory store.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Api } from '../src/api.js';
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

test('a backup restores every record exactly, and re-importing it adds nothing', async () => {
  const { api } = setup();
  const made = await api.post('/api/create', { params: {}, name: 'Daily' });
  await api.post('/api/notes', { file: made.file, notes: 'nutty' });
  await api.post('/api/start', { file: made.file, acknowledge: true, name: 'Daily' });
  await settle();
  const backup = await api.post('/api/export');
  assert.equal(backup.format, 'webloom-backup');

  const fresh = setup().api;
  const file = { name: 'webloom-backup.json', text: JSON.stringify(backup) };
  assert.deepEqual((await fresh.post('/api/import', { files: [file] })).added, [made.file]);
  assert.deepEqual(await fresh.post('/api/export'), backup);
  assert.deepEqual((await fresh.post('/api/import', { files: [file] })).added, []);
});

test('a backup never overwrites a different recipe under the same file', async () => {
  const { api } = setup();
  const made = await api.post('/api/create', { params: {}, name: 'A' });
  const backup = await api.post('/api/export');
  backup.recipes[0].text += '# edited\n';
  const { added } = await api.post('/api/import',
    { files: [{ name: 'b.json', text: JSON.stringify(backup) }] });
  assert.notEqual(added[0], made.file);
  assert.equal((await api.post('/api/export')).recipes.length, 2);
});

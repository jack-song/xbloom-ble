// webloom's "server", in the browser: the same routes and JSON shapes the Python web UI
// (xbloom_ble/webui.py) served, backed by IndexedDB and Web Bluetooth instead of files
// and a subprocess. The page calls `api.get(path)` / `api.post(path, body)` where it used
// to call fetch(), so the UI code stayed what it was.
//
// SAFETY (CLAUDE.md's invariant), carried over route for route:
// * /api/load creates a load-only Run. It never reaches `client.start()`.
// * /api/start is the only route that starts a brew. It requires `acknowledge: true` and
//   a name, which the page sends only from the confirmation dialog's button.
// * Every other route only touches stored recipes and can't reach the machine.

import * as B from './brewgen.js';
import { Run } from './machine.js';

export class ApiError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const MAX_NOTES = 10_000;
const BACKUP_FORMAT = 'webloom-backup';
const BACKUP_VERSION = 1;

/** A webloom backup's parsed JSON, or null when `text` isn't one (e.g. a YAML recipe). */
export function parseBackup(text) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  if (data?.format !== BACKUP_FORMAT) return null;
  if (data.version !== BACKUP_VERSION || !Array.isArray(data.recipes)) {
    throw new ApiError(`unsupported backup (version ${data.version})`);
  }
  return data;
}
const YAML_RE = /\.yaml$/;
const stemOf = (file) => file.replace(YAML_RE, '');

const today = B.localToday;

export class Api {
  /**
   * @param {{store, machine, now?: () => Date, timeoutMs?: number}} deps
   *   store: see store.js; machine: { connect(): Promise<client> } (machine.js Machine)
   */
  constructor({ store, machine, now = () => new Date(), timeoutMs = 600_000 }) {
    this.store = store;
    this.machine = machine;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.run = null;
    this._nextId = 1;
  }

  async get(path) {
    const url = new URL(path, 'http://webloom.local');
    const q = Object.fromEntries(url.searchParams);
    switch (url.pathname) {
      case '/api/config': return this.config();
      case '/api/plan': return this.plan(q);
      case '/api/recent': return this.recent();
      case '/api/recipe': return this.recipe(q.file ?? '');
      case '/api/run': return { run: this.run ? this.run.toJSON(Number(q.since) || 0) : null };
      default: throw new ApiError('not found', 404);
    }
  }

  async post(path, body = {}) {
    switch (path) {
      case '/api/load': return this.load(body, { start: false });
      case '/api/start': return this.load(body, { start: true });
      case '/api/rename': return this.rename(body);
      case '/api/save': return this.save(body);
      case '/api/fork': return this.fork(body);
      case '/api/delete': return this.delete(body);
      case '/api/color': return this.color(body);
      case '/api/notes': return this.notes(body);
      case '/api/create': return this.create(body);
      case '/api/import': return this.import(body);
      case '/api/export': return this.export();
      case '/api/run/stop': return { stopped: this.run ? this.run.stop() : false };
      default: throw new ApiError('not found', 404);
    }
  }

  // -- reads
  config() {
    const d = B.BrewParams.defaults();
    return {
      address: this.machine?.name ?? '(pick in the browser)',
      timeout: this.timeoutMs / 1000,
      debug: false,
      cache_dir: 'this browser',
      cwd: '',
      defaults: d.asDict(),
      rows: d.rows(),
      max_pour_ml: B.APP_MAX_POUR_ML,
    };
  }

  plan(q) {
    const data = {};
    for (const [k, v] of Object.entries(q)) if (k in B.PARAMS_BY_KEY || k === 'name') data[k] = v;
    return B.plan(B.BrewParams.fromMapping(data), { today: today(this.now()) });
  }

  async recent(limit = 12) {
    const recs = (await this.store.all()).filter((r) => YAML_RE.test(r.file));
    recs.sort((a, b) =>
      (b.brewedAt != null) - (a.brewedAt != null) ||
      (b.brewedAt ?? b.mtime) - (a.brewedAt ?? a.mtime));
    const out = [];
    for (let r of recs.slice(0, limit)) {
      const [summary, ok] = B.describe(r.text);
      if (ok) r = await this._ensureColor(r);
      out.push({
        file: r.file, stem: stemOf(r.file), summary,
        age: B.age(r.brewedAt ?? r.mtime, this.now()),
        readable: ok, name: ok ? B.cachedNameFrom(r.text) : null,
        fingerprint: ok ? B.fingerprint(r.text) : '',
        brewed: r.brewedAt != null,
        color: ok ? B.cachedColor(r.text) : null,
      });
    }
    return { brews: out, dir: 'this browser' };
  }

  async recipe(file) {
    let r = await this._resolve(file);
    const migrated = B.migrateText(r.text);     // an older generator recipe is carried forward
    if (migrated != null) r = await this._put({ ...r, text: migrated });
    r = await this._ensureColor(r);
    const params = B.paramsFromYaml(r.text);
    const [summary, ok] = B.describe(r.text);
    return {
      file: r.file, stem: stemOf(r.file), name: B.cachedNameFrom(r.text) || stemOf(r.file),
      params: params ? params.asDict() : null,
      editable: params != null && ok, readable: ok, summary,
      fingerprint: B.fingerprint(r.text), color: B.cachedColor(r.text), notes: r.notes ?? '',
    };
  }

  // -- writes (never reach the machine)
  async save({ file, params } = {}) {
    const r = await this._resolve(file);
    const p = B.BrewParams.fromMapping(params ?? {});
    const pl = B.plan(p, { today: today(this.now()) });
    if (!pl.valid) throw new ApiError(`not saved — ${pl.error}`);
    const text = B.withColor(B.saveText(r.text, p), B.cachedColor(r.text));
    return this._staged(await this._put({ ...r, text }));
  }

  async fork({ params, name, color, file } = {}) {
    const p = B.BrewParams.fromMapping(params ?? {});
    const base = (String(name ?? '').trim() || B.derivedName(p)).trim();
    if (!base) throw new ApiError('a fork needs a name');
    const plain = B.derivedName(p.clone({ name: null }));
    const stem = stemOf(B.cacheFilename(p.clone({ name: base === plain ? null : base }),
      today(this.now())));
    let out = p.clone({ name: `${base} copy` });
    let target = `${stem}-copy.yaml`;
    for (let n = 2; await this.store.get(target); n++) {
      out = p.clone({ name: `${base} copy ${n}` });
      target = `${stem}-copy-${n}.yaml`;
    }
    let text = B.toYaml(out);
    if (color) text = B.withColor(text, String(color));
    const notes = file ? (await this.store.get(String(file)))?.notes ?? '' : '';
    return this._staged(await this._put({ file: target, text, notes, brewedAt: null }));
  }

  async create({ params, name } = {}) {
    const p = B.BrewParams.fromMapping(params ?? {});
    const pl = B.plan(p, { today: today(this.now()) });
    if (!pl.valid) throw new ApiError(`not saved — ${pl.error}`);
    const nm = String(name ?? '').trim();
    if (!nm) throw new ApiError('a recipe needs a name');
    if (nm.includes('\n') || nm.length > 80) {
      throw new ApiError('that name is too long, or has a line break in it');
    }
    const named = p.clone({ name: nm === B.derivedName(p.clone({ name: null })) ? null : nm });
    const stem = stemOf(B.cacheFilename(named, today(this.now())));
    const target = await this._unique(stem);
    const text = B.withColor(B.toYaml(named), B.randomColor());
    return this._staged(await this._put({ file: target, text, notes: '', brewedAt: null }));
  }

  async color({ file, color } = {}) {
    const r = await this._resolve(file);
    if (!color) throw new ApiError('a brew always has a colour — pick one');
    const text = B.withColor(r.text, String(color));
    return this._staged(await this._put({ ...r, text }));
  }

  async notes({ file, notes } = {}) {
    const r = await this._resolve(file);
    if (typeof notes !== 'string') throw new ApiError('notes must be text');
    if (notes.length > MAX_NOTES) {
      throw new ApiError(`notes are limited to ${MAX_NOTES.toLocaleString('en-US')} characters`);
    }
    await this.store.put({ ...r, notes: notes.trim() ? notes : '' });   // mtime untouched
    return { file: r.file, notes: notes.trim() ? notes : '' };
  }

  async delete({ file } = {}) {
    const r = await this._resolve(file);
    await this.store.delete(r.file);
    return { deleted: r.file };
  }

  async rename({ file, name } = {}) {
    const r = await this._resolve(file);
    const nm = String(name ?? '').trim();
    if (!nm) throw new ApiError('a brew needs a name');
    if (nm.includes('\n') || nm.length > 80) {
      throw new ApiError('that name is too long, or has a line break in it');
    }
    if (B.cachedNameFrom(r.text) === nm) {
      return { file: r.file, stem: stemOf(r.file), name: nm };
    }
    const text = B.renameText(r.text, nm);
    const stamp = r.file.split('-').slice(0, 3);
    const prefix = stamp.length === 3 ? stamp.join('-') : today(this.now());
    let target = `${prefix}-${B.nameSlug(nm)}.yaml`;
    for (let n = 2; target !== r.file && (await this.store.get(target)); n++) {
      target = `${prefix}-${B.nameSlug(nm)}-${n}.yaml`;
    }
    await this._put({ ...r, file: target, text });
    if (target !== r.file) await this.store.delete(r.file);
    return { file: target, stem: stemOf(target), name: nm };
  }

  /**
   * Add recipes from files ({files: [{name, text}]}): a webloom backup (see `export`) or
   * loose YAML recipes. Merges, never overwrites or wipes: a record already here with the
   * same file and text is skipped; any other clash is added under a new file name.
   */
  async import({ files } = {}) {
    if (!Array.isArray(files)) throw new ApiError('nothing to import');
    const added = [];
    for (const f of files) {
      const text = String(f.text ?? '');
      const backup = parseBackup(text);
      if (backup) {
        if (backup.recipes.some((r) => typeof r?.text !== 'string')) {
          throw new ApiError(`${f.name}: a recipe in this backup has no text`);
        }
        for (const r of backup.recipes) {
          const file = await this._restore(r);
          if (file) added.push(file);
        }
        continue;
      }
      const [summary, ok] = B.describe(text);
      if (!ok) throw new ApiError(`${f.name}: ${summary}`);
      const stem = String(f.name ?? 'recipe').replace(/\.ya?ml$/i, '').replace(/[^\w.-]+/g, '-');
      const target = await this._unique(stem || 'recipe');
      await this._put({ file: target, text, notes: '', brewedAt: null });
      added.push(target);
    }
    return { added };
  }

  /** Everything webloom keeps (every recipe record, verbatim) as one backup object. */
  async export() {
    const recipes = (await this.store.all()).map(({ file, text, mtime, brewedAt, notes }) =>
      ({ file, text, mtime, brewedAt: brewedAt ?? null, notes: notes ?? '' }));
    recipes.sort((a, b) => a.file.localeCompare(b.file));
    return { format: BACKUP_FORMAT, version: BACKUP_VERSION, recipes };
  }

  // -- the machine
  /**
   * Load (and on /api/start, start) one recipe: a stored one by `file`, brewed exactly
   * as stored, or `params` generated now (a one-off: not saved as a recipe).
   */
  async load(body = {}, { start }) {
    let name = null;
    if (start) {
      // The gate. The page sends these two together from the confirmation dialog and
      // from nowhere else; without them nothing reaches the machine.
      if (body.acknowledge !== true) {
        throw new ApiError('a remote start needs an explicit acknowledgement that water, ' +
          'cup and coffee are in place');
      }
      name = String(body.name ?? '').trim();
      if (!name) throw new ApiError('name this brew to confirm the start');
    }
    if (this.run && !this.run.done) {
      throw new ApiError('a brew is already running — wait for it to finish', 409);
    }
    // First await after the checks: the browser only shows its device picker while the
    // click that got us here still counts as a user gesture.
    const client = await this.machine.connect();

    let text, file, recipeName, saved = true;
    if (body.file) {
      let r = await this._resolve(body.file);
      const [summary, ok] = B.describe(r.text);
      if (!ok) throw new ApiError(`that cached recipe will not load: ${summary}`);
      if (name && B.cachedNameFrom(r.text) !== name) {
        // A renamed brew is a new record: the stored one is the record of what ran before.
        r = await this._put({
          ...r, file: `${today(this.now())}-${B.nameSlug(name)}.yaml`,
          text: B.renamedCopyText(r.text, name), brewedAt: null,
        });
      }
      ({ text, file } = r);
      recipeName = B.cachedNameFrom(text) || stemOf(file);
    } else {
      const p = B.BrewParams.fromMapping(body.params ?? {});
      if (name && name !== B.derivedName(p)) p.name = name;
      const pl = B.plan(p, { today: today(this.now()) });
      if (!pl.valid) throw new ApiError(`cannot brew an invalid recipe: ${pl.error}`);
      text = B.toYaml(p);
      file = 'custom-brew.yaml';
      recipeName = pl.name;
      saved = false;
    }
    const run = new Run({
      id: this._nextId++, recipe: recipeName, file, start,
      details: B.brewDetails(text, recipeName),
    });
    this.run = run;
    if (start && saved) {
      const r = await this.store.get(file);
      await this.store.put({ ...r, brewedAt: this.now().getTime() });
    }
    run.execute(client, text, { timeoutMs: this.timeoutMs });   // runs on; the page polls
    return { run: run.toJSON() };
  }

  // -- helpers
  async _resolve(file) {
    const f = String(file ?? '');
    const r = f && (await this.store.get(f));
    if (!r) throw new ApiError(`no such cached brew: ${f}`);
    return r;
  }

  async _put(rec) {
    return this.store.put({ notes: '', brewedAt: null, ...rec, mtime: this.now().getTime() });
  }

  /** Put one backup record back as it was; → its file, or null if it is already here. */
  async _restore(r) {
    const text = String(r.text);
    const want = String(r.file ?? '').trim() || 'recipe.yaml';
    const have = await this.store.get(want);
    if (have?.text === text) return null;
    const file = have ? await this._unique(stemOf(want)) : want;
    const num = (v) => (Number.isFinite(v) ? v : null);
    await this.store.put({
      file, text, mtime: num(r.mtime) ?? this.now().getTime(), brewedAt: num(r.brewedAt),
      notes: typeof r.notes === 'string' ? r.notes.slice(0, MAX_NOTES) : '',
    });
    return file;
  }

  async _unique(stem) {
    let target = `${stem}.yaml`;
    for (let n = 2; await this.store.get(target); n++) target = `${stem}-${n}.yaml`;
    return target;
  }

  async _ensureColor(r) {
    if (B.cachedColor(r.text)) return r;
    const rec = { ...r, text: B.withColor(r.text, B.randomColor()) };
    await this.store.put(rec);                    // a label, not an edit: mtime untouched
    return rec;
  }

  _staged(r) {
    return {
      file: r.file, stem: stemOf(r.file),
      name: B.cachedNameFrom(r.text) || stemOf(r.file), color: B.cachedColor(r.text),
    };
  }
}

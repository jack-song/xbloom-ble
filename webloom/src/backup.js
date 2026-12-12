// Backup files: every stored recipe record ({file, text, mtime, brewedAt, notes}, see
// store.js) out to one download and back. Each format carries the recipe text verbatim,
// so a round trip is lossless and recipes stay editable.
//
// * webloom YAML (the default export): one .yaml file, the recipes in a list, each with
//   its notes and times beside it.
// * xbloom-ble zip: the Python library's own layout (github.com/Janczykkkko/xbloom-ble):
//   `recipes/*.yaml`, one recipe per file as its RecipeStore keeps them (it reads
//   webloom's recipe text as is; the header comments are plain YAML comments to it), and
//   the metadata the library has no place for in `metadata.json` beside them.
// * webloom JSON (version 1, the first exports): read only.

import yaml from '../vendor/js-yaml/js-yaml.mjs';
import { strFromU8, strToU8, unzipSync, zipSync } from '../vendor/fflate/fflate.mjs';

export const FORMAT = 'webloom-backup';
export const MAX_NOTES = 10_000;
export const METADATA = 'metadata.json';

export class BackupError extends Error {}

const iso = (ms) => (ms == null ? undefined : new Date(ms).toISOString());

/** Epoch ms from an ISO string, a Date (YAML reads bare timestamps as one) or ms. */
function ms(v) {
  const t = v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : v;
  return Number.isFinite(t) ? t : null;
}

const notesOf = (v) => (typeof v === 'string' ? v.slice(0, MAX_NOTES) : '');

/** The recipe's own `note:` field: xbloom-ble's place for notes. */
export function recipeNote(text) {
  try { return notesOf(yaml.load(text)?.note); } catch { return ''; }
}

/** The webloom YAML backup, as text. */
export function toYaml(records) {
  const recipes = records.map((r) => ({
    file: r.file,
    saved_at: iso(r.mtime),
    brewed_at: iso(r.brewedAt),
    notes: r.notes || undefined,
    recipe: r.text,
  }));
  return '# Bloom on web backup: every recipe with its notes and last brew.\n' +
    yaml.dump({ format: FORMAT, version: 2, recipes }, { lineWidth: -1, noRefs: true, skipInvalid: true });
}

/** The xbloom-ble zip: recipes/*.yaml verbatim + metadata.json, as bytes. */
export function toXbloomBle(records) {
  const files = {};
  const meta = {};
  for (const r of records) {
    files[`recipes/${r.file}`] = strToU8(r.text);
    meta[r.file] = { saved_at: iso(r.mtime), brewed_at: iso(r.brewedAt), notes: r.notes || undefined };
  }
  files[METADATA] = strToU8(JSON.stringify(meta, null, 1) + '\n');
  return zipSync(files);
}

const isZip = (b) => b instanceof Uint8Array && b[0] === 0x50 && b[1] === 0x4b;

function record(file, text, { saved_at, brewed_at, notes } = {}) {
  if (typeof text !== 'string') throw new BackupError(`${file}: a recipe here has no text`);
  return { file: String(file ?? ''), text, mtime: ms(saved_at), brewedAt: ms(brewed_at),
    notes: notesOf(notes) };
}

/**
 * The records in a backup file (`data`: its text, or its bytes), or null when it is not
 * a backup (a loose recipe .yaml). A record's mtime is null when the file doesn't say.
 */
export function parse(data) {
  if (isZip(data)) return fromZip(data);
  const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
  let doc;
  try { doc = JSON.parse(text); } catch {
    try { doc = yaml.load(text); } catch { return null; }
  }
  if (doc?.format !== FORMAT) return null;
  if (!Array.isArray(doc.recipes) || ![1, 2].includes(doc.version)) {
    throw new BackupError(`unsupported backup (version ${doc.version})`);
  }
  return doc.version === 1
    ? doc.recipes.map((r) => record(r?.file, r?.text,
      { saved_at: r?.mtime, brewed_at: r?.brewedAt, notes: r?.notes }))
    : doc.recipes.map((r) => record(r?.file, r?.recipe, r));
}

function fromZip(bytes) {
  let entries;
  try { entries = unzipSync(bytes); } catch { throw new BackupError('not a readable zip'); }
  const base = (p) => p.split('/').pop();
  let meta = {};
  const metaPath = Object.keys(entries).find((p) => base(p) === METADATA);
  if (metaPath) {
    try { meta = JSON.parse(strFromU8(entries[metaPath])) ?? {}; } catch {
      throw new BackupError(`${METADATA} is not valid JSON`);
    }
  }
  const out = [];
  for (const [p, b] of Object.entries(entries)) {
    const file = base(p);
    if (!/\.ya?ml$/i.test(file) || file.startsWith('.')) continue;
    const text = strFromU8(b);
    const m = meta[file] ?? {};
    out.push(record(file.replace(/\.yml$/i, '.yaml'), text,
      { ...m, notes: typeof m.notes === 'string' ? m.notes : recipeNote(text) }));
  }
  return out;
}

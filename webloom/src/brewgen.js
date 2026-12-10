// The condensed recipe format: a handful of parameters → a complete, validated recipe.
//
// A port of xbloom_ble/brewgen.py's pure logic (no files, no subprocess). Python is the
// reference: `python scripts/gen-webloom-vectors.py` writes test/brewgen-vectors.json from
// it, and test/brewgen.test.js holds this module to those outputs exactly. After changing
// the Python generator, regenerate the vectors and port the change here.
//
// The shape of a generated brew is fixed: a bloom at its own temperature plus 2-5 main
// pours, the water stepping down 1 C per pour and 2 C on the last, the wait after each
// main pour 4 s longer than the one before, equal main-pour volumes, no vibration.

import { Recipe, RecipeError, pyInt, pyRound } from 'xbloom-ble';
import yaml from '../vendor/js-yaml/js-yaml.mjs';

const BLOOM_MULT_LO = 3.0, DOSE_LO = 10.0;
const BLOOM_MULT_HI = 2.0, DOSE_HI = 15.0;
export const APP_MAX_POUR_ML = 127;
export const PAUSE_STEP_S = 4;
export const PATTERNS = ['spiral', 'ring', 'center'];
export const DEFAULT_PATTERN = 'spiral';
const TEMP_DEFAULT = 91;
const POURS_DEFAULT = 3;

export class ParamError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ParamError';
  }
}

// --- Python formatting -------------------------------------------------------
/** Python `f"{x:g}"` for the magnitudes a recipe has (6 significant digits). */
export function fmtG(x) {
  const n = Number(x);
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toPrecision(6)));
}

/** Python `str(float)`: always a decimal point. */
const floatStr = (x) => (Number.isInteger(Number(x)) ? `${Number(x)}.0` : String(Number(x)));

/** Python `f"{x:.2f}"`: round half to even on exact binary ties (3.125 → 3.12). */
function fixed2(x) {
  const scaled = x * 100;
  if (!Number.isInteger(scaled) && Number.isInteger(scaled * 2)) {
    return (pyRound(scaled) / 100).toFixed(2);
  }
  return x.toFixed(2);
}

const INT_RE = /^\s*[+-]?\d+\s*$/;
const FLOAT_RE = /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/;

/** Python `int(raw)` / `float(raw)`; throws on what Python would refuse. */
function toInt(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.trunc(raw);
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  if (typeof raw === 'string' && INT_RE.test(raw)) return parseInt(raw, 10);
  throw new TypeError('not an int');
}
function toFloat(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  if (typeof raw === 'string' && FLOAT_RE.test(raw)) return Number(raw);
  throw new TypeError('not a float');
}
const pyStr = (v) => (v === null || v === undefined ? 'None' : v === true ? 'True'
  : v === false ? 'False' : String(v));

// --- volumes -------------------------------------------------------------------
export function bloomMultiplier(dose) {
  if (dose <= DOSE_LO) return BLOOM_MULT_LO;
  if (dose >= DOSE_HI) return BLOOM_MULT_HI;
  const span = (dose - DOSE_LO) / (DOSE_HI - DOSE_LO);
  return BLOOM_MULT_LO + span * (BLOOM_MULT_HI - BLOOM_MULT_LO);
}

/** → [bloom_ml, main_ml, total_ml]; the bloom absorbs the rounding slack. */
export function volumes(dose, ratio, nMain) {
  const total = pyRound(dose * ratio);
  const main = pyRound((total - pyRound(dose * bloomMultiplier(dose))) / nMain);
  return [total - main * nMain, main, total];
}

// --- patterns ------------------------------------------------------------------
export function parsePatterns(raw) {
  const tokens = Array.isArray(raw) ? raw : String(raw).split(',');
  const out = tokens.map((t) => String(t).trim().toLowerCase()).filter((t) => t);
  const bad = out.filter((t) => !PATTERNS.includes(t));
  if (bad.length || !out.length) {
    throw new ParamError(`patterns: each pour must be one of ${PATTERNS.join(', ')}` +
      (bad.length ? ` (got '${bad[0]}')` : ''));
  }
  return out.join(',');
}

export function fitPatterns(patterns, pours) {
  const have = String(patterns).split(',').filter((t) => t);
  const n = pyInt(pours) + 1;
  return [...have, ...Array(n).fill(DEFAULT_PATTERN)].slice(0, n).join(',');
}

export function legacyPatterns(pattern, pours) {
  const other = pattern === 'spiral' ? 'center' : 'spiral';
  return [pattern, other, ...Array(Math.max(0, pyInt(pours) - 1)).fill(pattern)].join(',');
}

const PATTERNS_DEFAULT = fitPatterns(DEFAULT_PATTERN, POURS_DEFAULT);

// --- the parameter table -------------------------------------------------------
class Param {
  constructor(key, label, type, dflt, hint, { unit = '', choices = null, lo = null, hi = null,
    step = null, parse = null } = {}) {
    Object.assign(this, { key, label, type, default: dflt, hint, unit, choices, lo, hi, step,
      parse });
  }

  show(value) {
    if (this.key === 'ratio') return `1:${fmtG(value)}`;
    return this.type === 'float' ? `${fmtG(value)}${this.unit}` : `${value}${this.unit}`;
  }

  coerce(raw) {
    if (this.parse) return this.parse(raw);
    let value;
    try {
      value = this.type === 'int' ? toInt(raw) : this.type === 'float' ? toFloat(raw)
        : String(raw);
    } catch {
      throw new ParamError(`${this.label}: '${pyStr(raw)}' is not a ${this.type}`);
    }
    if (this.choices && !this.choices.includes(value)) {
      throw new ParamError(`${this.label} must be one of ${this.choices.join(', ')}`);
    }
    return value;
  }
}

export const PARAMS = [
  new Param('dose', 'dose', 'float', 10.0, '1-18 g', { unit: ' g', lo: 1, hi: 18, step: 0.5 }),
  new Param('ratio', 'ratio', 'float', 17.0, 'water:coffee', { lo: 10, hi: 22, step: 0.5 }),
  new Param('temp', 'temp', 'int', TEMP_DEFAULT, 'first main pour; -1 C each after, -2 on the last',
    { unit: ' C', lo: 60, hi: 99, step: 1 }),
  new Param('bloom_time', 'bloom time', 'int', 50, 'pause after the bloom',
    { unit: ' s', lo: 0, hi: 180, step: 5 }),
  new Param('bloom_temp', 'bloom temp', 'int', TEMP_DEFAULT, 'water for the bloom',
    { unit: ' C', lo: 40, hi: 95, step: 1 }),
  new Param('pours', 'main pours', 'int', POURS_DEFAULT, '2-5 (plus the bloom)',
    { choices: [2, 3, 4, 5] }),
  new Param('patterns', 'patterns', 'str', PATTERNS_DEFAULT,
    'one per pour, bloom first: spiral, ring or center, comma-separated',
    { parse: parsePatterns }),
  new Param('pause', 'pause', 'int', 15, 'after the first main pour; +4 s each after',
    { unit: ' s', lo: 0, hi: 120, step: 5 }),
  new Param('rpm', 'grinder rpm', 'int', 60, 'grinder speed 60-120; sent once, on the first pour',
    { lo: 60, hi: 120, step: 10 }),
  new Param('flow', 'flow', 'float', 3.5, '3.0-3.5', { unit: ' ml/s', lo: 1.5, hi: 5.0, step: 0.1 }),
  new Param('grind', 'grind', 'int', 0, '0 = pre-ground, else 1-80', { lo: 0, hi: 80, step: 1 }),
];
export const PARAMS_BY_KEY = Object.fromEntries(PARAMS.map((p) => [p.key, p]));
export const paramKeys = () => PARAMS.map((p) => p.key);

/** The complete parameter state of a generated brew (field names = PARAMS keys + name). */
export class BrewParams {
  constructor(fields = {}) {
    for (const p of PARAMS) this[p.key] = p.default;
    this.name = null;
    Object.assign(this, fields);
    this.patterns = fitPatterns(this.patterns, this.pours);
  }

  /** Untrusted keys/values, each coerced through its Param; unknown keys are an error. */
  static fromMapping(data, { base = null } = {}) {
    const out = base ? base.clone() : new BrewParams();
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new ParamError('expected an object of parameters');
    }
    let legacy = null;
    for (const [key, raw] of Object.entries(data)) {
      if (key === 'name') {
        out.name = raw === null || raw === undefined || raw === '' ? null : String(raw);
        continue;
      }
      if (key === 'pattern') {
        legacy = parsePatterns(raw).split(',')[0];
        continue;
      }
      const param = PARAMS_BY_KEY[key];
      if (!param) throw new ParamError(`unknown parameter '${key}'`);
      out[key] = param.coerce(raw);
    }
    if (legacy !== null && !('patterns' in data)) out.patterns = legacyPatterns(legacy, out.pours);
    out.patterns = fitPatterns(out.patterns, out.pours);
    return out;
  }

  static defaults() {
    return new BrewParams();
  }

  clone(overrides = {}) {
    return new BrewParams({ ...this.asDict(), ...overrides });
  }

  patternList() {
    return this.patterns.split(',');
  }

  isDefault(key) {
    if (key === 'patterns') return this.patternList().every((t) => t === DEFAULT_PATTERN);
    return this[key] === PARAMS_BY_KEY[key].default;
  }

  asDict() {
    const d = {};
    for (const p of PARAMS) d[p.key] = this[p.key];
    d.name = this.name;
    return d;
  }

  rows() {
    return PARAMS.map((p) => ({
      key: p.key,
      label: p.label,
      value: this[p.key],
      display: p.show(this[p.key]),
      hint: p.hint,
      unit: p.unit.trim(),
      choices: p.choices ? [...p.choices] : p.key === 'patterns' ? [...PATTERNS] : null,
      default: p.default,
      default_display: p.show(p.default),
      is_default: this.isDefault(p.key),
      lo: p.lo,
      hi: p.hi,
      step: p.step,
    }));
  }
}

// --- derived values --------------------------------------------------------------
export function patternSummary(p) {
  const kinds = new Set(p.patternList());
  return kinds.size === 1 ? [...kinds][0] : 'mixed';
}

export function derivedName(p) {
  return p.name || `Gen ${fmtG(p.dose)}g 1:${fmtG(p.ratio)} ${patternSummary(p)} ${p.pours}p`;
}

export function pourTemps(p) {
  const n = pyInt(p.pours);
  const mains = Array.from({ length: n - 1 }, (_, j) => pyInt(p.temp) - j);
  mains.push((mains.length ? mains[mains.length - 1] : pyInt(p.temp)) - 2);
  return [pyInt(p.bloom_temp), ...mains];
}

export function pourPauses(p) {
  return [pyInt(p.bloom_time),
    ...Array.from({ length: pyInt(p.pours) }, (_, j) => pyInt(p.pause) + PAUSE_STEP_S * j)];
}

export function buildPours(p) {
  const patterns = fitPatterns(p.patterns, p.pours).split(',');
  const [bloomMl, mainMl] = volumes(p.dose, p.ratio, p.pours);
  const temps = pourTemps(p);
  const pauses = pourPauses(p);
  return patterns.map((pattern, i) => ({
    label: i === 0 ? 'Bloom' : `Pour ${i}`,
    ml: i === 0 ? bloomMl : mainMl,
    temp_c: temps[i],
    pattern,
    pause_s: pauses[i],
    rpm: pyInt(p.rpm),
    flow_ml_s: Number(p.flow),
    agitation: false,
    vibrate_before: false,
  }));
}

export const PARAMS_MARK = '# params: ';

export function paramsLine(p) {
  const fmt = (k) => (PARAMS_BY_KEY[k].type === 'float' ? fmtG(p[k]) : String(p[k]));
  return PARAMS_MARK + paramKeys().map((k) => `${k}=${fmt(k)}`).join(' ');
}

/** The recipe as YAML text, header comments included. */
export function toYaml(p) {
  const pours = buildPours(p);
  const [bloomMl, mainMl, total] = volumes(p.dose, p.ratio, p.pours);
  const mult = bloomMultiplier(p.dose);
  const name = derivedName(p);
  const bloomX = p.dose ? bloomMl / p.dose : 0.0;
  const lines = [
    `# ${name}`,
    '#',
    `# Generated by xbloom brewgen — ${p.pours} main pours; patterns ` +
      `${p.patterns.replaceAll(',', ', ')}.`,
    `# Bloom ${bloomMl} ml = ${fixed2(bloomX)}x dose (formula target ` +
      `${fixed2(mult)}x = ${pyRound(p.dose * mult)} ml; the bloom carries the rounding so the`,
    `# ${p.pours} main pours come out exactly equal at ${mainMl} ml and Σ = ${total} ml ` +
      '= dose x ratio).',
    `# Bloom at ${pyInt(p.bloom_temp)} C; main pours from ${pyInt(p.temp)} C, 1 C cooler each ` +
      'pour and 2 C on the last. No vibration on any pour.',
    `# Main pours wait ${pyInt(p.pause)} s after the first, then ${PAUSE_STEP_S} s longer ` +
      'after each one.',
    paramsLine(p),
    `name: ${name}`,
    `dose_g: ${fmtG(p.dose)}`,
    `grind: ${p.grind}`,
    `ratio: ${fmtG(p.ratio)}`,
    'pours:',
  ];
  for (const pour of pours) {
    lines.push('  - {' + [
      `label: ${pour.label}`, `ml: ${pour.ml}`, `temp_c: ${pour.temp_c}`,
      `pattern: ${pour.pattern}`, `pause_s: ${pour.pause_s}`, `rpm: ${pour.rpm}`,
      `flow_ml_s: ${floatStr(pour.flow_ml_s)}`, 'agitation: false', 'vibrate_before: false',
    ].join(', ') + '}');
  }
  return lines.join('\n') + '\n';
}

// --- reading a recipe back into parameters ----------------------------------------
/** The `pours:` entries `toYaml` writes, as key → string objects. */
function poursBlock(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^ {2}- \{(.+)\}$/.exec(line);
    if (!m) continue;
    const d = {};
    for (const kv of m[1].split(', ')) {
      const at = kv.indexOf(': ');
      if (at >= 0) d[kv.slice(0, at)] = kv.slice(at + 2);
    }
    out.push(d);
  }
  return out;
}

function sameBlocks(a, b) {
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const ka = Object.keys(x), kb = Object.keys(b[i]);
    return ka.length === kb.length && ka.every((k) => b[i][k] === x[k]);
  });
}

function paramsLineData(line, skip = []) {
  const data = {};
  for (const pair of line.slice(PARAMS_MARK.length).split(/\s+/).filter(Boolean)) {
    const at = pair.indexOf('=');
    const key = at >= 0 ? pair.slice(0, at) : pair;
    const val = at >= 0 ? pair.slice(at + 1) : '';
    if ((key in PARAMS_BY_KEY || key === 'pattern') && !skip.includes(key)) data[key] = val;
  }
  return data;
}

const lines = (text) => text.split(/\r?\n/);

/** The parameters a stored recipe was generated from, or null if they can't be trusted. */
export function paramsFromYaml(text) {
  const line = lines(text).find((ln) => ln.startsWith(PARAMS_MARK));
  if (line === undefined) return recovered(text);
  let out;
  try {
    out = BrewParams.fromMapping(paramsLineData(line));
  } catch (e) {
    if (e instanceof ParamError) return null;
    throw e;
  }
  if (!sameBlocks(poursBlock(toYaml(out)), poursBlock(text))) return null;
  return withName(out, text);
}

/** Parameters for a generator recipe saved under older rules, carried forward. */
export function legacyParams(text) {
  const line = lines(text).find((ln) => ln.startsWith(PARAMS_MARK));
  const body = poursBlock(text);
  if (line === undefined || body.length < 2) return null;
  let out;
  try {
    out = BrewParams.fromMapping(paramsLineData(line, ['temp', 'bloom_temp']));
    out.bloom_temp = Math.min(95, Math.max(40, toInt(need(body[0], 'temp_c'))));
    out.temp = Math.min(95, Math.max(60, toInt(need(body[1], 'temp_c'))));
  } catch {
    return null;
  }
  return withName(out, text);
}

/** migrate_cached without the file: → the regenerated text, or null if unchanged. */
export function migrateText(text) {
  if (paramsFromYaml(text) !== null) return null;
  const legacy = legacyParams(text);
  if (legacy === null) return null;
  return withColor(toYaml(legacy), cachedColor(text));
}

function need(obj, key) {
  if (!(key in obj)) throw new Error(`missing ${key}`);
  return obj[key];
}

function recovered(text) {
  const body = poursBlock(text);
  if (body.length < 2) return null;
  let out;
  try {
    const head = {};
    for (const m of text.matchAll(/^(dose_g|ratio|grind): (\S+)$/gm)) head[m[1]] = m[2];
    const [bloom, first, last] = [body[0], body[1], body[body.length - 1]];
    out = new BrewParams({
      dose: toFloat(need(head, 'dose_g')), ratio: toFloat(need(head, 'ratio')),
      grind: toInt(need(head, 'grind')), temp: toInt(need(first, 'temp_c')),
      bloom_temp: toInt(need(bloom, 'temp_c')),
      bloom_time: toInt(need(bloom, 'pause_s')),
      patterns: body.map((x) => need(x, 'pattern')).join(','), pours: body.length - 1,
      pause: toInt(need(first, 'pause_s')),
      rpm: toInt(need(last, 'rpm')) || toInt(need(first, 'rpm')),
      flow: toFloat(need(first, 'flow_ml_s')),
    });
  } catch {
    return null;
  }
  return sameBlocks(poursBlock(toYaml(out)), body) ? withName(out, text) : null;
}

/** Attach the file's `name:` only when it is custom (not the derived one). */
function withName(p, text) {
  const nm = cachedNameFrom(text);
  p.name = nm && nm !== derivedName(p) ? nm : null;
  return p;
}

// --- colour labels -------------------------------------------------------------------
const COLOR_SAT = 100, COLOR_L_DARK = 20, COLOR_L_LIGHT = 82;
export const COLOR_MARK = '# color: ';
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function cachedColor(text) {
  for (const line of lines(text)) {
    if (line.startsWith(COLOR_MARK)) {
      const value = line.slice(COLOR_MARK.length).trim();
      return COLOR_RE.test(value) ? value.toLowerCase() : null;
    }
  }
  return null;
}

export function withColor(text, color) {
  if (color !== null && color !== undefined && !COLOR_RE.test(color)) {
    throw new ParamError('a colour is a #rrggbb value');
  }
  const out = lines(text).filter((ln) => !ln.startsWith(COLOR_MARK));
  if (out.length && out[out.length - 1] === '') out.pop();      // Python splitlines()
  if (color !== null && color !== undefined) {
    let at = out.findIndex((ln) => ln.startsWith('name:'));
    if (at < 0) at = out.length;
    out.splice(at, 0, COLOR_MARK + color.toLowerCase());
  }
  return out.join('\n') + '\n';
}

/** colorsys.hls_to_rgb, then #rrggbb. */
export function hslHex(hue, light, sat = COLOR_SAT) {
  const h = (((hue % 360) + 360) % 360) / 360, l = light / 100, s = sat / 100;
  let rgb;
  if (s === 0) {
    rgb = [l, l, l];
  } else {
    const m2 = l <= 0.5 ? l * (1 + s) : l + s - l * s;
    const m1 = 2 * l - m2;
    const v = (hh) => {
      hh = ((hh % 1) + 1) % 1;
      if (hh < 1 / 6) return m1 + (m2 - m1) * hh * 6;
      if (hh < 0.5) return m2;
      if (hh < 2 / 3) return m1 + (m2 - m1) * (2 / 3 - hh) * 6;
      return m1;
    };
    rgb = [v(h + 1 / 3), v(h), v(h - 1 / 3)];
  }
  return '#' + rgb.map((c) => pyRound(c * 255).toString(16).padStart(2, '0')).join('');
}

export function randomColor(rng = Math.random) {
  return hslHex(Math.floor(rng() * 360), rng() < 0.5 ? COLOR_L_DARK : COLOR_L_LIGHT);
}

export function cachedNameFrom(text) {
  const m = /^name: (.+)$/m.exec(text);
  return m ? m[1].trim() : null;
}

// --- validation and identity --------------------------------------------------------
/** → null if the recipe is valid, else the validator's message. */
export function validateYaml(text) {
  try {
    Recipe.fromObject(yaml.load(text));
  } catch (e) {
    if (e instanceof RecipeError) return e.message;
    throw e;
  }
  return null;
}

export function fingerprint(text) {
  return lines(text)
    .filter((ln) => ln.trim() && !ln.trimStart().startsWith('#') && !ln.startsWith('name:'))
    .map((ln) => ln.trimEnd())
    .join('\n');
}

export function oversize(p) {
  const [bloomMl, mainMl] = volumes(p.dose, p.ratio, p.pours);
  const biggest = Math.max(bloomMl, mainMl);
  return biggest > APP_MAX_POUR_ML ? biggest : null;
}

const round2 = (x) => pyRound(x * 100) / 100;

/** Everything derived from one BrewParams, in BrewPlan.to_json()'s shape. */
export function plan(p, { today = localToday() } = {}) {
  const [bloomMl, mainMl, total] = volumes(p.dose, p.ratio, p.pours);
  const text = toYaml(p);
  const error = validateYaml(text);
  return {
    params: p.asDict(),
    rows: p.rows(),
    name: derivedName(p),
    pours: buildPours(p),
    bloom_ml: bloomMl,
    main_ml: mainMl,
    total_ml: total,
    n_main: p.pours,
    bloom_x_dose: round2(p.dose ? bloomMl / p.dose : 0.0),
    bloom_target_x: round2(bloomMultiplier(p.dose)),
    dose_g: p.dose,
    ratio: p.ratio,
    grind: p.grind,
    yaml: text,
    error,
    valid: error === null,
    oversize_ml: oversize(p),
    max_pour_ml: APP_MAX_POUR_ML,
    filename: cacheFilename(p, today),
    fingerprint: fingerprint(text),
  };
}

// --- names and filenames --------------------------------------------------------------
export function nameSlug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 24) || 'named';
}

export function localToday(d = new Date()) {
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

/** `<date>[-<non-default params>][-<name slug>].yaml`. */
export function cacheFilename(p, today = localToday()) {
  const parts = [];
  for (const param of PARAMS) {
    if (p.isDefault(param.key)) continue;
    const value = p[param.key];
    if (param.key === 'patterns') {
      parts.push('pat' + p.patternList().map((t) => t[0]).join(''));
    } else {
      const key = param.key.replaceAll('_', '');
      parts.push(param.type === 'float' ? `${key}${fmtG(value)}` : `${key}${value}`);
    }
  }
  if (p.name) parts.push(nameSlug(p.name));
  return [today, ...parts].join('-') + '.yaml';
}

// --- stored-recipe text operations (the file IO stays with the caller) ----------------
/** rename_cached's text rewrite: `name:` and the header comment. */
export function renameText(text, newName) {
  return text
    .replace(/^name: .+$/m, `name: ${newName}`)
    .replace(/^# [^\n]+/, `# ${newName}`);
}

/** renamed_copy's text rewrite: only `name:` (the record of a brew stays as it was). */
export function renamedCopyText(text, newName) {
  return text.replace(/^name: .+$/m, `name: ${newName}`);
}

/** save_cached: `p` written over a stored recipe, keeping its custom name and colour. */
export function saveText(oldText, p) {
  const q = p.clone({ name: cachedNameFrom(oldText) });
  const before = paramsFromYaml(oldText);
  if (before !== null && q.name === derivedName(before.clone({ name: null }))) q.name = null;
  return withColor(toYaml(q), cachedColor(oldText));
}

// --- summaries -----------------------------------------------------------------------
function loadRecipe(text) {
  const data = yaml.load(text);
  if (data === null || data === undefined) throw new RecipeError('recipe <text> is empty');
  return Recipe.fromObject(data);
}

function effectiveRatio(r) {
  if (r.ratio !== null && r.ratio !== undefined) return Number(r.ratio);
  return r.dose_g ? pyRound((r.totalWaterMl / Number(r.dose_g)) * 10) / 10 : 0.0;
}

/** One-line summary of a stored recipe, or why it can't be read. → [text, ok]. */
export function describe(text) {
  try {
    const r = loadRecipe(text);
    const grind = pyInt(r.grind) === 0 ? 'pre-ground' : `grind ${r.grind}`;
    return [`${fmtG(r.dose_g)} g  1:${fmtG(effectiveRatio(r))}  ${r.totalWaterMl} ml  ` +
      `${r.pours.length} pours  ${grind}`, true];
  } catch (e) {
    return [`unreadable — ${e.message}`, false];
  }
}

/** What the page shows about the recipe a run is brewing, read from its text as is. */
export function brewDetails(text, fallbackName) {
  const [summary, ok] = describe(text);
  const out = { name: cachedNameFrom(text) || fallbackName, color: cachedColor(text), summary,
    pours: [] };
  if (ok) {
    out.pours = loadRecipe(text).pours.map((p, i) => ({
      label: p.label || `Pour ${i + 1}`, ml: p.ml, temp_c: p.temp_c, pause_s: p.pause_s,
      pattern: p.pattern,
    }));
  }
  return out;
}

/** "today" / "yesterday" / "Nd ago", by calendar day. */
export function age(whenMs, today = new Date()) {
  const day = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.max(0, Math.round((day(today) - day(new Date(whenMs))) / 86_400_000));
  return days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days}d ago`;
}

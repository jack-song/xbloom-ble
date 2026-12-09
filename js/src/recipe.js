// Recipe model and validation — a JavaScript port of `xbloom_ble/recipe.py`.
//
// A recipe is a plain object in the same shape as the package's YAML recipes:
//
//   { name, dose_g, grind, stage_temps?: [110, 90], ratio?, pours: [
//       { ml, temp_c, pattern?: 'spiral'|'ring'|'center', pause_s?, rpm?, flow_ml_s?,
//         agitation? (alias vibrate_after), vibrate_before?, label? } ] }
//
// Validation is the machine's guard rail: it runs before any frame is built, and its
// error text matches the Python package's word for word (see test/vectors.json).
// YAML parsing is left to the caller (no dependency here); JSON works as-is.

import { PATTERN_CODES, pyInt, pyRound } from './protocol.js';

export class RecipeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RecipeError';
  }
}

const META_KEYS = ['kind', 'dripper', 'water_ml', 'hot_water_ml', 'ice_g', 'time', 'note'];

/** Python's str() of a float: 30 → "30.0", 105.5 → "105.5". */
const pyFloat = (n) => (Number.isInteger(n) ? n.toFixed(1) : String(n));

/** Python's repr() of a short string. */
const pyRepr = (s) => (typeof s === 'string' ? `'${s}'` : String(s));

function pour(rp, i) {
  if (rp === null || typeof rp !== 'object' || Array.isArray(rp)) {
    throw new RecipeError(`pour #${i + 1} must be a mapping`);
  }
  for (const k of ['ml', 'temp_c']) {
    if (!(k in rp)) throw new RecipeError(`pour #${i + 1} missing key '${k}'`);
  }
  return {
    ml: rp.ml,
    temp_c: rp.temp_c,
    pattern: rp.pattern ?? 'spiral',
    agitation: Boolean(rp.vibrate_after ?? rp.agitation ?? false),
    vibrate_before: Boolean(rp.vibrate_before ?? false),
    pause_s: rp.pause_s ?? 0,
    rpm: rp.rpm ?? 0,
    flow_ml_s: rp.flow_ml_s ?? 3.0,
    label: rp.label ?? null,
  };
}

export class Recipe {
  /** Build and validate a recipe from a plain object (YAML/JSON shape). Throws RecipeError. */
  static fromObject(data) {
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new RecipeError('recipe must be a mapping');
    }
    if (!('pours' in data)) throw new RecipeError("recipe is missing required key 'pours'");
    if (!Array.isArray(data.pours) || data.pours.length === 0) {
      throw new RecipeError("recipe 'pours' must be a non-empty list");
    }
    const pours = data.pours.map(pour);
    const st = data.stage_temps ?? [110.0, 90.0];
    if (!Array.isArray(st) || st.length !== 2) {
      throw new RecipeError("'stage_temps' must be a 2-element list [temp1, temp2]");
    }
    for (const k of ['dose_g', 'grind']) {
      if (!(k in data)) throw new RecipeError(`recipe is missing required key '${k}'`);
    }
    const r = new Recipe();
    r.name = String(data.name ?? 'Unnamed');
    r.dose_g = data.dose_g;
    r.grind = data.grind;
    r.pours = pours;
    r.stage_temps = [Number(st[0]), Number(st[1])];
    r.ratio = data.ratio ?? null;
    for (const k of META_KEYS) r[k] = data[k] ?? null;
    r.validate();
    return r;
  }

  /** Throw RecipeError listing every problem (joined with "; "), or return quietly. */
  validate() {
    const errors = [];
    const dose = pyInt(this.dose_g);
    const grind = pyInt(this.grind);
    if (!(dose >= 1 && dose <= 18)) {
      errors.push(`dose_g ${this.dose_g} out of range (1–18 g; 18 g is the app maximum)`);
    }
    if (grind !== 0 && !(grind >= 1 && grind <= 80)) {
      errors.push(
        `grind ${this.grind} out of range (1–80; the grinder has 80 micro-steps — ` +
          'or 0 for no-grind / pre-ground)',
      );
    }
    ['stage temp1', 'stage temp2'].forEach((label, i) => {
      const t = this.stage_temps[i];
      if (!(t >= 40 && t <= 130)) errors.push(`${label} ${pyFloat(t)}°C out of range (40–130°C)`);
    });
    if (this.pours.length < 2) {
      errors.push('recipe needs at least a bloom pour and a first pour (≥2 pours)');
    }
    let total = 0;
    this.pours.forEach((p, idx) => {
      const n = idx + 1;
      if (!(p.pattern in PATTERN_CODES)) {
        const known = Object.keys(PATTERN_CODES).sort().map(pyRepr).join(', ');
        errors.push(`pour #${n}: pattern ${pyRepr(p.pattern)} not in known set [${known}]`);
      }
      const ml = pyInt(p.ml);
      if (!(ml >= 1 && ml <= 4000)) errors.push(`pour #${n}: ml ${p.ml} out of range (1–4000)`);
      const temp = pyInt(p.temp_c);
      if (!(temp >= 40 && temp <= 95)) {
        errors.push(`pour #${n}: temp_c ${p.temp_c} out of range (40–95°C)`);
      }
      const rpm = pyInt(p.rpm);
      if (p.pattern === 'center') {
        if (rpm !== 0 && !(rpm >= 60 && rpm <= 120)) {
          errors.push(`pour #${n}: rpm ${p.rpm} out of range (0 for a center pour, else 60–120)`);
        }
      } else if (!(rpm >= 60 && rpm <= 120)) {
        errors.push(`pour #${n}: rpm ${p.rpm} out of range (60–120)`);
      }
      const flow = Number(p.flow_ml_s);
      if (!(flow >= 3.0 && flow <= 3.5)) {
        errors.push(`pour #${n}: flow_ml_s ${p.flow_ml_s} out of range (3.0–3.5)`);
      }
      const pause = pyInt(p.pause_s);
      if (!(pause >= 0 && pause <= 255)) {
        errors.push(`pour #${n}: pause_s ${p.pause_s} out of range (0–255)`);
      }
      total += ml;
    });
    if (this.ratio != null) {
      const expected = pyRound(Number(this.dose_g) * Number(this.ratio));
      if (total !== expected) {
        errors.push(
          `Σpours = ${total} ml but dose_g*ratio = ${this.dose_g}*${this.ratio} = ${expected} ml`,
        );
      }
    }
    for (const k of ['water_ml', 'hot_water_ml', 'ice_g']) {
      const v = this[k];
      if (v != null && (typeof v !== 'number' || v < 0)) {
        errors.push(`${k} must be a non-negative number, got ${pyRepr(v)}`);
      }
    }
    if (errors.length) throw new RecipeError(errors.join('; '));
  }

  /** True when the grinder is off (grind 0: brew pre-ground). */
  get noGrind() {
    return pyInt(this.grind) === 0;
  }

  get totalWaterMl() {
    return this.pours.reduce((s, p) => s + pyInt(p.ml), 0);
  }

  /** The shape `buildLoadFrames()` / `buildSaveSlot()` take. */
  toProtocolDict() {
    return {
      dose: pyInt(this.dose_g),
      grind: pyInt(this.grind),
      stage_temps: [...this.stage_temps],
      pours: this.pours.map((p) => ({
        ml: p.ml,
        temp: p.temp_c,
        pattern: p.pattern,
        vibrate_before: p.vibrate_before,
        vibrate_after: p.agitation,
        pause: p.pause_s,
        rpm: p.rpm,
        flow: p.flow_ml_s,
      })),
    };
  }

  /** Back to the plain YAML/JSON shape (round-trips with `fromObject`). */
  toObject() {
    const d = { name: this.name, dose_g: pyInt(this.dose_g), grind: pyInt(this.grind) };
    if (this.ratio != null) d.ratio = this.ratio;
    d.stage_temps = [...this.stage_temps];
    for (const k of META_KEYS) if (this[k] != null) d[k] = this[k];
    d.pours = this.pours.map((p) => {
      const o = {};
      if (p.label != null) o.label = p.label;
      Object.assign(o, {
        ml: pyInt(p.ml),
        temp_c: pyInt(p.temp_c),
        pattern: p.pattern,
        pause_s: pyInt(p.pause_s),
        rpm: pyInt(p.rpm),
        flow_ml_s: Number(p.flow_ml_s),
        agitation: p.agitation,
      });
      if (p.vibrate_before) o.vibrate_before = true;
      return o;
    });
    return d;
  }
}

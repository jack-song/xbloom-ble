// Byte-exact xBloom Studio BLE wire protocol — a JavaScript port of
// `xbloom_ble/protocol.py`. Pure: no Bluetooth, no DOM, runs in browsers and Node.
//
// The Python module is the reference; `test/vectors.json` (generated from it by
// `scripts/gen-js-vectors.py`) pins every builder here to the same bytes.
// See the README's protocol reference for the frame format, CRC and LOAD sequence.
//
// ⚠️ SAFETY — loading and starting are separate, explicit steps.
// `buildLoadFrames()` returns ONLY the four LOAD frames (a4, a6, a8, pours) and
// asserts that no commit/start/cancel opcode (0x42/0x46/0x47) rides along. Those
// opcodes live only in `buildCommit` / `buildStart` / `buildCancel`, which a caller
// must invoke explicitly. Loading a recipe can never brew by accident.

/** GATT: the vendor service and its characteristics (any BLE stack needs these). */
export const SERVICE_UUID = '0000e0ff-3c17-d293-8e48-14fe2e4da212';
export const CHAR_COMMAND = '0000ffe1-0000-1000-8000-00805f9b34fb'; // ffe1: write without response
export const CHAR_STATUS = '0000ffe2-0000-1000-8000-00805f9b34fb'; // ffe2: notify
export const CHAR_AUX = '0000ffe3-0000-1000-8000-00805f9b34fb'; // ffe3: aux
/** Advertised names start with this. */
export const NAME_PREFIX = 'XBLOOM';

/** Sequence byte for the load phase, and for the brew (start/cancel) phase. */
export const LOAD_SEQ = 0x1f;
export const BREW_SEQ = 0x9e;

/** Brew-control opcodes. NOT part of the load sequence. */
export const COMMIT_OPCODE = 0x42; // armed → awaiting-confirm (seq 0x1f)
export const START_OPCODE = 0x46; // the "go": begin brewing (seq 0x9e)
export const CANCEL_OPCODE = 0x47; // abort a committed/running brew (seq 0x9e)

/** Pour-record byte 2: where the water lands. */
export const PATTERN_CODES = Object.freeze({ spiral: 0x02, ring: 0x01, center: 0x00 });

/** Pour-record byte 3: an independent vibration bitfield. */
export const VIBRATE_BEFORE = 0x01;
export const VIBRATE_AFTER = 0x02;

/** Pours-frame opcode: 0x41 when grinding, 0x44 when the grinder is off. */
export const POURS_CMD_GRIND = 0x41;
export const POURS_CMD_NO_GRIND = 0x44;

/** Recipe grind 0 means "don't grind" (pre-ground); on the wire it is 0xFE. */
export const NO_GRIND = 0;
export const NO_GRIND_WIRE = 0xfe;

export const CMD_SAVE_SLOT = 0x2cf6;
export const CMD_SET_MODE = 0x2cf7;
const SLOT_FLAG_SCALE_ON = 0x12;
const SLOT_FLAG_SCALE_OFF = 0x02;
const MODE_PRO_PAYLOAD = [0x00, 0x00, 0x00, 0x00];
const MODE_AUTO_PAYLOAD = [0x91, 0x32, 0x78, 0x56];

// ---------------------------------------------------------------------------
// Python-compatible number helpers. The wire bytes depend on Python's semantics,
// so these must match it exactly, not "close enough".
// ---------------------------------------------------------------------------

/** Python `round(x)`: round half to EVEN (banker's rounding). 32.5 → 32, 33.5 → 34. */
export function pyRound(x) {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff > 0.5) return f + 1;
  if (diff < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** Python `int(x)` on a number: truncate toward zero. */
export function pyInt(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) throw new TypeError(`not a number: ${x}`);
  return Math.trunc(n);
}

export function vibrationByte(before = false, after = false) {
  return (before ? VIBRATE_BEFORE : 0) | (after ? VIBRATE_AFTER : 0);
}

/** CRC-16/KERMIT: poly 0x1021, init 0, reflected in and out, no final XOR. */
export function crc16Kermit(data) {
  let crc = 0;
  for (const b of data) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
  }
  return crc & 0xffff;
}

/** `58 01 01 | cmd | seq | len_u16le | 00 00 | payload | crc16le` */
export function xbloomFrame(cmd, seq, payload) {
  const total = 9 + payload.length + 2;
  const f = new Uint8Array(total);
  f.set([0x58, 0x01, 0x01, cmd & 0xff, seq & 0xff, total & 0xff, (total >> 8) & 0xff, 0, 0]);
  f.set(payload, 9);
  const crc = crc16Kermit(f.subarray(0, total - 2));
  f[total - 2] = crc & 0xff;
  f[total - 1] = crc >> 8;
  return f;
}

// ---------------------------------------------------------------------------
// Payload builders
// ---------------------------------------------------------------------------

export function buildA4() {
  return Uint8Array.from([0x01, 0xb9, 0, 0, 0, 0x01, 0, 0, 0]);
}

export function buildA6(doseG) {
  const pl = new Uint8Array(13);
  pl[0] = 0x01;
  pl[9] = pyInt(doseG) & 0xff;
  return pl;
}

export function buildA8(temp1 = 110.0, temp2 = 90.0) {
  const pl = new Uint8Array(9);
  const dv = new DataView(pl.buffer);
  pl[0] = 0x01;
  dv.setFloat32(1, Number(temp1), true);
  dv.setFloat32(5, Number(temp2), true);
  return pl;
}

/**
 * One logical pour → segments. `[ml, temp, pat, vib, negpause, 00, rpm, flow*10]`;
 * a pour over 127 ml is split into 127-ml 4-byte lead segments plus an 8-byte remainder.
 * Pour keys: ml, temp, pattern, vibrate_before, vibrate_after (alias agitation),
 * pause, rpm, flow — the same shape as Python's `Pour.to_protocol_dict()`.
 */
function pourSegments(p) {
  const pattern = p.pattern ?? 'spiral';
  if (!(pattern in PATTERN_CODES)) throw new Error(`unknown pattern: ${pattern}`);
  const pat = PATTERN_CODES[pattern];
  const vib = vibrationByte(
    Boolean(p.vibrate_before ?? false),
    Boolean(p.vibrate_after ?? p.agitation ?? false),
  );
  const ml = pyInt(p.ml);
  const temp = pyInt(p.temp) & 0xff;
  const pause = pyInt(p.pause ?? 0);
  const rpm = pyInt(p.rpm ?? 0) & 0xff;
  const flow10 = pyRound(Number(p.flow ?? 3.0) * 10) & 0xff;
  const negpause = (256 - pause) & 0xff;
  const segs = [];
  let remaining = ml;
  while (remaining > 127) {
    segs.push([127, temp, pat, vib]);
    remaining -= 127;
  }
  segs.push([remaining & 0xff, temp, pat, vib, negpause, 0x00, rpm, flow10]);
  return segs;
}

function grindByte(grind) {
  return pyInt(grind) === NO_GRIND ? NO_GRIND_WIRE : pyInt(grind) & 0xff;
}

/** 0x41/0x44 pours payload: `01 | LEN(u8) | <segments> | grind | tail`. */
export function build41(pours, grind, tail = 0xa0) {
  const body = [];
  pours.forEach((p, i) => {
    // The grinder's RPM rides on the first pour only; later pours carry 0.
    for (const s of pourSegments(i ? { ...p, rpm: 0 } : p)) body.push(...s);
  });
  return Uint8Array.from([0x01, body.length & 0xff, ...body, grindByte(grind), tail & 0xff]);
}

/** Pours-frame trailing byte: brew ratio × 10. The machine rejects a mismatched one. */
function ratioByte(recipe) {
  if (recipe.tail != null) return pyInt(recipe.tail) & 0xff;
  const total = recipe.pours.reduce((s, p) => s + pyInt(p.ml), 0);
  const dose = pyInt(recipe.dose ?? 0);
  return dose ? pyRound((total / dose) * 10) & 0xff : 0xa0;
}

/**
 * The LOAD frames for a protocol-shaped recipe (`Recipe.toProtocolDict()`):
 * exactly `[a4, a6, a8, pours]`. Never a commit/start/cancel opcode.
 */
export function buildLoadFrames(recipe) {
  const seq = recipe.seq ?? LOAD_SEQ;
  const [t1, t2] = recipe.stage_temps ?? [110.0, 90.0];
  const tail = ratioByte(recipe);
  const poursCmd = pyInt(recipe.grind) === 0 ? POURS_CMD_NO_GRIND : POURS_CMD_GRIND;
  const frames = [
    xbloomFrame(0xa4, seq, buildA4()),
    xbloomFrame(0xa6, seq, buildA6(recipe.dose)),
    xbloomFrame(0xa8, seq, buildA8(t1, t2)),
    xbloomFrame(poursCmd, seq, build41(recipe.pours, recipe.grind, tail)),
  ];
  // Belt-and-braces: loading is load-only. Keep this check.
  for (const f of frames) {
    if ([COMMIT_OPCODE, START_OPCODE, CANCEL_OPCODE].includes(f[3])) {
      throw new Error('load frames must never contain a brew-start/cancel opcode');
    }
  }
  return frames;
}

/** ⚠️ 0x42 commit — a step toward brewing. Only on an explicit start. */
export function buildCommit() {
  return xbloomFrame(COMMIT_OPCODE, LOAD_SEQ, [0x01]);
}

/** ⚠️ 0x46 start — dispenses near-boiling water. Only on an explicit start. */
export function buildStart() {
  return xbloomFrame(START_OPCODE, BREW_SEQ, [0x01]);
}

/** 0x47 cancel — abort a committed/running brew. */
export function buildCancel() {
  return xbloomFrame(CANCEL_OPCODE, BREW_SEQ, [0x01]);
}

/** 0xa4 session start: what the app sends right after connecting. Never brews. */
export function buildSessionStart() {
  return xbloomFrame(0xa4, LOAD_SEQ, buildA4());
}

/** 0x56 status query/handshake. Never brews. */
export function buildStatusQuery() {
  return xbloomFrame(0x56, LOAD_SEQ, [0x01]);
}

/** Long-header frame: `58 01 02 | cmd(u16le) | LEN(u32le) | payload | crc16le`. */
function longFrame(cmd, payload) {
  const total = 9 + payload.length + 2;
  const f = new Uint8Array(total);
  const dv = new DataView(f.buffer);
  f.set([0x58, 0x01, 0x02]);
  dv.setUint16(3, cmd, true);
  dv.setUint32(5, total, true);
  f.set(payload, 9);
  dv.setUint16(total - 2, crc16Kermit(f.subarray(0, total - 2)), true);
  return f;
}

/**
 * Write `recipe` to Easy-Mode preset `slot` (0=A, 1=B, 2=C). A preset write; never
 * brews. The machine only stores the presets once all three are written in one batch.
 */
export function buildSaveSlot(recipe, slot, scale = true) {
  if (![0, 1, 2].includes(slot)) throw new RangeError(`slot must be 0 (A), 1 (B) or 2 (C); got ${slot}`);
  const blob = build41(recipe.pours, recipe.grind, ratioByte(recipe));
  const flags = scale ? SLOT_FLAG_SCALE_ON : SLOT_FLAG_SCALE_OFF;
  return longFrame(CMD_SAVE_SLOT, [0x01, slot, flags, ...blob.subarray(1)]);
}

/** Switch PRO (slot writes accepted) / AUTO (the dial's A/B/C selector). Never brews. */
export function buildSetMode(pro = true) {
  return longFrame(CMD_SET_MODE, [0x01, ...(pro ? MODE_PRO_PAYLOAD : MODE_AUTO_PAYLOAD)]);
}

/** Bytes → lowercase hex. */
export function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Hex → bytes (spaces ignored). */
export function fromHex(hex) {
  const s = hex.replace(/\s+/g, '');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

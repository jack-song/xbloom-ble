// Decode xBloom status notifications (the ffe2 characteristic) — a JavaScript port
// of `xbloom_ble/telemetry.py`.
//
// Notification frame: `58 02 07 | TYPE | SUB | LEN(u32le) | c1 | payload | crc16`.
//   TYPE 0x57          status: the state byte follows the c1 marker (STATE_NAMES)
//   TYPE 0x4b / 0x15   live scale: float32 LE water (milligrams) / coffee (grams)
//   anything else      an ACK echoing the command byte we wrote (a4, 41, 42, …)

export const STATE_NAMES = Object.freeze({
  0x01: 'idle',
  0x0c: 'no_water',
  0x0f: 'no_beans',
  0x10: 'brewing',
  0x1d: 'loading',
  0x1f: 'armed',
  0x1e: 'awaiting_confirm',
  0x22: 'starting',
  0x23: 'brewing',
  0x24: 'ready', // brew done: the "coffee ready" beep
  0x3b: 'brewing',
  0x41: 'complete',
  0x43: 'saving_slots',
  0x25: 'slots_saved',
});

export const WATER_TYPE = 0x4b;
export const COFFEE_TYPE = 0x15;
export const STATUS_CMD = 0x57;
const STATE_MARKER = 0xc1;
/** 0x15 / 0x4b as *states* are heartbeat sentinels. */
export const IGNORED_STATES = new Set([0x15, 0x4b]);
/** The brew is over: ready (the beep), complete, or idle. */
export const TERMINAL_STATES = new Set([0x24, 0x41, 0x01]);

/**
 * @typedef {object} StatusEvent
 * @property {number|null} state       state byte for status frames, else null
 * @property {string} stateName        'armed', 'scale', 'ack_0xa4', …
 * @property {Uint8Array} raw
 * @property {number|null} waterG      live water weight, grams
 * @property {number|null} coffeeG     live coffee/cup weight, grams
 * @property {boolean} isHeartbeat
 * @property {boolean} isTerminal
 */
function event(state, stateName, raw, waterG = null, coffeeG = null) {
  return {
    state,
    stateName,
    raw,
    waterG,
    coffeeG,
    isHeartbeat: state !== null && IGNORED_STATES.has(state),
    isTerminal: state !== null && TERMINAL_STATES.has(state),
  };
}

function markerIdx(data) {
  if (data.length > 9 && data[9] === STATE_MARKER) return 9;
  return data.indexOf(STATE_MARKER, 5);
}

/** Python's round(x, 2): nearest, and half-to-even on an exact tie (0.125 → 0.12). */
function round2(x) {
  const y = x * 100;
  if (y - Math.floor(y) === 0.5) {
    const f = Math.floor(y);
    return (f % 2 === 0 ? f : f + 1) / 100;
  }
  return Number(x.toFixed(2));
}

function scaleGrams(data, scale) {
  const m = markerIdx(data);
  if (m < 0 || m + 5 > data.length) return null;
  const raw = new DataView(data.buffer, data.byteOffset, data.byteLength).getFloat32(m + 1, true);
  const g = raw * scale;
  if (Number.isNaN(g) || g < 0 || g > 2000) return null; // idle/untared noise
  return round2(g);
}

/**
 * Decode one ffe2 notification. Returns null for anything that isn't a notification.
 * @param {Uint8Array|ArrayBuffer|DataView} input
 * @returns {StatusEvent|null}
 */
export function parseNotification(input) {
  const data =
    input instanceof Uint8Array
      ? input
      : ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : new Uint8Array(input);
  if (data.length < 10 || data[0] !== 0x58) return null;
  const ftype = data[3];
  if (ftype === WATER_TYPE) return event(null, 'scale', data, scaleGrams(data, 0.001));
  if (ftype === COFFEE_TYPE) return event(null, 'scale', data, null, scaleGrams(data, 1.0));
  const m = markerIdx(data);
  if (ftype === STATUS_CMD && m >= 0 && data.length - 2 > m + 1) {
    const state = data[m + 1];
    return event(state, STATE_NAMES[state] ?? `unknown_0x${state.toString(16).padStart(2, '0')}`, data);
  }
  return event(null, `ack_0x${ftype.toString(16).padStart(2, '0')}`, data);
}

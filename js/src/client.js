// High-level xBloom client over Web Bluetooth — a JavaScript port of
// `xbloom_ble/client.py` (XBloomClient).
//
// Two layers:
//   * WebBluetoothTransport — the only code that touches `navigator.bluetooth`:
//     pick the machine, write frames to ffe1, receive ffe2 notifications.
//   * XBloomClient — the machine's state machine (load, start, cancel, presets,
//     telemetry), written against a tiny transport interface so it runs on any
//     transport (tests use a fake machine):
//       { connected: boolean, write(Uint8Array): Promise, subscribe(cb): Promise }
//
// ⚠️ SAFETY: `loadRecipe()` only ARMS the machine; it never sends 0x42/0x46/0x47.
// Starting a brew is always a separate, explicit `start()` / `brew()` call, and a UI
// must put it behind a confirmation (water, cup and coffee in place).

import {
  buildCancel,
  buildCommit,
  buildLoadFrames,
  buildSaveSlot,
  buildSessionStart,
  buildSetMode,
  buildStart,
  buildStatusQuery,
  COMMIT_OPCODE,
  START_OPCODE,
  CANCEL_OPCODE,
} from './protocol.js';
import { Recipe } from './recipe.js';
import { parseNotification } from './telemetry.js';

export const SERVICE_UUID = '0000e0ff-3c17-d293-8e48-14fe2e4da212';
export const CHAR_COMMAND = '0000ffe1-0000-1000-8000-00805f9b34fb'; // write (without response)
export const CHAR_STATUS = '0000ffe2-0000-1000-8000-00805f9b34fb'; // notify
export const NAME_PREFIX = 'XBLOOM';

export const STATE_IDLE = 0x01;
export const STATE_ARMED = 0x1f;
export const STATE_AWAITING_CONFIRM = 0x1e;
export const STATE_STARTING = 0x22;
export const STATE_BREWING = 0x3b;
export const STATE_NO_WATER = 0x0c;
export const STATE_NO_BEANS = 0x0f;
export const STATE_AUTO_MODE = 0x41;
export const STATE_SLOTS_SAVED = 0x25;
/** Any of these means a brew is underway; a 0x46 into one aborts it. */
export const BREWING_STATES = new Set([0x10, 0x23, STATE_BREWING]);
/** States the machine can still be nudged out of with 0x46. */
const PRE_BREW_STATES = new Set([STATE_ARMED, STATE_AWAITING_CONFIRM]);
/** Grinder moving to a new grind size: busy, not stalled. */
const GRIND_ADJUST_FRAMES = new Set([0x39, 0x4e, 0x3a]);
const GRIND_ADJUST_MAX_WAIT = 90_000;
/** Grams the scale must climb after commit before "a brew is running" is proven. */
const WATER_FLOWING_G = 1.0;

export class XBloomError extends Error {
  constructor(message) {
    super(message);
    this.name = 'XBloomError';
  }
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex2 = (n) => `0x${n.toString(16).padStart(2, '0')}`;

/** Web Bluetooth link to one machine. Call `request()` from a user gesture (a click). */
export class WebBluetoothTransport {
  /**
   * Show the browser's device picker (XBLOOM… devices only) and connect.
   * @param {{bluetooth?: Bluetooth}} [opts]
   */
  static async request({ bluetooth = globalThis.navigator?.bluetooth } = {}) {
    if (!bluetooth) {
      throw new XBloomError('Web Bluetooth is unavailable (use Chrome or Edge, over HTTPS)');
    }
    const device = await bluetooth.requestDevice({
      filters: [{ namePrefix: NAME_PREFIX }],
      optionalServices: [SERVICE_UUID],
    });
    const t = new WebBluetoothTransport(device);
    await t.connect();
    return t;
  }

  constructor(device) {
    this.device = device;
    this._cmd = null;
    this._status = null;
    this._onData = null;
    this._listener = (e) => {
      const v = e.target.value;
      this._onData?.(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    };
  }

  get name() {
    return this.device.name;
  }

  get connected() {
    return Boolean(this.device.gatt?.connected);
  }

  async connect() {
    const gatt = await this.device.gatt.connect();
    const svc = await gatt.getPrimaryService(SERVICE_UUID);
    this._cmd = await svc.getCharacteristic(CHAR_COMMAND);
    this._status = await svc.getCharacteristic(CHAR_STATUS);
  }

  /** ffe1 accepts only write-without-response; ACKs arrive on ffe2. */
  async write(frame) {
    await this._cmd.writeValueWithoutResponse(frame);
  }

  async subscribe(onData) {
    this._onData = onData;
    this._status.addEventListener('characteristicvaluechanged', this._listener);
    await this._status.startNotifications();
  }

  /** Called with no arguments when the link drops. */
  onDisconnect(cb) {
    this.device.addEventListener('gattserverdisconnected', () => cb());
  }

  async disconnect() {
    if (this.connected) this.device.gatt.disconnect();
  }
}

export class XBloomClient {
  /**
   * @param {{connected: boolean, write: Function, subscribe: Function}} transport
   * @param {{ackTimeout?: number, log?: (msg: string) => void, sleep?: (ms: number) => Promise<void>}} [opts]
   *   ackTimeout in ms (default 10 s); log receives one line per step.
   */
  constructor(transport, { ackTimeout = 10_000, log = () => {}, sleep = realSleep } = {}) {
    this.transport = transport;
    this.ackTimeout = ackTimeout;
    this.log = log;
    this.sleep = sleep;
    /** @type {import('./telemetry.js').StatusEvent|null} last non-heartbeat status */
    this.lastStatus = null;
    this._subscribed = false;
    this._consuming = false;
    this._queue = [];
    this._waiter = null;
    this._listeners = new Set();
    this._waterLo = null;
    this._waterHi = null;
  }

  /** Pick a machine in the browser and return a client for it (needs a user gesture). */
  static async request(opts = {}) {
    return new XBloomClient(await WebBluetoothTransport.request(opts), opts);
  }

  get connected() {
    return Boolean(this.transport?.connected);
  }

  /** Listen to every decoded notification (status, scale, ACKs). Returns an unsubscribe. */
  onEvent(cb) {
    this._listeners.add(cb);
    return () => this._listeners.delete(cb);
  }

  // ------------------------------------------------------------------ notifications
  _onNotify(raw) {
    const ev = parseNotification(raw);
    if (!ev) return;
    if (ev.state !== null && !ev.isHeartbeat) this.lastStatus = ev;
    if (ev.waterG !== null) {
      this._waterLo = this._waterLo === null ? ev.waterG : Math.min(this._waterLo, ev.waterG);
      this._waterHi = this._waterHi === null ? ev.waterG : Math.max(this._waterHi, ev.waterG);
    }
    for (const cb of this._listeners) cb(ev);
    if (!this._consuming) return;
    if (this._waiter) {
      const w = this._waiter;
      this._waiter = null;
      w(ev);
    } else {
      this._queue.push(ev);
    }
  }

  async _ensureSubscribed() {
    if (this._subscribed) return;
    await this.transport.subscribe((raw) => this._onNotify(raw));
    this._subscribed = true;
  }

  async _beginConsuming() {
    await this._ensureSubscribed();
    this._queue.length = 0;
    this._consuming = true;
  }

  _endConsuming() {
    this._consuming = false;
    this._queue.length = 0;
  }

  /** Next queued event, or null after `ms`. */
  _next(ms) {
    if (this._queue.length) return Promise.resolve(this._queue.shift());
    if (ms <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._waiter = null;
        resolve(null);
      }, ms);
      this._waiter = (ev) => {
        clearTimeout(timer);
        resolve(ev);
      };
    });
  }

  async _write(frame, what) {
    this.log(`→ ${what}`);
    await this.transport.write(frame);
  }

  _requireConnected() {
    if (!this.connected) throw new XBloomError('not connected');
  }

  async _drainUntilState(state, timeout) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const ev = await this._next(deadline - Date.now());
      if (!ev) throw new XBloomError(`timed out waiting for state ${hex2(state)} after ${timeout / 1000}s`);
      if (!ev.isHeartbeat && ev.state === state) return ev;
    }
  }

  async _drainForAny(states, timeout, onEvent, { extendOn = null, maxWait = null } = {}) {
    const started = Date.now();
    let deadline = started + timeout;
    const cap = maxWait === null ? null : started + maxWait;
    for (;;) {
      const ev = await this._next(deadline - Date.now());
      if (!ev) return null;
      onEvent?.(ev);
      if (ev.isHeartbeat) continue;
      if (ev.state !== null && states.has(ev.state)) return ev;
      if (extendOn && ev.raw.length > 3 && extendOn.has(ev.raw[3])) {
        deadline = Math.max(deadline, Date.now() + timeout);
        if (cap !== null) deadline = Math.min(deadline, cap);
      }
    }
  }

  /** Grams dispensed since the last commit, or null if the scale hasn't reported. */
  waterDispensed() {
    return this._waterLo === null ? null : this._waterHi - this._waterLo;
  }

  /** 'auto' (the dial's A/B/C selector owns the screen), 'pro', or null. Advisory only. */
  observedMode() {
    const s = this.lastStatus?.state;
    if (s == null) return null;
    return s === STATE_AUTO_MODE ? 'auto' : 'pro';
  }

  // ------------------------------------------------------------------ session
  /** App-style session: subscribe, send a4. The machine shows "connected". Never brews. */
  async openSession() {
    this._requireConnected();
    await this._ensureSubscribed();
    await this._write(buildSessionStart(), 'a4 open session');
    await this.sleep(300);
  }

  // ------------------------------------------------------------------ load (never brews)
  /**
   * Load a recipe and resolve once the machine is ARMED (0x1f). Never starts a brew:
   * a person approves on the machine, or the caller explicitly calls `start()`.
   * @param {Recipe|object} recipe  a Recipe, or a plain recipe object (validated)
   * @param {{settle?: number}} [opts]  ms to let a fresh session settle (default 2000)
   */
  async loadRecipe(recipe, { settle = 2000 } = {}) {
    this._requireConnected();
    const r = recipe instanceof Recipe ? recipe : Recipe.fromObject(recipe);
    r.validate();
    const [a4, ...rest] = buildLoadFrames(r.toProtocolDict());
    await this._beginConsuming();
    try {
      // Session start + status handshake, then let the machine leave its post-connect
      // state; on a fresh connection it won't arm without this.
      await this._write(a4, 'a4 session start');
      await this.sleep(500);
      await this._write(buildStatusQuery(), '0x56 status query');
      await this.sleep(settle);
      if (this.observedMode() === 'auto') {
        this.log(
          'machine is in AUTO mode (the dial selector): approving on the dial may brew the ' +
            'SELECTED PRESET instead of this recipe',
        );
      }
      for (const f of rest) {
        if ([COMMIT_OPCODE, START_OPCODE, CANCEL_OPCODE].includes(f[3])) {
          throw new XBloomError('refusing to send a brew opcode while loading');
        }
        await this._write(f, `load frame ${hex2(f[3])}`);
        await this.sleep(400);
      }
      const armed = await this._drainUntilState(STATE_ARMED, this.ackTimeout);
      this.log('recipe loaded: machine armed');
      return armed;
    } finally {
      this._endConsuming();
    }
  }

  // ------------------------------------------------------------------ start / cancel
  /**
   * ⚠️ Start the armed brew: dispenses near-boiling water. Only on an explicit,
   * confirmed request with water, beans and cup in place.
   *
   * Sends commit (0x42), then adapts: if the machine proceeds on its own, or is
   * moving the grinder, or is already pouring, 0x46 is NOT sent (it would abort the
   * brew). Only a machine stalled in awaiting-confirm gets the 0x46 nudge.
   * Resolves with the state seen; never rejects just because a state wasn't observed.
   * @param {{settle?: number, onEvent?: (ev) => void}} [opts]  settle in ms (default 8000)
   */
  async start({ settle = 8000, onEvent } = {}) {
    this._requireConnected();
    await this._beginConsuming();
    try {
      this._waterLo = this._waterHi = null; // measure pouring from the commit on
      await this._write(buildCommit(), '0x42 commit');
      const acted = new Set([STATE_STARTING, STATE_NO_WATER, STATE_NO_BEANS, ...BREWING_STATES]);
      let grindMoved = false;
      const watch = (ev) => {
        if (ev.raw.length > 3 && GRIND_ADJUST_FRAMES.has(ev.raw[3])) {
          if (!grindMoved) this.log('grinder is moving to the new grind size: waiting on it');
          grindMoved = true;
        }
        onEvent?.(ev);
      };
      let ev = await this._drainForAny(acted, settle, watch, {
        extendOn: GRIND_ADJUST_FRAMES,
        maxWait: GRIND_ADJUST_MAX_WAIT,
      });
      if (ev) {
        this.log(`machine acted on commit (${ev.stateName}): not sending 0x46`);
        return ev;
      }
      const poured = this.waterDispensed();
      if (poured !== null && poured >= WATER_FLOWING_G) {
        this.log(`scale rose ${poured.toFixed(1)} g since commit: the brew is running`);
        return this.lastStatus ?? { state: STATE_BREWING, stateName: 'brewing', raw: new Uint8Array() };
      }
      const last = this.lastStatus;
      if (last && !PRE_BREW_STATES.has(last.state)) {
        this.log(`machine is in '${last.stateName}': not sending 0x46 (it would abort the brew)`);
        return last;
      }
      if (grindMoved) {
        this.log('grinder moved and the machine is waiting: confirm on the machine to start');
        return { state: STATE_AWAITING_CONFIRM, stateName: 'awaiting_confirm', raw: new Uint8Array() };
      }
      await this._write(buildStart(), '0x46 start');
      ev = await this._drainForAny(acted, 5000, onEvent);
      return ev ?? { state: STATE_BREWING, stateName: 'brewing', raw: new Uint8Array() };
    } finally {
      this._endConsuming();
    }
  }

  /** ⚠️ Load then start: brews for real. Same caveats as `start()`. */
  async brew(recipe, { settle = 2000 } = {}) {
    await this.loadRecipe(recipe, { settle });
    return this.start();
  }

  /** Abort a committed/running brew (0x47). */
  async cancelBrew() {
    this._requireConnected();
    await this._write(buildCancel(), '0x47 cancel');
  }

  // ------------------------------------------------------------------ presets (never brews)
  /**
   * Program the dial's three Easy-Mode presets (A, B, C) in one batch. Never brews.
   * The machine stores them only once all three arrive, so exactly three are required.
   * @param {(Recipe|object)[]} recipes  [A, B, C]
   * @param {{scale?: boolean|boolean[], ensurePro?: boolean, endInAuto?: boolean}} [opts]
   */
  async saveSlots(recipes, { scale = true, ensurePro = true, endInAuto = true } = {}) {
    this._requireConnected();
    if (!Array.isArray(recipes) || recipes.length !== 3) {
      throw new XBloomError('saveSlots needs exactly 3 recipes (A, B, C)');
    }
    const scales = Array.isArray(scale) ? scale.map(Boolean) : [scale, scale, scale];
    if (scales.length !== 3) throw new XBloomError('scale must have 3 entries');
    const frames = recipes.map((rc, i) => {
      const r = rc instanceof Recipe ? rc : Recipe.fromObject(rc);
      r.validate();
      return buildSaveSlot(r.toProtocolDict(), i, scales[i]);
    });
    await this._beginConsuming();
    try {
      await this._write(buildSessionStart(), 'a4 session start');
      // Slot writes are accepted only in PRO mode (AUTO rejects them with RETRY).
      if (ensurePro) await this._write(buildSetMode(true), 'set PRO mode');
      try {
        await this._drainUntilState(STATE_IDLE, this.ackTimeout);
      } catch {
        this.log('machine idle not confirmed; proceeding');
      }
      await this.sleep(1000);
      for (let i = 0; i < 3; i++) {
        await this._write(frames[i], `save slot ${'ABC'[i]}`);
        await this.sleep(500);
      }
      await this._drainUntilState(STATE_SLOTS_SAVED, this.ackTimeout);
      this.log('presets stored to slots A/B/C');
      if (endInAuto) {
        await this._write(buildSetMode(false), 'set AUTO mode');
        await this.sleep(300);
      }
    } finally {
      this._endConsuming();
    }
  }

  // ------------------------------------------------------------------ telemetry
  /**
   * Call `onEvent` for each non-heartbeat event until a terminal state (when
   * `stopOnTerminal`), `duration` ms pass, or `signal` aborts.
   */
  async streamTelemetry(onEvent, { duration = 300_000, stopOnTerminal = true, signal } = {}) {
    this._requireConnected();
    await this._beginConsuming();
    const deadline = Date.now() + duration;
    try {
      while (!signal?.aborted) {
        const ev = await this._next(Math.min(deadline - Date.now(), 1000));
        if (!ev) {
          if (Date.now() >= deadline) return;
          continue;
        }
        if (ev.isHeartbeat) continue;
        await onEvent(ev);
        if (stopOnTerminal && ev.isTerminal) return;
      }
    } finally {
      this._endConsuming();
    }
  }

  async disconnect() {
    this._endConsuming();
    this._subscribed = false;
    await this.transport.disconnect?.();
  }
}

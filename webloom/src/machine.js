// The machine side of webloom: one Web Bluetooth link and one run at a time.
//
// `Run` is the browser port of what `xbloom brew` printed to the Python web UI: the same
// progress lines ("Loading recipe…", "[state] water 12 g", "Brew time: 3:05"), so the
// page reads its live status the same way it always has. The difference is that there is
// no subprocess: the run drives `XBloomClient` directly.
//
// SAFETY (CLAUDE.md's invariant): a run with `start: false` only loads, which arms the
// machine and never brews. `client.start()` is reached only when the run was created
// with `start: true`, which only api.js's /api/start route does, and only after the
// confirmation dialog's acknowledgement.

import { Recipe, XBloomClient, WebBluetoothTransport } from 'xbloom-ble';
import yaml from '../vendor/js-yaml/js-yaml.mjs';

export const LOAD_BANNER =
  '✋ Recipe loaded. Add beans + cup, then APPROVE ON THE MACHINE to start. ' +
  '(Loaded only: webloom did NOT start it.)';
export const START_BANNER =
  '🔥 Starting the brew remotely (commit + start): the machine is dispensing hot water now.';

const MAX_LINES = 2000;

/**
 * Holds the BLE link across runs, so the device picker shows once per visit. A remembered
 * machine that has gone out of range is forgotten and the picker scans again.
 */
export class Machine {
  /**
   * @param {{request?: () => Promise<any>, timeoutMs?: number, reconnectMs?: number}} [opts]
   *   reconnectMs: how long to try the remembered machine before scanning again. Kept
   *   well under the browser's ~5 s user-gesture window, which the picker still needs.
   */
  constructor({
    request = () => WebBluetoothTransport.request(), timeoutMs = 600_000, reconnectMs = 2500,
  } = {}) {
    this._request = request;
    this.timeoutMs = timeoutMs;
    this.reconnectMs = reconnectMs;
    this.transport = null;
    this.client = null;
  }

  /** Must be first awaited in a click handler: it may show the browser's device picker. */
  async connect() {
    if (this.transport?.connected && this.client) return this.client;
    if (this.transport && !(await this._reconnect())) {
      this.transport = null;                        // gone: forget it and scan again
      this.client = null;
    }
    if (!this.transport) this.transport = await this._request();
    this.client = new XBloomClient(this.transport);   // each Run points its log at itself
    return this.client;
  }

  /** Try the remembered machine (no picker) for `reconnectMs`; true when it answered. */
  async _reconnect() {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, this.reconnectMs, false); });
    const attempt = this.transport.connect().then(() => true, () => false);
    const ok = await Promise.race([attempt, timeout]);
    clearTimeout(timer);
    if (!ok) this.transport.disconnect().catch(() => {});   // cancel a pending GATT connect
    return ok;
  }

  get name() {
    return this.transport?.name ?? null;
  }
}

/** One load (or load + start) and the telemetry after it. */
export class Run {
  constructor({ id, recipe, file, start, details }) {
    this.id = id;
    this.recipe = recipe;
    this.file = file;
    this.startedBrew = Boolean(start);
    this.startedAt = Date.now();
    this.details = details ?? {};
    this.lines = [];
    this.returncode = null;
    this._abort = new AbortController();
  }

  get done() {
    return this.returncode !== null;
  }

  print(line = '') {
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
  }

  /** Stop watching. Does NOT cancel a brew that is pouring (that is the machine's job). */
  stop() {
    if (this.done) return false;
    this._abort.abort();
    return true;
  }

  toJSON(since = 0) {
    return {
      id: this.id,
      recipe: this.recipe,
      file: this.file,
      started_brew: this.startedBrew,
      mode: this.startedBrew ? 'load + START' : 'load only',
      elapsed: Math.round((Date.now() - this.startedAt) / 100) / 10,
      done: this.done,
      returncode: this.returncode,
      details: this.details,
      lines: this.lines.slice(since),
      next: this.lines.length,
    };
  }

  /**
   * Drive the machine. `client` is already connected. Never throws: failures become an
   * "ERROR:" line and returncode 3, as `xbloom brew` reported them.
   */
  async execute(client, text, { name, timeoutMs = 600_000 } = {}) {
    const span = {};
    const record = (ev) => {
      if (!ev) return;
      const now = Date.now();
      if (ev.waterG != null && ev.waterG > 0.5 && span.water == null) span.water = now;
      if (ev.stateName === 'brewing') span.status ??= now;
      else if (ev.isTerminal && (span.water != null || span.status != null)) span.end ??= now;
      if (ev.stateName === 'scale') return;               // ~10/s while pouring
      const extras = [];
      if (ev.waterG != null) extras.push(`water ${fmt(ev.waterG)} g`);
      if (ev.coffeeG != null) extras.push(`coffee ${fmt(ev.coffeeG)} g`);
      this.print(`  [${ev.stateName}]` + (extras.length ? ' ' + extras.join(', ') : ''));
    };
    try {
      const recipe = Recipe.fromObject(yaml.load(text));
      if (name) recipe.name = name;
      this.print(`Recipe '${recipe.name}' is valid (${recipe.totalWaterMl} ml total).`);
      if (client.transport?.name) this.print(`Using ${client.transport.name}.`);
      client.log = (m) => this.print(m);
      this.print('Loading recipe onto the machine…');
      record(await client.loadRecipe(recipe));
      this.print();
      if (this.startedBrew) {
        this.print(START_BANNER);
        this.print();
        const brewing = await client.start({ onEvent: record });
        record(brewing);
        if (brewing.stateName === 'no_water' || brewing.stateName === 'no_beans') {
          const what = brewing.stateName === 'no_water' ? 'water in the tank' : 'beans';
          this.print(`\n⚠️  Machine refused: no ${what}. Aborting (0x47).`);
          await client.cancelBrew();
          this.returncode = 0;
          return;
        }
        if (brewing.stateName === 'awaiting_confirm') {
          this.print('\n👉 The grinder moved to the new grind size and the machine is ' +
            'waiting: press to confirm ON THE MACHINE to start.');
        }
      } else {
        this.print(LOAD_BANNER);
      }
      this.print();
      this.print('Streaming telemetry…');
      await client.streamTelemetry(record, { duration: timeoutMs, signal: this._abort.signal });
      this.printBrewTime(span);
      this.returncode = 0;
    } catch (exc) {
      this.print(`ERROR: ${exc?.message ?? exc}`);
      this.printBrewTime(span);
      this.returncode = 3;
    }
  }

  printBrewTime(span) {
    const start = span.water ?? span.status;
    if (start == null) return;
    const secs = Math.round(((span.end ?? Date.now()) - start) / 1000);
    const unfinished = span.end != null ? '' : ', still running when the log stopped';
    this.print(`Brew time: ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')} ` +
      `(from first pour${unfinished})`);
  }
}

const fmt = (n) => String(Math.round(n * 10) / 10);

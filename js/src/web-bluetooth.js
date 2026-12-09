// Browser BLE connection: the only module that touches `navigator.bluetooth`.
// It picks the machine, writes frames to ffe1 and hands ffe2 notifications to
// whoever subscribed. No protocol knowledge beyond the GATT identifiers.
//
//   const client = new XBloomClient(await WebBluetoothTransport.request());
//
// `request()` must run inside a user gesture (a click): the browser shows its
// device picker. Needs Chrome or Edge, on https:// or http://localhost.

import { CHAR_COMMAND, CHAR_STATUS, NAME_PREFIX, SERVICE_UUID } from './protocol.js';

/** Web Bluetooth link to one machine. */
export class WebBluetoothTransport {
  /**
   * Show the browser's device picker (XBLOOM… devices only) and connect.
   * @param {{bluetooth?: Bluetooth}} [opts]
   */
  static async request({ bluetooth = globalThis.navigator?.bluetooth } = {}) {
    if (!bluetooth) {
      throw new Error('Web Bluetooth is unavailable (use Chrome or Edge, over HTTPS)');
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

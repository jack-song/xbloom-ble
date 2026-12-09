# xbloom-ble (JavaScript)

The reverse-engineered xBloom Studio Bluetooth protocol for the **browser**, over
[Web Bluetooth](https://developer.mozilla.org/en-US/docs/Web/API/Web_Bluetooth_API). A
port of this repo's Python package, with no dependencies and no build step: plain ES
modules you can import straight from a page.

Use it to build your own UI: a static website can find, load and (explicitly) start
the machine with no server in between.

## Browser support

Chrome or Edge on macOS, Windows, ChromeOS and Android, from an `https://` page (or
`http://localhost`). Safari, iOS and Firefox have no Web Bluetooth.

## ⚠️ Safety: loading never brews

`loadRecipe()` only **arms** the machine (state `0x1f`). It can never send the
commit/start/cancel opcodes (`0x42`/`0x46`/`0x47`): those exist only in `start()`,
`brew()` and `cancelBrew()`. Starting dispenses near-boiling water, so put `start()`
behind a confirmation in your UI (water, cup and coffee in place, a person present).

## Usage

```js
import { XBloomClient } from './js/src/index.js';

button.onclick = async () => {
  // Must run in a click handler: the browser shows its device picker.
  const client = await XBloomClient.request({ log: console.log });
  client.onEvent((ev) => console.log(ev.stateName, ev.waterG ?? ''));

  await client.loadRecipe({
    name: 'Washed',
    dose_g: 15,
    grind: 55,
    pours: [
      { ml: 45, temp_c: 92, pattern: 'spiral', pause_s: 35, rpm: 100 },
      { ml: 180, temp_c: 92, pattern: 'spiral', rpm: 100 },
    ],
  }); // armed: approve on the machine, or…

  // …start it remotely, only after the person confirms:
  // await client.start();
  // await client.streamTelemetry((ev) => render(ev));
};
```

Recipes are plain objects in the same shape as the repo's YAML recipes (parse YAML
yourself if you want it). `Recipe.fromObject()` validates them with the same limits and
error text as the Python package.

## Layers

| Module | What it is |
|---|---|
| `src/protocol.js` | Pure frame builders + CRC. No Bluetooth. |
| `src/telemetry.js` | Decodes `ffe2` notifications: state, live water/coffee grams. |
| `src/recipe.js` | Recipe model + validation. |
| `src/client.js` | `WebBluetoothTransport` (the only code that touches `navigator.bluetooth`) and `XBloomClient` (load, start, cancel, dial presets, telemetry). The client runs on any transport with `write()`/`subscribe()`, so it can be tested without a machine. |

The protocol itself is documented in the [main README](../README.md#reverse-engineered-protocol).

## Kept in step with Python

The Python package is the reference. `test/vectors.json` is generated from it by
`scripts/gen-js-vectors.py`. It holds every load and preset frame for the bundled
recipes plus edge cases, decoded notifications and validation errors, and the JS tests
must reproduce them byte for byte. The Python suite fails if the vectors go stale and
runs these tests too when Node is installed.

```bash
cd js && npm test          # or: node --test
```

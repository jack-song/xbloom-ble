# Bloom on web (`webloom/`)

A static web app for the xBloom Studio pour-over machine: generate a recipe from a few
parameters, keep your recipes, and load or brew them over **Web Bluetooth**. No server,
no account: recipes live in the browser (IndexedDB), the machine is reached directly
from the tab. **Settings → Export** saves everything webloom keeps (every recipe with its
notes, colour and last brew) as one `.yaml` backup, or with the *xbloom-ble format*
toggle as a `.zip` the [Python library](https://github.com/Janczykkkko/xbloom-ble) reads:
`recipes/*.yaml` plus a `metadata.json` of notes and brew times. **Import** merges either
back (and older `.json` backups, and loose recipe `.yaml` files).

It is the browser port of `xbloom web` from [xbloom-ble](../), with the same page and
the same recipe generator.

## Run it

```sh
python3 -m http.server -d webloom 8000      # then open http://localhost:8000
./build.sh                                 # static site in dist/
./build.sh deploy                          # bump + commit version, dist/ → https://bloomonweb.pages.dev
```

Chrome or Edge (desktop or Android), over `https://` or `http://localhost`. Safari, iOS
and Firefox have no Web Bluetooth: the page still edits recipes there, but can't brew.

## ⚠️ Safety: loading never brews

Loading a recipe only arms the machine. A brew starts only from the **Brew now** button
in the confirmation dialog: the page then sends `acknowledge: true` and the brew's name
to `/api/start` (in `src/api.js`), the one route that calls `client.start()`.
`test/api.test.js` guards this; keep those tests.

## Layout

```
index.html          the page (UI only); talks to src/api.js like it once talked to a server
settings.html       storage status, backup export / import, generator settings reference
src/api.js          the routes xbloom web served, over IndexedDB + Web Bluetooth
src/backup.js       backup files: webloom YAML, xbloom-ble zip (and old JSON, read only)
src/brewgen.js      the condensed recipe format: parameters → pours → YAML
src/machine.js      one BLE link, one run: load (and only on request, start), telemetry log
src/store.js        IndexedDB (and an in-memory twin for tests); persistent-storage check
vendor/xbloom-ble   the BLE layer, imported only as "xbloom-ble" (import map / package)
vendor/js-yaml      YAML parser (MIT)
vendor/fflate       zip (MIT)
test/               node --test
```

`vendor/xbloom-ble` is a symlink to `../js/src` in this repo. Nothing here imports the
BLE layer other than through the `"xbloom-ble"` specifier, and the BLE layer never
imports webloom, so either can move to its own repository (replace the symlink with a
copy or an npm dependency).

## Tests

```sh
cd webloom && npm install && node --test
```

`test/brewgen-vectors.json` is generated from the Python generator (the reference):
`python scripts/gen-webloom-vectors.py`.

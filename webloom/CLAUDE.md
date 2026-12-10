# CLAUDE.md — agent guide for `webloom`

Static web app (no build step, plain ES modules) for the xBloom Studio. Read README.md
for the layout.

## 🛑 Safety invariant

Loading a recipe only arms the machine; it never starts a brew. In webloom:

- `src/api.js` `/api/start` is the ONLY path to `client.start()`. It requires
  `acknowledge: true` and a non-empty name, which the page sends only from the
  confirmation dialog's **Brew now** button. `/api/load` never starts.
- `test/api.test.js` guards this (`load never starts a brew`, `start requires …`).
  Keep those tests; never weaken them.

## Boundaries

- Import the BLE layer only as `"xbloom-ble"`; never reach into `vendor/xbloom-ble/…`
  paths or `../js`. The BLE layer never imports webloom.
- `src/brewgen.js` mirrors the Python `xbloom_ble/brewgen.py`, which is the reference:
  after a Python change, run `python scripts/gen-webloom-vectors.py`, then port until
  `node --test` passes.
- No personal data (MAC addresses, serials, names) anywhere: the repo is public.

## Run / test / deploy

```sh
npm install && node --test
python3 -m http.server -d . 8000
./build.sh deploy            # bumps + commits the version, then Cloudflare Pages "bloomonweb"
```

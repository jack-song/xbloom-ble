#!/usr/bin/env python3
"""Generate ``js/test/vectors.json``: the Python package's outputs that the JS port
(``js/``) must reproduce exactly.

The Python modules are the reference implementation. Every frame builder, the
notification decoder and recipe validation are run here over the bundled recipes plus
hand-picked edge cases (pours over 127 ml, no-grind, vibration flags, Python's
round-half-to-even), and the results are written as JSON. The JS tests compare
against this file byte for byte, and ``tests/test_js_vectors.py`` fails when this file
goes stale, so a protocol change can't land in one language only.

    python scripts/gen-js-vectors.py          # rewrite js/test/vectors.json
"""

from __future__ import annotations

import json
import struct
from pathlib import Path

import yaml

from xbloom_ble import client as C
from xbloom_ble import protocol as P
from xbloom_ble.protocol import crc16_kermit
from xbloom_ble.recipe import Recipe, RecipeError
from xbloom_ble.telemetry import parse_notification

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "js" / "test" / "vectors.json"


def _pour(ml, temp=92, pattern="spiral", **kw):
    return {"ml": ml, "temp_c": temp, "pattern": pattern, "pause_s": kw.pop("pause_s", 10),
            "rpm": kw.pop("rpm", 100), "flow_ml_s": kw.pop("flow_ml_s", 3.0), **kw}


# Edge cases the bundled recipes don't reach.
EDGE_RECIPES: list[dict] = [
    {"name": "split-over-127", "dose_g": 18, "grind": 50,
     "pours": [_pour(40, pause_s=35), _pour(300, pause_s=0)]},
    {"name": "no-grind", "dose_g": 15, "grind": 0,
     "pours": [_pour(45), _pour(105, pattern="center", rpm=0), _pour(100, pattern="ring")]},
    {"name": "vibration-flags", "dose_g": 16, "grind": 60, "stage_temps": [105.5, 88.25],
     "pours": [_pour(40, agitation=True), _pour(100, vibrate_before=True),
               _pour(100, vibrate_before=True, vibrate_after=True)]},
    {"name": "half-even-flow", "dose_g": 16, "grind": 70,
     "pours": [_pour(50, flow_ml_s=3.25), _pour(100, flow_ml_s=3.35), _pour(102, flow_ml_s=3.45)]},
    # 252 / 16 * 10 = 157.5 → 158; 250 / 16 * 10 = 156.25 → 156; 255/17*10 = 150
    {"name": "ratio-half", "dose_g": 16, "grind": 40, "pours": [_pour(52), _pour(200)]},
    {"name": "ratio-half-2", "dose_g": 12, "grind": 40, "pours": [_pour(57), _pour(130)]},
    {"name": "long-pause", "dose_g": 10, "grind": 1, "pours": [_pour(30, pause_s=255), _pour(127)]},
]

# Validation cases: (name, recipe dict). The JS port must return the same error text.
# Avoid whole-number floats here (3.0): Python prints "3.0", JavaScript "3".
_OK = EDGE_RECIPES[0]
VALIDATION_CASES: list[tuple[str, dict]] = [
    ("ok", _OK),
    ("dose-too-high", {**_OK, "dose_g": 19}),
    ("dose-zero", {**_OK, "dose_g": 0}),
    ("grind-81", {**_OK, "grind": 81}),
    ("stage-temp-low", {**_OK, "stage_temps": [30, 90]}),
    ("one-pour", {**_OK, "pours": [_pour(40)]}),
    ("bad-pattern", {**_OK, "pours": [_pour(40), _pour(100, pattern="zigzag")]}),
    ("temp-96", {**_OK, "pours": [_pour(40), _pour(100, temp=96)]}),
    ("rpm-50", {**_OK, "pours": [_pour(40), _pour(100, rpm=50)]}),
    ("center-rpm-0", {**_OK, "pours": [_pour(40), _pour(100, pattern="center", rpm=0)]}),
    ("center-rpm-50", {**_OK, "pours": [_pour(40), _pour(100, pattern="center", rpm=50)]}),
    ("flow-2.9", {**_OK, "pours": [_pour(40), _pour(100, flow_ml_s=2.9)]}),
    ("flow-3.6", {**_OK, "pours": [_pour(40), _pour(100, flow_ml_s=3.6)]}),
    ("pause-256", {**_OK, "pours": [_pour(40), _pour(100, pause_s=256)]}),
    ("ml-0", {**_OK, "pours": [_pour(40), _pour(0)]}),
    ("ratio-match", {**_OK, "ratio": 340 / 18}),
    ("ratio-mismatch", {**_OK, "ratio": 15}),
    ("water-negative", {**_OK, "water_ml": -1}),
    ("many-errors", {"dose_g": 30, "grind": 99, "pours": [_pour(0, temp=20, rpm=0)]}),
]


def _notif(ftype: int, sub: int, payload: bytes) -> bytes:
    """Build a ``58 02 07`` notification the way the machine frames them."""
    body = bytearray([0x58, 0x02, 0x07, ftype, sub]) + b"\0\0\0\0" + bytes([0xC1]) + payload
    body[5:9] = struct.pack("<I", len(body) + 2)
    return bytes(body) + struct.pack("<H", crc16_kermit(bytes(body)))


def _notifications() -> list[bytes]:
    frames = [_notif(0x57, 0x1F, bytes([s, 0, 0, 0])) for s in
              (0x01, 0x1D, 0x1F, 0x1E, 0x22, 0x10, 0x23, 0x3B, 0x24, 0x41, 0x0C, 0x0F, 0x43, 0x25,
               0x77)]
    frames += [_notif(0x4B, 0x50, struct.pack("<f", mg)) for mg in (0.0, 21300.0, 245678.9, -5.0)]
    frames += [_notif(0x15, 0x50, struct.pack("<f", g)) for g in (0.0, 36.4, 3000.0)]
    frames += [_notif(0x15, 0x50, bytes.fromhex("0000c07f"))]  # NaN
    frames += [_notif(t, 0x1F, b"") for t in (0xA4, 0x41, 0x42, 0x46, 0x56)]  # ACKs
    frames += [bytes.fromhex("5801"), bytes.fromhex("59020700000000000000c1")]  # not notifications
    return frames


def _recipes() -> list[dict]:
    out = []
    for path in sorted((ROOT / "recipes").glob("*.yaml")):
        out.append(yaml.safe_load(path.read_text(encoding="utf-8")))
    return out + EDGE_RECIPES


def build() -> dict:
    loads = []
    for d in _recipes():
        r = Recipe.from_dict(d)
        pd = r.to_protocol_dict()
        loads.append({
            "name": r.name,
            "recipe": r.to_dict(),
            "load": [f.hex() for f in P.build_load_frames(pd)],
            "slots": [P.build_save_slot(pd, s, scale=sc).hex()
                      for s, sc in ((0, True), (1, False), (2, True))],
        })

    validation = []
    for name, d in VALIDATION_CASES:
        try:
            Recipe.from_dict(d)
            validation.append({"name": name, "recipe": d, "error": None})
        except RecipeError as exc:
            validation.append({"name": name, "recipe": d, "error": str(exc)})

    notifications = []
    for raw in _notifications():
        ev = parse_notification(raw)
        notifications.append({"raw": raw.hex(), "event": None if ev is None else {
            "state": ev.state, "state_name": ev.state_name,
            "water_g": ev.water_g, "coffee_g": ev.coffee_g,
            "is_terminal": ev.is_terminal,
        }})

    return {
        "_comment": "Generated by scripts/gen-js-vectors.py from the Python package. Do not edit.",
        "gatt": {"service": C.SERVICE_UUID, "command": C.CHAR_COMMAND,
                 "status": C.CHAR_STATUS, "aux": C.CHAR_AUX, "name_prefix": C.NAME_PREFIX},
        "constants": {
            "session_start": P.build_session_start().hex(),
            "status_query": P.build_status_query().hex(),
            "commit": P.build_commit().hex(),
            "start": P.build_start().hex(),
            "cancel": P.build_cancel().hex(),
            "set_mode_pro": P.build_set_mode(pro=True).hex(),
            "set_mode_auto": P.build_set_mode(pro=False).hex(),
        },
        "crc": [{"data": h, "crc": crc16_kermit(bytes.fromhex(h))}
                for h in ("", "00", "58", "580101a41f14000000", "0123456789abcdef" * 8)],
        "loads": loads,
        "validation": validation,
        "notifications": notifications,
    }


def render() -> str:
    return json.dumps(build(), indent=1, sort_keys=False) + "\n"


if __name__ == "__main__":
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(render(), encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}")

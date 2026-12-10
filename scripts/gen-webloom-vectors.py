#!/usr/bin/env python3
"""Generate ``webloom/test/brewgen-vectors.json``: the recipe generator's outputs that
webloom's JavaScript port (``webloom/src/brewgen.js``) must reproduce exactly.

:mod:`xbloom_ble.brewgen` is the reference. Plans, parameter errors, read-back of stored
recipes, filenames, colours and summaries are computed here and written as JSON;
``webloom/test/brewgen.test.js`` compares against them and ``tests/test_js_vectors.py``
fails when this file goes stale.

    python scripts/gen-webloom-vectors.py      # rewrite webloom/test/brewgen-vectors.json
"""

from __future__ import annotations

import json
import re
import tempfile
from datetime import date
from pathlib import Path
from unittest import mock

from xbloom_ble import brewgen as G
from xbloom_ble.brewgen import BrewParams, ParamError

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "webloom" / "test" / "brewgen-vectors.json"
TODAY = "2026-09-04"

PLAN_CASES: list[dict] = [
    {},
    {"dose": 12.5, "ratio": 16},
    {"dose": 15, "ratio": 15.5, "pours": 2, "grind": 55, "rpm": 90},
    {"dose": 18, "ratio": 17, "pours": 5, "patterns": "center,ring,spiral,ring,center,spiral"},
    {"dose": 8, "ratio": 16.5, "pours": 4, "patterns": "ring", "flow": 3.0},
    {"dose": 11, "ratio": 17, "temp": 94, "bloom_temp": 88, "bloom_time": 40, "pause": 10},
    {"dose": 0},
    {"dose": 18, "ratio": 22, "pours": 2},
    {"dose": 10, "ratio": 17, "name": "House"},
    {"dose": 13, "ratio": 16, "pattern": "center"},
    {"dose": "14.5", "ratio": "16", "pours": "3", "temp": "92"},
    {"temp": 99},
    {"dose": 8, "ratio": 15.625},
]

ERROR_CASES: list[dict] = [
    {"tempurature": 90},
    {"temp": "hot"},
    {"temp": "91.5"},
    {"dose": "abc"},
    {"pours": 6},
    {"patterns": "spiral,zigzag"},
    {"patterns": ""},
    {"pattern": "wobble"},
]


def _plan(data: dict) -> dict:
    with mock.patch.object(G, "date") as d:
        d.today.return_value = date.fromisoformat(TODAY)
        return G.plan(BrewParams.from_mapping(data)).to_json()


def _params(p: BrewParams | None) -> dict | None:
    return p.as_dict() if p else None


def _stale(text: str) -> str:
    """A generator recipe from older rules: its pours no longer match its params line."""
    return re.sub(r"temp_c: (\d+)", lambda m: f"temp_c: {int(m.group(1)) + 1}", text, count=2)


def _filename(data: dict) -> str:
    with mock.patch.object(G, "date") as d:
        d.today.return_value = date.fromisoformat(TODAY)
        return G.cache_filename(BrewParams.from_mapping(data))


def _save_text(old: str, data: dict) -> str:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "r.yaml"
        path.write_text(old, encoding="utf-8")
        G.save_cached(path, BrewParams.from_mapping(data))
        return path.read_text(encoding="utf-8")


def _rename_text(old: str, name: str) -> str:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "2026-01-02-x.yaml"
        path.write_text(old, encoding="utf-8")
        return G.rename_cached(path, name, tmp).read_text(encoding="utf-8")


def build() -> dict:
    gen = G.to_yaml(BrewParams.from_mapping({"dose": 15, "ratio": 16}))
    named = G.with_color(G.to_yaml(BrewParams.from_mapping({"name": "Daily"})), "#AbCdEf")
    hand = sorted((ROOT / "recipes").glob("*.yaml"))
    texts = {
        "generated": gen,
        "named-colored": named,
        "stale": _stale(gen),
        "no-params-line": "\n".join(ln for ln in gen.splitlines()
                                    if not ln.startswith(G.PARAMS_MARK)) + "\n",
        "garbage": "name: x\npours: 3\n",
        **{f"hand:{p.name}": p.read_text(encoding="utf-8") for p in hand[:4]},
    }
    errors = []
    for data in ERROR_CASES:
        try:
            BrewParams.from_mapping(data)
            errors.append({"data": data, "error": None})
        except ParamError as exc:
            errors.append({"data": data, "error": str(exc)})
    return {
        "today": TODAY,
        "plans": [{"data": d, "plan": _plan(d)} for d in PLAN_CASES],
        "param_errors": errors,
        "texts": {
            k: {
                "text": t,
                "params": _params(G.params_from_yaml(t)),
                "legacy": _params(G.legacy_params(t)),
                "color": G.cached_color(t),
                "name": G.cached_name_from(t),
                "fingerprint": G.fingerprint(t),
                "describe": list(_describe(t)),
                "with_color": G.with_color(t, "#123456"),
                "without_color": G.with_color(t, None),
            }
            for k, t in texts.items()
        },
        "migrated_stale": _migrate(texts["stale"]),
        "filenames": [{"data": d, "file": _filename(d)} for d in
                      [{}, {"dose": 15}, {"patterns": "spiral,center"}, {"name": "Café Olé!"},
                       {"flow": 3.0, "bloom_time": 30, "grind": 20}]],
        "hsl": [{"in": [h, light], "hex": G.hsl_hex(h, light)}
                for h in (0, 37, 120, 200, 300, 359) for light in (20, 82)],
        "slugs": {s: G.name_slug(s) for s in ("House", "!!!", "A very long name indeed, really")},
        "save_text": _save_text(named, {"dose": 12}),
        "save_text_derived": _save_text(gen, {"dose": 12}),
        "rename_text": _rename_text(named, "Weekend"),
    }


def _describe(text: str) -> tuple[str, bool]:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "r.yaml"
        path.write_text(text, encoding="utf-8")
        summary, ok = G.describe(path)
        return summary.replace(str(path), "<text>"), ok


def _migrate(text: str) -> str | None:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "r.yaml"
        path.write_text(text, encoding="utf-8")
        return path.read_text(encoding="utf-8") if G.migrate_cached(path) else None


def render() -> str:
    return json.dumps(build(), indent=1, ensure_ascii=False) + "\n"


if __name__ == "__main__":
    OUT.write_text(render(), encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}")

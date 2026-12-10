"""Keep the JavaScript port (``js/``) in step with this package.

``js/test/vectors.json`` holds this package's frames, decoded notifications and
validation errors; the JS tests must reproduce them exactly. This test fails when the
file no longer matches what the Python code produces (regenerate it with
``python scripts/gen-js-vectors.py``, then make the JS tests pass), and runs the JS
suite itself when Node is installed. The same goes for webloom's port of the recipe
generator (``webloom/test/brewgen-vectors.json``, ``scripts/gen-webloom-vectors.py``).
"""

from __future__ import annotations

import importlib.util
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
JS = ROOT / "js"
WEBLOOM = ROOT / "webloom"


def _gen(name: str = "gen-js-vectors"):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"),
                                                  ROOT / "scripts" / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


def test_js_vectors_are_current():
    committed = (JS / "test" / "vectors.json").read_text(encoding="utf-8")
    assert committed == _gen().render(), (
        "js/test/vectors.json is stale: run `python scripts/gen-js-vectors.py` "
        "and port the change to js/src"
    )


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_js_suite_passes():
    res = subprocess.run(["node", "--test"], cwd=JS, capture_output=True, text=True, timeout=120)
    assert res.returncode == 0, res.stdout[-4000:] + res.stderr[-2000:]


def test_webloom_vectors_are_current():
    committed = (WEBLOOM / "test" / "brewgen-vectors.json").read_text(encoding="utf-8")
    assert committed == _gen("gen-webloom-vectors").render(), (
        "webloom/test/brewgen-vectors.json is stale: run "
        "`python scripts/gen-webloom-vectors.py` and port the change to webloom/src/brewgen.js"
    )


@pytest.mark.skipif(shutil.which("node") is None or not (WEBLOOM / "node_modules").exists(),
                    reason="node not installed, or webloom's `npm install` not run")
def test_webloom_suite_passes():
    res = subprocess.run(["node", "--test"], cwd=WEBLOOM, capture_output=True, text=True,
                         timeout=120)
    assert res.returncode == 0, res.stdout[-4000:] + res.stderr[-2000:]

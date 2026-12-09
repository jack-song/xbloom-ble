"""Keep the JavaScript port (``js/``) in step with this package.

``js/test/vectors.json`` holds this package's frames, decoded notifications and
validation errors; the JS tests must reproduce them exactly. This test fails when the
file no longer matches what the Python code produces (regenerate it with
``python scripts/gen-js-vectors.py``, then make the JS tests pass), and runs the JS
suite itself when Node is installed.
"""

from __future__ import annotations

import importlib.util
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
JS = ROOT / "js"


def _gen():
    spec = importlib.util.spec_from_file_location("gen_js_vectors", ROOT / "scripts" / "gen-js-vectors.py")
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

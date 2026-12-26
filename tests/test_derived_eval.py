"""Python derived-channel sandbox: one script must not affect the server or
the next script."""

from __future__ import annotations

import math

import pytest

from services import derived_eval


def _run(expression: str) -> dict:
    return derived_eval.run(expression, {}, timeout=5)


def test_rebinding_math_functions_does_not_touch_the_real_math_module():
    real_sin = math.sin
    _run("math.sin = lambda x: 999.0\nmath.pi = 3")
    assert math.sin is real_sin
    assert math.pi == pytest.approx(3.14159, abs=1e-4)
    # And lap detection / GPS preview, which use math directly, are unaffected.
    from services import lap_detection

    assert lap_detection._haversine_m(41.0, -72.0, 41.01, -72.0) == pytest.approx(1111.9, abs=2)


def test_rebinding_np_in_one_script_does_not_leak_into_the_next():
    _run("np.sin = lambda x: 0")
    out = _run("y = np.sin(np.pi / 2)")
    assert out["y"] == pytest.approx(1.0)


def test_math_still_works_inside_scripts():
    assert _run("y = math.sqrt(16) + math.floor(2.7)")["y"] == 6.0


def test_top_level_variables_are_visible_inside_generator_expressions():
    assert _run("k = 2\nresult = sum(x * k for x in [1, 2, 3])")["result"] == 12


def test_top_level_variables_are_visible_inside_functions():
    assert _run("k = 3\ndef scale(x):\n    return x * k\nresult = scale(2)")["result"] == 6


def test_only_script_defined_names_are_returned():
    out = _run("result = 1")
    assert out == {"result": 1}


@pytest.mark.parametrize("name", ["empty", "empty_like", "ndarray"])
def test_uninitialised_buffers_and_raw_ndarray_are_not_exposed(name):
    with pytest.raises(AttributeError):
        _run(f"y = np.{name}")


# A class pattern's keyword names are attributes read off the subject, but they
# are plain strings in the syntax tree rather than attribute nodes, so the
# allowlist never sees them. Every match construct is rejected instead.
@pytest.mark.parametrize("script", [
    "match 1:\n    case 1:\n        y = 1",
    "match 1:\n    case other:\n        y = other",
    "match 1.0:\n    case float(real=r):\n        y = r",
    "match [1, 2]:\n    case [a, *rest]:\n        y = a",
    "match {'a': 1}:\n    case {'a': v, **rest}:\n        y = v",
    "match 1:\n    case 1 | 2:\n        y = 1",
    "match None:\n    case None:\n        y = 1",
    "match 1:\n    case int() as n:\n        y = n",
    "match 1:\n    case _:\n        y = 1",
])
def test_match_statements_are_rejected(script):
    with pytest.raises(derived_eval.ScriptRejected):
        _run(script)


def test_match_and_case_are_still_usable_as_variable_names():
    assert _run("match = 2\ncase = 3\nresult = match * case")["result"] == 6

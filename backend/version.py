"""This build's version, as told to us by the desktop shell (``QUICKSCOPE_VERSION``)."""

from __future__ import annotations

import os
import re

CLIENT_VERSION = os.environ.get("QUICKSCOPE_VERSION", "").strip() or "0.0.0"


def _parts(version: str) -> tuple[int, ...]:
    """Leading integers of a dotted version; ``1.2.0-beta`` compares as ``1.2.0``."""
    numbers = []
    for piece in version.strip().split("."):
        match = re.match(r"\d+", piece)
        numbers.append(int(match.group()) if match else 0)
    while numbers and numbers[-1] == 0:
        numbers.pop()
    return tuple(numbers)


def is_older(a: str, b: str) -> bool:
    """True if version ``a`` is older than ``b``."""
    return _parts(a) < _parts(b)

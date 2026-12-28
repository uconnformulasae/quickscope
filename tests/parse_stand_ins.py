"""Parse functions the isolation tests point ``isolated.PARSE_TARGET`` at.

A separate module because the parse child imports the target by name, so the
real parser's misbehaviour can be stood in for without a crafted file.

Each takes the bundle destination the real target takes, and ignores it. A
stand-in that did not would raise a ``TypeError`` in the child instead of
misbehaving, and the test would pass without proving anything.
"""

from __future__ import annotations

import os
import time
from pathlib import Path


def crash(path: Path, dest: Path | None = None) -> None:
    """Die the way libxrk's compiled parser dies on a crafted file."""
    os.abort()


def hang(path: Path, dest: Path | None = None) -> None:
    """Keep the parser busy far past the timeout."""
    time.sleep(600)


def echo_name(path: Path, dest: Path | None = None) -> str:
    """Succeed, so a test can tell a working child from a dead one."""
    return path.name


def server_modules(path: Path, dest: Path | None = None) -> list[str]:
    """Which server modules the child loaded. A parse worker must load none."""
    import sys

    return [name for name in ("main", "uvicorn", "fastapi") if name in sys.modules]

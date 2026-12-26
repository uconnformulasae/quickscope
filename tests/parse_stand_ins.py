"""Parse functions the isolation tests point ``isolated.PARSE_TARGET`` at.

A separate module because the parse child imports the target by name, so the
real parser's misbehaviour can be stood in for without a crafted file.
"""

from __future__ import annotations

import os
import time
from pathlib import Path


def crash(path: Path) -> None:
    """Die the way libxrk's compiled parser dies on a crafted file."""
    os.abort()


def hang(path: Path) -> None:
    """Keep the parser busy far past the timeout."""
    time.sleep(600)


def echo_name(path: Path) -> str:
    """Succeed, so a test can tell a working child from a dead one."""
    return path.name


def server_modules(path: Path) -> list[str]:
    """Which server modules the child loaded. A parse worker must load none."""
    import sys

    return [name for name in ("main", "uvicorn", "fastapi") if name in sys.modules]

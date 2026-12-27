"""Parsed sessions kept on disk as Arrow bundles, keyed by the file they came from.

The parse itself costs about a quarter of a second plus a child process, and
nothing about a session file changes between launches, so a backend restart
used to re-parse every session the user reopened. A bundle written once turns
that into a memory map.

The same file is also how the parse child hands its result back: the backend
names the bundle, the child writes it, the backend maps it, and the bundle
stays as the cache entry. One mechanism, so there is no second copy of the
parsed session to keep in step.
"""

from __future__ import annotations

import hashlib
from pathlib import Path

from config import DATA_DIR
from libxrk.base import LogFile

from . import bundle

CACHE_DIR = DATA_DIR / "cache" / "parsed"
_SUFFIX = ".qsarrow"

# Bundles run about 1.4x the size of the .xrk they came from, so this holds
# roughly twenty endurance sessions. Reopening one the cache has dropped costs
# a normal parse, nothing worse.
MAX_CACHE_BYTES = 1024 * 1024 * 1024

# Enough of the file to tell two sessions apart without reading all 33 MB on
# every lookup: an AiM header carries the vehicle, driver, venue and start
# time, and the size and mtime move whenever any byte does.
_SAMPLE_BYTES = 64 * 1024

# Bump when the same bytes should parse to something different -- a change to
# what libxrk_parse does to the log. libxrk's own version rides along, so an
# update that ships a new parser does not serve the old parse back.
_PARSE_REVISION = "1"

_revision: str | None = None


def _parse_revision() -> str:
    """Which parser a bundle came from. Worked out on the first parse, not at
    import: reading package metadata drags in stdlib that a backend serving a
    session it already has in memory never needs."""
    global _revision
    if _revision is None:
        from importlib.metadata import PackageNotFoundError, version

        try:
            _revision = f"{_PARSE_REVISION}.{version('libxrk')}"
        except PackageNotFoundError:
            _revision = f"{_PARSE_REVISION}.unknown"
    return _revision


def _key(path: Path) -> str:
    st = path.stat()
    digest = hashlib.sha256(f"{_parse_revision()}:{st.st_size}:{st.st_mtime_ns}:".encode("ascii"))
    with open(path, "rb") as f:
        digest.update(f.read(_SAMPLE_BYTES))
        if st.st_size > _SAMPLE_BYTES:
            f.seek(max(_SAMPLE_BYTES, st.st_size - _SAMPLE_BYTES))
            digest.update(f.read(_SAMPLE_BYTES))
    return digest.hexdigest()[:32]


def bundle_path(path: Path) -> Path | None:
    """Where ``path``'s bundle belongs, whether or not it has been written.

    None when ``path`` cannot be keyed -- it is gone, or unreadable. Then there
    is nothing to cache and nothing cached, and the parser says why.
    """
    try:
        return CACHE_DIR / f"{_key(path)}{_SUFFIX}"
    except OSError:
        return None


def discard(path: Path) -> None:
    """Drop ``path``'s bundle, if one was written. Call before deleting ``path``."""
    bundle = bundle_path(path)
    if bundle is not None:
        _unlink(bundle)


def load(path: Path) -> LogFile | None:
    """``path``'s parsed session from the cache, or None if it is not there.

    Never raises. A session the cache cannot answer for -- including one whose
    file has gone -- is one to ask the parser about, so the caller still sees
    the real error.
    """
    dest = bundle_path(path)
    if dest is None:
        return None
    try:
        log = bundle.read(dest)
    except bundle.BundleError:
        # A bundle that cannot be read is worse than no bundle: left alone it
        # would be found, rejected and re-parsed on every launch.
        _unlink(dest)
        return None
    except OSError:
        return None
    _touch(dest)
    return log


def sweep(keep: Path | None = None) -> None:
    """Drop part-written bundles, and the coldest whole ones over the budget.

    The gate serializes parses and the backend waits for each one, so a
    part-written bundle is always a child's that died, never a live write.
    """
    try:
        entries = sorted(
            ((p, p.stat()) for p in CACHE_DIR.iterdir() if p.is_file()),
            key=lambda e: e[1].st_mtime_ns,
        )
    except OSError:
        return
    total = 0
    cold: list[tuple[Path, int]] = []
    for p, st in entries:
        if p.suffix == bundle.PARTIAL_SUFFIX:
            _unlink(p)
        elif p.suffix == _SUFFIX:
            total += st.st_size
            if p != keep:
                cold.append((p, st.st_size))
    while total > MAX_CACHE_BYTES and cold:
        victim, size = cold.pop(0)
        if _unlink(victim):
            total -= size


def _unlink(path: Path) -> bool:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        return False  # mapped by a live session on Windows; it goes next time
    return True


def _touch(dest: Path) -> None:
    """Mark a bundle as just used, so the sweep takes the coldest one."""
    try:
        dest.touch()
    except OSError:
        pass

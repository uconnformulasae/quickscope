"""
XRK/XRZ parser selection: AiM DLL primary, libxrk fallback.
"""

from __future__ import annotations

import io
import logging
import os
import sys
import threading
import warnings
from contextlib import contextmanager
from pathlib import Path

from libxrk import aim_xrk
from libxrk.base import LogFile
from services.xrk_export import inflate_xrz_chunks, is_zlib_xrz_payload

from . import aim_dll, bundle, isolated, parse_cache
from .isolated import ParseError
from .libxrk_fixup import normalize_libxrk_timestamps
from .parse_gate import PARSE_GATE, PRIORITY_INTERACTIVE

logger = logging.getLogger("quickscope")


def _parser_override() -> str:
    return os.environ.get("QUICKSCOPE_PARSER", "").strip().lower()


def _packaged_backend() -> bool:
    """PyInstaller-frozen backend shipped inside Electron installers (all platforms)."""
    return bool(getattr(sys, "frozen", False))


class _MutedForThread(io.TextIOBase):
    """``sys.stdout`` stand-in that drops one thread's writes and passes on the rest.

    ``sys.stdout`` is shared by the whole process, and parses run in worker
    threads: swapping in a plain buffer also swallowed whatever any other
    thread printed while a parse was running.
    """

    def __init__(self, target, thread_id: int) -> None:  # noqa: ANN001
        self._target = target
        self._thread_id = thread_id

    def write(self, text: str) -> int:
        # No console at all (windowed build): there is nowhere to pass it on to.
        if self._target is None or threading.get_ident() == self._thread_id:
            return len(text)
        return self._target.write(text)

    def flush(self) -> None:
        if self._target is not None:
            self._target.flush()

    def __getattr__(self, name: str):
        return getattr(self._target, name)


@contextmanager
def _suppress_libxrk_noise():
    """Mute libxrk stdout prints and GPS RuntimeWarnings on fallback path."""
    old_filters = list(warnings.filters)
    warnings.filterwarnings("ignore", category=RuntimeWarning, module=r"libxrk\.gps")
    old_stdout = sys.stdout
    sys.stdout = _MutedForThread(old_stdout, threading.get_ident())
    try:
        yield
    finally:
        sys.stdout = old_stdout
        warnings.filters[:] = old_filters


def _reject_oversized_xrz(path: Path) -> None:
    """Refuse a .xrz that inflates past the cap.

    libxrk inflates .xrz itself with no ceiling, so the only way to stop a
    decompression bomb is to measure the stream before handing the file over.
    Measuring costs one extra inflate, which is cheap beside the parse, and
    keeps libxrk reading the file exactly as it always has.
    """
    with open(path, "rb") as f:
        if not is_zlib_xrz_payload(f.read(2)):
            return
        f.seek(0)
        raw = f.read()
    for _ in inflate_xrz_chunks(raw):
        pass


def libxrk_parse(path: Path) -> LogFile:
    """The libxrk parse itself. Runs in the isolated child, never in the backend."""
    _reject_oversized_xrz(path)
    with _suppress_libxrk_noise():
        log = aim_xrk(str(path))
    return normalize_libxrk_timestamps(log)


def libxrk_parse_to_bundle(path: Path, dest: Path | None = None) -> LogFile | None:
    """What the child runs: parse, then leave the result in ``dest``.

    Returns None once the bundle is written, because then the backend maps it
    instead of taking it down the pipe -- pickling these tables back costs more
    than the parse does. A bundle that cannot be written, or was never asked
    for, is not a failed parse: the log itself comes back and the caller is
    none the wiser. Nor is an empty log cached: that is libxrk reading bytes
    that are not a session, which the upload rejects and deletes.
    """
    log = libxrk_parse(path)
    if dest is None or not log.channels:
        return log
    try:
        bundle.write(log, dest)
    except (OSError, TypeError, ValueError):
        logger.warning("Could not cache the parse of %s", path.name, exc_info=True)
        return log
    return None


def _parse_libxrk(path: Path) -> LogFile:
    cached = parse_cache.load(path)
    if cached is not None:
        logger.info("reused the cached parse of %s", path.name)
        return _as_parse_of(cached, path)

    dest = parse_cache.bundle_path(path)
    handed_back = isolated.run(path, dest=dest)
    if handed_back is not None:  # no bundle: the log came down the pipe
        return handed_back
    try:
        log = bundle.read(dest)
    except bundle.BundleError as exc:
        raise ParseError(f"the parsed form of {path.name} could not be read back") from exc
    parse_cache.sweep(keep=dest)
    return _as_parse_of(log, path)


def _as_parse_of(log: LogFile, path: Path) -> LogFile:
    """Make a bundled log indistinguishable from parsing ``path`` just now.

    libxrk names the log after the file it was handed, and the same session
    reaches the parser under more than one name -- an upload parses a temporary
    file and then renames it.
    """
    log.file_name = str(path)
    return log


def _parse_xrk_unlocked(p: Path) -> LogFile:
    if _packaged_backend():
        log = _parse_libxrk(p)
        logger.info("parsed %s via libxrk (packaged)", p.name)
        return log

    if _parser_override() == "libxrk":
        log = _parse_libxrk(p)
        logger.info("parsed %s via libxrk (forced)", p.name)
        return log

    if sys.platform == "win32" and aim_dll.dll_available():
        try:
            log = aim_dll.parse(p)
            logger.info("parsed %s via aim_dll", p.name)
            return log
        except Exception as exc:
            if _parser_override() == "aim_dll":
                raise
            logger.warning(
                "aim_dll failed for %s: %s; falling back to libxrk",
                p.name,
                exc,
            )

    log = _parse_libxrk(p)
    logger.info("parsed %s via libxrk (fallback)", p.name)
    return log


def parse_xrk(path: str | Path, priority: int = PRIORITY_INTERACTIVE) -> LogFile:
    """
    Parse an XRK/XRZ file using the AiM DLL when available (dev Windows), else libxrk.

    PyInstaller-frozen backends (desktop installers) always use libxrk.

    Env overrides:
      QUICKSCOPE_PARSER=libxrk  — force libxrk
      QUICKSCOPE_PARSER=aim_dll — force DLL (raises on failure)
      AIM_XRK_DLL=<path>        — explicit DLL location

    ``priority``: lower runs first when multiple parses are queued (see parse_gate).
    """
    p = Path(path)
    with PARSE_GATE.hold(priority):
        return _parse_xrk_unlocked(p)

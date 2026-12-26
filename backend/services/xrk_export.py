"""Prepare on-disk session files for user export as uncompressed .xrk."""

from __future__ import annotations

import re
import zlib
from pathlib import Path
from typing import Iterator
from urllib.parse import quote

# Largest .xrk we will inflate out of a .xrz. The longest real session on hand
# is a 33 MB endurance log, so this leaves ample room; XRZ compresses AiM data
# about 1000:1 when it is all one repeated byte, and without a ceiling a 300 KB
# file inflates to 314 MB.
MAX_INFLATED_BYTES = 256 * 1024 * 1024
_INFLATE_CHUNK_BYTES = 1024 * 1024


def is_zlib_xrz_payload(raw: bytes) -> bool:
    """True when ``raw`` looks like zlib-compressed XRZ (see aim-protocol-research)."""
    return len(raw) >= 2 and raw[0] == 0x78 and raw[1] in (0x01, 0x9C, 0xDA)


def inflate_xrz_chunks(raw: bytes) -> Iterator[bytes]:
    """Inflate ``raw`` a chunk at a time, raising ValueError past MAX_INFLATED_BYTES.

    Yielding instead of returning one buffer lets a caller that only needs the
    size (the parser's pre-flight check) stay at one chunk of memory.

    AiM loggers stop writing after a sync flush, so the stream has no final
    block or Adler-32 trailer; strict ``zlib.decompress`` rejects every such
    file even though all the data is present. Corrupt data still raises.
    """
    inflater = zlib.decompressobj()
    data = raw
    total = 0
    while data:
        try:
            chunk = inflater.decompress(data, _INFLATE_CHUNK_BYTES)
        except zlib.error as exc:
            raise ValueError("Failed to decompress XRZ file") from exc
        total += len(chunk)
        if total > MAX_INFLATED_BYTES:
            raise ValueError(
                f"XRZ file inflates past {MAX_INFLATED_BYTES // (1024 * 1024)} MB"
            )
        yield chunk
        if inflater.eof:
            return
        data = inflater.unconsumed_tail


def quickscope_export_basename(
    stored_filename: str | None,
    aim_session_id: str | None = None,
) -> str:
    """Filesystem-safe export base matching QuickScope's session list label."""
    label = (aim_session_id or "").strip()
    if not label and stored_filename:
        label = Path(stored_filename).name
    if not label:
        return "export"
    lower = label.lower()
    if lower.endswith(".xrk") or lower.endswith(".xrz"):
        label = Path(label).stem
    safe = re.sub(r"[^\w\-.]", "_", label)
    return safe or "export"


def content_disposition(filename: str) -> str:
    """``Content-Disposition`` for a download named ``filename``.

    HTTP headers are Latin-1 only, so a non-ASCII name goes in the RFC 5987
    ``filename*`` parameter with an ASCII fallback beside it.
    """
    fallback = "".join(c if c.isascii() and c.isprintable() and c not in '"\\' else "_" for c in filename)
    header = f'attachment; filename="{fallback}"'
    if fallback != filename:
        header += f"; filename*=UTF-8''{quote(filename, safe='')}"
    return header


def export_xrk_filename(
    stored_filename: str | None,
    aim_session_id: str | None = None,
) -> str:
    """Download name for export — always ``.xrk``, never ``.xrz``."""
    return f"{quickscope_export_basename(stored_filename, aim_session_id)}.xrk"


def read_xrk_export_bytes(
    local_path: Path,
    stored_filename: str | None = None,
    aim_session_id: str | None = None,
) -> tuple[bytes, str]:
    """Return uncompressed XRK bytes and a ``.xrk`` filename for Content-Disposition."""
    name = export_xrk_filename(stored_filename or local_path.name, aim_session_id)
    raw = local_path.read_bytes()

    is_xrz = local_path.suffix.lower() == ".xrz" or is_zlib_xrz_payload(raw)
    if not is_xrz:
        return raw, name

    return _decompress_xrz(raw), name


def _decompress_xrz(raw: bytes) -> bytes:
    data = b"".join(inflate_xrz_chunks(raw))
    if not data:
        raise ValueError("Failed to decompress XRZ file: no data")
    return data

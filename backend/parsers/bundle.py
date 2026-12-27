"""A parsed session as one Arrow IPC file the reader memory-maps.

A ``LogFile`` holds one Arrow table per channel -- a hundred of them in a real
session -- and each carries its own schema, so no single IPC stream can hold
them all. This writes each table as its own stream into one file and records
the byte ranges in a manifest at the end, which is the least that keeps every
table's buffers contiguous and aligned.

Reading maps the file instead of copying it: the tables point straight at the
mapping, which the Arrow buffers keep alive, and a channel nobody opens is
never faulted in. That is what makes the file cheap enough to use both for the
parse child's hand-back and as the on-disk cache (see ``parse_cache``).
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any

import pyarrow as pa
from libxrk.base import LogFile

# What an interrupted write leaves behind, for whoever sweeps the directory.
PARTIAL_SUFFIX = ".part"

_MAGIC = b"QSARROW1"
_FOOTER_BYTES = len(_MAGIC) + 8  # manifest offset, then the magic again

# Arrow wants its buffers 64-byte aligned to read them without copying, and a
# memory map starts on a page boundary, so a stream placed at a multiple of 64
# is aligned in memory too.
_ALIGN = 64


class BundleError(Exception):
    """The file is not a readable bundle."""


def _pad_to_align(sink: pa.NativeFile) -> int:
    padding = (-sink.tell()) % _ALIGN
    if padding:
        sink.write(b"\0" * padding)
    return sink.tell()


def _write_table(sink: pa.NativeFile, table: pa.Table) -> list[int]:
    offset = _pad_to_align(sink)
    with pa.ipc.new_stream(sink, table.schema) as writer:
        writer.write_table(table)
    return [offset, sink.tell() - offset]


def serialize(log: LogFile) -> pa.Buffer:
    """``log`` as bundle bytes.

    Built in memory and written out in one go: an IPC writer aimed straight at
    a file emits many small writes, which costs several times more than the
    whole 47 MB write does.
    """
    sink = pa.BufferOutputStream()
    sink.write(_MAGIC)
    channels = [[name, *_write_table(sink, table)] for name, table in log.channels.items()]
    manifest: dict[str, Any] = {
        "channels": channels,
        "laps": _write_table(sink, log.laps) if log.laps is not None else None,
        "metadata": log.metadata,
        "file_name": log.file_name,
    }
    # Raises TypeError for metadata JSON cannot hold, which is the caller's
    # signal to hand the log back the slow way rather than cache something
    # that would come back altered.
    body = json.dumps(manifest).encode("utf-8")
    offset = sink.tell()
    sink.write(body)
    sink.write(offset.to_bytes(8, "little"))
    sink.write(_MAGIC)
    return sink.getvalue()


def write(log: LogFile, dest: Path) -> None:
    """Put ``log`` in ``dest``, through a temporary file beside it.

    Never written in place: a reader has ``dest`` mapped, and truncating a
    mapping underneath it is a bus error, not an error the backend can catch.
    """
    dest.parent.mkdir(parents=True, exist_ok=True)
    payload = serialize(log)
    fd, tmp = tempfile.mkstemp(dir=dest.parent, prefix=dest.name, suffix=PARTIAL_SUFFIX)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(memoryview(payload))
        os.replace(tmp, dest)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def read(path: Path) -> LogFile:
    """The ``LogFile`` in ``path``, with its tables mapped rather than copied."""
    try:
        buffer = pa.memory_map(str(path), "rb").read_buffer()
    except (OSError, pa.ArrowIOError) as exc:
        raise BundleError(f"cannot map {path.name}") from exc

    size = len(buffer)
    if size < len(_MAGIC) + _FOOTER_BYTES or buffer[:len(_MAGIC)].to_pybytes() != _MAGIC:
        raise BundleError(f"{path.name} is not a bundle")
    if buffer[size - len(_MAGIC):].to_pybytes() != _MAGIC:
        raise BundleError(f"{path.name} was not written to the end")

    footer = size - _FOOTER_BYTES
    offset = int.from_bytes(buffer[footer:footer + 8].to_pybytes(), "little")
    if not 0 < offset <= footer:
        raise BundleError(f"{path.name} has no usable manifest")

    try:
        manifest = json.loads(buffer.slice(offset, footer - offset).to_pybytes())
        channels = {
            name: pa.ipc.open_stream(buffer.slice(start, length)).read_all()
            for name, start, length in manifest["channels"]
        }
        laps = (
            pa.ipc.open_stream(buffer.slice(*manifest["laps"])).read_all()
            if manifest["laps"] is not None
            else None
        )
        return LogFile(channels, laps, manifest["metadata"], manifest["file_name"])
    # Anything the manifest says that the file does not bear out: a short
    # stream, an offset past the end, a table that will not open. All of it is
    # one answer -- this file cannot be trusted -- so nothing narrower helps.
    except (OSError, ValueError, KeyError, TypeError, IndexError) as exc:
        raise BundleError(f"{path.name} is damaged") from exc

"""SHA-256 of session files. A session's identity is the hash of its bytes."""

from __future__ import annotations

import hashlib
from pathlib import Path


class StreamHasher:
    """Hash bytes as they stream past (an upload being written, a download arriving)."""

    def __init__(self) -> None:
        self._h = hashlib.sha256()

    def update(self, chunk: bytes) -> None:
        self._h.update(chunk)

    def hexdigest(self) -> str:
        return self._h.hexdigest()


def sha256_file(path: Path, chunk_size: int = 1 << 20) -> str:
    """Lowercase hex SHA-256 of ``path``, read in one streaming pass."""
    hasher = StreamHasher()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(chunk_size), b""):
            hasher.update(chunk)
    return hasher.hexdigest()

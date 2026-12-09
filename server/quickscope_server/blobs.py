"""Where session files live: an S3-compatible bucket, or a folder on the server's own disk."""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import shutil
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator, Protocol

import boto3
from botocore.client import Config
from botocore.exceptions import ClientError

from quickscope_server.config import Settings

PREFIX = "blobs/"


def make_blob_store(settings: Settings) -> "BlobStore":
    return DiskBlobStore(settings.files_dir) if settings.files_dir else S3BlobStore(settings)


class BlobStore(Protocol):
    def exists(self, sha: str) -> bool: ...
    def put_file(self, sha: str, path: Path) -> None: ...
    def presigned_get_url(self, sha: str, expires_s: int = 300) -> str: ...
    def delete(self, sha: str) -> None: ...
    def list_blobs(self) -> Iterator[tuple[str, datetime]]: ...


class S3BlobStore:
    """Immutable files keyed ``blobs/<sha256>``. Works with any S3-compatible service."""

    def __init__(self, settings: Settings) -> None:
        self._bucket = settings.s3_bucket
        self._s3 = boto3.client(
            "s3",
            endpoint_url=settings.s3_endpoint_url,
            aws_access_key_id=settings.s3_access_key,
            aws_secret_access_key=settings.s3_secret_key,
            region_name=settings.s3_region,
            config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
        )

    @staticmethod
    def _key(sha: str) -> str:
        return f"{PREFIX}{sha}"

    def exists(self, sha: str) -> bool:
        try:
            self._s3.head_object(Bucket=self._bucket, Key=self._key(sha))
            return True
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
                return False
            raise

    def put_file(self, sha: str, path: Path) -> None:
        self._s3.upload_file(str(path), self._bucket, self._key(sha))

    def presigned_get_url(self, sha: str, expires_s: int = 300) -> str:
        return self._s3.generate_presigned_url(
            "get_object", Params={"Bucket": self._bucket, "Key": self._key(sha)}, ExpiresIn=expires_s,
        )

    def delete(self, sha: str) -> None:
        self._s3.delete_object(Bucket=self._bucket, Key=self._key(sha))

    def list_blobs(self) -> Iterator[tuple[str, datetime]]:
        for page in self._s3.get_paginator("list_objects_v2").paginate(Bucket=self._bucket, Prefix=PREFIX):
            for obj in page.get("Contents", []):
                yield obj["Key"][len(PREFIX):], obj["LastModified"]


class DiskBlobStore:
    """Immutable files at ``<root>/blobs/<sha256>``.

    Downloads work like S3's: the link is good for a few minutes and needs no token,
    because it carries an HMAC of the file and the expiry. The signing key is kept
    next to the files, so links survive a restart.
    """

    def __init__(self, root: str | Path) -> None:
        self._dir = Path(root) / "blobs"
        self._dir.mkdir(parents=True, exist_ok=True)
        self._key = self._load_key(Path(root) / ".signing-key")

    @staticmethod
    def _load_key(path: Path) -> bytes:
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            pass
        else:
            with os.fdopen(fd, "wb") as out:
                out.write(secrets.token_bytes(32))
        key = path.read_bytes()
        if len(key) < 32:
            raise RuntimeError(f"{path} is damaged; delete it and restart")
        return key

    def path(self, sha: str) -> Path:
        return self._dir / sha

    def exists(self, sha: str) -> bool:
        return self.path(sha).is_file()

    def put_file(self, sha: str, path: Path) -> None:
        # Copy beside the final name, then rename: a file is either whole or absent.
        fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=self._dir)
        try:
            with os.fdopen(fd, "wb") as out, open(path, "rb") as src:
                shutil.copyfileobj(src, out)
                out.flush()
                os.fsync(out.fileno())
            os.replace(tmp, self.path(sha))
        finally:
            Path(tmp).unlink(missing_ok=True)

    def _sign(self, sha: str, expires: str) -> str:
        return hmac.new(self._key, f"{sha}:{expires}".encode(), hashlib.sha256).hexdigest()

    def presigned_get_url(self, sha: str, expires_s: int = 300) -> str:
        """A path on this server; the route makes it a full address."""
        expires = str(int(time.time()) + expires_s)
        return f"/v1/files/{sha}?expires={expires}&sig={self._sign(sha, expires)}"

    def link_is_good(self, sha: str, expires: str, sig: str) -> bool:
        if not hmac.compare_digest(self._sign(sha, expires).encode(), sig.encode()):
            return False
        return time.time() <= int(expires)      # signed by us, so it is a number

    def delete(self, sha: str) -> None:
        self.path(sha).unlink(missing_ok=True)

    def list_blobs(self) -> Iterator[tuple[str, datetime]]:
        for path in self._dir.iterdir():
            if not path.name.startswith("."):
                yield path.name, datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)

"""Where session files live: an S3-compatible bucket (Cloudflare R2 in production)."""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Iterator, Protocol

import boto3
from botocore.client import Config
from botocore.exceptions import ClientError

from quickscope_server.config import Settings

PREFIX = "blobs/"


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

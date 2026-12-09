"""Server settings, read once from the environment."""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Mapping, Optional

from quickscope_server import __version__


class ConfigError(RuntimeError):
    """A setting is missing or unusable; the message names the variable."""


@dataclass(frozen=True)
class Settings:
    database_url: str
    s3_bucket: str = ""
    s3_access_key: str = ""
    s3_secret_key: str = ""
    files_dir: Optional[str] = None        # set: keep files on this disk instead of S3
    s3_endpoint_url: Optional[str] = None
    s3_region: str = "auto"
    max_blob_bytes: int = 256 * 1024 * 1024
    min_client_version: str = "0.0.0"
    token_ttl_days: int = 90
    server_version: str = __version__
    upload_tmp_dir: Optional[str] = None
    cas_server_url: str = "https://login.uconn.edu/cas"


_S3_REQUIRED = {
    "S3_BUCKET": "s3_bucket",
    "S3_ACCESS_KEY": "s3_access_key",
    "S3_SECRET_KEY": "s3_secret_key",
}


def _positive_int(env: Mapping[str, str], name: str, default: int) -> int:
    raw = env.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except ValueError:
        raise ConfigError(f"{name} must be a whole number, got {raw!r}") from None
    if value <= 0:
        raise ConfigError(f"{name} must be greater than zero, got {value}")
    return value


def _https_url(env: Mapping[str, str], name: str, default: str) -> str:
    raw = (env.get(name) or "").strip() or default
    if not raw.startswith("https://") or len(raw) <= len("https://"):
        raise ConfigError(f"{name} must be an https:// address, got {raw!r}")
    return raw.rstrip("/")


def load_settings(env: Mapping[str, str] = os.environ) -> Settings:
    files_dir = (env.get("FILES_DIR") or "").strip() or None
    required = {"DATABASE_URL": "database_url", **({} if files_dir else _S3_REQUIRED)}
    values = {}
    for var, field in required.items():
        raw = (env.get(var) or "").strip()
        if not raw:
            raise ConfigError(f"{var} is required")
        values[field] = raw
    return Settings(
        **values,
        files_dir=files_dir,
        s3_endpoint_url=(env.get("S3_ENDPOINT_URL") or "").strip() or None,
        s3_region=(env.get("S3_REGION") or "").strip() or "auto",
        max_blob_bytes=_positive_int(env, "MAX_BLOB_BYTES", 256 * 1024 * 1024),
        min_client_version=(env.get("MIN_CLIENT_VERSION") or "").strip() or "0.0.0",
        token_ttl_days=_positive_int(env, "TOKEN_TTL_DAYS", 90),
        upload_tmp_dir=(env.get("UPLOAD_TMP_DIR") or "").strip() or None,
        cas_server_url=_https_url(env, "CAS_SERVER_URL", "https://login.uconn.edu/cas"),
    )

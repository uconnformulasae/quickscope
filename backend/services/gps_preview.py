"""
Per-session GPS thumbnail preview.

Extracts the GPS track from a session's .xrk file, downsamples it to a small
fixed-size point list, and normalizes the coordinates into a 0..1 unit
square. The frontend can render this directly as an SVG polyline next to
each session row without ever fetching the full GPS data.

Cached on disk keyed by session_id, so restarts do not re-parse unchanged
files.
"""

from __future__ import annotations

import json
import logging
import math
import os
import uuid
from pathlib import Path
from typing import Any, Optional, TypedDict

import numpy as np

from parsers.parse_gate import PRIORITY_PREVIEW
from services import session_store
from services.session_cache import file_fingerprint, session_cache
from state import gps_channel_names, parse_file

logger = logging.getLogger(__name__)


PREVIEW_POINTS = 96
"""Target downsampled point count for the thumbnail polyline."""


class GPSPreview(TypedDict):
    points: list[list[float]]   # [[x, y], ...] in 0..1 normalized coords (y inverted for SVG)
    bounds: dict                # {"minLat": ..., "maxLat": ..., "minLon": ..., "maxLon": ...}
    pointCount: int             # original (pre-downsample) valid-fix count


def evict(session_id: str) -> None:
    """Delete a session's cached preview."""
    try:
        _disk_cache_path(session_id).unlink(missing_ok=True)
    except OSError:
        pass


def _disk_cache_dir() -> Path:
    d = session_store.DATA_DIR / "cache" / "gps_preview"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _disk_cache_path(session_id: str) -> Path:
    safe = session_id.replace("/", "_").replace("\\", "_")
    return _disk_cache_dir() / f"{safe}.json"


def _try_read_disk_cache(session_id: str, p: Path) -> tuple[bool, Optional[GPSPreview]]:
    path = _disk_cache_path(session_id)
    if not path.is_file():
        return False, None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        mtime_ns, size = file_fingerprint(p)
        if raw.get("mtime_ns") != mtime_ns or raw.get("size") != size:
            return False, None
        return True, raw.get("preview")
    except (json.JSONDecodeError, OSError, AttributeError):  # AttributeError: JSON that isn't an object
        logger.warning("Ignoring corrupt GPS preview cache %s", path)
        return False, None


def _write_disk_cache(session_id: str, p: Path, preview: Optional[GPSPreview]) -> None:
    mtime_ns, size = file_fingerprint(p)
    payload: dict[str, Any] = {
        "mtime_ns": mtime_ns,
        "size": size,
        "preview": preview,
    }
    dest = _disk_cache_path(session_id)
    tmp = dest.with_name(f"{dest.name}.{uuid.uuid4().hex}.tmp")
    try:
        tmp.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(tmp, dest)
    except OSError:
        logger.exception("Failed to write GPS preview cache for %s", session_id)
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _span_m(min_lat: float, max_lat: float, min_lon: float, max_lon: float) -> tuple[float, float]:
    """
    Return (lon_span_m, lat_span_m). Used to keep the thumbnail's aspect ratio
    correct: longitude degrees compress as latitude moves away from the equator.
    """
    mid_lat = (min_lat + max_lat) / 2
    lat_m = (max_lat - min_lat) * 111_320.0
    lon_m = (max_lon - min_lon) * 111_320.0 * math.cos(math.radians(mid_lat))
    return lon_m, lat_m


def _downsample(values: list[tuple[float, float]], target: int) -> list[tuple[float, float]]:
    if len(values) <= target:
        return values
    step = len(values) / target
    return [values[int(i * step)] for i in range(target)]


def _preview_from_log(log) -> Optional[GPSPreview]:
    channels = log.channels
    lat_name, lon_name = gps_channel_names(channels)
    if not lat_name or not lon_name:
        return None

    # Vectorised over the Arrow buffers: thumbnails cover tens of thousands
    # of fixes, far too many for a per-row Python loop.
    lats = channels[lat_name][lat_name].to_numpy().astype(np.float64)
    lons = channels[lon_name][lon_name].to_numpy().astype(np.float64)
    n = min(len(lats), len(lons))
    lats, lons = lats[:n], lons[:n]
    mask = (
        np.isfinite(lats)
        & np.isfinite(lons)
        & (np.abs(lats) > 0.1)
        & (np.abs(lons) > 0.1)
    )
    lats, lons = lats[mask], lons[mask]
    if len(lats) < 4:
        return None
    valid: list[tuple[float, float]] = list(zip(lats.tolist(), lons.tolist()))

    min_lat = float(lats.min())
    max_lat = float(lats.max())
    min_lon = float(lons.min())
    max_lon = float(lons.max())
    lat_span = max_lat - min_lat
    lon_span = max_lon - min_lon
    if lat_span < 1e-7 or lon_span < 1e-7:
        return None

    lon_m, lat_m = _span_m(min_lat, max_lat, min_lon, max_lon)
    span_m = max(lon_m, lat_m)
    if span_m <= 0:
        return None

    downsampled = _downsample(valid, PREVIEW_POINTS)

    def _normalize(la: float, lo: float) -> tuple[float, float]:
        x_m = (lo - min_lon) * 111_320.0 * math.cos(math.radians((min_lat + max_lat) / 2))
        y_m = (la - min_lat) * 111_320.0
        cx = (span_m - lon_m) / 2
        cy = (span_m - lat_m) / 2
        x = (x_m + cx) / span_m
        y = 1.0 - (y_m + cy) / span_m
        return x, y

    points = [list(_normalize(la, lo)) for la, lo in downsampled]
    return {
        "points": points,
        "bounds": {
            "minLat": min_lat,
            "maxLat": max_lat,
            "minLon": min_lon,
            "maxLon": max_lon,
        },
        "pointCount": len(valid),
    }


def warm_from_log(session_id: str, local_path: str | Path, log) -> None:
    """Persist a GPS preview after an interactive parse (upload / pull)."""
    p = Path(local_path)
    if not p.is_file():
        return
    _write_disk_cache(session_id, p, _preview_from_log(log))


def compute_preview(local_path: str | Path, session_id: str) -> Optional[GPSPreview]:
    p = Path(local_path)
    if not p.exists():
        return None

    hit, disk_preview = _try_read_disk_cache(session_id, p)
    if hit:
        return disk_preview

    # Marked as having no preview before the parse, not after: a file that
    # takes the whole backend down with it would otherwise be re-parsed on
    # every launch, from the session list, forever. The cost is that quitting
    # mid-thumbnail leaves that one session without a thumbnail until its file
    # changes.
    _write_disk_cache(session_id, p, None)

    try:
        cached = session_cache.get_valid(session_id, p)
        log = cached[0] if cached is not None else parse_file(p, priority=PRIORITY_PREVIEW)
    except Exception:
        logger.exception("Failed to parse %s for GPS preview", p)
        return None

    preview = _preview_from_log(log)
    _write_disk_cache(session_id, p, preview)
    return preview

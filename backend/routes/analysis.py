"""Analysis routes — upload, channel data, laps, GPS, export, derived channels."""

import asyncio
import os
import time
import uuid

import numpy as np

from fastapi import APIRouter, UploadFile, File, Query, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from parsers.isolated import ParseError
from sanitize import (
    InvalidInput, clean_text, is_finite_number, sanitize_filename,
    validate_channel_payload,
)
from routes.sessions import parsed_session
from services import (
    session_store, lap_detection, upload_log, gps_preview, derived_eval,
    binary_arrays,
)
from services.csv_export import parse_export_query, streaming_csv_response
from state import (
    state, logger,
    parse_file, extract_session_info,
    channel_meta, channel_data, channel_arrays, channel_columns, gps_channel_names,
)

router = APIRouter(prefix="/api")


class _NotAnXrkFile(Exception):
    pass


# Largest XRK/XRZ accepted. Real endurance logs are tens of MB; the cap only
# stops a runaway or hostile upload from filling the disk.
MAX_UPLOAD_BYTES = int(os.environ.get("QUICKSCOPE_MAX_UPLOAD_MB", "1024")) * 1024 * 1024
_UPLOAD_CHUNK_BYTES = 1024 * 1024


class _UploadTooLarge(Exception):
    pass


async def _save_upload(file: UploadFile, tmp_dest) -> int:
    """Stream the upload to ``tmp_dest``; raise _UploadTooLarge past the cap."""
    size = 0
    try:
        with open(tmp_dest, "wb") as out:
            while chunk := await file.read(_UPLOAD_CHUNK_BYTES):
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    raise _UploadTooLarge()
                out.write(chunk)
    except BaseException:
        tmp_dest.unlink(missing_ok=True)
        raise
    return size


# ─── Upload ──────────────────────────────────────────────────────────────────

@router.post("/upload")
async def upload_file(
    request: Request,
    file: UploadFile = File(...),
):
    started = time.monotonic()
    client_ip = request.client.host if request.client else "?"
    user_agent = request.headers.get("user-agent", "")[:200]
    # Logged and echoed as-is otherwise: strip control characters and bound it.
    raw_filename = clean_text(file.filename or "", max_len=255, truncate=True)

    def record(status: upload_log.UploadStatus, name: str, size: int = 0, error: str | None = None) -> None:
        upload_log.record(
            filename=name, size=size, duration_s=time.monotonic() - started,
            client_ip=client_ip, user_agent=user_agent, status=status, error=error,
        )

    if not raw_filename or not raw_filename.lower().endswith((".xrk", ".xrz")):
        record("upload_failed", raw_filename, error="invalid extension")
        raise HTTPException(400, "Only .xrk/.xrz files are supported")

    try:
        filename = sanitize_filename(raw_filename)
    except ValueError:
        record("upload_failed", raw_filename, error="invalid filename")
        raise HTTPException(400, "Invalid filename")

    # A re-upload replaces the stored session. Reuse its exact filename so a
    # case-variant name ("A.xrk" over "a.xrk") can't leave the index pointing
    # at one spelling and the file under another.
    existing = session_store.find_by_filename(filename)
    if existing:
        filename = existing["filename"]

    dest = session_store.session_file_path(filename)
    dest.parent.mkdir(parents=True, exist_ok=True)
    # Keep the real extension last: the AiM DLL may pick the format from it.
    tmp_dest = dest.with_name(f".upload-{uuid.uuid4().hex}-{dest.name}")
    try:
        size = await _save_upload(file, tmp_dest)
    except _UploadTooLarge:
        record("upload_failed", filename, MAX_UPLOAD_BYTES, "file too large")
        raise HTTPException(413, f"File is larger than {MAX_UPLOAD_BYTES // (1024 * 1024)} MB")

    # Parse before replacing: a bad re-upload must not destroy the stored session file.
    try:
        log = await asyncio.to_thread(parse_file, tmp_dest)
        # libxrk returns an empty log for bytes that aren't an XRK file instead of raising.
        if not log.channels:
            raise _NotAnXrkFile("file contains no channels")
        os.replace(tmp_dest, dest)
    except Exception as exc:
        tmp_dest.unlink(missing_ok=True)
        logger.exception("Failed to parse uploaded file")
        record("parse_failed", filename, size, str(exc)[:200])
        if isinstance(exc, _NotAnXrkFile):
            raise HTTPException(400, "Not a valid XRK/XRZ file")
        if isinstance(exc, ParseError):
            # The file beat the parser (fault, timeout, oversized .xrz): the
            # upload is at fault, not the backend, so this is not a 500.
            raise HTTPException(422, "Could not read this XRK/XRZ file")
        raise HTTPException(500, "Failed to parse file")

    info = await asyncio.to_thread(extract_session_info, log)
    meta = info["metadata"]

    fields = dict(
        local_path=str(dest),
        track_name=meta.get("venue", ""),
        driver_name=meta.get("driver", ""),
        vehicle_name=meta.get("vehicle", ""),
        recorded_at=info["recordedAt"],
        duration_s=info["durationMs"] / 1000,
        lap_count=info["lapCount"],
    )
    # Looked up again and added under one lock: two uploads of the same new
    # name finishing together must end up as one session, not two entries
    # for one file.
    entry, created = session_store.get_or_add_session(
        filename=filename, source="manual_upload", **fields,
    )
    if not created:
        # The file under this name was just replaced: describe the new log.
        # A device-pulled session keeps the logger's date, which load_session
        # treats as authoritative over the file's own date fields.
        if entry.get("source") == "aim_device" and entry.get("recorded_at"):
            fields.pop("recorded_at")
        entry = session_store.update_session(entry["id"], **fields) or entry
    state.activate(entry["id"], log, filename, dest)

    try:
        await asyncio.to_thread(gps_preview.warm_from_log, entry["id"], dest, log)
    except Exception:
        logger.exception("Failed to warm GPS preview cache for %s", filename)

    record("ok", filename, size)
    logger.info(
        "upload ok: %s (%d bytes in %.2fs from %s)",
        filename, size, time.monotonic() - started, client_ip,
    )
    return {**info, "sessionId": entry["id"]}


@router.get("/uploads/log")
def get_upload_log():
    """Recent uploads, newest first. In-memory only — clears on restart."""
    return {"entries": upload_log.list_recent()}


# ─── Channel Data ────────────────────────────────────────────────────────────

# These routes are plain ``def`` on purpose: FastAPI runs them in its thread
# pool, so converting a large session never stalls the event loop that also
# carries the live WebSocket and the device keep-alive.
#
# Routes that return sample arrays build their JSONResponse directly: the
# arrays hold only ints and finite floats, and FastAPI's jsonable_encoder
# walk over every sample costs more than encoding them.

def _active_log():
    log = state.log
    if log is None:
        raise HTTPException(400, "No file loaded")
    return log


def _log_for(session_id: str | None):
    """The parsed log a data request is about.

    The UI names the session it is showing. Without that, every window read
    whichever session was loaded last -- in any window. A request with no id
    (older clients, scripts) still gets the active session.
    """
    if not session_id or session_id == state.session_id:
        return _active_log()
    return parsed_session(session_id, parse_file)[1]


@router.get("/channels")
def get_channels(session_id: str | None = Query(None)):
    return {"channels": extract_session_info(_log_for(session_id))["channels"]}


@router.get("/data")
def get_channel_data(
    request: Request, channels: str = Query(...), session_id: str | None = Query(None),
):
    log = _log_for(session_id)
    names = [n.strip() for n in channels.split(",") if n.strip()]
    present = [name for name in names if name in log.channels]

    if binary_arrays.wants_binary(request):
        # Timestamps then values per channel, in the order the query lists them.
        arrays = []
        for name in present:
            arrays.extend(channel_columns(name, log.channels[name]))
        return binary_arrays.response({"names": present}, arrays)

    return JSONResponse({
        name: channel_data(name, log.channels[name], drop_gaps=True)
        for name in present
    })


# ─── Laps & GPS ──────────────────────────────────────────────────────────────

@router.get("/laps")
def get_laps(session_id: str | None = Query(None)):
    laps, source = lap_detection.detect_laps(_log_for(session_id))
    return {"laps": laps, "source": source}


def _gps_track(log) -> tuple[dict[str, np.ndarray], str] | None:
    """``({"timestamps", "lat", "lon", "speed"?}, speed_units)``, or None with no trail."""
    ch = log.channels
    lat_name, lon_name = gps_channel_names(ch)
    speed_name = next((n for n in ch if "gps" in n.lower() and "speed" in n.lower()), None)

    if not lat_name or not lon_name:
        return None

    ts, lat = channel_arrays(lat_name, ch[lat_name])
    _, lon = channel_arrays(lon_name, ch[lon_name])
    n = min(len(ts), len(lat), len(lon))
    ts, lat, lon = ts[:n], lat[:n], lon[:n]

    # NaN (a dropout) fails both comparisons, so it is dropped here too.
    with np.errstate(invalid="ignore"):
        valid = (np.abs(lat) > 0.1) & (np.abs(lon) > 0.1)
    if not valid.any():
        return None

    cols = {"timestamps": ts[valid], "lat": lat[valid], "lon": lon[valid]}
    units = ""
    if speed_name:
        # Match speed to the fix by time: the speed channel can run at a different rate.
        sts, svals = channel_columns(speed_name, ch[speed_name])
        cols["speed"] = (
            np.interp(cols["timestamps"], sts, svals) if len(sts)
            else np.zeros(len(cols["timestamps"]))
        )
        units = channel_meta(speed_name, ch[speed_name])["units"]
    return cols, units


@router.get("/gps")
def get_gps(request: Request, session_id: str | None = Query(None)):
    """GPS trail in session time -- the same clock as every other channel, so
    the map cursor lines up with the chart even when GPS starts late."""
    track = _gps_track(_log_for(session_id))

    if binary_arrays.wants_binary(request):
        if track is None:
            return binary_arrays.response({"gps": None}, [])
        cols, units = track
        # Arrays in _gps_track's key order: timestamps, lat, lon, speed if any.
        meta = {"hasSpeed": "speed" in cols, "speedUnits": units}
        return binary_arrays.response({"gps": meta}, list(cols.values()))

    if track is None:
        return JSONResponse({"gps": None})
    cols, units = track
    return JSONResponse({"gps": {
        "timestamps": cols["timestamps"].tolist(),
        "lat": cols["lat"].tolist(),
        "lon": cols["lon"].tolist(),
        # null (not zeros) when the session has no GPS speed channel; units let
        # the client convert the trail colours.
        "speed": cols["speed"].tolist() if "speed" in cols else None,
        "speedUnits": units,
    }})


# ─── Export ──────────────────────────────────────────────────────────────────

@router.get("/export")
def export_csv(channels: str = Query(...), convert: str | None = Query(None)):
    """``convert`` (optional) is JSON ``{name: {"unit", "scale", "offset"}}``:
    the client's display-unit conversion, applied as ``value * scale + offset``."""
    log = _active_log()

    try:
        names, conversions = parse_export_query(channels, convert)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    entry = session_store.get_session(state.session_id) if state.session_id else None
    aim_session_id = entry.get("aim_session_id") if entry else None

    try:
        return streaming_csv_response(
            log, state.filename, names, aim_session_id=aim_session_id,
            conversions=conversions,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


# ─── Derived Channels ───────────────────────────────────────────────────────

_MAX_EXPRESSION_LEN = 50_000
_EVAL_TIMEOUT_SECONDS = 10


class DerivedChannelRequest(BaseModel):
    expression: str
    channels: dict  # { channelName: { timestamps: [...], values: [...] } }


@router.post("/derived/evaluate")
def evaluate_derived_channel(body: DerivedChannelRequest):
    """
    Evaluate a Python expression against channel data.
    The expression receives: channels (dict), np (numpy), math, interpolate(ch, t).
    Must assign result = { 'timestamps': [...], 'values': [...] }.
    Scripts are restricted — see services/derived_eval.py.
    """
    if len(body.expression) > _MAX_EXPRESSION_LEN:
        raise HTTPException(400, f"Expression too long (max {_MAX_EXPRESSION_LEN} characters)")
    try:
        validate_channel_payload(body.channels)
    except InvalidInput as e:
        raise HTTPException(400, str(e))

    try:
        local_vars = derived_eval.run(body.expression, body.channels, timeout=_EVAL_TIMEOUT_SECONDS)
    except derived_eval.ScriptRejected as e:
        raise HTTPException(400, str(e))
    except TimeoutError:
        raise HTTPException(400, f"Script timed out after {_EVAL_TIMEOUT_SECONDS} seconds")
    except Exception as e:
        raise HTTPException(400, f"Execution error: {type(e).__name__}: {e}")

    result = local_vars.get("result")
    if result is None:
        raise HTTPException(400, "Script must assign a 'result' variable with { 'timestamps': [...], 'values': [...] }")

    if not isinstance(result, dict) or "timestamps" not in result or "values" not in result:
        raise HTTPException(400, "result must be a dict with 'timestamps' and 'values' keys")

    ts_out = result["timestamps"]
    vals_out = result["values"]

    if hasattr(ts_out, "tolist"):
        ts_out = ts_out.tolist()
    if hasattr(vals_out, "tolist"):
        vals_out = vals_out.tolist()

    if not isinstance(ts_out, (list, tuple)) or not isinstance(vals_out, (list, tuple)):
        raise HTTPException(400, "result 'timestamps' and 'values' must be lists or arrays")
    if len(ts_out) != len(vals_out):
        raise HTTPException(400, "timestamps and values must have the same length")

    clean_ts = []
    clean_vals = []
    for t, v in zip(ts_out, vals_out):
        if is_finite_number(t) and is_finite_number(v):
            clean_ts.append(float(t))
            clean_vals.append(float(v))

    return JSONResponse({"timestamps": clean_ts, "values": clean_vals})

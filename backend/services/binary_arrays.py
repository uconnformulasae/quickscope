"""Opt-in binary encoding for the sample arrays the analysis routes return.

Encoding a whole session as JSON spends almost all its time turning float64s
into decimal text that the client turns straight back into float64s. A client that asks for this format instead gets the same
numbers as raw buffers, which costs no formatting at all.

Layout:

    uint32  little-endian length of the header
    header  UTF-8 JSON: {"v": 1, "counts": [...], "meta": {...}}
    zeros   padding to the next 8-byte boundary
    arrays  little-endian float64, back to back, in the header's ``counts`` order

The padding keeps every array 8-byte aligned, so a browser can view the body as
``Float64Array`` without copying it. ``meta`` is the route's own description of
what the arrays are.

Clients ask for it by naming ``MEDIA_TYPE`` in ``Accept``. Everyone else, a bare
``*/*`` included, still gets the JSON body byte for byte.
"""

import json
import struct

import numpy as np
from fastapi import Request
from fastapi.responses import Response

MEDIA_TYPE = "application/vnd.quickscope.arrays+binary"
FORMAT_VERSION = 1


def wants_binary(request: Request) -> bool:
    """True when the caller named ``MEDIA_TYPE`` in its ``Accept`` header."""
    accept = request.headers.get("accept", "")
    return any(part.split(";")[0].strip() == MEDIA_TYPE for part in accept.split(","))


def response(meta: dict, arrays: list[np.ndarray]) -> Response:
    """``meta`` plus ``arrays`` as float64 buffers, in one response body."""
    header = json.dumps(
        {"v": FORMAT_VERSION, "counts": [len(a) for a in arrays], "meta": meta},
        ensure_ascii=False, separators=(",", ":"),
    ).encode()
    body = bytearray(struct.pack("<I", len(header)))
    body += header
    body += bytes(-len(body) % 8)
    for a in arrays:
        body += np.ascontiguousarray(a, dtype="<f8").data
    return Response(bytes(body), media_type=MEDIA_TYPE)

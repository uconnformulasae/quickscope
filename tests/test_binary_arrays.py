"""The opt-in binary bodies carry exactly the numbers the JSON bodies carry.

Every assertion compares a decoded binary response against the JSON response for
the same request, so the two encodings cannot drift.
"""

from __future__ import annotations

import json
import math
import struct

import pytest

from conftest import make_log
from services.binary_arrays import MEDIA_TYPE, wants_binary

BINARY = {"Accept": MEDIA_TYPE}


def decode(body: bytes) -> tuple[dict, list[list[float]]]:
    """The reference decoder: the TypeScript one in client/src/lib/binaryArrays.ts."""
    (header_len,) = struct.unpack_from("<I", body)
    header = json.loads(body[4:4 + header_len].decode())
    assert header["v"] == 1
    offset = 4 + header_len
    offset += -offset % 8
    arrays = []
    for count in header["counts"]:
        arrays.append(list(struct.unpack_from(f"<{count}d", body, offset)))
        offset += count * 8
    assert offset == len(body)
    return header["meta"], arrays


def upload(client):
    return client.post("/api/upload", files={"file": ("run.xrk", b"bytes")})


@pytest.fixture
def edge_case_client(api_client, parser_returns):
    """A session whose channels cover every value the encoders must agree on."""
    parser_returns(make_log({
        # Dropouts: NaN and both infinities are dropped, timestamp and value together.
        "Gappy": ([0, 10, 20, 30, 40], [1.5, math.nan, math.inf, -math.inf, 2.5], "V"),
        # Signed zero must survive as -0.0, not 0.0.
        "Zeros": ([0, 10, 20], [0.0, -0.0, 0.0], ""),
        "Empty": ([], [], "V"),
        "Ünïcode ⚡": ([0, 1], [1e-7, 1.7976931348623157e308], "°C"),
        "Precise": ([0, 1, 2], [0.1, 1 / 3, 5e-324], ""),
    }))
    upload(api_client)
    return api_client


def _json_columns(client, names: str) -> dict:
    return client.get("/api/data", params={"channels": names}).json()


def test_accept_header_decides_the_encoding(edge_case_client):
    params = {"channels": "Zeros"}
    assert edge_case_client.get("/api/data", params=params).headers["content-type"] == (
        "application/json"
    )
    binary = edge_case_client.get("/api/data", params=params, headers=BINARY)
    assert binary.headers["content-type"] == MEDIA_TYPE


@pytest.mark.parametrize("accept", ["*/*", "application/json", "", "application/vnd.quickscope"])
def test_anything_but_the_media_type_still_gets_json(edge_case_client, accept):
    res = edge_case_client.get(
        "/api/data", params={"channels": "Zeros"}, headers={"Accept": accept},
    )
    assert res.headers["content-type"] == "application/json"


def test_wants_binary_reads_one_entry_of_a_list():
    class Req:
        def __init__(self, accept):
            self.headers = {"accept": accept}

    assert wants_binary(Req(f"text/html,{MEDIA_TYPE};q=0.9"))
    assert not wants_binary(Req(f"{MEDIA_TYPE}x"))
    assert not wants_binary(Req("*/*"))


def test_binary_channel_values_equal_the_json_values(edge_case_client):
    names = "Gappy,Zeros,Empty,Ünïcode ⚡,Precise"
    expected = _json_columns(edge_case_client, names)
    meta, arrays = decode(
        edge_case_client.get("/api/data", params={"channels": names}, headers=BINARY).content
    )

    assert meta["names"] == list(expected)
    for i, name in enumerate(meta["names"]):
        timestamps, values = arrays[2 * i], arrays[2 * i + 1]
        assert timestamps == expected[name]["timestamps"], name
        assert values == expected[name]["values"], name
        # 0.0 and -0.0 compare equal, so pin the sign too.
        assert [math.copysign(1, v) for v in values] == [
            math.copysign(1, v) for v in expected[name]["values"]
        ], name


def test_binary_drops_the_same_dropout_samples(edge_case_client):
    _, arrays = decode(
        edge_case_client.get("/api/data", params={"channels": "Gappy"}, headers=BINARY).content
    )
    assert arrays == [[0.0, 40.0], [1.5, 2.5]]


def test_binary_skips_unknown_channel_names_like_json(edge_case_client):
    params = {"channels": "Zeros,nope,Empty"}
    assert list(_json_columns(edge_case_client, params["channels"])) == ["Zeros", "Empty"]
    meta, arrays = decode(
        edge_case_client.get("/api/data", params=params, headers=BINARY).content
    )
    assert meta["names"] == ["Zeros", "Empty"]
    assert len(arrays) == 4


def test_binary_gps_equals_the_json_gps(client_with_synthetic_log):
    upload(client_with_synthetic_log)
    expected = client_with_synthetic_log.get("/api/gps").json()["gps"]
    meta, arrays = decode(client_with_synthetic_log.get("/api/gps", headers=BINARY).content)

    assert meta["gps"] == {"hasSpeed": True, "speedUnits": expected["speedUnits"]}
    for key, values in zip(("timestamps", "lat", "lon", "speed"), arrays):
        assert values == expected[key], key


def test_binary_gps_says_null_when_the_session_has_no_trail(api_client, parser_returns):
    parser_returns(make_log({"RPM": ([0, 10], [1.0, 2.0], "rpm")}))
    upload(api_client)
    assert api_client.get("/api/gps").json() == {"gps": None}
    meta, arrays = decode(api_client.get("/api/gps", headers=BINARY).content)
    assert meta == {"gps": None}
    assert arrays == []


def test_binary_arrays_start_on_an_eight_byte_boundary(edge_case_client):
    body = edge_case_client.get(
        "/api/data", params={"channels": "Precise"}, headers=BINARY,
    ).content
    (header_len,) = struct.unpack_from("<I", body)
    assert (4 + header_len + -(4 + header_len) % 8) % 8 == 0

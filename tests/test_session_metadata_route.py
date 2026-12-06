"""PATCH /api/sessions/{id}/metadata: edit driver, track, vehicle, notes and date."""

import pytest
from fastapi.testclient import TestClient

from main import app
from services import session_store

client = TestClient(app)


@pytest.fixture
def sid():
    return session_store.add_session("run1.xrk", source="manual_upload", track_name="Lot")["id"]


def patch(sid, body):
    return client.patch(f"/api/sessions/{sid}/metadata", json=body)


def test_patch_updates_and_marks_dirty(sid):
    res = patch(sid, {"driver_name": "Pat", "notes": "wet"})
    assert res.status_code == 200
    body = res.json()
    assert (body["driver_name"], body["notes"]) == ("Pat", "wet")
    assert sorted(session_store.get_session(sid)["dirty"]) == ["driver_name", "notes"]
    assert body["sync_state"] == "missing"  # no file in this fixture


def test_unchanged_value_is_not_dirty(sid):
    patch(sid, {"track_name": "Lot"})
    assert session_store.get_session(sid)["dirty"] == []


def test_unknown_field_422(sid):
    assert patch(sid, {"sha256": "x"}).status_code == 422
    assert patch(sid, {"filename": "x.xrk"}).status_code == 422  # renaming has its own route


def test_unknown_session_404():
    assert patch("nope", {"notes": "x"}).status_code == 404


def test_control_characters_stripped_but_newlines_kept_in_notes(sid):
    body = patch(sid, {"driver_name": "Pa\x00t‮", "notes": "line one\r\nline two\x07"}).json()
    assert body["driver_name"] == "Pat" and body["notes"] == "line one\nline two"


@pytest.mark.parametrize("body", [{"driver_name": "x" * 201}, {"notes": "n" * 10_001}, {"track_name": 5}])
def test_too_long_or_wrong_type_422(sid, body):
    assert patch(sid, body).status_code == 422


def test_recorded_at_roundtrip_naive_and_null_clears(sid):
    assert patch(sid, {"recorded_at": "2026-10-10T08:30:00"}).json()["recorded_at"] == "2026-10-10T08:30:00"
    assert patch(sid, {"recorded_at": "2026-10-10T08:30:00+02:00"}).json()["recorded_at"] == "2026-10-10T08:30:00"
    assert patch(sid, {"recorded_at": None}).json()["recorded_at"] is None
    assert patch(sid, {"recorded_at": "last tuesday"}).status_code == 422

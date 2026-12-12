"""Link a local video to a stored session and stream it with range requests."""

from fastapi.testclient import TestClient


def _upload(client: TestClient) -> str:
    res = client.post("/api/upload", files={"file": ("run1.xrk", b"bytes", "application/octet-stream")})
    assert res.status_code == 200
    return res.json()["sessionId"]


def test_video_link_rejects_a_missing_file(client_with_synthetic_log, tmp_path):
    client = client_with_synthetic_log
    session_id = _upload(client)
    missing = tmp_path / "gone.mp4"
    res = client.put(f"/api/sessions/{session_id}/video", json={"path": str(missing), "offset_s": 1})
    assert res.status_code == 400
    assert client.get(f"/api/sessions/{session_id}/video").status_code == 404


def test_video_link_rejects_a_non_video(client_with_synthetic_log, tmp_path):
    client = client_with_synthetic_log
    session_id = _upload(client)
    notes = tmp_path / "notes.txt"
    notes.write_text("nope", encoding="utf-8")
    res = client.put(f"/api/sessions/{session_id}/video", json={"path": str(notes)})
    assert res.status_code == 400


def test_video_link_round_trips_offset_and_serves_a_byte_range(client_with_synthetic_log, tmp_path):
    client = client_with_synthetic_log
    session_id = _upload(client)
    video = tmp_path / "clip.mp4"
    video.write_bytes(b"0123456789abcdef")

    saved = client.put(
        f"/api/sessions/{session_id}/video",
        json={"path": str(video), "offset_s": -1.5},
    )
    assert saved.status_code == 200
    body = saved.json()
    assert body["video_path"] == str(video)
    assert body["video_name"] == "clip.mp4"
    assert body["video_offset_s"] == -1.5

    listed = client.get("/api/sessions").json()[0]
    assert listed["video_path"] == str(video)
    assert listed["video_offset_s"] == -1.5

    ranged = client.get(f"/api/sessions/{session_id}/video", headers={"Range": "bytes=4-7"})
    assert ranged.status_code == 206
    assert ranged.content == b"4567"
    assert ranged.headers["content-range"] == "bytes 4-7/16"
    assert ranged.headers["content-type"].startswith("video/mp4")

    nudged = client.put(f"/api/sessions/{session_id}/video", json={"offset_s": 0.25})
    assert nudged.status_code == 200
    assert nudged.json()["video_path"] == str(video)
    assert nudged.json()["video_offset_s"] == 0.25


def test_video_link_clear_keeps_the_file_off_the_session(client_with_synthetic_log, tmp_path):
    client = client_with_synthetic_log
    session_id = _upload(client)
    video = tmp_path / "clip.webm"
    video.write_bytes(b"webm")
    assert client.put(
        f"/api/sessions/{session_id}/video",
        json={"path": str(video), "offset_s": 3},
    ).status_code == 200

    cleared = client.put(
        f"/api/sessions/{session_id}/video",
        json={"path": None, "offset_s": 0},
    )
    assert cleared.status_code == 200
    assert cleared.json()["video_path"] is None
    assert cleared.json()["video_name"] is None
    assert cleared.json()["video_offset_s"] == 0
    assert video.read_bytes() == b"webm"
    assert client.get(f"/api/sessions/{session_id}/video").status_code == 404


def test_browser_attach_remembers_only_the_name_and_offset(client_with_synthetic_log):
    """A browser has no path to give. The file stays where it is; nothing is uploaded."""
    client = client_with_synthetic_log
    session_id = _upload(client)
    saved = client.put(
        f"/api/sessions/{session_id}/video",
        json={"name": "C:\\fakepath\\onboard.mp4", "offset_s": 2.5},
    )
    assert saved.status_code == 200
    listed = client.get("/api/sessions").json()[0]
    assert listed["video_name"] == "onboard.mp4"
    assert listed["video_offset_s"] == 2.5
    assert listed.get("video_path") is None
    assert client.get(f"/api/sessions/{session_id}/video").status_code == 404

    cleared = client.put(f"/api/sessions/{session_id}/video", json={"name": None, "offset_s": 0})
    assert cleared.status_code == 200
    assert cleared.json()["video_name"] is None


def test_browser_attach_rejects_a_non_video_name(client_with_synthetic_log):
    client = client_with_synthetic_log
    session_id = _upload(client)
    res = client.put(f"/api/sessions/{session_id}/video", json={"name": "notes.txt"})
    assert res.status_code == 400

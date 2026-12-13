"""The team log: every change to the library is recorded, and only admins read it."""

from test_sessions_api import META, admin, create, member  # noqa: F401 (fixtures)


def log(client, admin, **params):
    res = client.get("/v1/activity", params=params, headers=admin)
    assert res.status_code == 200, res.text
    return res.json()


def test_each_change_is_recorded_newest_first(client, member, admin):
    digest, _ = create(client, member)
    client.patch(f"/v1/sessions/{digest}", json={"notes": "new"}, headers=member)
    client.get(f"/v1/blobs/{digest}", headers=member, follow_redirects=False)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    client.post(f"/v1/sessions/{digest}/restore", headers=admin)
    entries = log(client, admin)["entries"]
    assert [e["action"] for e in entries] == ["restored", "deleted", "downloaded", "edited", "uploaded"]
    edited = entries[3]
    assert (edited["user"], edited["filename"], edited["changes"]) == ("pat", "run.xrk", {"notes": ["hello", "new"]})


def test_a_date_edit_is_recorded_as_text(client, member, admin):
    digest, _ = create(client, member)
    client.patch(f"/v1/sessions/{digest}", json={"recorded_at": "2026-12-01T08:00:00"}, headers=member)
    assert log(client, admin)["entries"][0]["changes"] == {
        "recorded_at": ["2026-10-09T20:17:51", "2026-12-01T08:00:00"]}


def test_nothing_changed_records_nothing(client, member, admin):
    digest, _ = create(client, member)
    client.put(f"/v1/sessions/{digest}", json=META, headers=member)
    client.patch(f"/v1/sessions/{digest}", json={"notes": "hello"}, headers=member)
    client.post(f"/v1/sessions/{digest}/restore", headers=admin)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    client.delete(f"/v1/sessions/{digest}", headers=admin)
    assert [e["action"] for e in log(client, admin)["entries"]] == ["deleted", "uploaded"]


def test_only_admins_read_the_log(client, member):
    assert client.get("/v1/activity", headers=member).status_code == 403
    assert client.get("/v1/activity").status_code == 401


def test_pages_of_100(client, member, admin):
    digest, _ = create(client, member)
    for i in range(100):
        client.patch(f"/v1/sessions/{digest}", json={"notes": str(i)}, headers=member)
    first = log(client, admin)
    assert len(first["entries"]) == 100 and first["more"] is True
    second = log(client, admin, before=first["entries"][-1]["id"])
    assert [e["action"] for e in second["entries"]] == ["uploaded"] and second["more"] is False

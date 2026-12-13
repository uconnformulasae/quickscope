"""Event type and weather, required details on upload, and who may edit."""

import pytest

from test_sessions_api import META, admin, changes, create, member, other, upload  # noqa: F401 (fixtures)


def test_event_type_and_weather_are_stored_and_in_the_change_feed(client, member):
    _, row = create(client, member, event_type="Autocross", weather="Wet")
    assert (row["event_type"], row["weather"]) == ("Autocross", "Wet")
    assert changes(client, member)["changes"][0]["event_type"] == "Autocross"


@pytest.mark.parametrize("missing", ["event_type", "track_name", "driver_name"])
@pytest.mark.parametrize("blank", [None, "", "   "])
def test_an_upload_needs_event_type_track_and_driver(client, member, missing, blank):
    digest = upload(client, member)
    body = {**META, missing: blank} if blank is not None else {k: v for k, v in META.items() if k != missing}
    res = client.put(f"/v1/sessions/{digest}", json=body, headers=member)
    assert res.status_code == 422, res.text


def test_car_weather_date_and_notes_are_optional(client, member):
    _, row = create(client, member, vehicle_name="", weather="", recorded_at=None, notes="")
    assert (row["vehicle_name"], row["weather"], row["notes"]) == ("", "", "")


@pytest.mark.parametrize("field,bad", [
    ("event_type", "=1+1"), ("event_type", "x" * 41), ("weather", "<b>"), ("weather", "_hidden"),
])
def test_only_the_listed_event_types_and_weather_are_accepted(client, member, field, bad):
    digest = upload(client, member)
    assert client.put(f"/v1/sessions/{digest}", json={**META, field: bad}, headers=member).status_code == 422
    digest, _ = create(client, member, data=b"other")
    assert client.patch(f"/v1/sessions/{digest}", json={field: bad}, headers=member).status_code == 422


def test_weather_can_be_cleared_but_event_type_cannot(client, member):
    digest, _ = create(client, member)
    assert client.patch(f"/v1/sessions/{digest}", json={"weather": ""}, headers=member).json()["weather"] == ""
    for field in ("event_type", "track_name", "driver_name"):
        assert client.patch(f"/v1/sessions/{digest}", json={field: ""}, headers=member).status_code == 422, field


def test_the_uploader_may_edit(client, member):
    digest, _ = create(client, member)
    res = client.patch(f"/v1/sessions/{digest}", json={"weather": "Wet"}, headers=member)
    assert res.status_code == 200 and res.json()["weather"] == "Wet"


def test_another_member_may_not_edit(client, member, other):
    digest, row = create(client, member)
    res = client.patch(f"/v1/sessions/{digest}", json={"notes": "mine now"}, headers=other)
    assert res.status_code == 403 and res.json()["detail"] == "not_owner"
    assert changes(client, member)["changes"][0]["notes"] == row["notes"]


def test_an_admin_may_edit_anyones(client, member, admin):
    digest, _ = create(client, member)
    assert client.patch(f"/v1/sessions/{digest}", json={"notes": "fixed"}, headers=admin).status_code == 200


def test_an_old_session_without_details_can_still_be_completed(client, member, engine):
    from sqlalchemy import text

    digest, _ = create(client, member)
    with engine.begin() as c:                    # as if uploaded before details were required
        c.execute(text("update sessions set event_type = '', driver_name = ''"))
    res = client.patch(f"/v1/sessions/{digest}", json={"notes": "only notes"}, headers=member)
    assert res.status_code == 200
    res = client.patch(f"/v1/sessions/{digest}", json={"event_type": "Skidpad", "driver_name": "Pat"}, headers=member)
    assert res.status_code == 200 and res.json()["event_type"] == "Skidpad"


def test_your_own_values_are_cleaned_and_stored(client, member):
    _, row = create(client, member, event_type="  Drag   race ", weather="sunny")
    assert (row["event_type"], row["weather"]) == ("Drag race", "sunny")
    _, row = create(client, member, b"other", event_type="skidpad", weather="DRY")
    assert (row["event_type"], row["weather"]) == ("Skidpad", "Dry")

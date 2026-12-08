import pytest
from sqlalchemy import text

from quickscope_server.admin import run


def rows(engine):
    with engine.connect() as c:
        return c.execute(text("select netid, role, disabled_at is not null from users order by 1")).all()


def test_set_role_creates_a_missing_user_so_an_admin_can_be_provisioned_first(engine, capsys):
    assert run(["set-role", "pat", "admin"], engine) == 0
    assert rows(engine) == [("pat", "admin", False)]
    assert "pat" in capsys.readouterr().out


def test_set_role_updates_an_existing_user(engine):
    run(["set-role", "pat", "member"], engine)
    run(["set-role", "pat", "admin"], engine)
    run(["set-role", "pat", "member"], engine)
    assert rows(engine) == [("pat", "member", False)]


def test_unknown_role_is_refused(engine, capsys):
    with pytest.raises(SystemExit) as exc:
        run(["set-role", "pat", "lead"], engine)
    assert exc.value.code == 2
    assert rows(engine) == []


def test_disable_and_enable(engine):
    run(["set-role", "pat", "member"], engine)
    assert run(["disable", "pat"], engine) == 0
    assert rows(engine) == [("pat", "member", True)]
    assert run(["enable", "pat"], engine) == 0
    assert rows(engine) == [("pat", "member", False)]


def test_disable_unknown_user_is_an_error(engine, capsys):
    assert run(["disable", "ghost"], engine) == 1
    assert "ghost" in capsys.readouterr().err


def test_netids_are_matched_ignoring_case_and_stored_in_lower_case(engine):
    run(["set-role", "Pat12345", "admin"], engine)
    run(["set-role", "pat12345", "member"], engine)
    assert rows(engine) == [("pat12345", "member", False)]
    assert run(["disable", "PAT12345"], engine) == 0


def test_list_shows_logins_roles_and_disabled(engine, capsys):
    run(["set-role", "pat", "admin"], engine)
    run(["set-role", "sam", "member"], engine)
    run(["disable", "sam"], engine)
    capsys.readouterr()
    assert run(["list"], engine) == 0
    out = capsys.readouterr().out
    assert "pat" in out and "admin" in out and "sam" in out and "disabled" in out

"""AimPrimaryHub: client reuse, live/download exclusion, and lock release."""

from __future__ import annotations

import asyncio

import pytest

from services import aim_primary_hub, settings_store
from services.aim_primary_hub import AimPrimaryHub, LiveBusyError


class FakeClient:
    instances: list["FakeClient"] = []
    fail_connect: BaseException | None = None

    def __init__(self, host, port=2000, trace=None):
        self.host = host
        self.port = port
        self.trace = trace
        self.connected = False
        self.handshake_done = False
        self.closed = False
        self.stop_streaming_calls = 0
        FakeClient.instances.append(self)

    async def connect(self):
        if FakeClient.fail_connect is not None:
            raise FakeClient.fail_connect
        self.connected = True
        self.handshake_done = True

    async def close(self):
        self.closed = True
        self.connected = False

    async def stop_streaming(self):
        self.stop_streaming_calls += 1

    async def fetch_session_list(self):
        return [{"name": "a_0001.xrk", "host": self.host}]


@pytest.fixture
def fake_client(monkeypatch):
    FakeClient.instances = []
    FakeClient.fail_connect = None
    monkeypatch.setattr(aim_primary_hub, "AimLiveClient", FakeClient)
    return FakeClient


def test_get_aim_primary_hub_is_a_singleton(monkeypatch):
    monkeypatch.setattr(aim_primary_hub, "_hub", None)

    first = aim_primary_hub.get_aim_primary_hub()

    assert aim_primary_hub.get_aim_primary_hub() is first


# ── ensure_primary ─────────────────────────────────────────────────────────


def test_ensure_primary_reuses_connected_client_and_rebinds_trace(fake_client):
    async def scenario():
        hub = AimPrimaryHub()
        first = await hub.ensure_primary("10.0.0.1", trace="trace-1")
        second = await hub.ensure_primary("10.0.0.1", trace="trace-2")
        return first, second

    first, second = asyncio.run(scenario())

    assert first is second
    assert len(fake_client.instances) == 1
    assert second.trace == "trace-2"


def test_ensure_primary_reconnects_when_host_changes(fake_client):
    async def scenario():
        hub = AimPrimaryHub()
        first = await hub.ensure_primary("10.0.0.1")
        second = await hub.ensure_primary("10.0.0.2")
        return first, second

    first, second = asyncio.run(scenario())

    assert first is not second
    assert first.closed
    assert second.host == "10.0.0.2"


def test_primary_connection_uses_the_port_from_settings(monkeypatch):
    ports: list[int] = []

    class _Client:
        connected = True
        handshake_done = True

        def __init__(self, host, port, trace=None):
            self.host, self.port = host, port
            ports.append(port)

        async def connect(self):
            pass

        async def close(self):
            pass

    monkeypatch.setattr(aim_primary_hub, "AimLiveClient", _Client)
    settings_store.update({"aim_device_port": 2001})

    async def scenario():
        hub = aim_primary_hub.AimPrimaryHub()
        first = await hub.ensure_primary("10.0.0.1")
        again = await hub.ensure_primary("10.0.0.1")
        settings_store.update({"aim_device_port": 2002})
        moved = await hub.ensure_primary("10.0.0.1")
        return first, again, moved

    first, again, moved = asyncio.run(scenario())

    assert again is first  # same host and port: the open link is reused
    assert moved is not first  # a new port means a new connection
    assert ports == [2001, 2002]


def test_ensure_primary_reconnects_after_client_drops(fake_client):
    async def scenario():
        hub = AimPrimaryHub()
        first = await hub.ensure_primary("10.0.0.1")
        first.connected = False
        return first, await hub.ensure_primary("10.0.0.1")

    first, second = asyncio.run(scenario())

    assert first is not second
    assert len(fake_client.instances) == 2


def test_ensure_primary_closes_client_when_connect_fails(fake_client):
    fake_client.fail_connect = ConnectionRefusedError("device off")

    async def scenario():
        hub = AimPrimaryHub()
        with pytest.raises(ConnectionRefusedError):
            await hub.ensure_primary("10.0.0.1")
        return hub

    hub = asyncio.run(scenario())

    assert fake_client.instances[0].closed
    assert hub.primary_connected is False


def test_hub_drops_the_primary_after_a_failed_session_list():
    from services.aim_primary_hub import AimPrimaryHub

    class _Client:
        connected = True
        handshake_done = True
        host = "10.0.0.1"
        port = 2000
        closed = False

        async def fetch_session_list(self):
            raise ConnectionError("AiM device closed the connection")

        async def close(self):
            self.closed = True

    async def scenario():
        hub, dead = AimPrimaryHub(), _Client()
        hub._client = dead
        with pytest.raises(ConnectionError):
            await hub.list_sessions("10.0.0.1")
        return hub.primary_connected, dead.closed

    assert asyncio.run(scenario()) == (False, True)


# ── list / live / download exclusion ───────────────────────────────────────


def test_list_sessions_uses_primary_client(fake_client):
    async def scenario():
        return await AimPrimaryHub().list_sessions("10.0.0.1")

    assert asyncio.run(scenario()) == [{"name": "a_0001.xrk", "host": "10.0.0.1"}]


def test_list_sessions_rejected_while_live_active(fake_client):
    async def scenario():
        hub = AimPrimaryHub()
        await hub.ensure_primary("10.0.0.1")
        await hub.acquire_for_live("10.0.0.1")
        with pytest.raises(ConnectionError, match="live view is active"):
            await hub.list_sessions("10.0.0.1")
        await hub.release_live()

    asyncio.run(scenario())


def test_list_sessions_rejected_while_live_active_after_cold_connect(fake_client):
    async def scenario():
        hub = AimPrimaryHub()
        await hub.acquire_for_live("10.0.0.1")
        with pytest.raises(ConnectionError, match="live view is active"):
            await asyncio.wait_for(hub.list_sessions("10.0.0.1"), 1)
        await hub.release_live()

    asyncio.run(scenario())


def test_release_for_download_rejected_while_live_active(fake_client):
    async def scenario():
        hub = AimPrimaryHub()
        await hub.ensure_primary("10.0.0.1")
        await hub.acquire_for_live("10.0.0.1")
        with pytest.raises(ConnectionError, match="Close live view"):
            await hub.release_for_download()
        await hub.release_live()

    asyncio.run(scenario())


def test_release_live_stops_streaming_but_keeps_tcp_open(fake_client):
    async def scenario():
        hub = AimPrimaryHub()
        client = await hub.acquire_for_live("10.0.0.1")
        await hub.release_live()
        return hub, client

    hub, client = asyncio.run(scenario())

    assert client.stop_streaming_calls == 1
    assert not client.closed
    assert hub.primary_connected is True
    assert hub._live_active is False
    assert not hub._lock.locked()


def test_release_live_without_acquire_is_safe(fake_client):
    async def scenario():
        hub = AimPrimaryHub()
        await hub.release_live()
        return hub

    hub = asyncio.run(scenario())

    assert not hub._lock.locked()


def test_release_for_download_closes_primary_tcp(fake_client):
    async def scenario():
        hub = AimPrimaryHub()
        await hub.list_sessions("10.0.0.1")
        await hub.release_for_download()
        return hub

    hub = asyncio.run(scenario())

    assert fake_client.instances[0].closed
    assert hub.primary_connected is False
    assert not hub._lock.locked()


# ── lock release: a cancelled websocket must never wedge the connection ────


def test_cancel_during_connect_releases_lock(monkeypatch):
    async def scenario():
        hub = AimPrimaryHub()
        started = asyncio.Event()

        async def slow_connect(*_a, **_k):
            started.set()
            await asyncio.sleep(60)

        monkeypatch.setattr(hub, "ensure_primary", slow_connect)
        task = asyncio.create_task(hub.acquire_for_live("10.0.0.1"))
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        return hub

    hub = asyncio.run(scenario())
    assert not hub._lock.locked(), "cancelled acquire left the hub lock held"
    assert hub._live_active is False


def test_failed_connect_releases_lock_and_propagates(monkeypatch):
    async def scenario():
        hub = AimPrimaryHub()

        async def fail(*_a, **_k):
            raise ConnectionRefusedError("device off")

        monkeypatch.setattr(hub, "ensure_primary", fail)
        with pytest.raises(ConnectionRefusedError):
            await hub.acquire_for_live("10.0.0.1")
        return hub

    hub = asyncio.run(scenario())
    assert not hub._lock.locked()
    assert hub._live_active is False


def test_second_live_viewer_is_rejected_instead_of_hanging(monkeypatch):
    """A second live tab used to queue on the lock forever, then silently take
    over the device when the first tab closed."""
    async def scenario():
        hub = AimPrimaryHub()
        sentinel = object()

        async def ok(*_a, **_k):
            return sentinel

        monkeypatch.setattr(hub, "ensure_primary", ok)
        assert await hub.acquire_for_live("h") is sentinel

        with pytest.raises(LiveBusyError):
            await asyncio.wait_for(hub.acquire_for_live("h"), 1)

        await hub.release_live()
        assert await hub.acquire_for_live("h") is sentinel  # free again
        await hub.release_live()
        assert not hub._lock.locked()

    asyncio.run(scenario())


def test_live_acquire_times_out_while_a_list_holds_the_lock(monkeypatch):
    monkeypatch.setattr("services.aim_primary_hub.LOCK_WAIT_S", 0.05)

    async def scenario():
        hub = AimPrimaryHub()
        await hub._lock.acquire()  # e.g. a session list in progress
        with pytest.raises(ConnectionError, match="busy"):
            await hub.acquire_for_live("h")
        assert hub._live_active is False
        hub._lock.release()

    asyncio.run(scenario())

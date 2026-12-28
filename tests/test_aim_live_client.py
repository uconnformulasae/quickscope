"""AimLiveClient end to end against an in-process fake logger (tests/fake_aim_device.py).

Covers connect + handshake, streaming and decoding, device drops/stalls and
reconnects, session listing, and the failure paths -- with no hardware, no
captures and no UDP, so it runs on any CI runner.
"""

from __future__ import annotations

import asyncio
import struct

import pytest

from conftest import FakeKeepalive
from fake_aim_device import FakeAimDevice, control_frame, expected_channels
from services import aim_device_cache, aim_live
from services.aim_live import AimLiveClient, Identity
from services.aim_protocol import (
    STNC_ENUM_AUX,
    STNC_GET_SESSIONS,
    STNC_LIVE_POLL_A,
    STNC_LIVE_POLL_B,
    STNC_PREP_SESSIONS,
    STNC_SETUP_SELECTORS,
    STNC_SYSTEM,
    encode_frame,
)


@pytest.fixture(autouse=True)
def _fast_and_offline(monkeypatch, fake_keepalive):
    """No UDP, a cached device identity, and protocol timers shrunk for tests."""
    monkeypatch.setattr(aim_live, "SETUP_DRAIN_IDLE_S", 0.03)
    monkeypatch.setattr(aim_live, "POST_SETUP_DRAIN_IDLE_S", 0.03)
    monkeypatch.setattr(aim_live, "PUMP_PERIOD_S", 0.03)
    monkeypatch.setattr(aim_live, "PUMP_FALLBACK_MICRO_DELAY_S", 0.01)
    monkeypatch.setattr(aim_live, "RECONNECT_DELAYS_S", (0.0, 0.02))

    async def no_udp(*_a, **_k):
        pytest.fail("discover() must not run: the device identity is cached or configured")

    monkeypatch.setattr(aim_live, "discover", no_udp)


def run(coro):
    return asyncio.run(asyncio.wait_for(coro, timeout=20))


async def connected_client(device: FakeAimDevice, **connect_kwargs) -> AimLiveClient:
    client = AimLiveClient(host="127.0.0.1", port=device.port)
    await client.connect(discover_first=False, timeout=2.0, **connect_kwargs)
    return client


async def take(client: AimLiveClient, n: int):
    """Collect n snapshots from client.stream() and close the generator cleanly."""
    snaps = []
    agen = client.stream()
    try:
        async for snap in agen:
            snaps.append(snap)
            if len(snaps) >= n:
                break
    finally:
        await agen.aclose()
    return snaps


# ── connect + handshake ────────────────────────────────────────────────────


def test_connect_runs_race_studio_handshake_order():
    async def scenario():
        async with FakeAimDevice() as device:
            client = await connected_client(device)
            await client.close()
            return device, client

    device, client = run(scenario())

    assert client.handshake_done is True
    assert client.identity == Identity(ip="127.0.0.1")
    # hello first, then 3x system enum + aux enum, then the one-shot setup selectors
    assert device.received[0][1:] == (b"STCP", bytes.fromhex("0000000006080000"))
    assert device.stnc_sub_cmds() == [
        STNC_SYSTEM, STNC_ENUM_AUX, STNC_SYSTEM, STNC_SYSTEM, *STNC_SETUP_SELECTORS,
    ]
    # date follow-up (68 B) for each enum pass; the aux pass gets no trailing micro-ack
    assert device.stcp_lengths().count(68) == 4


def test_connect_loads_channel_layout_from_enumeration():
    async def scenario():
        async with FakeAimDevice() as device:
            client = await connected_client(device)
            await client.close()
            return client

    client = run(scenario())

    assert [f.name for f in client._channel_fields] == ["RPM", "LFspeed", "Pack_Voltage"]


def test_connect_uses_cached_identity_when_discovering():
    aim_device_cache.record_from_parsed({"ip": "127.0.0.1", "model": "EVO5", "serial": "740", "vehicle": "CT16"})

    async def scenario():
        async with FakeAimDevice() as device:
            client = AimLiveClient(host="10.9.9.9", port=device.port)
            await client.connect(discover_first=True, timeout=2.0)
            await client.close()
            return client

    client = run(scenario())

    assert client.host == "127.0.0.1"
    assert (client.identity.model, client.identity.serial, client.identity.vehicle) == ("EVO5", "740", "CT16")


def test_a_completed_live_session_pins_the_logger():
    aim_device_cache.record_from_parsed({"ip": "127.0.0.1", "model": "EVO5", "serial": "740"})

    async def scenario():
        async with FakeAimDevice() as device:
            client = AimLiveClient(host="10.9.9.9", port=device.port)
            await client.connect(discover_first=True, timeout=2.0)
            await client.close()

    run(scenario())

    # Later discovery accepts a broadcast reply only from this logger.
    assert aim_device_cache.pinned_serial() == "740"


def test_connect_discovers_device_when_nothing_cached(monkeypatch):
    async def found(*_a, **_k):
        return Identity(ip="127.0.0.1", model="EVO5", serial="740", vehicle="CT16")

    monkeypatch.setattr(aim_live, "discover", found)

    async def scenario():
        async with FakeAimDevice() as device:
            client = AimLiveClient(host="10.9.9.9", port=device.port)
            await client.connect(discover_first=True, timeout=2.0)
            await client.close()
            return client

    assert run(scenario()).identity.model == "EVO5"


def test_connect_fails_when_discovery_finds_nothing(monkeypatch):
    async def nothing(*_a, **_k):
        return None

    monkeypatch.setattr(aim_live, "discover", nothing)

    async def scenario():
        client = AimLiveClient(host="127.0.0.1", port=1)
        with pytest.raises(ConnectionError, match="not reachable via UDP discovery"):
            await client.connect(discover_first=True)

    run(scenario())


def test_connect_starts_keepalive_and_close_stops_it():
    async def scenario():
        async with FakeAimDevice() as device:
            client = await connected_client(device)
            assert FakeKeepalive.instances[0].running
            await client.close()
            return client

    client = run(scenario())

    assert FakeKeepalive.instances[0].host == "127.0.0.1"
    assert FakeKeepalive.instances[0].stopped
    assert not client.connected


def test_connect_continues_without_keepalive_when_udp_unavailable():
    FakeKeepalive.fail_start = True

    async def scenario():
        async with FakeAimDevice() as device:
            client = await connected_client(device)
            snaps = await take(client, 1)
            await client.close()
            return client, snaps

    client, snaps = run(scenario())

    assert client.handshake_done
    assert len(snaps) == 1


def test_connect_reports_refused_tcp():
    async def scenario():
        async with FakeAimDevice() as device:
            port = device.port
        client = AimLiveClient(host="127.0.0.1", port=port)  # server now closed
        # Windows retries a refused SYN for ~2 s before failing; stay above that
        # so the refusal, not the timeout, is what gets reported.
        with pytest.raises(ConnectionError, match="TCP connect to 127.0.0.1"):
            await client.connect(discover_first=False, timeout=5.0)

    run(scenario())


def test_connect_reports_tcp_timeout(monkeypatch):
    async def hang(*_a, **_k):
        await asyncio.sleep(10)

    monkeypatch.setattr(aim_live.asyncio, "open_connection", hang)

    async def scenario():
        client = AimLiveClient(host="127.0.0.1", port=2000)
        with pytest.raises(ConnectionError, match="Timed out after 0s opening TCP"):
            await client.connect(discover_first=False, tcp_timeout=0.05)

    run(scenario())


def test_connect_reports_silent_hello():
    async def scenario():
        async with FakeAimDevice(answer_hello=False) as device:
            client = AimLiveClient(host="127.0.0.1", port=device.port)
            with pytest.raises(ConnectionError, match="hello-ack"):
                await client.connect(discover_first=False, hello_timeout=0.2)
            await client.close()

    run(scenario())


def test_connect_fails_when_enumeration_blob_never_arrives():
    async def scenario():
        async with FakeAimDevice(send_enum_blob=False) as device:
            client = AimLiveClient(host="127.0.0.1", port=device.port)
            with pytest.raises(TimeoutError, match="did not receive device blob"):
                await client.connect(discover_first=False, timeout=0.5)
            await client.close()

    run(scenario())


def test_connect_resyncs_past_line_noise():
    async def scenario():
        async with FakeAimDevice(noise_before_hello_ack=b"\xff\x00garbage") as device:
            client = await connected_client(device)
            await client.close()
            return client

    client = run(scenario())

    assert client.handshake_done
    assert client._decode_resync_bytes > 0


# ── streaming ──────────────────────────────────────────────────────────────


def test_stream_requires_connect():
    async def scenario():
        with pytest.raises(RuntimeError, match="connect"):
            await take(AimLiveClient(host="127.0.0.1"), 1)

    run(scenario())


def test_stream_yields_decoded_snapshots_in_order():
    async def scenario():
        async with FakeAimDevice() as device:
            client = await connected_client(device)
            snaps = await take(client, 5)
            await client.close()
            return snaps, client

    snaps, client = run(scenario())

    assert [s.subsystem for s in snaps] == ["Syst"] * 5
    assert [s.timestamp_ms for s in snaps] == [1000, 1125, 1250, 1375, 1500]
    for i, snap in enumerate(snaps):
        assert snap.channels == pytest.approx(expected_channels(i))
    assert client.snapshots_yielded == 5


def test_stream_alternates_poll_commands_and_acks_each_q():
    async def scenario():
        async with FakeAimDevice() as device:
            client = await connected_client(device)
            setup_stncs = len(device.stnc_sub_cmds())
            await take(client, 4)
            await client.close()
            return device, setup_stncs

    device, setup_stncs = run(scenario())

    polls = device.stnc_sub_cmds()[setup_stncs:]
    assert polls[:4] == [STNC_LIVE_POLL_A, STNC_LIVE_POLL_B, STNC_LIVE_POLL_A, STNC_LIVE_POLL_B]
    # every poll STNC is followed by exactly one 4 B micro-ack
    stream_frames = [(cmd, len(p)) for conn, cmd, p in device.received][-2 * len(polls):]
    for (cmd_a, _), (cmd_b, len_b) in zip(stream_frames[::2], stream_frames[1::2]):
        assert cmd_a == b"STNC"
        assert (cmd_b, len_b) == (b"STCP", 4)


def test_stream_pays_micro_ack_itself_when_device_sends_no_q():
    async def scenario():
        async with FakeAimDevice(send_q_on_poll=False) as device:
            client = await connected_client(device)
            setup_frames = len(device.received)
            snaps = await take(client, 3)
            await client.close()
            return device, setup_frames, snaps

    device, setup_frames, snaps = run(scenario())

    assert len(snaps) == 3
    stream = device.received[setup_frames:]
    polls = sum(1 for _, cmd, _p in stream if cmd == b"STNC")
    micro_acks = sum(1 for _, cmd, p in stream if cmd == b"STCP" and len(p) == 4)
    assert polls >= 3
    assert micro_acks >= polls - 1  # the last poll's fallback may still be pending at close


def test_stream_pays_exactly_one_micro_ack_when_one_q_is_withheld():
    async def scenario():
        async with FakeAimDevice(skip_q_on_poll=2) as device:
            client = await connected_client(device)
            setup_frames = len(device.received)
            snaps = await take(client, 4)
            await client.close()
            return device, setup_frames, snaps

    device, setup_frames, snaps = run(scenario())

    assert len(snaps) == 4
    # One micro-ack per poll STNC and never two, whether the reader pays it on
    # the device's Q or the pump pays the fallback itself.
    kinds = [
        "stnc" if cmd == b"STNC" else f"stcp{len(payload)}"
        for _conn, cmd, payload in device.received[setup_frames:]
    ]
    pairs = len(kinds) // 2
    assert pairs >= 3
    assert kinds[: 2 * pairs] == ["stnc", "stcp4"] * pairs


def test_stream_keeps_polling_while_a_snapshot_is_missing():
    """The pump must not block on a missing snapshot (RS3 doesn't either)."""

    async def scenario():
        async with FakeAimDevice(skip_live_on_poll=2) as device:
            client = await connected_client(device)
            snaps = await take(client, 4)
            await client.close()
            return device, snaps

    device, snaps = run(scenario())

    assert len(snaps) == 4
    # A pump that waited for each snapshot would stall a whole SNAPSHOT_WAIT_S
    # on the skipped cycle; the real gaps are one PUMP_PERIOD_S apart, so this
    # bound catches that without failing on loaded-CI scheduling noise.
    gaps = [b - a for a, b in zip(device.poll_times, device.poll_times[1:])]
    assert len(gaps) >= 4
    assert all(gap < aim_live.SNAPSHOT_WAIT_S / 4 for gap in gaps), gaps


def test_stream_answers_mid_stream_date_request_without_extra_ack():
    async def scenario():
        async with FakeAimDevice(date_request_on_poll=2) as device:
            client = await connected_client(device)
            setup_frames = len(device.received)
            await take(client, 4)
            await client.close()
            return device, setup_frames

    device, setup_frames = run(scenario())

    stream_lengths = [len(p) for _, cmd, p in device.received[setup_frames:] if cmd == b"STCP"]
    assert 68 in stream_lengths


def test_stop_streaming_ends_the_generator_but_keeps_tcp_open():
    async def scenario():
        async with FakeAimDevice() as device:
            client = await connected_client(device)
            seen = 0
            async for _snap in client.stream():
                seen += 1
                if seen == 2:
                    await client.stop_streaming()
            still_connected = client.connected
            await client.close()
            return seen, still_connected, device.connections

    seen, still_connected, connections = run(scenario())

    assert seen == 2
    assert still_connected is True
    assert connections == 1


# ── drops, stalls, reconnects ──────────────────────────────────────────────


def test_device_drop_reconnects_and_keeps_streaming():
    aim_device_cache.record_from_parsed({"ip": "127.0.0.1", "model": "EVO5"})

    async def scenario():
        async with FakeAimDevice(drop_after_snapshots=3) as device:
            client = await connected_client(device)
            statuses: list[dict] = []
            client.on_status = statuses.append
            snaps = await take(client, 6)
            await client.close()
            return device, client, snaps, statuses

    device, client, snaps, statuses = run(scenario())

    assert device.connections == 2
    assert len(snaps) == 6
    # the snapshot that arrived with the drop is delivered, not lost
    assert [s.channels["RPM"] for s in snaps] == [1000.0 + i for i in range(6)]
    assert statuses[0]["state"] == "reconnecting"
    assert statuses[0]["snapshots"] == 3
    assert statuses[-1]["state"] == "live"
    assert statuses[-1]["gap_ms"] >= 0
    # the reconnect redid the full handshake on the new socket
    assert device.stnc_sub_cmds(connection=2)[:4] == [STNC_SYSTEM, STNC_ENUM_AUX, STNC_SYSTEM, STNC_SYSTEM]
    assert client.handshake_done


def test_stalled_device_is_redialed(monkeypatch):
    monkeypatch.setattr(aim_live, "STALL_RECONNECT_S", 0.3)
    monkeypatch.setattr(aim_live, "SNAPSHOT_WAIT_S", 0.2)
    aim_device_cache.record_from_parsed({"ip": "127.0.0.1", "model": "EVO5"})

    async def scenario():
        async with FakeAimDevice(stall_after_snapshots=2) as device:
            client = await connected_client(device)
            snaps = await take(client, 3)
            await client.close()
            return device, client, snaps

    device, client, snaps = run(scenario())

    assert device.connections == 2
    assert len(snaps) == 3
    assert client.poll_timeouts == 0  # reset by the first snapshot after the redial


def test_reconnect_gives_up_after_budget():
    aim_device_cache.record_from_parsed({"ip": "127.0.0.1", "model": "EVO5"})

    async def scenario():
        async with FakeAimDevice() as device:
            client = await connected_client(device)
        # device gone: every redial is refused
        statuses: list[dict] = []
        client.on_status = statuses.append
        with pytest.raises(ConnectionError, match="did not come back"):
            await client._reconnect_with_retry(budget_s=0.2)
        await client.close()
        return statuses

    statuses = run(scenario())

    assert statuses and all(s["state"] == "reconnecting" for s in statuses)
    assert statuses[0]["attempt"] == 1


def test_on_status_callback_errors_are_swallowed():
    client = AimLiveClient(host="127.0.0.1")

    def boom(_evt):
        raise RuntimeError("ui gone")

    client.on_status = boom
    client._emit_status("live", gap_ms=1)  # must not raise


# ── session list on the primary TCP ────────────────────────────────────────


def test_fetch_session_list_after_handshake():
    async def scenario():
        async with FakeAimDevice() as device:
            client = await connected_client(device)
            setup_stncs = len(device.stnc_sub_cmds())
            rows = await client.fetch_session_list(timeout=1.0)
            await client.close()
            return device, setup_stncs, rows

    device, setup_stncs, rows = run(scenario())

    assert device.stnc_sub_cmds()[setup_stncs:] == [STNC_PREP_SESSIONS, STNC_PREP_SESSIONS, STNC_GET_SESSIONS]
    assert [r["filename"] for r in rows] == ["a_0001.xrk", "a_0002.xrk"]
    assert rows[0]["lap_count"] == 3


def test_fetch_session_list_raises_without_csv():
    """No CSV is a failed list, not an empty logger -- ``[]`` would hide it."""
    async def scenario():
        async with FakeAimDevice(sessions_csv="no listing here") as device:
            client = await connected_client(device)
            try:
                with pytest.raises(ConnectionError, match="session list"):
                    await client.fetch_session_list(timeout=0.5)
            finally:
                await client.close()

    run(scenario())


def test_fetch_session_list_requires_handshake():
    async def scenario():
        with pytest.raises(RuntimeError, match="handshake"):
            await AimLiveClient(host="127.0.0.1").fetch_session_list()

    run(scenario())


class _NullWriter:
    def write(self, _data: bytes) -> None:
        pass

    async def drain(self) -> None:
        pass

    def is_closing(self) -> bool:
        return False


def test_session_list_block_offsets_are_not_read_as_text():
    """Each block starts with its u32 offset. 0x4241 is the bytes "AB": left in,
    they would land in the middle of whichever row crossed the block boundary."""
    first = b"name,size,date,hour,nlap,veicolo,device\r\na_0001.xrk,1000,19/10/2026,10:0"
    second = b"0:00,3,CT16,EVO5\r\na_0002.xrk,2000,19/10/2026,11:00:00,0,CT16,EVO5\r\n"
    server = (
        control_frame("Q", len(first) + len(second), sub_cmd=STNC_GET_SESSIONS)
        + encode_frame(b"STCP", struct.pack("<I", 0) + first)
        + encode_frame(b"STCP", struct.pack("<I", 0x4241) + second)
    )

    async def scenario():
        live = AimLiveClient(host="10.0.0.1")
        reader = asyncio.StreamReader()
        reader.feed_data(server)
        live._reader, live._writer = reader, _NullWriter()
        live._handshake_done = True
        return await live.fetch_session_list(timeout=5)

    rows = asyncio.run(scenario())

    assert [(r["filename"], r["hour"], r["lap_count"]) for r in rows] == [
        ("a_0001.xrk", "10:00:00", 3),
        ("a_0002.xrk", "11:00:00", 0),
    ]


def test_client_is_not_connected_once_the_device_closes_its_end():
    """``writer.is_closing()`` stays False after a peer close; the reader knows."""

    class _Writer:
        def is_closing(self):
            return False

    async def scenario():
        c = AimLiveClient(host="10.0.0.1")
        c._reader, c._writer = asyncio.StreamReader(), _Writer()
        open_link = c.connected
        c._reader.feed_eof()
        return open_link, c.connected

    assert asyncio.run(scenario()) == (True, False)

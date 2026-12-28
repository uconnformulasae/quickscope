"""Tests for shared AiM UDP discovery (no real sockets)."""

from __future__ import annotations

import socket
import threading
import time

import pytest

from services import aim_device_cache, aim_discovery, settings_store


class FakeSocket:
    """Records socket calls and replays scripted ``recvfrom`` outcomes, then times out.

    Each scripted reply is a ``(data, (ip, port))`` tuple or an exception
    instance to raise. ``unroutable`` addresses make ``sendto`` raise.
    """

    instances: list["FakeSocket"] = []
    replies: list = []
    unroutable: set[str] = set()

    def __init__(self, *_args):
        self.sent: list[tuple[bytes, tuple[str, int]]] = []
        self.opts: list[tuple] = []
        self.timeouts: list[float] = []
        self.recv_calls = 0
        FakeSocket.instances.append(self)

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def settimeout(self, timeout):
        self.timeouts.append(timeout)

    def setsockopt(self, *args):
        self.opts.append(args)

    def sendto(self, data, addr):
        if addr[0] in FakeSocket.unroutable:
            raise OSError("network unreachable")
        self.sent.append((data, addr))

    def recvfrom(self, _bufsize):
        self.recv_calls += 1
        if not FakeSocket.replies:
            raise socket.timeout()
        reply = FakeSocket.replies.pop(0)
        if isinstance(reply, BaseException):
            raise reply
        return reply


@pytest.fixture
def fake_socket(monkeypatch):
    FakeSocket.instances = []
    FakeSocket.replies = []
    FakeSocket.unroutable = set()
    monkeypatch.setattr(aim_discovery.socket, "socket", FakeSocket)
    return FakeSocket


def _ident(vehicle: str = "UConn-EV", serial: str = "00740") -> bytes:
    """A reply carrying the identity string every real logger sends.

    ``vehicle`` marks which probe a reply answered; ``serial`` names the device.
    """
    return f"AiM-EVO5-{serial}-{vehicle}".encode("ascii") + b"\x00"


def _from(ip: str, data: bytes | None = None) -> tuple[bytes, tuple[str, int]]:
    return (_ident() if data is None else data), (ip, aim_discovery.DISCOVERY_PORT)


# ── candidate IPs ──────────────────────────────────────────────────────────


def test_configured_device_ip_defaults_to_10_0_0_1():
    assert aim_discovery.configured_device_ip() == "10.0.0.1"


def test_candidate_ips_put_configured_ip_first_without_duplicates():
    settings_store.update({"aim_device_ip": "192.168.4.1"})

    candidates = aim_discovery.candidate_device_ips()

    assert candidates[0] == "192.168.4.1"
    assert candidates.count("192.168.4.1") == 1
    assert set(candidates) == {"192.168.4.1", "10.0.0.1", "192.168.137.1", "192.168.1.1"}


def test_candidate_ips_append_defaults_after_custom_ip():
    settings_store.update({"aim_device_ip": "172.16.0.9"})

    assert aim_discovery.candidate_device_ips() == [
        "172.16.0.9",
        "10.0.0.1",
        "192.168.137.1",
        "192.168.1.1",
        "192.168.4.1",
    ]


# ── probe_device_ips ───────────────────────────────────────────────────────

_CANDIDATES = ["10.0.0.1", "192.168.137.1", "192.168.1.1", "192.168.4.1"]


def test_probe_sends_magic_to_every_candidate_and_the_broadcast(fake_socket):
    assert aim_discovery.probe_device_ips(timeout=0.5) is None

    (sock,) = fake_socket.instances
    assert sock.sent == [
        (b"aim-ka", (ip, 36002)) for ip in [*_CANDIDATES, "255.255.255.255"]
    ]
    assert (socket.SOL_SOCKET, socket.SO_BROADCAST, 1) in sock.opts
    assert sock.timeouts and all(0 < t <= 0.5 for t in sock.timeouts)


def test_probe_returns_as_soon_as_the_first_candidate_replies(fake_socket):
    fake_socket.replies = [_from("10.0.0.1", _ident("Car")), _from("10.1.2.3")]

    assert aim_discovery.probe_device_ips() == ("10.0.0.1", _ident("Car"))
    assert fake_socket.instances[0].recv_calls == 1


def test_probe_prefers_the_earliest_candidate_over_the_earliest_reply(fake_socket):
    fake_socket.replies = [
        _from("192.168.4.1", _ident("fourth")),
        _from("10.1.2.3", _ident("bcast")),
        _from("192.168.137.1", _ident("second")),
    ]

    assert aim_discovery.probe_device_ips() == ("192.168.137.1", _ident("second"))


def test_probe_takes_a_single_broadcast_answer(fake_socket):
    fake_socket.replies = [_from("10.1.2.3", _ident("bcast")), _from("10.1.2.3", _ident("bcast"))]

    assert aim_discovery.probe_device_ips() == ("10.1.2.3", _ident("bcast"))


def test_probe_refuses_to_choose_between_two_devices_on_the_broadcast(fake_socket):
    fake_socket.replies = [
        _from("10.1.2.3", _ident("one", serial="11")),
        _from("10.1.2.4", _ident("two", serial="22")),
    ]

    assert aim_discovery.probe_device_ips() is None


def test_probe_refuses_two_addresses_answering_for_one_serial(fake_socket):
    # A stranger copying the logger's identity is indistinguishable from it,
    # so neither address can be trusted.
    fake_socket.replies = [_from("10.1.2.3", _ident("copy")), _from("10.1.2.4", _ident("real"))]

    assert aim_discovery.probe_device_ips() is None


def _pin(serial: str = "00740") -> None:
    """Pin a logger the way a successful connect does, then let its address go."""
    aim_device_cache.record_from_parsed({"ip": "10.0.0.1", "serial": serial})
    aim_device_cache.record_tcp_device("10.0.0.1")
    aim_device_cache.forget_device()


def test_a_pinned_logger_is_accepted_from_a_new_address(fake_socket):
    _pin()
    fake_socket.replies = [_from("10.1.2.3", _ident("moved"))]

    # DHCP moves the logger; its serial is what makes it ours.
    assert aim_discovery.probe_device_ips() == ("10.1.2.3", _ident("moved"))


def test_another_logger_is_refused_once_one_is_pinned(fake_socket):
    _pin()
    fake_socket.replies = [_from("10.1.2.3", _ident("other", serial="00999"))]

    assert aim_discovery.probe_device_ips() is None


def test_two_addresses_claiming_the_pinned_logger_are_refused(fake_socket):
    _pin()
    fake_socket.replies = [_from("10.1.2.3", _ident("copy")), _from("10.1.2.4", _ident("real"))]

    assert aim_discovery.probe_device_ips() is None


def test_a_second_logger_is_reachable_through_its_address_in_settings(fake_socket):
    _pin()
    settings_store.update({"aim_device_ip": "192.168.4.1"})
    fake_socket.replies = [_from("192.168.4.1", _ident("second", serial="00999"))]

    # Settings is how the user switches cars without being locked out.
    assert aim_discovery.probe_device_ips() == ("192.168.4.1", _ident("second", serial="00999"))


def test_configured_address_wins_over_a_broadcast_answer(fake_socket):
    settings_store.update({"aim_device_ip": "192.168.4.1"})
    fake_socket.replies = [
        _from("10.1.2.3", _ident("stranger", serial="9")),
        _from("192.168.4.1", _ident("mine")),
    ]

    assert aim_discovery.probe_device_ips() == ("192.168.4.1", _ident("mine"))


def test_probe_ignores_a_reply_that_is_not_a_logger(fake_socket):
    fake_socket.replies = [
        _from("10.0.0.1", b"some other service on this network"),
        _from("10.1.2.3", _ident("real")),
    ]

    # The junk answered first and from the configured address; dropping it
    # leaves the real logger's broadcast reply as the one we use.
    assert aim_discovery.probe_device_ips() == ("10.1.2.3", _ident("real"))


def test_remember_device_ignores_a_reply_that_is_not_a_logger():
    from services import aim_device_cache

    aim_discovery.remember_device("10.0.0.9", b"some other service on this network")
    assert aim_device_cache.get_cached() is None

    aim_discovery.remember_device("10.0.0.9", _ident())
    assert aim_device_cache.get_cached().serial == "00740"


def test_probe_returns_none_when_nothing_replies(fake_socket):
    assert aim_discovery.probe_device_ips() is None


def test_probe_skips_empty_replies_and_receive_errors(fake_socket):
    fake_socket.replies = [
        _from("10.0.0.1", b""),
        ConnectionResetError("ICMP port unreachable from an earlier probe"),
        OSError("message too long"),
        _from("10.1.2.3", _ident("bcast")),
    ]

    assert aim_discovery.probe_device_ips() == ("10.1.2.3", _ident("bcast"))


def test_probe_keeps_going_past_addresses_it_cannot_send_to(fake_socket):
    fake_socket.unroutable = {"10.0.0.1", "192.168.1.1"}
    fake_socket.replies = [_from("192.168.137.1"), _from("10.1.2.3")]

    # 192.168.137.1 is the best address a probe reached, so its reply ends the wait.
    assert aim_discovery.probe_device_ips() == ("192.168.137.1", _ident())
    (sock,) = fake_socket.instances
    assert [addr[0] for _data, addr in sock.sent] == ["192.168.137.1", "192.168.4.1", "255.255.255.255"]
    assert sock.recv_calls == 1


def test_probe_returns_none_without_waiting_when_no_probe_can_be_sent(fake_socket):
    fake_socket.unroutable = {*_CANDIDATES, "255.255.255.255"}

    assert aim_discovery.probe_device_ips() is None
    assert fake_socket.instances[0].recv_calls == 0


# ── parse_discovery_text ───────────────────────────────────────────────────


def _discovery_reply(device_name: str, ssid_text: str) -> bytes:
    data = bytearray(0x80)
    name = device_name.encode("ascii")
    data[0x14 : 0x14 + len(name)] = name
    ssid = ssid_text.encode("ascii")
    data[0x58 : 0x58 + len(ssid)] = ssid
    return bytes(data)


def test_parse_discovery_text_extracts_model_serial_vehicle_and_name():
    info = aim_discovery.parse_discovery_text(
        "10.0.0.1", _discovery_reply("EVO5 Logger", "AiM-EVO5-00740-UConn EV")
    )

    assert info == {
        "ip": "10.0.0.1",
        "ssid": "AiM-EVO5-00740-UConn",
        "device_name": "EVO5 Logger",
        "model": "EVO5",
        "serial": "00740",
        "vehicle": "UConn EV",
    }


def test_parse_discovery_text_short_reply_skips_device_name():
    info = aim_discovery.parse_discovery_text("10.0.0.1", b"AiM-MXS-123-Kart\x00")

    assert info["model"] == "MXS"
    assert info["serial"] == "123"
    assert info["vehicle"] == "Kart"
    assert info["device_name"] == ""


def test_parse_discovery_text_accepts_an_identity_without_a_vehicle():
    info = aim_discovery.parse_discovery_text("10.0.0.1", b"AiM-MXS-123\x00")

    assert (info["model"], info["serial"], info["vehicle"]) == ("MXS", "123", "")


@pytest.mark.parametrize("model", ["MXL2-Pista", "MyChron5 2T"])
def test_a_model_name_with_a_hyphen_or_space_is_still_a_logger(fake_socket, model):
    reply = f"AiM-{model}-00740-UConn-EV".encode("ascii") + b"\x00"
    fake_socket.replies = [_from("10.0.0.1", reply)]

    assert aim_discovery.probe_device_ips() == ("10.0.0.1", reply)
    info = aim_discovery.parse_discovery_text("10.0.0.1", reply)
    assert (info["model"], info["serial"], info["vehicle"]) == (model, "00740", "UConn-EV")


def test_parse_discovery_text_unrecognised_payload_returns_blank_fields():
    info = aim_discovery.parse_discovery_text("1.2.3.4", b"\x01\x02garbage")

    assert info == {
        "ip": "1.2.3.4",
        "ssid": "",
        "device_name": "",
        "model": "",
        "serial": "",
        "vehicle": "",
    }


def test_parse_discovery_text_ignores_non_printable_device_name():
    data = bytearray(0x80)
    data[0x14:0x17] = b"\x01\x02\x03"

    assert aim_discovery.parse_discovery_text("10.0.0.1", bytes(data))["device_name"] == ""


@pytest.mark.parametrize("data", [b"", b"\xff\xfe\x00garbage", bytes(range(256))])
def test_parse_discovery_text_leaves_fields_empty_on_junk(data):
    info = aim_discovery.parse_discovery_text("10.0.0.9", data)
    assert info["ip"] == "10.0.0.9"
    assert info["model"] == info["serial"] == info["vehicle"] == ""


# Every distinct reply our EVO5 sent across docs/protocol/captures/live1.pcapng
# and live2.pcapng (236 bytes each; they differ only at offsets 12..19). A
# filter that rejected one of these would make the app useless on real
# hardware, so each is fed through discovery below.
#   tcpdump -r docs/protocol/captures/live1.pcapng -nn -X 'udp port 36002'
_CAPTURED_HEAD = "ec000000020000000a000001"
_CAPTURED_MIDS = ("000002001e000000", "000002001e210000", "000003001e0a0000")
_CAPTURED_TAIL = (
    "55436f6e6e2d4556000000000000000000000000000000000000000000000000000000000000000000000000"
    "000000000000000000000000000000000000000069646e0138001103b8010000c4d44d0001190d0001202800"
    "0000000003000000000000000000000000000000000000000000000000000000000000000000000041694d2d"
    "45564f352d30303734302d55436f6e6e2d455600000000000000000000000000000000001000000000000000"
    "00000000000000000000000000000000000000000000000000000000000000000000000000000000"
)
_CAPTURED_REPLIES = tuple(
    bytes.fromhex(_CAPTURED_HEAD + mid + _CAPTURED_TAIL) for mid in _CAPTURED_MIDS
)

_REPLY = _CAPTURED_REPLIES[1]


@pytest.mark.parametrize("reply", _CAPTURED_REPLIES, ids=_CAPTURED_MIDS)
def test_every_captured_reply_is_accepted(fake_socket, reply):
    fake_socket.replies = [_from("10.0.0.1", reply)]

    assert aim_discovery.probe_device_ips() == ("10.0.0.1", reply)
    info = aim_discovery.parse_discovery_text("10.0.0.1", reply)
    assert (info["model"], info["serial"], info["vehicle"]) == ("EVO5", "00740", "UConn-EV")


def test_probe_round_trip_over_a_real_socket(monkeypatch):
    server = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    server.bind(("127.0.0.1", 0))
    server.settimeout(2.0)
    monkeypatch.setattr(aim_discovery, "DISCOVERY_PORT", server.getsockname()[1])
    monkeypatch.setattr(aim_discovery, "candidate_device_ips", lambda: ["127.0.0.1"])
    # Keep the "broadcast" on loopback too, so the test never touches the LAN.
    monkeypatch.setattr(aim_discovery, "_BROADCAST_IP", "127.0.0.1")

    received: list[bytes] = []

    def answer_once():
        data, addr = server.recvfrom(64)
        received.append(data)
        server.sendto(_REPLY, addr)

    t = threading.Thread(target=answer_once)
    t.start()
    try:
        assert aim_discovery.probe_device_ips(timeout=2.0) == ("127.0.0.1", _REPLY)
    finally:
        t.join()
    assert received == [aim_discovery.DISCOVERY_MAGIC]

    # Nobody answers: None after one shared wait, not one wait per address.
    try:
        started = time.monotonic()
        assert aim_discovery.probe_device_ips(timeout=0.3) is None
        assert time.monotonic() - started < 0.6
    finally:
        server.close()


def test_one_rule_decides_which_host_to_dial(monkeypatch):
    from services import aim_device_cache
    from services.aim_discovery import resolve_device_host

    assert resolve_device_host() == "10.0.0.1"                 # Settings default
    aim_device_cache.record_from_parsed({"ip": "10.0.0.7"})
    assert resolve_device_host() == "10.0.0.7"                 # last seen wins
    assert resolve_device_host("192.168.4.1") == "192.168.4.1"  # explicit wins

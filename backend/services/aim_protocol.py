"""AiM wire format shared by the live client and the download paths.

The outer envelope (docs/protocol/aim-live-protocol.md §3), the 64-byte STCP
control opcodes and the STNC sub-commands, as Race Studio 3 sends them.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass
from typing import Optional


def _checksum(payload: bytes) -> int:
    """Trailer u16 = sum of payload bytes mod 0x10000."""
    return sum(payload) & 0xFFFF


def encode_frame(cmd: bytes, payload: bytes, flag: int = 0) -> bytes:
    """Encode an outer envelope. `cmd` must be 4 ASCII bytes."""
    if len(cmd) != 4:
        raise ValueError("cmd must be exactly 4 bytes")
    header = b"<h" + cmd + struct.pack("<I", len(payload)) + bytes([flag]) + b">"
    trailer = b"<" + cmd + struct.pack("<H", _checksum(payload)) + b">"
    return header + payload + trailer


@dataclass
class Frame:
    cmd: bytes
    flag: int
    payload: bytes
    trailer: int


def resync_offset(buf: bytes | bytearray, offset: int = 0) -> int:
    """Where to resume after ``decode_frame`` rejected the bytes at ``offset``.

    The next ``<h`` is the next place a frame can start. With none in the
    buffer everything is noise, except a final ``<`` that may be the first
    half of a header split across two reads.
    """
    nxt = buf.find(b"<h", offset + 1)
    if nxt != -1:
        return nxt
    return len(buf) - 1 if buf[-1:] == b"<" and len(buf) - 1 > offset else len(buf)


def decode_frame(buf: bytes, offset: int = 0) -> tuple[Optional[Frame], int]:
    """Try to decode one frame starting at buf[offset].

    Returns (frame_or_none, bytes_consumed). If there is not enough data
    yet, returns (None, 0). Raises ValueError on truly invalid bytes.
    """
    if len(buf) - offset < 12:
        return None, 0
    if buf[offset : offset + 2] != b"<h":
        raise ValueError(f"bad header magic at offset {offset}")
    cmd = buf[offset + 2 : offset + 6]
    if not all(0x20 <= b < 0x7F for b in cmd):
        raise ValueError(f"non-ASCII cmd code at offset {offset}: {cmd!r}")
    length = int.from_bytes(buf[offset + 6 : offset + 10], "little")
    if length > 65536:
        raise ValueError(f"frame length {length} exceeds maximum allowed size (65536)")
    flag = buf[offset + 10]
    if buf[offset + 11 : offset + 12] != b">":
        raise ValueError(f"bad header end at offset {offset}")
    total = 12 + length + 8
    if len(buf) - offset < total:
        return None, 0
    ps = offset + 12
    pe = ps + length
    if buf[pe : pe + 1] != b"<":
        raise ValueError(f"bad trailer start at offset {pe}")
    cmd2 = buf[pe + 1 : pe + 5]
    if cmd2 != cmd:
        raise ValueError(f"cmd mismatch: {cmd!r} != {cmd2!r}")
    trailer = int.from_bytes(buf[pe + 5 : pe + 7], "little")
    expected_csum = _checksum(buf[ps:pe])
    if trailer != expected_csum:
        raise ValueError(
            f"trailer checksum mismatch: got {trailer:#06x}, expected {expected_csum:#06x}"
        )
    if buf[pe + 7 : pe + 8] != b">":
        raise ValueError(f"bad trailer end at offset {pe + 7}")
    return Frame(cmd=cmd, flag=flag, payload=buf[ps:pe], trailer=trailer), total


STCP_HELLO = b"\x00\x00\x00\x00\x06\x08\x00\x00"
STCP_4BYTE_ACK = b"\x00\x00\x00\x00"
STCP_OP_A = ord("A")
STCP_OP_H = ord("H")  # device asks for enum date follow-up (same response as 'A')
STCP_OP_I = ord("I")
STCP_OP_Q = ord("Q")
STCP_OP_E = ord("E")


# 64-byte STCP control frames carry their opcode at this payload offset.
STCP_OPCODE_OFFSET = 24
STCP_CONTROL_OPS = frozenset((STCP_OP_A, STCP_OP_H, STCP_OP_I, STCP_OP_Q, STCP_OP_E))


def stnc_sub_cmd(stcp64_payload: bytes) -> int:
    """The STNC sub-cmd a 64 B STCP control reply echoes at payload[8:12]."""
    return struct.unpack_from("<I", stcp64_payload, 8)[0]


def stnc_payload(sub_cmd: int) -> bytes:
    """Build a 64-byte STNC payload with the given sub-cmd at offset 8."""
    p = bytearray(64)
    p[8:12] = struct.pack("<I", sub_cmd)
    # Race Studio layout (Live.pcapng / QuickScope_live.pcapng): enum STNCs also
    # set payload[16]=0x40 ('@'); every STNC uses payload[24]=0x41 ('A').
    if sub_cmd in (STNC_SYSTEM, STNC_ENUM_AUX):
        p[16] = 0x40
    p[24] = 0x41
    return bytes(p)


STNC_SYSTEM = 0x00010010
STNC_ENUM_AUX = 0x00010006
STNC_LIVE_POLL_A = 0x00020003
STNC_LIVE_POLL_B = 0x00020053
# Session list on primary TCP (connect.pcapng / 116 stream 37 after live handshake)
STNC_PREP_SESSIONS = 0x00020051
STNC_GET_SESSIONS = 0x00020024
STNC_FILE_REQUEST = 0x00040002  # RS3_PULL_241/242: path at payload[0x20:0x40]
STNC_SETUP_FINAL = 0x00020008  # Live.pcapng: no driver micro after this STNC before steady poll
STNC_SETUP_SELECTORS = (
    0x00060024,
    STNC_LIVE_POLL_A,
    STNC_LIVE_POLL_B,
    0x00060028,
    0x00020002,
    STNC_SETUP_FINAL,
)

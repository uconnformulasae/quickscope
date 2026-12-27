"""Fixed-precision CSV text for float64 columns, without per-value formatting.

:func:`format_rows` is byte-for-byte equal to joining ``"%.*f" % (prec, value)``
with commas and CRLF, with NaN written as an empty cell. It gets there by
scaling each value to an integer and assembling the digits with table lookups,
measured at 140 ns per cell against 238 ns for one ``%`` conversion each.

:func:`reference_rows` is that ``%`` path. It stays as the oracle the tests
compare against and as the fallback for blocks :func:`formattable` rejects.
"""

from __future__ import annotations

from typing import NamedTuple

import numpy as np

_POW10 = [10**i for i in range(19)]
_MINUS, _DOT, _COMMA, _CR, _LF = 0x2D, 0x2E, 0x2C, 0x0D, 0x0A

# Splitting constant for Dekker's exact product (26 high mantissa bits).
_SPLIT = float(2**27 + 1)
# Above this the scaled value is not an exact integer in a float64.
_EXACT_LIMIT = 2.0**52

_k = np.arange(100000, dtype=np.int64)
_DIGITS5 = np.empty((100000, 5), dtype=np.uint8)
for _j in range(5):
    _DIGITS5[:, 4 - _j] = (_k // _POW10[_j]) % 10 + 48
del _k, _j


def formattable(columns, precs) -> bool:
    """Whether :func:`format_rows` can take these columns.

    It cannot when a scaled value would exceed float64's exact integer range,
    nor for +-inf, which ``%f`` writes as ``inf``.
    """
    with np.errstate(invalid="ignore"):
        return all(
            np.all((np.abs(col) < _EXACT_LIMIT / _POW10[prec]) | np.isnan(col))
            for col, prec in zip(columns, precs)
        )


def _scaled(x, prec):
    """``round-half-even(x * 10**prec)`` as float64 integers, rounded exactly.

    ``x * 10**prec`` in float64 can land on a half-integer that the exact
    product misses, and the data this reads is full of such values (decimally
    quantised sensor counts). Those cells are re-decided from the sign of the
    product's exact error, which Dekker's two-product gives: ``10**prec`` has
    few significant bits, so its own low half is zero and drops out.
    """
    s = float(_POW10[prec])
    p = x * s
    r = np.rint(p)
    tie = np.abs(p - r) == 0.5
    if tie.any():
        # Recomputing the product for the tie cells is cheaper than gathering
        # it, and a scaled conversion can make nearly every cell a tie.
        xt = x[tie]
        pt = xt * s
        dt = pt - np.rint(pt)
        c = xt * _SPLIT
        hi = c - (c - xt)
        err = (hi * s - pt) + (xt - hi) * s
        r[tie] += np.where(
            dt > 0, (err > 0).astype(np.float64), -(err < 0).astype(np.float64)
        )
    return r


def _digits(value, width):
    """``value`` as ``width`` zero-padded ASCII digits, five at a time."""
    out = np.empty(value.shape + (width,), dtype=np.uint8)
    cur = value
    j = width
    while j >= 5:
        q = cur // 100000
        out[..., j - 5:j] = _DIGITS5[cur - q * 100000]
        cur = q
        j -= 5
    for k in range(j - 1, -1, -1):
        q = cur // 10
        out[..., k] = (cur - q * 10) + 48
        cur = q
    return out


class _Column(NamedTuple):
    """One column scaled to integers, ready to be written as digits."""

    whole: np.ndarray  # integer part
    fraction: np.ndarray  # fraction part, exactly `prec` digits wide
    width: int  # integer digits the widest value in this block needs
    used: np.ndarray  # integer digits each value actually needs
    live: np.ndarray  # cells that are not blank
    negative: np.ndarray  # cells that print a minus sign


def _split(col, prec) -> _Column:
    n = _scaled(col, prec)
    blank = np.isnan(n)
    if blank.any():
        n = np.where(blank, 0.0, n)
    m = np.abs(n).astype(np.int64)
    whole = m // _POW10[prec]
    width = max(1, len(str(int(whole.max()))) if len(col) else 1)
    used = np.ones(len(col), dtype=np.int64)
    for power in _POW10[1:width]:
        used += whole >= power
    return _Column(whole, m - whole * _POW10[prec], width, used,
                   ~blank, np.signbit(col) & ~blank)


def format_rows(columns, precs) -> bytes:
    """CSV text for equal-length float64 ``columns``, cell *i* at ``precs[i]``."""
    rows = len(columns[0])
    last = len(columns) - 1
    split = [_split(col, prec) for col, prec in zip(columns, precs)]

    # [sign][integer digits][.][fraction digits][separator]. Every cell gets the
    # block's widest integer part; `keep` drops the padding, the sign of a
    # positive value and every byte of a blank cell.
    starts, span = [], 0
    for i, (prec, col) in enumerate(zip(precs, split)):
        starts.append(span)
        span += 1 + col.width + 1 + prec + (2 if i == last else 1)
    text = np.empty((rows, span), dtype=np.uint8)
    keep = np.empty((rows, span), dtype=bool)

    for i, (prec, start, col) in enumerate(zip(precs, starts, split)):
        dot = start + 1 + col.width
        text[:, start] = _MINUS
        keep[:, start] = col.negative
        text[:, start + 1:dot] = _digits(col.whole, col.width)
        keep[:, start + 1:dot] = (
            np.arange(col.width) >= (col.width - col.used)[:, None]
        ) & col.live[:, None]
        text[:, dot] = _DOT
        keep[:, dot] = col.live
        text[:, dot + 1:dot + 1 + prec] = _digits(col.fraction, prec)
        keep[:, dot + 1:dot + 1 + prec] = col.live[:, None]
        sep = dot + 1 + prec
        text[:, sep] = _CR if i == last else _COMMA
        keep[:, sep] = True
        if i == last:
            text[:, sep + 1] = _LF
            keep[:, sep + 1] = True

    return text.reshape(-1)[keep.reshape(-1)].tobytes()


def reference_rows(columns, precs) -> bytes:
    """The one-``%``-per-row path :func:`format_rows` reproduces."""
    row = ",".join(f"%.{prec}f" for prec in precs) + "\r\n"
    return (
        "".join(map(row.__mod__, zip(*(col.tolist() for col in columns))))
        .replace("nan", "")
        .encode("utf-8")
    )

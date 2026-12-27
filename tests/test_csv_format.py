"""The vectorized CSV cell formatter must equal ``"%.*f"`` byte for byte."""

from __future__ import annotations

import numpy as np
import pytest

from services.csv_format import format_rows, formattable, reference_rows


def assert_matches(values, precs=None):
    columns = [np.asarray(v, dtype=np.float64) for v in values]
    precs = precs or [5] * len(columns)
    assert formattable(columns, precs)
    assert format_rows(columns, precs) == reference_rows(columns, precs)


def test_matches_on_plain_values():
    assert_matches([[1.0, -2.5, 0.125], [300.0, 0.0, -0.001]])


def test_writes_crlf_and_keeps_row_order():
    out = format_rows([np.array([1.0, 2.0]), np.array([3.0, 4.0])], [6, 5])
    assert out == b"1.000000,3.00000\r\n2.000000,4.00000\r\n"


def test_nan_becomes_an_empty_cell():
    out = format_rows([np.array([np.nan, 1.0]), np.array([2.0, np.nan])], [5, 5])
    assert out == b",2.00000\r\n1.00000,\r\n"


def test_negative_zero_and_tiny_negatives_keep_their_sign():
    assert_matches([[-0.0, 0.0, -1e-9, 1e-9, -1e-12]])
    assert format_rows([np.array([-0.0])], [5]) == b"-0.00000\r\n"


def test_values_that_land_exactly_on_a_rounding_tie():
    # x = odd/64 makes x * 1e5 an exact half-integer, so %f rounds half to even.
    odd = np.arange(1, 4001, 2, dtype=np.float64)
    assert_matches([odd / 64.0, -odd / 64.0])


def test_values_whose_scaled_product_rounds_onto_a_tie():
    # The product in float64 lands on .5 although the exact product does not.
    assert_matches([[37.585625, -19.003125, 43.441694999999996, 5e-06, -5e-06]])


def test_quantised_sensor_values():
    counts = np.arange(1, 200_000, 7, dtype=np.float64)
    assert_matches([counts * 0.000625, counts * 0.00125, -counts * 0.000625])


def test_integers_stored_as_float_and_wide_magnitudes():
    assert_matches([[0.0, 1.0, 9.0, 10.0, 99999.0, 100000.0, 1e9, -1e9, 4.4e10]])


def test_matches_on_random_doubles_across_magnitudes():
    rng = np.random.default_rng(20240617)
    for magnitude in (1e-7, 1e-2, 1.0, 1e4, 1e9, 4e10):
        assert_matches([rng.uniform(-magnitude, magnitude, 5000)])


def test_six_decimal_places():
    rng = np.random.default_rng(99)
    assert_matches([rng.integers(-10**7, 10**7, 5000) / 1000.0], precs=[6])


@pytest.mark.parametrize("value", [np.inf, -np.inf, 1e300, 4.6e10])
def test_formattable_rejects_what_the_fast_path_cannot_round(value):
    assert not formattable([np.array([1.0, value])], [5])


def test_infinities_fall_back_to_the_percent_path():
    columns = [np.array([np.inf, -np.inf, np.nan])]
    assert not formattable(columns, [5])
    assert reference_rows(columns, [5]) == b"inf\r\n-inf\r\n\r\n"


def test_no_rows_formats_to_nothing():
    empty = [np.zeros(0), np.zeros(0)]
    assert format_rows(empty, [6, 5]) == b""
    assert format_rows(empty, [6, 5]) == reference_rows(empty, [6, 5])


def test_a_conversion_that_turns_almost_every_cell_into_a_tie():
    # value * scale + offset can land the whole column on rounding ties, which
    # is the dense case the tie break has to stay correct and affordable for.
    values = np.arange(1, 4001, 2, dtype=np.float64) / 160.0 * 2.5 - 1.0
    scaled = values * 1e5
    assert np.mean(np.abs(scaled - np.rint(scaled)) == 0.5) > 0.99
    assert_matches([values])

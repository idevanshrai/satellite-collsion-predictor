import math
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from predictor import (PropagationError, TimeBase, find_closest_approach, geodetic, gmst_rad,
                       local_minima, propagate, state_at, time_grid)

PAIRS = [
    ("ISS (ZARYA)", "CSS (TIANHE)"),
    ("ISS (ZARYA)", "HST"),
    ("HST", "SENTINEL-2A"),
    ("SWARM A", "SWARM C"),
    ("ODIN", "EROS B"),
]


def brute_force(sat1, sat2, start, hours):
    base = TimeBase(start)
    offsets = time_grid(hours, 1.0)
    r1, _ = propagate(sat1, base, offsets)
    r2, _ = propagate(sat2, base, offsets)
    d = np.linalg.norm(r1 - r2, axis=1)
    i = int(np.argmin(d))
    return float(d[i]), float(offsets[i])


def test_same_tle_twice_is_zero(records, start):
    iss = records["ISS (ZARYA)"].satrec
    res = find_closest_approach(iss, iss, start=start, hours=6)
    assert res.miss_distance_km < 1e-6


@pytest.mark.parametrize("a,b", PAIRS)
def test_refined_never_worse_than_coarse(records, start, a, b):
    res = find_closest_approach(records[a].satrec, records[b].satrec, start=start, hours=24)
    assert res.miss_distance_km <= res.coarse_miss_distance_km + 1e-9
    assert res.miss_distance_km <= res.sample_distances_km.min() + 1e-9


@pytest.mark.parametrize("a,b", PAIRS)
def test_matches_brute_force(records, start, a, b):
    s1, s2 = records[a].satrec, records[b].satrec
    res = find_closest_approach(s1, s2, start=start, hours=24)
    bf_d, _ = brute_force(s1, s2, start, 24)
    # The refined minimum is continuous, so it can only beat a 1 s grid...
    assert res.miss_distance_km <= bf_d + 1e-3
    # ...and a 1 s grid lands within half a second of the true minimum, so it
    # overestimates by at most v_rel * 0.5 s.
    assert bf_d - res.miss_distance_km <= 0.5 * res.relative_speed_km_s + 1e-3


def test_result_fields(records, start):
    res = find_closest_approach(records["ISS (ZARYA)"].satrec, records["HST"].satrec,
                                start=start, hours=6)
    assert len(res.sample_distances_km) == 6 * 60 + 1
    assert res.start <= res.tca <= res.start + timedelta(hours=6)
    assert 0 < res.relative_speed_km_s < 16  # two LEO objects: at most ~2 x 7.7 km/s
    d = res.to_dict()
    assert d["tca"].endswith("Z")
    assert len(d["samples"]["distance_km"]) == 361
    assert len(d["positions_at_tca_km"]["sat1"]) == 3


def test_decayed_elements_raise(broken_record, start):
    with pytest.raises(PropagationError) as info:
        propagate(broken_record.satrec, TimeBase(start), time_grid(1, 60.0), "BROKEN SAT")
    assert info.value.code != 0
    assert "BROKEN SAT" in str(info.value)


def test_decayed_elements_raise_in_closest_approach(records, broken_record, start):
    with pytest.raises(PropagationError):
        find_closest_approach(records["ISS (ZARYA)"].satrec, broken_record.satrec,
                              start=start, hours=1, labels=("ISS", "BROKEN SAT"))


def test_naive_datetime_rejected(records):
    iss = records["ISS (ZARYA)"].satrec
    with pytest.raises(ValueError):
        find_closest_approach(iss, iss, start=datetime(2025, 9, 3), hours=1)


@pytest.mark.parametrize("series,expected", [
    ([3, 1, 2, 0.5, 4], [1, 3]),
    ([0, 0, 0], [0]),
    ([1, 2, 3], [0]),
    ([3, 2, 1], [2]),
])
def test_local_minima(series, expected):
    assert local_minima(np.array(series, dtype=float)) == expected


def test_gmst_at_j2000():
    # GMST at 2000-01-01 12:00 UT1 is 280.46061837 degrees by definition of the IAU 1982 model.
    g = gmst_rad(datetime(2000, 1, 1, 12, tzinfo=timezone.utc))
    assert math.degrees(g) == pytest.approx(280.46061837, abs=1e-6)


def test_iss_geodetic_altitude(records, start):
    iss = records["ISS (ZARYA)"]
    r, _ = state_at(iss.satrec, TimeBase(start), 0.0)
    lat, lon, alt = geodetic(r, start)
    assert 370 < alt < 450
    assert abs(lat) <= 52
    assert -180 <= lon <= 180


def test_sun_direction_seasons():
    from predictor import sun_direction
    june = sun_direction(datetime(2026, 6, 21, 12, tzinfo=timezone.utc))
    march = sun_direction(datetime(2026, 3, 20, 15, tzinfo=timezone.utc))
    assert np.linalg.norm(june) == pytest.approx(1.0)
    assert math.degrees(math.asin(june[2])) == pytest.approx(23.44, abs=0.1)  # solstice declination
    assert abs(math.degrees(math.asin(march[2]))) < 0.5                       # equinox


def test_is_sunlit():
    from predictor import is_sunlit, sun_direction
    t = datetime(2026, 12, 18, 12, tzinfo=timezone.utc)
    s = sun_direction(t)
    side = np.cross(s, [0, 0, 1.0])
    side /= np.linalg.norm(side)
    assert is_sunlit(7000 * s, t)                    # between Earth and Sun
    assert not is_sunlit(-7000 * s, t)               # directly behind Earth
    assert is_sunlit(-7000 * s + 7000 * side, t)     # behind, but outside the shadow cylinder

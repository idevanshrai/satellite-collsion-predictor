import math

import numpy as np
import pytest

from encounter import (analyse, bplane_basis, encounter_geometry, max_collision_probability,
                       pc_spherical, ric_basis)
from predictor import find_closest_approach

R1 = np.array([7000.0, 0.0, 0.0])
V1 = np.array([0.0, 7.5, 0.0])  # moving +y, so the orbit normal is +z


def test_ric_basis_axes():
    basis = ric_basis(R1, V1)
    np.testing.assert_allclose(basis, np.eye(3), atol=1e-12)  # R=x, I=y, C=z here


@pytest.mark.parametrize("offset,expected", [
    ([1.0, 0, 0], (1.0, 0.0, 0.0)),   # radial
    ([0, 2.0, 0], (0.0, 2.0, 0.0)),   # in-track
    ([0, 0, -3.0], (0.0, 0.0, -3.0)),  # cross-track
])
def test_ric_components(offset, expected):
    geo = encounter_geometry(R1, V1, R1 + np.array(offset), np.array([7.5, 0.0, 0.0]))
    ric = geo["ric_km"]
    assert (ric["radial"], ric["in_track"], ric["cross_track"]) == pytest.approx(expected, abs=1e-9)


def test_bplane_basis_orthonormal():
    b = bplane_basis(R1, V1, np.array([0.0, -3.0, 7.0]))
    np.testing.assert_allclose(b @ b.T, np.eye(3), atol=1e-12)


def test_real_miss_vector_lies_in_encounter_plane(records, start):
    a, b = records["ISS (ZARYA)"], records["CSS (TIANHE)"]
    res = find_closest_approach(a.satrec, b.satrec, start=start, hours=24)
    geo = encounter_geometry(res.r1_tca, res.v1_tca, res.r2_tca, res.v2_tca)
    # At TCA the miss vector is perpendicular to the relative velocity.
    assert abs(geo["bplane_km"]["out_of_plane"]) < 1e-3 * res.miss_distance_km + 1e-3
    in_plane = math.hypot(geo["bplane_km"]["x"], geo["bplane_km"]["y"])
    assert in_plane == pytest.approx(res.miss_distance_km, rel=1e-6)
    ric = geo["ric_km"]
    assert math.sqrt(sum(v * v for v in ric.values())) == pytest.approx(res.miss_distance_km, rel=1e-9)


def test_pc_spherical_limits():
    assert pc_spherical(0.0, 1.0, 1e-6) == pytest.approx(0.5e-12, rel=1e-3)  # R^2 / (2 sigma^2)
    assert pc_spherical(10.0, 0.1, 0.01) < 1e-100


def test_pc_max_matches_alfano_small_radius_limit():
    d, r = 1.0, 0.01  # 1 km miss, 10 m radius
    pc, sigma = max_collision_probability(d, r)
    assert pc == pytest.approx(r * r / (math.e * d * d), rel=0.01)
    assert sigma == pytest.approx(d / math.sqrt(2), rel=0.01)


def test_pc_max_decreases_with_distance():
    values = [max_collision_probability(d, 0.01)[0] for d in (0.05, 0.5, 5.0, 50.0)]
    assert values == sorted(values, reverse=True)
    assert max_collision_probability(0.0, 0.01)[0] == 1.0


def test_analyse_relative_track(records, start):
    a, b = records["ISS (ZARYA)"], records["HST"]
    res = find_closest_approach(a.satrec, b.satrec, start=start, hours=24)
    enc = analyse(res, a.satrec, b.satrec, radius_m=10)
    track = enc["relative_track"]
    assert len(track["t_s"]) == len(track["ric_km"]) == 241
    # The closest point of the track is the miss vector at TCA (t = 0).
    mid = np.array(track["ric_km"][120])
    assert np.linalg.norm(mid) == pytest.approx(res.miss_distance_km, rel=1e-4, abs=1e-3)
    assert 0 < enc["pc_max"] <= 1

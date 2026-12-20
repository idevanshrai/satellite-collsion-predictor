import pytest

from predictor import find_closest_approach
from screening import apsis_overlap, screen


def test_apsis_filter(records):
    iss = records["ISS (ZARYA)"]
    assert apsis_overlap(iss, records["CSS (TIANHE)"])
    assert not apsis_overlap(iss, records["GOES 16"])        # GEO vs LEO
    assert not apsis_overlap(iss, records["STARLINK-1008"])  # ~550 km vs ~420 km shell


def test_screen_iss(records, start):
    iss = records["ISS (ZARYA)"]
    result = screen(iss, list(records.values()), start, hours=24, top_n=5)
    names = [h.record.name for h in result.hits]

    assert 0 < len(result.hits) <= 5
    assert "ISS (ZARYA)" not in names
    assert "ISS (NAUKA)" not in names  # same element set: docked, not a conjunction
    assert "ISS (NAUKA)" in result.stats["same_element_set"]
    assert "GOES 16" not in names and "STARLINK-1008" not in names
    assert result.stats["after_apsis_filter"] < result.stats["catalog_objects"]

    misses = [h.miss_distance_km for h in result.hits]
    assert misses == sorted(misses)


def test_screen_matches_pairwise(records, start):
    iss = records["ISS (ZARYA)"]
    result = screen(iss, list(records.values()), start, hours=24, top_n=3)
    for hit in result.hits:
        pair = find_closest_approach(iss.satrec, hit.record.satrec, start=start, hours=24)
        assert hit.miss_distance_km == pytest.approx(pair.miss_distance_km, abs=1e-3)
        assert abs((hit.tca - pair.tca).total_seconds()) < 1.0


def test_screen_reports_failures(records, broken_record, start):
    iss = records["ISS (ZARYA)"]
    result = screen(iss, list(records.values()) + [broken_record], start, hours=6, top_n=5)
    assert result.stats["propagation_failures"] == 1
    assert result.stats["failure_examples"][0]["name"] == "BROKEN SAT"
    assert "BROKEN SAT" not in [h.record.name for h in result.hits]

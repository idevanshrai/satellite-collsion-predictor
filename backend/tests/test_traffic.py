import itertools
from dataclasses import replace

import pytest

from predictor import find_closest_approach
from traffic import density, screen_catalog

THRESHOLD_KM = 300.0  # large, so the 24-object sample has several encounters to compare


def objects_of(records):
    return [(r.norad_id, r.name, r.line1, r.line2) for r in records]


@pytest.fixture(scope="module")
def leo(records):
    # Exclude the docked module (same elements as the ISS) and GEO.
    return [r for name, r in records.items() if name not in ("ISS (NAUKA)", "GOES 16")]


def test_matches_brute_force_all_pairs(leo, start):
    hours = 12
    result = screen_catalog(objects_of(leo), start, hours=hours, threshold_km=THRESHOLD_KM, top_n=1000)
    found = {frozenset((x["sat1"]["id"], x["sat2"]["id"])): x["miss_distance_km"] for x in result["results"]}

    brute = {}
    for a, b in itertools.combinations(leo, 2):
        res = find_closest_approach(a.satrec, b.satrec, start=start, hours=hours)
        brute[frozenset((a.norad_id, b.norad_id))] = res.miss_distance_km

    clearly_inside = {k for k, d in brute.items() if d < THRESHOLD_KM - 1}
    assert clearly_inside, "sample should contain close encounters"
    assert clearly_inside <= set(found)  # nothing below the threshold is missed
    for key, miss in found.items():
        # Per pair, the catalogue scan keeps its closest encounter: same as the pairwise global minimum.
        assert miss == pytest.approx(brute[key], abs=1e-3)
    s = result["stats"]
    assert s["pair_checks"] < s["pairs_possible"] * len(range(0, hours * 180 + 1))


def test_planted_near_miss_is_found(records, start):
    # A copy of HST shifted 0.001 deg in mean anomaly: same orbit, about 120 m behind.
    hst = records["HST"]
    l2 = hst.line2
    mean_anomaly = float(l2[43:51]) + 0.001
    planted = l2[:43] + f"{mean_anomaly:8.4f}" + l2[51:]
    objs = objects_of([hst, records["SWIFT"]]) + [(99998, "PLANTED", hst.line1, planted)]
    result = screen_catalog(objs, start, hours=2, threshold_km=10.0)
    # Same orbit and nearly zero relative speed: reported as co-located, not as a conjunction.
    assert result["stats"]["co_located_pairs"] >= 1


def test_co_located_pairs_excluded(records, start):
    result = screen_catalog(objects_of([records["ISS (ZARYA)"], records["ISS (NAUKA)"]]), start, hours=1)
    assert result["results"] == []
    assert result["stats"]["co_located_pairs"] == 1


def test_density_kinds(records):
    recs = list(records.values())
    debris = replace(recs[0], norad_id=1, name="FENGYUN 1C DEB", source_group="fengyun-1c-debris")
    body = density(recs + [debris])
    assert sum(map(sum, body["counts"]["debris"])) == 1
    assert sum(map(sum, body["counts"]["payload"])) >= 20

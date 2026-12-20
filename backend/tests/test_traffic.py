import itertools
import time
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


# ---------- RemoteTraffic (precomputed result served from a URL) ----------

class _Resp:
    def __init__(self, data=None, status=200):
        self.data, self.status_code = data, status

    def raise_for_status(self):
        if self.status_code >= 400:
            import requests
            raise requests.HTTPError(f"HTTP {self.status_code}")

    def json(self):
        if self.data is None:
            raise ValueError("not JSON")
        return self.data


class _Session:
    def __init__(self, *responses):
        self.responses, self.calls = list(responses), 0

    def get(self, url, timeout, headers):
        self.calls += 1
        r = self.responses.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


def _payload():
    from datetime import timedelta
    from predictor import iso, utc_now
    now = utc_now()
    return {"window": {"start": iso(now - timedelta(hours=2)), "hours": 30.0, "step_s": 20.0},
            "threshold_km": 10.0, "stats": {"objects": 3}, "catalog_version": "v1",
            "results": [{"tca": iso(now - timedelta(hours=1)), "miss_distance_km": 0.5},
                        {"tca": iso(now + timedelta(hours=1)), "miss_distance_km": 1.5}]}


def test_remote_traffic_serves_upcoming_only():
    from traffic import RemoteTraffic
    rt = RemoteTraffic("https://mirror.example/traffic.json", session=_Session(_Resp(_payload())))
    body = rt.status()
    assert body["state"] == "ready" and body["catalog_version"] == "v1"
    assert [r["miss_distance_km"] for r in body["result"]["results"]] == [1.5]


def test_remote_traffic_polls_and_keeps_last_good():
    import requests
    from traffic import RemoteTraffic
    session = _Session(_Resp(_payload()), requests.ConnectionError("down"))
    rt = RemoteTraffic("https://mirror.example/traffic.json", session=session, poll_s=1800)
    rt.status()
    rt.status()
    assert session.calls == 1  # cached within poll_s
    rt._next_poll = 0           # force the next poll, which fails
    body = rt.status()
    assert session.calls == 2 and body["state"] == "ready" and body["result"]["results"]
    assert rt._next_poll - time.time() <= rt.retry_s  # failure retries sooner than poll_s


def test_remote_traffic_error_without_data():
    from traffic import RemoteTraffic
    rt = RemoteTraffic("https://mirror.example/traffic.json", session=_Session(_Resp(status=404)))
    body = rt.status()
    assert body["state"] == "error" and "404" in body["error"] and body["result"] is None


def test_compute_traffic_tool(tmp_path):
    import json, os, shutil, subprocess, sys
    here = os.path.dirname(os.path.abspath(__file__))
    shutil.copy(os.path.join(here, "data", "sample.tle"), tmp_path / "sample.tle")
    out = tmp_path / "traffic.json"
    tool = os.path.join(here, "..", "..", "tools", "compute_traffic.py")
    subprocess.run([sys.executable, tool, str(tmp_path), str(out), "--groups", "sample", "--hours", "2"],
                   check=True, capture_output=True)
    data = json.loads(out.read_text())
    assert data["stats"]["objects"] == 24 and "generated_at" in data and "results" in data

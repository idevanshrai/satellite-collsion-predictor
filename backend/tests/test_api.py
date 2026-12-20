import os
import shutil
import time

import pytest

from app import create_app
from config import Config
from risk import CATEGORIES
from tle_store import Catalog, TLEStore

SAMPLE_TLE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "sample.tle")
START = "2025-09-03T00:00:00Z"  # just after the sample TLE epochs


def make_client(store, **config):
    cfg = Config(auto_fetch=False, background_refresh=False, **config)
    app = create_app(cfg, store=store)
    app.testing = True
    return app.test_client()


@pytest.fixture
def store(tmp_path):
    shutil.copy(SAMPLE_TLE, tmp_path / "sample.tle")
    s = TLEStore(str(tmp_path), groups=("sample",), max_age_hours=6, min_manual_interval_s=7200)
    s.reload()
    return s


@pytest.fixture
def client(store):
    return make_client(store, refresh_token="secret")


def test_list(client):
    res = client.get("/list")
    assert res.status_code == 200
    body = res.get_json()
    assert body["count"] == 24
    assert {"id": 25544, "name": "ISS (ZARYA)", "regime": "LEO", "kind": "payload"} in body["satellites"]


def test_predict(client):
    res = client.get(f"/predict?sat1=25544&sat2=CSS%20(TIANHE)&start={START}")
    assert res.status_code == 200
    body = res.get_json()
    assert body["sat1"]["name"] == "ISS (ZARYA)" and body["sat2"]["id"] == 48274
    assert body["miss_distance_km"] <= body["coarse"]["miss_distance_km"]
    assert body["relative_speed_km_s"] > 0
    assert body["tca"].endswith("Z")
    assert len(body["samples"]["distance_km"]) == 24 * 60 + 1
    assert body["category"]["key"] in {c["key"] for c in CATEGORIES}
    assert body["window"] == {"start": "2025-09-03T00:00:00.000Z", "hours": 24.0, "step_s": 60.0}
    assert 0 < body["sat1"]["tle_age_days"] < 1
    assert "SGP4" in body["accuracy_note"]
    assert body["positions_at_tca_km"]["frame"] == "TEME"
    enc = body["encounter"]
    assert set(enc["ric_km"]) == {"radial", "in_track", "cross_track"}
    assert 0 <= enc["pc_max"] <= 1 and enc["hard_body_radius_m"] == 10.0
    assert len(enc["relative_track"]["t_s"]) == 241


def test_predict_hours(client):
    body = client.get(f"/predict?sat1=25544&sat2=20580&hours=6&start={START}").get_json()
    assert len(body["samples"]["distance_km"]) == 361


@pytest.mark.parametrize("query,status", [
    ("sat1=25544", 400),                                   # missing sat2
    ("sat1=25544&sat2=1", 404),                            # unknown ID
    ("sat1=25544&sat2=NOT%20A%20SAT", 404),                # unknown name
    ("sat1=25544&sat2=25544", 400),                        # same object
    ("sat1=25544&sat2=20580&hours=abc", 400),
    ("sat1=25544&sat2=20580&hours=500", 400),
    ("sat1=25544&sat2=20580&start=2025-09-03T00:00:00", 400),  # no timezone
    ("sat1=25544&sat2=20580&start=yesterday", 400),
])
def test_predict_bad_requests(client, query, status):
    res = client.get(f"/predict?{query}")
    assert res.status_code == status
    assert "error" in res.get_json()


def test_predict_decayed_returns_422(store, broken_record):
    store.catalog = Catalog(list(store.catalog.records.values()) + [broken_record], "test")
    client = make_client(store)
    res = client.get(f"/predict?sat1=25544&sat2=99999&start={START}")
    assert res.status_code == 422
    body = res.get_json()
    assert body["satellite"] == "BROKEN SAT"
    assert body["sgp4_error_code"] != 0


def test_screen(client):
    res = client.get(f"/screen?sat=25544&top=5&start={START}")
    assert res.status_code == 200
    body = res.get_json()
    assert body["primary"]["id"] == 25544
    misses = [r["miss_distance_km"] for r in body["results"]]
    assert 0 < len(misses) <= 5 and misses == sorted(misses)
    assert "ISS (NAUKA)" in body["stats"]["same_element_set"]
    assert all({"id", "name", "tca", "relative_speed_km_s", "category"} <= r.keys()
               for r in body["results"])


def test_screen_top_limit(client):
    assert client.get(f"/screen?sat=25544&top=500&start={START}").status_code == 400


def test_screen_hours_limit(store):
    client = make_client(store, max_screen_hours=24)
    assert client.get(f"/screen?sat=25544&hours=48&start={START}").status_code == 400
    assert client.get(f"/screen?sat=25544&hours=6&top=3&start={START}").status_code == 200
    # Pair predictions keep the full window.
    assert client.get(f"/predict?sat1=25544&sat2=20580&hours=48&start={START}").status_code == 200
    assert client.get("/meta").get_json()["limits"]["max_screen_hours"] == 24


def test_tles_all_and_subset(client):
    body = client.get("/tles").get_json()
    assert body["count"] == 24
    assert body["satellites"][0]["line1"].startswith("1 ")
    sub = client.get("/tles?ids=25544,48274").get_json()
    assert sorted(s["id"] for s in sub["satellites"]) == [25544, 48274]
    assert client.get("/tles?ids=abc").status_code == 400


def test_tles_etag(client):
    first = client.get("/tles")
    etag = first.headers["ETag"]
    second = client.get("/tles", headers={"If-None-Match": etag})
    assert second.status_code == 304


def test_satellite_details(client):
    res = client.get("/satellite/25544")
    assert res.status_code == 200
    body = res.get_json()
    assert body["name"] == "ISS (ZARYA)"
    assert 400 < body["perigee_alt_km"] < 430
    assert 51 < body["inclination_deg"] < 52
    assert body["intl_designator"] == "1998-067A" and body["launch_year"] == 1998
    assert 15 < body["revs_per_day"] < 16
    # The sample TLEs are old, so propagating to "now" may legitimately fail.
    assert (body["current"] is None) != (body["current_error"] is None)
    assert client.get("/satellite/1").status_code == 404


def test_meta(client):
    body = client.get("/meta").get_json()
    assert [c["key"] for c in body["categories"]] == [c["key"] for c in CATEGORIES]
    assert body["catalog"]["count"] == 24
    assert body["sources"][0]["group"] == "sample"


def test_refresh_disabled_without_token(store):
    assert make_client(store).post("/refresh").status_code == 403


def test_refresh_requires_valid_token(client):
    assert client.post("/refresh").status_code == 401
    assert client.post("/refresh", headers={"X-Refresh-Token": "wrong"}).status_code == 401


def test_refresh_rate_limited(client):
    # The cache file was just written, so a forced refresh is refused.
    res = client.post("/refresh", headers={"X-Refresh-Token": "secret"})
    assert res.status_code == 429
    assert int(res.headers["Retry-After"]) > 0


def test_refresh_success(client, store, monkeypatch):
    old = time.time() - 3 * 3600
    os.utime(store.path("sample"), (old, old))
    monkeypatch.setattr(store, "fetch_group", lambda group: 24)
    res = client.post("/refresh", headers={"X-Refresh-Token": "secret"})
    assert res.status_code == 200
    assert res.get_json()["results"] == {"sample": "fetched 24 objects"}


def test_no_data_returns_503(tmp_path):
    empty = TLEStore(str(tmp_path), groups=("none",))
    empty.reload()
    assert make_client(empty).get("/list").status_code == 503


def test_predict_radius_param(client):
    ok = client.get(f"/predict?sat1=25544&sat2=20580&hours=6&radius_m=5&start={START}")
    assert ok.get_json()["encounter"]["hard_body_radius_m"] == 5.0
    assert client.get(f"/predict?sat1=25544&sat2=20580&radius_m=0&start={START}").status_code == 400


def test_density(client):
    body = client.get("/density").get_json()
    payload = body["counts"]["payload"]
    assert len(payload) == len(body["altitude_edges_km"]) - 1
    assert sum(map(sum, payload)) > 0


def test_traffic_from_url_skips_worker(store, monkeypatch):
    import traffic as traffic_mod
    payload = {"window": {"start": "2000-01-01T00:00:00Z", "hours": 30, "step_s": 20},
               "threshold_km": 10.0, "stats": {}, "results": []}

    class Resp:
        status_code = 200
        def raise_for_status(self): pass
        def json(self): return payload

    monkeypatch.setattr(traffic_mod.requests.Session, "get", lambda self, url, **kw: Resp())
    monkeypatch.setattr(traffic_mod.TrafficService, "ensure_started",
                        lambda self: pytest.fail("worker must not start when TRAFFIC_URL is set"))
    client = make_client(store, traffic_url="https://mirror.example/traffic.json")
    body = client.get("/traffic").get_json()
    assert body["state"] == "ready" and body["result"]["threshold_km"] == 10.0


def test_traffic_runs_in_worker_process(client):
    import time as _time
    deadline = _time.time() + 60
    body = client.get("/traffic").get_json()
    while body["state"] == "running" and _time.time() < deadline:
        _time.sleep(0.5)
        body = client.get("/traffic").get_json()
    assert body["state"] == "ready", body
    assert body["result"]["stats"]["objects"] == 24

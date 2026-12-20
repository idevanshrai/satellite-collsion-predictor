import os
import time

import pytest
import requests

from tle_store import TLEFetchError, TLEStore, parse_tle_text

SAMPLE_TLE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "sample.tle")
with open(SAMPLE_TLE) as f:
    SAMPLE_TEXT = f.read()


class FakeResponse:
    def __init__(self, text, status=200):
        self.text = text
        self.status_code = status

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"HTTP {self.status_code}")


class FakeSession:
    def __init__(self, response=None, exc=None, by_url=None):
        self.response, self.exc, self.calls = response, exc, []
        self.by_url = by_url or {}  # url substring -> response or exception

    def get(self, url, timeout, headers):
        self.calls.append(url)
        connect, read = timeout
        assert 0 < connect <= read
        for key, outcome in self.by_url.items():
            if key in url:
                if isinstance(outcome, Exception):
                    raise outcome
                return outcome
        if self.exc:
            raise self.exc
        return self.response


def test_parse_two_and_three_line():
    three = SAMPLE_TEXT.splitlines()[:3]
    recs, errs = parse_tle_text("\n".join(three + three[1:]))
    assert not errs
    assert [r.name for r in recs] == ["ISS (ZARYA)", "NORAD 25544"]
    assert recs[0].regime == "LEO"


def test_parse_reports_garbage():
    recs, errs = parse_tle_text("No GP data found\n")
    assert recs == [] and errs


def test_refresh_downloads_and_writes(tmp_path):
    session = FakeSession(FakeResponse(SAMPLE_TEXT))
    store = TLEStore(str(tmp_path), groups=("sample",), session=session)
    results = store.refresh()
    assert results["sample"].startswith("fetched")
    assert len(store.catalog) == 24
    assert (tmp_path / "sample.tle").read_text() == SAMPLE_TEXT
    assert not [p for p in os.listdir(tmp_path) if p.startswith(".tmp-")]


def test_fresh_cache_is_not_refetched(tmp_path):
    (tmp_path / "sample.tle").write_text(SAMPLE_TEXT)
    session = FakeSession(FakeResponse(SAMPLE_TEXT))
    # The sample TLEs are from 2025, so switch off the epoch check for this test.
    store = TLEStore(str(tmp_path), groups=("sample",), max_age_hours=6, session=session,
                     max_epoch_age_days=None)
    assert store.refresh() == {"sample": "cached"}
    assert session.calls == []
    assert len(store.catalog) == 24


def test_new_file_with_old_epochs_is_refetched(tmp_path):
    # A checked-out or copied file has a fresh mtime but old contents.
    (tmp_path / "sample.tle").write_text(SAMPLE_TEXT)
    session = FakeSession(FakeResponse(SAMPLE_TEXT))
    store = TLEStore(str(tmp_path), groups=("sample",), max_age_hours=6, session=session,
                     max_epoch_age_days=3)
    assert store.refresh()["sample"].startswith("fetched")
    assert len(session.calls) == 1


@pytest.mark.parametrize("session", [
    FakeSession(FakeResponse("Invalid query: \"GROUP\" not found")),  # CelesTrak's 200-with-error
    FakeSession(FakeResponse("", status=503)),
    FakeSession(exc=requests.ConnectionError("offline")),
])
def test_failed_download_keeps_old_cache(tmp_path, session):
    path = tmp_path / "sample.tle"
    path.write_text(SAMPLE_TEXT)
    old = time.time() - 24 * 3600
    os.utime(path, (old, old))  # stale, so refresh() will try to download
    store = TLEStore(str(tmp_path), groups=("sample",), max_age_hours=6, session=session)
    results = store.refresh()
    assert results["sample"].startswith("error")
    assert store.last_errors["sample"]
    assert path.read_text() == SAMPLE_TEXT
    assert len(store.catalog) == 24


def test_backs_off_after_failure(tmp_path):
    session = FakeSession(exc=requests.ConnectionError("offline"))
    store = TLEStore(str(tmp_path), groups=("sample",), session=session, failure_backoff_s=1800)
    assert store.refresh()["sample"].startswith("error")
    assert store.refresh()["sample"] == "waiting to retry"
    assert len(session.calls) == 1


def test_empty_file_counts_as_missing(tmp_path):
    (tmp_path / "sample.tle").write_text("")
    store = TLEStore(str(tmp_path), groups=("sample",))
    assert store.file_age_hours("sample") is None
    assert store.is_stale("sample")


def test_fetch_group_rejects_non_tle(tmp_path):
    store = TLEStore(str(tmp_path), groups=("x",), session=FakeSession(FakeResponse("<html>")))
    with pytest.raises(TLEFetchError):
        store.fetch_group("x")


CELESTRAK_403 = ("GP data has not updated since your last successful\n"
                 "download of GROUP=active at 2026-12-18 11:05:33 UTC.\n"
                 "Data is updated once every 2 hours.\n")


def test_parse_not_updated():
    from datetime import datetime, timezone
    from tle_store import parse_not_updated
    now = datetime(2026, 12, 18, 11, 10, tzinfo=timezone.utc)
    last, retry = parse_not_updated(CELESTRAK_403, now=now)
    assert last == datetime(2026, 12, 18, 11, 5, 33, tzinfo=timezone.utc)
    assert retry == datetime(2026, 12, 18, 13, 6, 33, tzinfo=timezone.utc)
    assert parse_not_updated("Forbidden") is None


def test_not_updated_schedules_one_retry(tmp_path):
    session = FakeSession(FakeResponse(CELESTRAK_403, status=403))
    store = TLEStore(str(tmp_path), groups=("sample",), session=session)
    assert store.refresh()["sample"].startswith("waiting")
    assert store.next_attempt("sample") is not None
    assert store.refresh()["sample"] == "waiting to retry"
    assert len(session.calls) == 1


def test_record_identifiers():
    recs, _ = parse_tle_text(SAMPLE_TEXT)
    iss = next(r for r in recs if r.norad_id == 25544)
    assert iss.intl_designator == "1998-067A"
    assert iss.launch_year == 1998
    assert iss.element_set_number == 999
    assert iss.rev_number_at_epoch == 52720


def test_fallback_used_when_primary_unreachable(tmp_path):
    session = FakeSession(by_url={"celestrak": requests.ConnectTimeout("blocked"),
                                  "mirror": FakeResponse(SAMPLE_TEXT)})
    store = TLEStore(str(tmp_path), groups=("sample",), session=session,
                     fallback_url_template="https://mirror.example/{group}.tle")
    assert store.refresh()["sample"] == "fetched 24 objects"
    assert session.calls[-1] == "https://mirror.example/sample.tle"
    assert len(store.catalog) == 24


def test_both_sources_failing_reports_both(tmp_path):
    session = FakeSession(by_url={"celestrak": requests.ConnectTimeout("blocked"),
                                  "mirror": FakeResponse("", status=404)})
    store = TLEStore(str(tmp_path), groups=("sample",), session=session,
                     fallback_url_template="https://mirror.example/{group}.tle")
    result = store.refresh()["sample"]
    assert "primary failed" in result and "fallback failed" in result
    assert len(store.catalog) == 0


def test_primary_preferred_when_reachable(tmp_path):
    session = FakeSession(FakeResponse(SAMPLE_TEXT))
    store = TLEStore(str(tmp_path), groups=("sample",), session=session,
                     fallback_url_template="https://mirror.example/{group}.tle")
    store.refresh()
    assert len(session.calls) == 1 and "celestrak" in session.calls[0]

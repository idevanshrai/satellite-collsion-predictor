from datetime import datetime, timedelta, timezone

import pytest

from risk import CATEGORIES, accuracy_note, categorize, freshness, tle_age_days


@pytest.mark.parametrize("km,key", [
    (0.0, "very_close"),
    (0.99, "very_close"),
    (1.0, "close"),
    (4.99, "close"),
    (5.0, "near"),
    (24.9, "near"),
    (25.0, "distant"),
    (10000, "distant"),
])
def test_categorize_boundaries(km, key):
    assert categorize(km)["key"] == key


def test_categories_are_ordered_and_open_ended():
    bounds = [c["max_km"] for c in CATEGORIES]
    assert bounds[-1] is None
    assert bounds[:-1] == sorted(bounds[:-1])


def test_no_probability_language():
    text = " ".join(c["description"] for c in CATEGORIES).lower()
    assert "evasive" not in text
    assert "probability of collision" not in text or "compute" in text


def test_tle_age_and_freshness():
    epoch = datetime(2025, 9, 1, tzinfo=timezone.utc)
    assert tle_age_days(epoch, epoch + timedelta(days=2)) == pytest.approx(2.0)
    assert tle_age_days(epoch, epoch - timedelta(days=1)) == pytest.approx(-1.0)
    assert freshness(1) == "fresh"
    assert freshness(5) == "aging"
    assert freshness(30) == "stale"


def test_accuracy_note_warns_for_old_tles():
    assert "indicative" not in accuracy_note(0.5)
    assert "10.0 days" in accuracy_note(10)

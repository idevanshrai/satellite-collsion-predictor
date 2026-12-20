import os
from dataclasses import replace

import pytest
from sgp4.api import WGS72, Satrec

from tle_store import parse_tle_file

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
SAMPLE_TLE = os.path.join(DATA_DIR, "sample.tle")


@pytest.fixture(scope="session")
def records():
    recs, errors = parse_tle_file(SAMPLE_TLE)
    assert not errors
    return {r.name: r for r in recs}


@pytest.fixture(scope="session")
def start(records):
    """Window start at the newest epoch in the sample, so results don't
    depend on today's date."""
    return max(r.epoch for r in records.values())


def broken_satrec():
    """Elements whose orbit is below Earth's surface: SGP4 returns error 6 (decayed).

    Mean motion 0.08 rad/min is a period of about 79 min, shorter than a
    surface-grazing orbit (about 84 min), so the semi-major axis is less than
    one Earth radius.
    """
    sat = Satrec()
    sat.sgp4init(WGS72, "i", 99999, 25000.0, 0.0, 0.0, 0.0,
                 0.001, 0.0, 0.9, 0.0, 0.08, 0.0)
    return sat


@pytest.fixture(scope="session")
def broken_record(records):
    """A record with ODIN's orbit shell (so it passes the apsis filter for the
    ISS) but decayed elements."""
    return replace(records["ODIN"], norad_id=99999, name="BROKEN SAT", satrec=broken_satrec())

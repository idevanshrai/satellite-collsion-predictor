"""SGP4 propagation and closest-approach search.

All times are timezone-aware UTC datetimes. Positions are in the TEME frame
(the frame SGP4 outputs), in km; velocities in km/s.
"""
import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import numpy as np
from scipy.optimize import minimize_scalar
from sgp4.api import SGP4_ERRORS, jday

DEFAULT_WINDOW_HOURS = 24.0
DEFAULT_STEP_S = 60.0
SECONDS_PER_DAY = 86400.0

# WGS-84 ellipsoid, used only to report geodetic latitude/longitude/altitude.
WGS84_A_KM = 6378.137
WGS84_F = 1 / 298.257223563


class PropagationError(Exception):
    """SGP4 returned a non-zero error code (decayed or invalid elements)."""

    def __init__(self, label, code, when):
        self.label = label
        self.code = int(code)
        self.when = when
        reason = SGP4_ERRORS.get(self.code, "unknown SGP4 error")
        super().__init__(
            f"SGP4 error {self.code} for {label} at {iso(when)}: {reason}"
        )


def utc_now():
    return datetime.now(timezone.utc)


def ensure_utc(dt):
    if dt.tzinfo is None:
        raise ValueError("datetime must be timezone-aware")
    return dt.astimezone(timezone.utc)


def iso(dt):
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class TimeBase:
    """A start time, pre-split into SGP4's (jd, fr) Julian date pair.

    Times inside a window are float seconds after `start`; SGP4 accepts a
    fractional day `fr` larger than 1, so offsets are simply added to fr.
    """

    def __init__(self, start):
        self.start = ensure_utc(start)
        s = self.start
        self.jd0, self.fr0 = jday(s.year, s.month, s.day, s.hour, s.minute,
                                  s.second + s.microsecond * 1e-6)

    def at(self, offset_s):
        return self.start + timedelta(seconds=float(offset_s))

    def arrays(self, offsets_s):
        offsets_s = np.asarray(offsets_s, dtype=float)
        return np.full(offsets_s.shape, self.jd0), self.fr0 + offsets_s / SECONDS_PER_DAY


def time_grid(hours, step_s):
    """Sample offsets in seconds: 0, step, 2*step, ... up to and including the window end."""
    return np.arange(0.0, hours * 3600.0 + step_s / 2, step_s)


def propagate(sat, base, offsets_s, label="satellite"):
    """Vectorised SGP4 over many times: returns (r, v) arrays of shape (n, 3).

    Raises PropagationError at the first sample with a non-zero error code,
    instead of silently dropping it.
    """
    jd, fr = base.arrays(offsets_s)
    err, r, v = sat.sgp4_array(jd, fr)
    bad = np.flatnonzero(err)
    if bad.size:
        i = bad[0]
        raise PropagationError(label, err[i], base.at(np.asarray(offsets_s)[i]))
    return r, v


def state_at(sat, base, offset_s, label="satellite"):
    """Single-time SGP4: position and velocity as numpy arrays."""
    err, r, v = sat.sgp4(base.jd0, base.fr0 + offset_s / SECONDS_PER_DAY)
    if err:
        raise PropagationError(label, err, base.at(offset_s))
    return np.array(r), np.array(v)


def local_minima(d):
    """Indices of local minima in a sampled distance series (endpoints included).

    Strict on the left, non-strict on the right, so a flat run gives one
    candidate instead of one per sample. The global minimum is always kept.
    """
    n = len(d)
    if n < 3:
        return [int(np.argmin(d))]
    idx = set((np.flatnonzero((d[1:-1] < d[:-2]) & (d[1:-1] <= d[2:])) + 1).tolist())
    if d[0] <= d[1]:
        idx.add(0)
    if d[-1] < d[-2]:
        idx.add(n - 1)
    idx.add(int(np.argmin(d)))
    return sorted(idx)


def refine_minimum(sat1, sat2, base, t_sample, d_sample, step_s, window_s, labels):
    """Refine one sampled local minimum with a bounded Brent search.

    The true minimum lies within one step of the sample, so the search is
    confined to [t - step, t + step] and cannot jump to another encounter.
    Never returns a result worse than the sample itself.
    """
    lo = max(0.0, t_sample - step_s)
    hi = min(window_s, t_sample + step_s)

    def distance(t):
        ra, _ = state_at(sat1, base, t, labels[0])
        rb, _ = state_at(sat2, base, t, labels[1])
        return float(np.linalg.norm(ra - rb))

    res = minimize_scalar(distance, bounds=(lo, hi), method="bounded",
                          options={"xatol": 1e-3})
    if res.fun < d_sample:
        return float(res.x), float(res.fun)
    return float(t_sample), float(d_sample)


@dataclass
class ClosestApproach:
    start: datetime
    hours: float
    step_s: float
    tca: datetime
    miss_distance_km: float
    relative_speed_km_s: float
    r1_tca: np.ndarray
    r2_tca: np.ndarray
    v1_tca: np.ndarray
    v2_tca: np.ndarray
    coarse_tca: datetime
    coarse_miss_distance_km: float
    sample_distances_km: np.ndarray

    def to_dict(self):
        return {
            "tca": iso(self.tca),
            "miss_distance_km": round(self.miss_distance_km, 3),
            "relative_speed_km_s": round(self.relative_speed_km_s, 3),
            "positions_at_tca_km": {
                "frame": "TEME",
                "sat1": [round(float(x), 3) for x in self.r1_tca],
                "sat2": [round(float(x), 3) for x in self.r2_tca],
            },
            "coarse": {
                "tca": iso(self.coarse_tca),
                "miss_distance_km": round(self.coarse_miss_distance_km, 3),
            },
            "samples": {
                "start": iso(self.start),
                "step_s": self.step_s,
                "distance_km": [round(float(x), 3) for x in self.sample_distances_km],
            },
        }


def find_closest_approach(sat1, sat2, start=None, hours=DEFAULT_WINDOW_HOURS,
                          step_s=DEFAULT_STEP_S, labels=("satellite 1", "satellite 2")):
    """Time and distance of closest approach between two satellites.

    1. Coarse scan: propagate both objects every `step_s` seconds over the
       window with sgp4_array (one C call per satellite).
    2. Every local minimum of the sampled distance is a candidate encounter.
    3. Each candidate is refined with a bounded Brent search over one step
       either side; the smallest refined distance gives the TCA.
    """
    base = TimeBase(start or utc_now())
    window_s = hours * 3600.0
    offsets = time_grid(hours, step_s)
    r1, _ = propagate(sat1, base, offsets, labels[0])
    r2, _ = propagate(sat2, base, offsets, labels[1])
    d = np.linalg.norm(r1 - r2, axis=1)

    best_t, best_d = None, np.inf
    for i in local_minima(d):
        t, dist = refine_minimum(sat1, sat2, base, offsets[i], d[i], step_s, window_s, labels)
        if dist < best_d:
            best_t, best_d = t, dist

    ra, va = state_at(sat1, base, best_t, labels[0])
    rb, vb = state_at(sat2, base, best_t, labels[1])
    i_coarse = int(np.argmin(d))

    return ClosestApproach(
        start=base.start,
        hours=hours,
        step_s=step_s,
        tca=base.at(best_t),
        miss_distance_km=float(np.linalg.norm(ra - rb)),
        relative_speed_km_s=float(np.linalg.norm(va - vb)),
        r1_tca=ra,
        r2_tca=rb,
        v1_tca=va,
        v2_tca=vb,
        coarse_tca=base.at(offsets[i_coarse]),
        coarse_miss_distance_km=float(d[i_coarse]),
        sample_distances_km=d,
    )


def gmst_rad(dt):
    """Greenwich mean sidereal time (IAU 1982 model, the one SGP4 uses)."""
    base = TimeBase(dt)
    tut1 = (base.jd0 + base.fr0 - 2451545.0) / 36525.0
    seconds = (-6.2e-6 * tut1 ** 3 + 0.093104 * tut1 ** 2
               + (876600.0 * 3600 + 8640184.812866) * tut1 + 67310.54841)
    return math.radians(seconds / 240.0) % (2 * math.pi)


def sun_direction(dt):
    """Unit vector from Earth to the Sun in the equatorial frame of date.

    Low-precision solar coordinates from the Astronomical Almanac (about 0.01
    degrees). The equator of date is within arcseconds of TEME, far below what
    a shadow test needs.
    """
    base = TimeBase(dt)
    n = base.jd0 + base.fr0 - 2451545.0
    mean_lon = math.radians((280.460 + 0.9856474 * n) % 360)
    anomaly = math.radians((357.528 + 0.9856003 * n) % 360)
    lam = mean_lon + math.radians(1.915) * math.sin(anomaly) + math.radians(0.020) * math.sin(2 * anomaly)
    eps = math.radians(23.439 - 0.0000004 * n)
    return np.array([math.cos(lam), math.cos(eps) * math.sin(lam), math.sin(eps) * math.sin(lam)])


def is_sunlit(r_teme, dt):
    """Cylindrical Earth-shadow model: in shadow only if behind the Earth
    (relative to the Sun) and within one Earth radius of the Earth-Sun line.
    Ignores the penumbra, which lasts seconds for LEO."""
    s = sun_direction(dt)
    r = np.asarray(r_teme, dtype=float)
    along = float(r @ s)
    if along >= 0:
        return True
    return float(np.linalg.norm(r - along * s)) > WGS84_A_KM


def geodetic(r_teme, dt):
    """Geodetic latitude/longitude (deg) and altitude (km) of a TEME position.

    Rotates TEME into an Earth-fixed frame by GMST (polar motion ignored, which
    is metres), then solves for latitude on the WGS-84 ellipsoid iteratively.
    """
    g = gmst_rad(dt)
    x, y, z = r_teme
    xe = math.cos(g) * x + math.sin(g) * y
    ye = -math.sin(g) * x + math.cos(g) * y
    e2 = WGS84_F * (2 - WGS84_F)
    p = math.hypot(xe, ye)
    lat = math.atan2(z, p * (1 - e2))
    h = 0.0
    for _ in range(6):
        n = WGS84_A_KM / math.sqrt(1 - e2 * math.sin(lat) ** 2)
        h = p / math.cos(lat) - n
        lat = math.atan2(z, p * (1 - e2 * n / (n + h)))
    lon = math.degrees(math.atan2(ye, xe))
    return math.degrees(lat), lon, h

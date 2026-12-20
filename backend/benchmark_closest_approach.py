"""Compare closest-approach methods on real TLE pairs.

    legacy  : the original algorithm (scalar SGP4 every 5 min, keep smallest sample)
    coarse  : new 60 s vectorised scan, before refinement
    refined : coarse scan + bounded Brent refinement around every local minimum
    brute   : 1 s vectorised scan over the whole window (reference)

Each pair's window starts at the newer of the two TLE epochs, so the result
does not depend on how old the cached TLE file is. Run from backend/:

    python benchmark_closest_approach.py [path/to/file.tle]
"""
import math
import random
import sys
import time

import numpy as np

from predictor import PropagationError, TimeBase, find_closest_approach, propagate, time_grid
from tle_store import parse_tle_file

HOURS = 24
NAMED_PAIRS = [
    ("ISS (ZARYA)", "CSS (TIANHE)"),
    ("ISS (ZARYA)", "HST"),
    ("HST", "SENTINEL-2A"),
]
RANDOM_LEO_PAIRS = 7
SEED = 42


def legacy(sat1, sat2, base, hours=HOURS, step_minutes=5):
    """The original compute_min_distance, with an explicit start time."""
    best = math.inf
    for m in range(0, hours * 60, step_minutes):
        fr = base.fr0 + m * 60 / 86400.0
        e1, r1, _ = sat1.sgp4(base.jd0, fr)
        e2, r2, _ = sat2.sgp4(base.jd0, fr)
        if e1 == 0 and e2 == 0:
            best = min(best, float(np.linalg.norm(np.subtract(r1, r2))))
    return best


def brute(sat1, sat2, base, hours=HOURS):
    offsets = time_grid(hours, 1.0)
    r1, _ = propagate(sat1, base, offsets)
    r2, _ = propagate(sat2, base, offsets)
    d = np.linalg.norm(r1 - r2, axis=1)
    i = int(np.argmin(d))
    return float(d[i]), base.at(offsets[i])


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else "tle/active.tle"
    records, _ = parse_tle_file(path)
    by_name = {r.name: r for r in records}
    rng = random.Random(SEED)
    leo = sorted(r.name for r in records if r.regime == "LEO")
    pairs = [p for p in NAMED_PAIRS if p[0] in by_name and p[1] in by_name]
    pairs += [tuple(rng.sample(leo, 2)) for _ in range(RANDOM_LEO_PAIRS)]

    print("| Pair | Legacy 5 min (km) | Coarse 60 s (km) | Refined (km) | Brute 1 s (km) "
          "| TCA diff vs brute (s) | v_rel (km/s) | Legacy overestimate (km) |")
    print("|---|---:|---:|---:|---:|---:|---:|---:|")
    t_new = t_brute = 0.0
    for a, b in pairs:
        ra, rb = by_name[a], by_name[b]
        base = TimeBase(max(ra.epoch, rb.epoch))
        try:
            old_d = legacy(ra.satrec, rb.satrec, base)
            t0 = time.perf_counter()
            res = find_closest_approach(ra.satrec, rb.satrec, start=base.start, hours=HOURS,
                                        labels=(a, b))
            t_new += time.perf_counter() - t0
            t0 = time.perf_counter()
            bf_d, bf_t = brute(ra.satrec, rb.satrec, base)
            t_brute += time.perf_counter() - t0
        except PropagationError as e:
            print(f"| {a} / {b} | skipped: {e} |||||||")
            continue
        dt = abs((res.tca - bf_t).total_seconds())
        print(f"| {a} / {b} | {old_d:.2f} | {res.coarse_miss_distance_km:.2f} "
              f"| {res.miss_distance_km:.3f} | {bf_d:.3f} | {dt:.2f} "
              f"| {res.relative_speed_km_s:.2f} | {old_d - res.miss_distance_km:.2f} |")

    print(f"\nTotal time: refined method {t_new:.2f} s, brute 1 s scan {t_brute:.2f} s")


if __name__ == "__main__":
    main()

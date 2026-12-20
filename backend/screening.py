"""One-vs-all conjunction screening.

Pipeline for one primary object against the whole catalogue:

1. Apsis filter: two orbits can only meet if their radial shells
   [perigee, apogee] overlap. Pairs that miss by more than `pad_km` are dropped
   without propagating them. The pad covers drag over the window and the
   difference between SGP4 mean elements and the real (osculating) radius.
2. Coarse scan: the remaining candidates are propagated in batches with
   SatrecArray (one C call per batch) on the same 60 s grid as the primary.
3. Branch and bound refinement: the distance between two objects changes no
   faster than their relative speed, so a sampled local minimum d_i cannot
   hide a true minimum below d_i - v_rel_max * step. Candidate minima are
   refined in order of that lower bound, and the search stops once the bound
   exceeds the current N-th best distance. Only encounters that could make
   the top N are ever refined.
"""
import time
from dataclasses import dataclass, field
from datetime import datetime

import numpy as np
from sgp4.api import SatrecArray

from predictor import (DEFAULT_STEP_S, DEFAULT_WINDOW_HOURS, PropagationError, TimeBase,
                       local_minima, propagate, refine_minimum, state_at, time_grid)

DEFAULT_PAD_KM = 50.0
DEFAULT_TOP_N = 20
BATCH_SIZE = 400
# The maximum relative speed is taken over the samples; a 10% margin covers
# the (small) chance that it peaks between samples.
LIPSCHITZ_MARGIN = 1.1


def apsis_overlap(a, b, pad_km=DEFAULT_PAD_KM):
    """True if the radial shells of two orbits come within pad_km of each other."""
    return max(a.perigee_alt_km, b.perigee_alt_km) - min(a.apogee_alt_km, b.apogee_alt_km) <= pad_km


@dataclass
class ScreeningHit:
    record: object
    tca: datetime
    miss_distance_km: float
    relative_speed_km_s: float


@dataclass
class ScreeningResult:
    start: datetime
    hours: float
    step_s: float
    hits: list
    stats: dict = field(default_factory=dict)


def screen(primary, records, start, hours=DEFAULT_WINDOW_HOURS, step_s=DEFAULT_STEP_S,
           top_n=DEFAULT_TOP_N, pad_km=DEFAULT_PAD_KM):
    """Screen `primary` against `records`; return the top_n closest approaches.

    Raises PropagationError if the primary itself cannot be propagated.
    Candidates that fail to propagate are reported in stats, not hidden.
    """
    t_begin = time.perf_counter()
    base = TimeBase(start)
    window_s = hours * 3600.0
    offsets = time_grid(hours, step_s)
    r0, v0 = propagate(primary.satrec, base, offsets, primary.name)

    total, same_elements, candidates = 0, [], []
    for rec in records:
        if rec.norad_id == primary.norad_id:
            continue
        total += 1
        if rec.elements_key == primary.elements_key:
            same_elements.append(rec.name)
        elif apsis_overlap(primary, rec, pad_km):
            candidates.append(rec)

    jd, fr = base.arrays(offsets)
    best_d = np.full(len(candidates), np.inf)
    best_t = np.zeros(len(candidates))
    entries = []  # (lower_bound_km, candidate_index, t_sample, d_sample)
    failed = {}

    for b0 in range(0, len(candidates), BATCH_SIZE):
        batch = candidates[b0:b0 + BATCH_SIZE]
        err, r, v = SatrecArray([c.satrec for c in batch]).sgp4(jd, fr)
        with np.errstate(invalid="ignore"):
            d = np.linalg.norm(r - r0, axis=2)
            lip = np.linalg.norm(v - v0, axis=2).max(axis=1) * LIPSCHITZ_MARGIN
        for k, cand in enumerate(batch):
            idx = b0 + k
            bad = np.flatnonzero(err[k])
            if bad.size:
                failed[idx] = PropagationError(cand.name, err[k, bad[0]], base.at(offsets[bad[0]]))
                continue
            dk = d[k]
            i_min = int(np.argmin(dk))
            best_d[idx], best_t[idx] = dk[i_min], offsets[i_min]
            for i in local_minima(dk):
                entries.append((dk[i] - lip[k] * step_s, idx, offsets[i], dk[i]))

    k_top = min(top_n, int(np.isfinite(best_d).sum()))
    refinements = 0
    if k_top > 0:
        entries.sort(key=lambda e: e[0])
        cutoff = np.partition(best_d, k_top - 1)[k_top - 1]
        for lower_bound, idx, t_i, d_i in entries:
            if lower_bound > cutoff:
                break  # no remaining encounter can enter the top N
            if idx in failed or lower_bound >= best_d[idx]:
                continue
            cand = candidates[idx]
            try:
                t, dist = refine_minimum(primary.satrec, cand.satrec, base, t_i, d_i,
                                         step_s, window_s, (primary.name, cand.name))
            except PropagationError as exc:
                failed[idx] = exc
                best_d[idx] = np.inf
                cutoff = np.partition(best_d, k_top - 1)[k_top - 1]
                continue
            refinements += 1
            if dist < best_d[idx]:
                best_d[idx], best_t[idx] = dist, t
                cutoff = np.partition(best_d, k_top - 1)[k_top - 1]

    hits = []
    for idx in np.argsort(best_d)[:k_top]:
        if not np.isfinite(best_d[idx]):
            continue
        cand = candidates[idx]
        _, va = state_at(primary.satrec, base, best_t[idx], primary.name)
        _, vb = state_at(cand.satrec, base, best_t[idx], cand.name)
        hits.append(ScreeningHit(cand, base.at(best_t[idx]), float(best_d[idx]),
                                 float(np.linalg.norm(va - vb))))

    stats = {
        "catalog_objects": total,
        "same_element_set": same_elements,
        "after_apsis_filter": len(candidates),
        "apsis_pad_km": pad_km,
        "propagation_failures": len(failed),
        "failure_examples": [
            {"name": e.label, "sgp4_error_code": e.code, "message": str(e)}
            for e in list(failed.values())[:10]
        ],
        "refinements": refinements,
        "elapsed_s": round(time.perf_counter() - t_begin, 3),
    }
    return ScreeningResult(base.start, hours, step_s, hits, stats)

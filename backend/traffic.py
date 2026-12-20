"""Catalogue-wide (all-vs-all) conjunction screening.

With N objects there are N(N-1)/2 pairs: about 1.3e8 for 16,000 objects,
far too many to scan pair by pair. Instead, at every time step:

1. Propagate the whole catalogue at once (SatrecArray, one C call per chunk).
2. Build a k-d tree of the positions and ask it for every pair closer than
   a search radius S (scipy's cKDTree.query_pairs, O(N log N + pairs)).
3. For each such pair, use positions and velocities to compute the
   linear-motion closest approach: t* = -dr.dv / |dv|^2, d* = |dr + dv t*|.
   Over half a step (10 s) the relative acceleration of two nearby objects
   moves them by metres, so d* is an accurate estimate of the true miss.
4. Keep the pair only if |t*| <= step/2, i.e. the encounter's TCA falls in
   this step's half-interval. Each encounter is then found exactly once.

Why nothing is missed: if an encounter has true miss d0 < T, the sample
nearest its TCA is at most step/2 away in time, so the separation there is
at most sqrt(d0^2 + (v*step/2)^2) <= T + v_max*step/2. Choosing
S = T + v_max*step/2 guarantees the pair is in the tree query at that step.

Finally the best candidates are refined with the same bounded Brent search
as the pairwise analysis (predictor.refine_minimum).

This runs in a separate process (ProcessPoolExecutor) so the SGP4 C code,
which holds Python's GIL, never slows down API requests. On small hosts the
run can instead be done elsewhere (tools/compute_traffic.py, run by the
update-tle GitHub Action) and served from a URL with RemoteTraffic.
"""
import logging
import threading
import time
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timedelta, timezone

import numpy as np
import requests
from scipy.spatial import cKDTree
from sgp4.api import Satrec, SatrecArray

from predictor import (PropagationError, TimeBase, iso, refine_minimum, state_at, time_grid,
                       utc_now)

log = logging.getLogger(__name__)

DEFAULT_STEP_S = 20.0
DEFAULT_THRESHOLD_KM = 10.0
V_MAX_KM_S = 16.0          # head-on LEO encounter: about 2 x 7.8 km/s
CO_LOCATED_V_KM_S = 0.001  # pairs moving together (docked, formation flying) are not conjunctions
CHUNK_STEPS = 60


def screen_catalog(objects, start, hours=24.0, step_s=DEFAULT_STEP_S,
                   threshold_km=DEFAULT_THRESHOLD_KM, top_n=100, progress=None):
    """objects: list of (norad_id, name, line1, line2). Returns a JSON-ready dict."""
    t_begin = time.perf_counter()
    sats = [Satrec.twoline2rv(l1, l2) for _, _, l1, l2 in objects]
    n = len(sats)
    base = TimeBase(start)
    window_s = hours * 3600.0
    offsets = time_grid(hours, step_s)
    radius = threshold_km + V_MAX_KM_S * step_s / 2
    half = step_s / 2

    # Best estimate per pair: key = i * n + j (i < j) -> (d*, t*)
    best = {}
    co_located = set()
    pair_checks = 0
    sat_array = SatrecArray(sats)

    for c0 in range(0, len(offsets), CHUNK_STEPS):
        chunk = offsets[c0:c0 + CHUNK_STEPS]
        jd, fr = base.arrays(chunk)
        err, r, v = sat_array.sgp4(jd, fr)
        for k, t in enumerate(chunk):
            good = np.flatnonzero(err[:, k] == 0)
            if good.size < 2:
                continue
            pos = r[good, k, :]
            pairs = cKDTree(pos).query_pairs(radius, output_type="ndarray")
            if not len(pairs):
                continue
            pair_checks += len(pairs)
            a = good[pairs[:, 0]]
            b = good[pairs[:, 1]]
            dr = r[b, k, :] - r[a, k, :]
            dv = v[b, k, :] - v[a, k, :]
            dv2 = np.einsum("ij,ij->i", dv, dv)
            moving = dv2 > CO_LOCATED_V_KM_S ** 2
            for i, j in zip(a[~moving], b[~moving]):
                co_located.add((min(i, j), max(i, j)))
            a, b, dr, dv, dv2 = a[moving], b[moving], dr[moving], dv[moving], dv2[moving]
            t_star = -np.einsum("ij,ij->i", dr, dv) / dv2
            d_star = np.linalg.norm(dr + dv * t_star[:, None], axis=1)
            hit = (np.abs(t_star) <= half + 1e-9) & (d_star <= threshold_km)
            for i, j, d, ts in zip(a[hit], b[hit], d_star[hit], t_star[hit]):
                key = (min(i, j), max(i, j))
                tca = float(t + ts)
                if 0 <= tca <= window_s and (key not in best or d < best[key][0]):
                    best[key] = (float(d), tca)
        if progress:
            progress(min(1.0, (c0 + len(chunk)) / len(offsets)))

    # Refine the closest candidates exactly, keep one entry per pair.
    candidates = sorted(best.items(), key=lambda kv: kv[1][0])[: max(top_n * 2, top_n + 20)]
    results = []
    failures = 0
    for (i, j), (d_est, t_est) in candidates:
        labels = (objects[i][1], objects[j][1])
        try:
            # refine_minimum never returns worse than the sample it is given, so give it
            # the real SGP4 distance at t_est, not the linear estimate (which can undershoot).
            ra, _ = state_at(sats[i], base, t_est, labels[0])
            rb, _ = state_at(sats[j], base, t_est, labels[1])
            d_at_est = float(np.linalg.norm(ra - rb))
            t_ref, d_ref = refine_minimum(sats[i], sats[j], base, t_est, d_at_est, half, window_s, labels)
            _, va = state_at(sats[i], base, t_ref, labels[0])
            _, vb = state_at(sats[j], base, t_ref, labels[1])
        except PropagationError:
            failures += 1
            continue
        results.append({
            "sat1": {"id": objects[i][0], "name": objects[i][1]},
            "sat2": {"id": objects[j][0], "name": objects[j][1]},
            "tca": iso(base.at(t_ref)),
            "miss_distance_km": round(d_ref, 3),
            "linear_estimate_km": round(d_est, 3),
            "relative_speed_km_s": round(float(np.linalg.norm(va - vb)), 3),
        })
    results.sort(key=lambda x: x["miss_distance_km"])

    return {
        "window": {"start": iso(base.start), "hours": hours, "step_s": step_s},
        "threshold_km": threshold_km,
        "results": results[:top_n],
        "stats": {
            "objects": n,
            "pairs_possible": n * (n - 1) // 2,
            "pair_checks": int(pair_checks),
            "search_radius_km": radius,
            "encounters_under_threshold": len(best),
            "co_located_pairs": len(co_located),
            "refine_failures": failures,
            "elapsed_s": round(time.perf_counter() - t_begin, 2),
        },
    }


def _run(objects, start_iso, hours, threshold_km, top_n):
    """Process-pool entry point (top-level so it can be pickled)."""
    start = datetime.fromisoformat(start_iso.replace("Z", "+00:00"))
    return screen_catalog(objects, start, hours=hours, threshold_km=threshold_km, top_n=top_n)


class TrafficService:
    """Runs screen_catalog in a worker process and caches the latest result.

    A new run starts when the catalogue changes or the cached result is older
    than `max_age`. Only one run at a time.
    """

    def __init__(self, store, hours=24.0, threshold_km=DEFAULT_THRESHOLD_KM, top_n=100,
                 max_age=timedelta(hours=3)):
        self.store = store
        self.hours = hours
        self.threshold_km = threshold_km
        self.top_n = top_n
        self.max_age = max_age
        self._executor = None
        self._future = None
        self._lock = threading.Lock()
        self.result = None
        self.result_version = None
        self.started_at = None
        self.error = None

    def _stale(self):
        if self.result is None:
            return True
        if self.result_version != self.store.catalog.version:
            return True
        start = datetime.fromisoformat(self.result["window"]["start"].replace("Z", "+00:00"))
        return utc_now() - start > self.max_age

    def ensure_started(self):
        with self._lock:
            if self._future is not None and not self._future.done():
                return
            if self._future is not None:
                self._collect()
            if not self._stale() or len(self.store.catalog) < 2:
                return
            catalog = self.store.catalog
            objects = [(r.norad_id, r.name, r.line1, r.line2) for r in catalog.records.values()]
            if self._executor is None:
                self._executor = ProcessPoolExecutor(max_workers=1)
            self.started_at = utc_now()
            self._pending_version = catalog.version
            self._future = self._executor.submit(_run, objects, iso(self.started_at), self.hours,
                                                 self.threshold_km, self.top_n)
            log.info("Catalogue-wide screening started (%d objects)", len(objects))

    def _collect(self):
        fut, self._future = self._future, None
        try:
            self.result = fut.result()
            self.result_version = self._pending_version
            self.error = None
            log.info("Catalogue-wide screening done in %.1f s", self.result["stats"]["elapsed_s"])
        except Exception as exc:  # a crash in the worker must not take the API down
            self.error = str(exc)
            log.exception("Catalogue-wide screening failed")

    def status(self):
        self.ensure_started()
        with self._lock:
            if self._future is not None and self._future.done():
                self._collect()
            running = self._future is not None
        return {
            "state": "running" if running else ("ready" if self.result else ("error" if self.error else "idle")),
            "running_since": iso(self.started_at) if running and self.started_at else None,
            "error": self.error,
            "result": self.result,
            "catalog_version": self.result_version,
        }


def density(records, alt_range=(150.0, 2000.0), alt_bin_km=25.0, inc_bin_deg=2.0):
    """2D histogram of LEO objects by mean altitude and inclination, per object kind."""
    alt_edges = np.arange(alt_range[0], alt_range[1] + alt_bin_km, alt_bin_km)
    inc_edges = np.arange(0.0, 180.0 + inc_bin_deg, inc_bin_deg)
    out = {}
    for kind in ("payload", "rocket body", "debris"):
        alts = [(r.perigee_alt_km + r.apogee_alt_km) / 2 for r in records if r.kind == kind]
        incs = [r.inclination_deg for r in records if r.kind == kind]
        hist, _, _ = np.histogram2d(alts, incs, bins=[alt_edges, inc_edges])
        out[kind] = hist.astype(int).tolist()
    return {
        "altitude_edges_km": alt_edges.tolist(),
        "inclination_edges_deg": inc_edges.tolist(),
        "counts": out,
    }


class RemoteTraffic:
    """Serves a catalogue-wide screening computed elsewhere, read from `url`.

    Same status() shape as TrafficService, so the API and frontend do not
    change. The JSON is re-read every `poll_s`, or `retry_s` after a failed
    read, which keeps the previous result. Encounters whose TCA has passed
    are dropped.
    """

    def __init__(self, url, session=None, poll_s=1800.0, retry_s=120.0, timeout_s=20.0,
                 user_agent="satellite-collision-predictor/1.0"):
        self.url = url
        self.session = session or requests.Session()
        self.poll_s = poll_s
        self.retry_s = retry_s
        self.timeout_s = timeout_s
        self.user_agent = user_agent
        self.result = None
        self.error = None
        self._next_poll = 0.0
        self._lock = threading.Lock()

    def _refresh(self):
        try:
            resp = self.session.get(self.url, timeout=(min(10.0, self.timeout_s), self.timeout_s),
                                    headers={"User-Agent": self.user_agent})
            resp.raise_for_status()
            data = resp.json()
            if not isinstance(data, dict) or not isinstance(data.get("results"), list):
                raise ValueError("unexpected JSON shape")
            self.result, self.error = data, None
            self._next_poll = time.time() + self.poll_s
        except (requests.RequestException, ValueError) as exc:
            self.error = f"Could not read precomputed traffic data: {exc}"
            self._next_poll = time.time() + self.retry_s
            log.warning("%s", self.error)

    def status(self):
        with self._lock:
            if time.time() >= self._next_poll:
                self._refresh()
            result = self.result
        if result is not None:
            now = utc_now()
            upcoming = [r for r in result["results"]
                        if datetime.fromisoformat(r["tca"].replace("Z", "+00:00")) >= now]
            result = {**result, "results": upcoming}
        return {
            "state": "ready" if result else "error",
            "running_since": None,
            "error": None if result else (self.error or "No precomputed traffic data yet."),
            "result": result,
            "catalog_version": result.get("catalog_version") if result else None,
        }

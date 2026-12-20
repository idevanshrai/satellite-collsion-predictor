"""Flask API for the satellite collision predictor.

Run locally:      python app.py
Run in production: gunicorn --workers 1 --threads 4 "app:create_app()"
"""
import hashlib
import hmac
import logging
import os
import threading
from datetime import datetime, timezone

import numpy as np
from flask import Flask, jsonify, request, send_from_directory
from flask_cors import CORS

import encounter
from config import Config
from encounter import DEFAULT_HARD_BODY_RADIUS_M
from predictor import (DEFAULT_STEP_S, DEFAULT_WINDOW_HOURS, PropagationError, TimeBase,
                       find_closest_approach, geodetic, is_sunlit, iso, state_at, utc_now)
from risk import ACCURACY_NOTE, CATEGORIES, accuracy_note, categorize, freshness, tle_age_days
from screening import DEFAULT_TOP_N, screen
from tle_store import TLEStore
from traffic import RemoteTraffic, TrafficService, density

FRONTEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "frontend"))
log = logging.getLogger(__name__)


class ApiError(Exception):
    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status = status
        self.message = message
        self.extra = extra


def build_store(config):
    store = TLEStore(
        config.tle_dir,
        groups=config.tle_groups,
        max_age_hours=config.tle_max_age_hours,
        timeout_s=config.fetch_timeout_s,
        min_manual_interval_s=config.refresh_min_interval_s,
        user_agent=config.user_agent,
        fallback_url_template=config.tle_fallback_url,
    )
    if config.auto_fetch:
        store.refresh()  # downloads only groups whose cache is missing or stale
    else:
        store.reload()
    if config.background_refresh:
        store.start_background_refresh(config.refresh_check_interval_s)
    return store


def create_app(config=None, store=None):
    config = config or Config.from_env()
    store = store or build_store(config)

    app = Flask(__name__, static_folder=FRONTEND_DIR, static_url_path="")
    app.config["APP_CONFIG"] = config
    app.extensions["tle_store"] = store
    if config.traffic_url:
        traffic = RemoteTraffic(config.traffic_url, user_agent=config.user_agent)
    else:
        traffic = TrafficService(store)
    app.extensions["traffic"] = traffic
    CORS(app, origins=list(config.cors_origins))
    screen_lock = threading.Lock()

    # ---------- helpers ----------
    def catalog():
        cat = store.catalog
        if len(cat) == 0:
            raise ApiError(503, "No TLE data loaded yet. The server could not download "
                                "or read any TLE files; check the logs.")
        return cat

    def lookup(param):
        key = request.args.get(param, "").strip()
        if not key:
            raise ApiError(400, f"Missing query parameter '{param}' (NORAD ID or exact name).")
        rec = catalog().get(key)
        if rec is None:
            raise ApiError(404, f"Satellite not found: {key}")
        return rec

    def parse_hours(limit=None):
        limit = config.max_window_hours if limit is None else limit
        raw = request.args.get("hours", str(DEFAULT_WINDOW_HOURS))
        try:
            hours = float(raw)
        except ValueError:
            raise ApiError(400, f"'hours' must be a number, got {raw!r}")
        if not (1 <= hours <= limit):
            raise ApiError(400, f"'hours' must be between 1 and {limit:g}")
        return hours

    def parse_start():
        raw = request.args.get("start")
        if not raw:
            return utc_now()
        try:
            dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except ValueError:
            raise ApiError(400, f"'start' must be an ISO 8601 time, got {raw!r}")
        if dt.tzinfo is None:
            raise ApiError(400, "'start' must include a timezone, e.g. 2026-01-01T00:00:00Z")
        return dt.astimezone(timezone.utc)

    def parse_float(name, default, lo, hi):
        raw = request.args.get(name, str(default))
        try:
            value = float(raw)
        except ValueError:
            raise ApiError(400, f"'{name}' must be a number, got {raw!r}")
        if not (lo <= value <= hi):
            raise ApiError(400, f"'{name}' must be between {lo:g} and {hi:g}")
        return value

    def parse_int(name, default, lo, hi):
        raw = request.args.get(name, str(default))
        try:
            value = int(raw)
        except ValueError:
            raise ApiError(400, f"'{name}' must be an integer, got {raw!r}")
        if not (lo <= value <= hi):
            raise ApiError(400, f"'{name}' must be between {lo} and {hi}")
        return value

    def sat_info(rec, at):
        age = tle_age_days(rec.epoch, at)
        return {
            "id": rec.norad_id,
            "name": rec.name,
            "regime": rec.regime,
            "kind": rec.kind,
            "epoch": iso(rec.epoch),
            "tle_age_days": round(age, 2),
            "freshness": freshness(age),
        }

    @app.errorhandler(ApiError)
    def handle_api_error(e):
        return jsonify({"error": e.message, **e.extra}), e.status

    # ---------- API ----------
    @app.get("/list")
    def list_sats():
        cat = catalog()
        sats = sorted(cat.records.values(), key=lambda r: r.name)
        return jsonify({"count": len(sats), "satellites": [r.summary() for r in sats]})

    @app.get("/predict")
    def predict():
        r1, r2 = lookup("sat1"), lookup("sat2")
        if r1.norad_id == r2.norad_id:
            raise ApiError(400, "Choose two different satellites.")
        hours, start = parse_hours(), parse_start()
        radius_m = parse_float("radius_m", DEFAULT_HARD_BODY_RADIUS_M, 0.1, 100.0)
        try:
            res = find_closest_approach(r1.satrec, r2.satrec, start=start, hours=hours,
                                        labels=(r1.name, r2.name))
            enc = encounter.analyse(res, r1.satrec, r2.satrec, radius_m)
        except PropagationError as e:
            raise ApiError(422, str(e), sgp4_error_code=e.code, satellite=e.label)
        s1, s2 = sat_info(r1, res.start), sat_info(r2, res.start)
        log.info("predict %s vs %s: %.3f km at %s", r1.name, r2.name,
                 res.miss_distance_km, iso(res.tca))
        return jsonify({
            "sat1": s1,
            "sat2": s2,
            "window": {"start": iso(res.start), "hours": hours, "step_s": res.step_s},
            **res.to_dict(),
            "category": categorize(res.miss_distance_km),
            "accuracy_note": accuracy_note(max(abs(s1["tle_age_days"]), abs(s2["tle_age_days"]))),
            "encounter": enc,
        })

    @app.get("/screen")
    def screen_one_vs_all():
        primary = lookup("sat")
        hours = parse_hours(min(config.max_window_hours, config.max_screen_hours))
        start = parse_start()
        top = parse_int("top", min(DEFAULT_TOP_N, config.max_screen_results), 1,
                        config.max_screen_results)
        cat = catalog()
        # Screening is CPU-heavy; run one at a time per process.
        if not screen_lock.acquire(blocking=False):
            raise ApiError(429, "Another screening is running. Try again in a few seconds.")
        try:
            result = screen(primary, list(cat.records.values()), start, hours=hours, top_n=top)
        except PropagationError as e:
            raise ApiError(422, str(e), sgp4_error_code=e.code, satellite=e.label)
        finally:
            screen_lock.release()
        primary_info = sat_info(primary, result.start)
        hits = []
        for h in result.hits:
            info = sat_info(h.record, result.start)
            hits.append({
                **info,
                "tca": iso(h.tca),
                "miss_distance_km": round(h.miss_distance_km, 3),
                "relative_speed_km_s": round(h.relative_speed_km_s, 3),
                "category": categorize(h.miss_distance_km)["key"],
            })
        return jsonify({
            "primary": primary_info,
            "window": {"start": iso(result.start), "hours": hours, "step_s": result.step_s},
            "results": hits,
            "stats": result.stats,
            "accuracy_note": accuracy_note(abs(primary_info["tle_age_days"])),
        })

    @app.get("/tles")
    def tles():
        """Element sets for in-browser propagation with satellite.js."""
        cat = catalog()
        ids_raw = request.args.get("ids", "").strip()
        if ids_raw:
            try:
                ids = [int(x) for x in ids_raw.split(",") if x.strip()]
            except ValueError:
                raise ApiError(400, "'ids' must be a comma-separated list of NORAD IDs")
            recs = [cat.records[i] for i in ids if i in cat.records]
        else:
            recs = sorted(cat.records.values(), key=lambda r: r.norad_id)
        resp = jsonify({
            "catalog_version": cat.version,
            "count": len(recs),
            "satellites": [
                {"id": r.norad_id, "name": r.name, "regime": r.regime, "kind": r.kind,
                 "line1": r.line1, "line2": r.line2, "epoch": iso(r.epoch)}
                for r in recs
            ],
        })
        resp.set_etag(hashlib.sha1(f"{cat.version}|{ids_raw}".encode()).hexdigest()[:20])
        resp.cache_control.public = True
        resp.cache_control.max_age = 600
        return resp.make_conditional(request)

    @app.get("/satellite/<key>")
    def satellite(key):
        rec = catalog().get(key)
        if rec is None:
            raise ApiError(404, f"Satellite not found: {key}")
        now = utc_now()
        current, current_error = None, None
        try:
            r, v = state_at(rec.satrec, TimeBase(now), 0.0, rec.name)
            lat, lon, alt = geodetic(r, now)
            current = {
                "time": iso(now),
                "latitude_deg": round(lat, 3),
                "longitude_deg": round(lon, 3),
                "altitude_km": round(alt, 1),
                "speed_km_s": round(float(np.linalg.norm(v)), 3),
                "sunlit": is_sunlit(r, now),
            }
        except PropagationError as e:
            current_error = str(e)
        return jsonify({
            **sat_info(rec, now),
            "inclination_deg": round(rec.inclination_deg, 3),
            "eccentricity": round(rec.eccentricity, 6),
            "period_min": round(rec.period_min, 2),
            "perigee_alt_km": round(rec.perigee_alt_km, 1),
            "apogee_alt_km": round(rec.apogee_alt_km, 1),
            "revs_per_day": round(1440.0 / rec.period_min, 4),
            "intl_designator": rec.intl_designator,
            "launch_year": rec.launch_year,
            "element_set_number": rec.element_set_number,
            "rev_number_at_epoch": rec.rev_number_at_epoch,
            "bstar": rec.satrec.bstar,
            "current": current,
            "current_error": current_error,
        })

    @app.get("/traffic")
    def traffic_status():
        """Catalogue-wide conjunctions for the next 24 h. Computed in a worker
        process; while it runs, state is 'running' and the last result (if any)
        is returned."""
        catalog()
        return jsonify(traffic.status())

    @app.get("/density")
    def density_map():
        cat = catalog()
        resp = jsonify(density(list(cat.records.values())))
        resp.cache_control.public = True
        resp.cache_control.max_age = 600
        return resp

    @app.get("/meta")
    def meta():
        cat = store.catalog
        now = utc_now()
        ages = [tle_age_days(r.epoch, now) for r in cat.records.values()]
        median_age = float(np.median(ages)) if ages else None
        sources = []
        for g in store.groups:
            age_h = store.file_age_hours(g)
            sources.append({
                "group": g,
                "file_age_hours": None if age_h is None else round(age_h, 2),
                "last_error": store.last_errors.get(g),
                "next_attempt": iso(store.next_attempt(g)) if store.next_attempt(g) else None,
            })
        return jsonify({
            "server_time": iso(now),
            "categories": list(CATEGORIES),
            "accuracy_note": ACCURACY_NOTE,
            "catalog": {
                "count": len(cat),
                "version": cat.version,
                "median_tle_age_days": None if median_age is None else round(median_age, 2),
                "freshness": None if median_age is None else freshness(median_age),
            },
            "sources": sources,
            "refresh_interval_hours": config.tle_max_age_hours,
            "limits": {
                "default_hours": DEFAULT_WINDOW_HOURS,
                "max_hours": config.max_window_hours,
                "max_screen_hours": min(config.max_window_hours, config.max_screen_hours),
                "step_s": DEFAULT_STEP_S,
                "max_screen_results": config.max_screen_results,
            },
        })

    @app.post("/refresh")
    def refresh():
        """Force a TLE download. Needs the X-Refresh-Token header and is
        rate-limited so CelesTrak never sees more than one forced fetch per
        REFRESH_MIN_INTERVAL_S."""
        if not config.refresh_token:
            raise ApiError(403, "Manual refresh is disabled (REFRESH_TOKEN not set). "
                                f"TLEs refresh automatically every {config.tle_max_age_hours:g} h.")
        token = request.headers.get("X-Refresh-Token", "")
        if not hmac.compare_digest(token.encode(), config.refresh_token.encode()):
            raise ApiError(401, "Invalid or missing X-Refresh-Token header.")
        results, retry_after = store.manual_refresh()
        if results is None:
            resp = jsonify({"error": "TLEs were refreshed recently. Try again later.",
                            "retry_after_s": retry_after})
            resp.status_code = 429
            resp.headers["Retry-After"] = str(retry_after)
            return resp
        return jsonify({"results": results, "count": len(store.catalog)})

    # ---------- frontend ----------
    @app.get("/")
    def index():
        return send_from_directory(FRONTEND_DIR, "index.html")

    return app


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    cfg = Config.from_env()
    create_app(cfg).run(host=cfg.host, port=cfg.port, debug=cfg.debug)

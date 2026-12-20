"""Configuration from environment variables (see README for the full list)."""
import os
from dataclasses import dataclass, replace

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _bool(value):
    return str(value).strip().lower() in ("1", "true", "yes", "on")


def _list(value):
    return tuple(x.strip() for x in str(value).split(",") if x.strip())


@dataclass(frozen=True)
class Config:
    tle_dir: str = os.path.join(BASE_DIR, "tle")
    # All active objects plus the three largest debris clouds from collisions/ASAT tests.
    tle_groups: tuple = ("active", "cosmos-2251-debris", "fengyun-1c-debris", "iridium-33-debris")
    tle_max_age_hours: float = 6.0
    refresh_check_interval_s: float = 600.0
    refresh_min_interval_s: float = 7200.0
    refresh_token: str = ""
    fetch_timeout_s: float = 20.0
    tle_fallback_url: str = ""
    # If set, /traffic serves this precomputed JSON instead of running the
    # catalogue-wide screening in a worker process (saves ~260 MB of RAM).
    traffic_url: str = ""
    user_agent: str = "satellite-collision-predictor/1.0"
    auto_fetch: bool = True
    background_refresh: bool = True
    cors_origins: tuple = ("*",)
    max_window_hours: float = 72.0
    # Screening against the whole catalogue costs ~2 MB of RAM per window hour;
    # lower this on small hosts.
    max_screen_hours: float = 72.0
    max_screen_results: int = 50
    host: str = "127.0.0.1"
    port: int = 5000
    debug: bool = False

    @classmethod
    def from_env(cls, env=None, **overrides):
        env = os.environ if env is None else env
        parsers = {
            "tle_dir": ("TLE_DIR", str),
            "tle_groups": ("TLE_GROUPS", _list),
            "tle_max_age_hours": ("TLE_MAX_AGE_HOURS", float),
            "refresh_check_interval_s": ("REFRESH_CHECK_INTERVAL_S", float),
            "refresh_min_interval_s": ("REFRESH_MIN_INTERVAL_S", float),
            "refresh_token": ("REFRESH_TOKEN", str),
            "fetch_timeout_s": ("FETCH_TIMEOUT_S", float),
            "tle_fallback_url": ("TLE_FALLBACK_URL", str),
            "traffic_url": ("TRAFFIC_URL", str),
            "user_agent": ("TLE_USER_AGENT", str),
            "auto_fetch": ("AUTO_FETCH", _bool),
            "background_refresh": ("BACKGROUND_REFRESH", _bool),
            "cors_origins": ("CORS_ORIGINS", _list),
            "max_window_hours": ("MAX_WINDOW_HOURS", float),
            "max_screen_hours": ("MAX_SCREEN_HOURS", float),
            "max_screen_results": ("MAX_SCREEN_RESULTS", int),
            "host": ("HOST", str),
            "port": ("PORT", int),
            "debug": ("FLASK_DEBUG", _bool),
        }
        values = {}
        for field_name, (var, parse) in parsers.items():
            if var in env and env[var] != "":
                values[field_name] = parse(env[var])
        return replace(cls(**values), **overrides)

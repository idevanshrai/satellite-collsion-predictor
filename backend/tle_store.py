"""Download, cache and parse TLE catalogues from CelesTrak.

If CelesTrak cannot be reached (it refuses connections from some cloud hosts),
an optional fallback URL is tried: a mirror such as the `tle-data` branch that
.github/workflows/update-tle.yml keeps up to date.

Files are cached on disk and only re-downloaded when older than the configured
maximum age, so CelesTrak sees at most one request per group per interval no
matter how many API requests we serve. Writes are atomic (temp file + rename),
so a failed or partial download never replaces a good cache.
"""
import logging
import math
import os
import re
import tempfile
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import requests
from sgp4.api import Satrec
from sgp4.conveniences import sat_epoch_datetime

log = logging.getLogger(__name__)

CELESTRAK_URL = "https://celestrak.org/NORAD/elements/gp.php?GROUP={group}&FORMAT=tle"
MU_KM3_S2 = 398600.4418
EARTH_RADIUS_KM = 6378.137

# CelesTrak publishes new GP data every 2 hours and answers a repeat request
# for unchanged data with HTTP 403 and a message naming our last download.
CELESTRAK_UPDATE_INTERVAL = timedelta(hours=2)
_NOT_UPDATED_RE = re.compile(r"has not updated since your last successful\s+download of .*? at "
                             r"(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC", re.S)


class TLEFetchError(Exception):
    pass


class TLENotUpdated(TLEFetchError):
    """CelesTrak has no newer data than our last download; retry after `retry_at`."""

    def __init__(self, group, last_download, retry_at):
        self.retry_at = retry_at
        super().__init__(
            f"{group}: CelesTrak has not published new data since this machine's last "
            f"download at {last_download:%Y-%m-%d %H:%M:%S} UTC; next try at {retry_at:%H:%M} UTC"
        )


def parse_not_updated(text, now=None):
    """If `text` is CelesTrak's 'not updated' message, return (last_download, retry_at)."""
    m = _NOT_UPDATED_RE.search(text or "")
    if not m:
        return None
    last = datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
    retry_at = last + CELESTRAK_UPDATE_INTERVAL + timedelta(minutes=1)
    now = now or datetime.now(timezone.utc)
    return last, max(retry_at, now + timedelta(minutes=1))


def classify_regime(perigee_alt_km, apogee_alt_km, eccentricity, period_min):
    if eccentricity >= 0.25:
        return "HEO"
    mean_alt = (perigee_alt_km + apogee_alt_km) / 2
    if mean_alt < 2000:
        return "LEO"
    if 1400 <= period_min <= 1460:
        return "GEO"
    if mean_alt < 35000:
        return "MEO"
    return "OTHER"


@dataclass(frozen=True)
class SatRecord:
    norad_id: int
    name: str
    line1: str
    line2: str
    satrec: Satrec
    epoch: datetime
    inclination_deg: float
    eccentricity: float
    period_min: float
    perigee_alt_km: float
    apogee_alt_km: float
    regime: str
    source_group: str = ""

    @property
    def kind(self):
        """payload, rocket body or debris, from CelesTrak naming and the source group."""
        name = self.name.upper()
        if "debris" in self.source_group or " DEB" in name:
            return "debris"
        if " R/B" in name:
            return "rocket body"
        return "payload"

    @property
    def elements_key(self):
        """Line 2 without catalogue number and revolution count: equal for
        objects sharing one element set (e.g. modules docked to the ISS)."""
        return self.line2[8:63]

    def summary(self):
        return {"id": self.norad_id, "name": self.name, "regime": self.regime, "kind": self.kind}

    @property
    def intl_designator(self):
        """International (COSPAR) designator from line 1, e.g. '1998-067A'."""
        raw = self.line1[9:17].strip()
        if len(raw) < 5 or not raw[:5].isdigit():
            return None
        yy = int(raw[:2])
        year = 1900 + yy if yy >= 57 else 2000 + yy  # the TLE format's two-digit year rule
        return f"{year}-{raw[2:5]}{raw[5:]}"

    @property
    def launch_year(self):
        des = self.intl_designator
        return int(des[:4]) if des else None

    @property
    def element_set_number(self):
        try:
            return int(self.line1[64:68])
        except ValueError:
            return None

    @property
    def rev_number_at_epoch(self):
        try:
            return int(self.line2[63:68])
        except ValueError:
            return None


def make_record(name, line1, line2, group=""):
    sat = Satrec.twoline2rv(line1, line2)
    n_rad_s = sat.no_kozai / 60.0  # mean motion, rad/min -> rad/s
    if n_rad_s <= 0:
        raise ValueError("non-positive mean motion")
    a = (MU_KM3_S2 / n_rad_s ** 2) ** (1 / 3)  # Kepler's third law
    e = sat.ecco
    perigee = a * (1 - e) - EARTH_RADIUS_KM
    apogee = a * (1 + e) - EARTH_RADIUS_KM
    period = 2 * math.pi / sat.no_kozai
    return SatRecord(
        norad_id=int(sat.satnum),
        name=name.strip() or f"NORAD {sat.satnum}",
        line1=line1,
        line2=line2,
        satrec=sat,
        epoch=sat_epoch_datetime(sat),
        inclination_deg=math.degrees(sat.inclo),
        eccentricity=e,
        period_min=period,
        perigee_alt_km=perigee,
        apogee_alt_km=apogee,
        regime=classify_regime(perigee, apogee, e, period),
        source_group=group,
    )


def parse_tle_text(text, group=""):
    """Parse 2-line or 3-line TLE text. Returns (records, errors)."""
    lines = [ln.rstrip() for ln in text.splitlines() if ln.strip()]
    records, errors = [], []
    i = 0
    while i < len(lines):
        if i + 2 < len(lines) and lines[i + 1].startswith("1 ") and lines[i + 2].startswith("2 "):
            name, l1, l2 = lines[i], lines[i + 1], lines[i + 2]
            i += 3
        elif i + 1 < len(lines) and lines[i].startswith("1 ") and lines[i + 1].startswith("2 "):
            name, l1, l2 = "", lines[i], lines[i + 1]
            i += 2
        else:
            errors.append(f"line {i + 1}: unexpected text {lines[i][:40]!r}")
            i += 1
            continue
        try:
            records.append(make_record(name, l1, l2, group))
        except Exception as exc:  # sgp4 raises ValueError for malformed lines
            errors.append(f"{name.strip() or l1[:20]}: {exc}")
    return records, errors


def parse_tle_file(path, group=""):
    with open(path, "r", encoding="utf-8") as f:
        return parse_tle_text(f.read(), group)


class Catalog:
    """An immutable snapshot of all loaded satellites, keyed by NORAD ID.

    Names are not unique in the public catalogue, so IDs are the primary key;
    name lookup returns the first match and exists for convenience.
    """

    def __init__(self, records, version):
        self.records = {r.norad_id: r for r in records}
        self.by_name = {}
        for r in self.records.values():
            self.by_name.setdefault(r.name.upper(), r)
        self.version = version
        self.loaded_at = datetime.now(timezone.utc)

    def __len__(self):
        return len(self.records)

    def get(self, key):
        key = str(key).strip()
        if key.isdigit():
            return self.records.get(int(key))
        return self.by_name.get(key.upper())


class TLEStore:
    def __init__(self, tle_dir, groups=("active",), max_age_hours=6.0, timeout_s=20.0,
                 min_manual_interval_s=7200.0, user_agent="satellite-collision-predictor/1.0",
                 url_template=CELESTRAK_URL, session=None, max_epoch_age_days=3.0,
                 failure_backoff_s=1800.0, fallback_url_template="", connect_timeout_s=10.0):
        self.tle_dir = tle_dir
        self.groups = tuple(groups)
        self.max_age_hours = max_age_hours
        self.timeout_s = timeout_s
        self.min_manual_interval_s = min_manual_interval_s
        self.user_agent = user_agent
        self.url_template = url_template
        self.fallback_url_template = fallback_url_template
        self.connect_timeout_s = connect_timeout_s
        self.session = session or requests.Session()
        self.catalog = Catalog([], "empty")
        self.last_errors = {g: None for g in self.groups}
        self.max_epoch_age_days = max_epoch_age_days
        self.failure_backoff_s = failure_backoff_s
        self._newest_epoch = {}  # group -> newest TLE epoch in the cached file
        self._retry_at = {}      # group -> earliest time.time() for the next automatic attempt
        self._lock = threading.Lock()

    def path(self, group):
        return os.path.join(self.tle_dir, f"{group}.tle")

    def file_age_hours(self, group):
        """Age of the cached file, or None if missing or empty."""
        p = self.path(group)
        try:
            st = os.stat(p)
        except FileNotFoundError:
            return None
        if st.st_size == 0:
            return None
        return (time.time() - st.st_mtime) / 3600.0

    def is_stale(self, group):
        """Stale if the file is old, or if its contents are old.

        The file timestamp alone is not enough: a copied, restored or
        checked-out file gets a new mtime while holding months-old TLEs.
        """
        age = self.file_age_hours(group)
        if age is None or age >= self.max_age_hours:
            return True
        newest = self._newest_epoch.get(group)
        if newest is not None and self.max_epoch_age_days is not None:
            return (datetime.now(timezone.utc) - newest).total_seconds() > self.max_epoch_age_days * 86400
        return False

    def _download(self, url, group):
        # Short connect timeout: an unreachable host should fail fast so the
        # fallback gets a turn; the read timeout covers slow large downloads.
        resp = self.session.get(url, timeout=(min(self.connect_timeout_s, self.timeout_s), self.timeout_s),
                                headers={"User-Agent": self.user_agent})
        if resp.status_code == 403:
            parsed = parse_not_updated(resp.text)
            if parsed:
                raise TLENotUpdated(group, *parsed)
        resp.raise_for_status()
        records, _ = parse_tle_text(resp.text)
        if not records:
            # CelesTrak answers unknown groups with HTTP 200 and an error text.
            raise TLEFetchError(f"{group}: response contained no TLEs: {resp.text[:80].strip()!r}")
        return resp.text, len(records)

    def fetch_group(self, group):
        try:
            text, n = self._download(self.url_template.format(group=group), group)
        except TLENotUpdated:
            raise
        except (requests.RequestException, TLEFetchError) as exc:
            if not self.fallback_url_template:
                raise
            log.warning("%s: primary source failed (%s); trying fallback", group, exc)
            try:
                text, n = self._download(self.fallback_url_template.format(group=group), group)
            except (requests.RequestException, TLEFetchError) as exc2:
                raise TLEFetchError(f"{group}: primary failed: {exc}; fallback failed: {exc2}") from exc2
        self._atomic_write(self.path(group), text)
        return n

    @staticmethod
    def _atomic_write(path, text):
        directory = os.path.dirname(path)
        os.makedirs(directory, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=directory, prefix=".tmp-", suffix=".tle")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(text)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)  # atomic on POSIX and Windows
        except BaseException:
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass
            raise

    def _disk_version(self):
        parts = []
        for g in self.groups:
            p = self.path(g)
            if os.path.exists(p) and os.path.getsize(p) > 0:
                parts.append(f"{g}:{int(os.path.getmtime(p))}")
        return "-".join(parts) or "empty"

    def refresh(self, force=False):
        """Download stale groups (or all, if force), then reload if anything changed.

        A failed download keeps the previous cache and records the error.
        """
        with self._lock:
            if self.catalog.version == "empty":
                self.reload()  # read any existing cache first, so is_stale() can check its epochs
            results = {}
            for g in self.groups:
                if not force and not self.is_stale(g):
                    results[g] = "cached"
                    continue
                # After a failure, wait before trying again: CelesTrak answers repeat
                # requests for unchanged data with 403 and may block clients that keep asking.
                if not force and time.time() < self._retry_at.get(g, 0):
                    results[g] = "waiting to retry"
                    continue
                try:
                    n = self.fetch_group(g)
                    self.last_errors[g] = None
                    self._retry_at.pop(g, None)
                    results[g] = f"fetched {n} objects"
                except TLENotUpdated as exc:
                    # Not a failure: wait exactly until CelesTrak's next publication.
                    self.last_errors[g] = str(exc)
                    self._retry_at[g] = exc.retry_at.timestamp()
                    results[g] = f"waiting: {exc}"
                    log.info("%s", exc)
                except (requests.RequestException, TLEFetchError, OSError) as exc:
                    self.last_errors[g] = str(exc)
                    self._retry_at[g] = time.time() + self.failure_backoff_s
                    results[g] = f"error: {exc}"
                    log.warning("TLE fetch failed for %s (next try in %.0f min): %s",
                                g, self.failure_backoff_s / 60, exc)
            if self._disk_version() != self.catalog.version:
                self.reload()
            return results

    def reload(self):
        records = []
        for g in self.groups:
            p = self.path(g)
            if self.file_age_hours(g) is None:
                continue
            recs, errs = parse_tle_file(p, g)
            if errs:
                log.info("%s: skipped %d malformed entries", g, len(errs))
            if recs:
                self._newest_epoch[g] = max(r.epoch for r in recs)
            records.extend(recs)
        self.catalog = Catalog(records, self._disk_version())  # atomic reference swap
        log.info("Loaded %d satellites (version %s)", len(self.catalog), self.catalog.version)

    def next_attempt(self, group):
        """When the next automatic download attempt is allowed, or None if no wait is pending."""
        ts = self._retry_at.get(group)
        if ts is None or ts <= time.time():
            return None
        return datetime.fromtimestamp(ts, timezone.utc)

    def manual_refresh(self):
        """Forced refresh, refused while the newest cache file is younger than
        the minimum interval. Returns (results, retry_after_seconds)."""
        ages = [a for a in (self.file_age_hours(g) for g in self.groups) if a is not None]
        if ages:
            youngest_s = min(ages) * 3600
            if youngest_s < self.min_manual_interval_s:
                return None, int(self.min_manual_interval_s - youngest_s) + 1
        return self.refresh(force=True), 0

    def start_background_refresh(self, check_interval_s=600):
        def loop():
            while True:
                time.sleep(check_interval_s)
                try:
                    self.refresh()
                except Exception:
                    log.exception("Background TLE refresh failed")

        threading.Thread(target=loop, name="tle-refresh", daemon=True).start()

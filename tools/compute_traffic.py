"""Run the catalogue-wide (all-vs-all) screening on a folder of TLE files.

Used by .github/workflows/update-tle.yml so small hosts can serve the result
(TRAFFIC_URL) instead of computing it. The window is longer than the 24 h the
app shows, so the file still covers the next 24 h until the next run.

    python tools/compute_traffic.py backend/tle traffic.json
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend"))

from predictor import iso, utc_now  # noqa: E402
from tle_store import TLEStore  # noqa: E402
from traffic import screen_catalog  # noqa: E402

DEFAULT_GROUPS = "active,cosmos-2251-debris,fengyun-1c-debris,iridium-33-debris"


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("tle_dir")
    ap.add_argument("output")
    ap.add_argument("--groups", default=DEFAULT_GROUPS)
    ap.add_argument("--hours", type=float, default=30.0)
    ap.add_argument("--top", type=int, default=150)
    args = ap.parse_args()

    store = TLEStore(args.tle_dir, groups=[g for g in args.groups.split(",") if g])
    store.reload()
    catalog = store.catalog
    if len(catalog) < 2:
        sys.exit(f"Not enough TLEs in {args.tle_dir} ({len(catalog)})")

    objects = [(r.norad_id, r.name, r.line1, r.line2) for r in catalog.records.values()]
    result = screen_catalog(objects, utc_now(), hours=args.hours, top_n=args.top)
    result["generated_at"] = iso(utc_now())
    result["catalog_version"] = catalog.version

    tmp = args.output + ".tmp"
    with open(tmp, "w") as f:
        json.dump(result, f, separators=(",", ":"))
    os.replace(tmp, args.output)
    s = result["stats"]
    print(f"{s['objects']} objects, {s['encounters_under_threshold']} encounters under "
          f"{result['threshold_km']} km, {s['elapsed_s']} s -> {args.output}")


if __name__ == "__main__":
    main()

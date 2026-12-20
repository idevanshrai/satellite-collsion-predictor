"""Convert the Yale Bright Star Catalogue (BSC5) into a compact JSON for the globe.

Source: Yale Bright Star Catalogue, 5th revised edition (Hoffleit & Warren,
1991; public domain, NASA Astrophysics Data Center), in the JSON form published
at https://github.com/brettonw/YaleBrightStarCatalog (bsc5-short.json).

    curl -fL -o /tmp/bsc5-short.json \
        https://raw.githubusercontent.com/brettonw/YaleBrightStarCatalog/master/bsc5-short.json
    python tools/build_star_catalog.py /tmp/bsc5-short.json frontend/data/stars.json

Output: {"source", "epoch", "fields", "stars": [[ra_deg, dec_deg, vmag, kelvin], ...],
"names": [[index, name], ...]} with stars sorted brightest first.
"""
import json
import re
import sys

RA_RE = re.compile(r"(\d+)h\s*(\d+)m\s*([\d.]+)s")
DEC_RE = re.compile(r"([+-])(\d+)°\s*(\d+)′\s*([\d.]+)″")


def parse_ra(text):
    h, m, s = RA_RE.match(text).groups()
    return (int(h) + int(m) / 60 + float(s) / 3600) * 15.0


def parse_dec(text):
    sign, d, m, s = DEC_RE.match(text).groups()
    value = int(d) + int(m) / 60 + float(s) / 3600
    return -value if sign == "-" else value


def main(src, dst):
    with open(src, encoding="utf-8") as f:
        raw = json.load(f)
    rows = []
    for s in raw:
        try:
            rows.append((parse_ra(s["RA"]), parse_dec(s["Dec"]), float(s["V"]),
                         int(float(s.get("K") or 6000)), s.get("N")))
        except (KeyError, ValueError, AttributeError):
            continue
    rows.sort(key=lambda r: r[2])  # brightest first
    out = {
        "source": "Yale Bright Star Catalogue, 5th rev. ed. (public domain)",
        "epoch": "J2000",
        "fields": ["ra_deg", "dec_deg", "vmag", "kelvin"],
        "stars": [[round(ra, 3), round(dec, 3), round(v, 2), k] for ra, dec, v, k, _ in rows],
        "names": [[i, n] for i, (*_, n) in enumerate(rows) if n],
    }
    with open(dst, "w", encoding="utf-8") as f:
        json.dump(out, f, separators=(",", ":"), ensure_ascii=False)
    print(f"{len(rows)} stars, {len(out['names'])} named -> {dst}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])

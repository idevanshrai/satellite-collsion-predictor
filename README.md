# Orbital Analysis: Satellite Conjunction Screening

**Live demo:** https://satellite-collision-predictor-b77u.onrender.com

> **Note:** The demo runs on Render's free plan, which puts the server to sleep
> after 15 minutes without visitors. The first load after that can take a minute
> or two while it wakes up and downloads the satellite catalogue. Screening one
> object against the whole catalogue is also slower than running locally.

Finds when two satellites come closest, and how close, using public orbital
data. It can also screen one object against every active satellite.
A 3D globe shows the real catalogue, the two orbits, the encounter geometry
and a timeline you can scrub to the time of closest approach (TCA).

- **Backend:** Python, Flask, [`sgp4`](https://pypi.org/project/sgp4/), NumPy, SciPy
- **Frontend:** plain ES modules, [three.js](https://threejs.org) r170, [satellite.js](https://github.com/shashwatak/satellite-js) (MIT)
- **Data:** TLEs from [CelesTrak](https://celestrak.org), cached on disk and refreshed every 6 h

## How the maths works

### Closest approach between two objects

Two LEO objects can close at up to ~15 km/s. Sampling every 5 minutes (the
original version of this project) means up to ~4,500 km of relative motion
between samples, so the true minimum almost always falls between samples and
the reported miss distance is far too large.

1. **Coarse scan.** Both objects are propagated every 60 s over the window
   with `Satrec.sgp4_array`, one vectorised C call per object (1,441 samples
   for 24 h).
2. **Candidates.** Every local minimum of the sampled distance is a candidate
   encounter, not only the smallest sample. Two orbits can have dozens of
   near-passes a day, and the smallest *sample* is not always next to the
   smallest *true* minimum.
3. **Refinement.** The true minimum lies within one step of its sample, so each
   candidate is refined with SciPy's bounded Brent search on
   `[t - 60 s, t + 60 s]`. Because the search is bounded, it cannot jump to a
   different encounter. A guard makes sure the result is never worse than the
   sample.
4. **Result.** The smallest refined distance gives the TCA, the miss distance and
   the relative speed at TCA. The coarse samples are returned too, and the
   frontend plots them.

`backend/benchmark_closest_approach.py` compares the old 5-minute method, the
coarse scan, the refined result and a brute-force 1-second scan on real TLE pairs.

### One-vs-all screening

1. **Perigee/apogee filter.** Two orbits can only meet if their radial shells
   `[perigee, apogee]` overlap. Pairs more than 50 km apart radially are
   dropped without being propagated. The pad covers drag and the gap between
   SGP4 mean elements and the real radius.
2. **Batched propagation** of the remaining candidates with `SatrecArray`.
3. **Branch and bound.** The separation changes no faster than the relative
   speed, so a sampled minimum `d` cannot hide a true minimum below
   `d - v_rel,max × step`. Candidate minima are refined in order of that lower
   bound, and the search stops once the bound exceeds the current N-th best
   result. Only encounters that could enter the top N are refined.

Objects that share the primary's exact element set (for example modules docked
to the ISS) are excluded and listed. Objects that fail to propagate are counted
and reported, not silently dropped.

### Encounter geometry and a collision-probability bound

For each pair, `/predict` also returns the miss vector in two frames used in
conjunction assessment:

- **RIC** (radial, in-track, cross-track), attached to the primary. Errors
  differ greatly by axis (in-track is worst), which is why operators quote
  misses this way.
- **Encounter plane (B-plane)**, perpendicular to the relative velocity. At TCA
  the miss vector lies in this plane, and this is where probability is evaluated.

TLEs carry no covariance, so a true probability of collision (Pc) can't be
computed. The backend computes an honest **upper bound**: assuming a spherical
Gaussian position uncertainty of unknown size σ, it finds the σ that maximises
Pc. The exact Pc for a given σ is a non-central chi-square CDF, and the maximum
tends to R²/(e·d²) for a hard-body radius R ≪ miss d (Alfano 2005). The
frontend shows this bound with its assumptions, plus a 3D close-up of the
relative trajectory in the RIC frame and a 2D encounter-plane plot.

### Catalogue-wide screening (all vs all)

`/traffic` screens every object against every other for the next 24 h. That's
about 1.2×10⁸ pairs for 15,000 objects, so it uses a spatial index instead of
pair loops:

1. Propagate the whole catalogue every 20 s (`SatrecArray`, in chunks).
2. At each step, a **k-d tree** (`scipy.spatial.cKDTree.query_pairs`) returns
   only the pairs closer than a search radius S.
3. For each such pair, positions and velocities give the linear-motion closest
   approach: t* = −Δr·Δv/|Δv|², d* = |Δr + Δv·t*|. The pair counts only if
   |t*| ≤ step/2, so each encounter is found exactly once.
4. The closest candidates are refined with the same bounded Brent search as
   the pairwise analysis.

**Guarantee:** an encounter with true miss d₀ < T is at most step/2 from its
nearest sample, where the separation is ≤ T + v_max·step/2. Using S = T +
v_max·step/2 means it's always in the k-d tree query. The run takes about 25 s
for 15,000 objects and checks about 2×10⁷ nearby pairs instead of about 5×10¹¹.
It runs in a separate process, because the SGP4 C code holds Python's GIL. A
test compares it against a brute-force check of every pair.

The catalogue includes the three largest debris clouds (`cosmos-2251-debris`,
`fengyun-1c-debris`, `iridium-33-debris`). `/density` returns an
altitude-vs-inclination histogram by object type, which the frontend draws
as a heatmap.

### Rendering

- **Earth:** day and night maps blended at the real day/night line (Sun position
  from the Astronomical Almanac), with terrain bump mapping, ocean glint, a
  cloud layer and atmospheric scattering colours. The Earth is rotated by GMST.
- **Sky:** the Sun with bloom (HDR render target + `UnrealBloomPass`); the Moon
  to scale at its true position; the planets in their true directions (JPL
  approximate elements, sizes enlarged); about 9,000 stars from the Yale Bright
  Star Catalogue at their J2000 positions, sized by magnitude and coloured by
  temperature (`tools/build_star_catalog.py`).
- **Satellites:** about 15,000 points in one draw call, propagated in a Web
  Worker. Objects in Earth's shadow (cylindrical model) are dimmed.
- Rendering is on demand, and resolution drops automatically if frames take
  longer than about 22 ms.

## Accuracy limits (read this)

- **TLE + SGP4 accuracy.** Public TLEs propagated with SGP4 are typically good
  to about a kilometre at their epoch, and the error grows by a few kilometres
  per day after that. Every response includes each TLE's age, plus a note when
  an element set is several days old.
- **Miss distance is not a collision probability.** Operators judge risk with
  the probability of collision (Pc). Pc is computed from position covariance,
  which TLEs do not include. This project therefore reports only close-approach
  categories based on miss distance:

  | Category | Miss distance |
  |---|---|
  | Very close | < 1 km |
  | Close | 1 to 5 km |
  | Near | 5 to 25 km |
  | Distant | ≥ 25 km |

  The backend defines these categories (`backend/risk.py`) and serves them at
  `/meta`, so the frontend and backend always use the same vocabulary.
- **Frames.** Positions are in TEME, the frame SGP4 outputs. The globe rotates
  the Earth by Greenwich mean sidereal time (IAU 1982). Polar motion and
  TEME-vs-J2000 differences are ignored: they are metres to tens of metres,
  well below TLE error.
- **Catalogue scope.** CelesTrak's *active* group plus three major debris
  clouds. Most inactive satellites, rocket bodies and other debris are not loaded.

## Design choice: propagating the globe in the browser

The globe needs about 10k moving positions. Two options were considered:

| | Server sends positions | Server sends TLEs, browser propagates |
|---|---|---|
| Server load | High: every client, every time step | One cached response per catalogue version |
| Payload | Grows with the number of time steps | About 2 MB once (smaller compressed), cached with an ETag |
| Smoothness | Limited by polling rate | Any frame rate, instant scrubbing |

The browser option was chosen. `/tles` serves the element sets, and a Web
Worker runs satellite.js (an open-source SGP4 port, MIT) off the main thread.
Both sides implement the same Vallado SGP4, so the dots match the backend to
well within a pixel. The browser positions are only used to draw: every number
shown in the UI (TCA, miss distance, speed, ages, orbital elements) comes from
the backend.

## Running locally

```bash
git clone https://github.com/idevanshrai/satellite-collsion-predictor.git
cd satellite-collsion-predictor

python3 -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\activate
pip install -r backend/requirements.txt

# Earth textures (NASA imagery, see frontend/textures/README.md)
curl -fL -o frontend/textures/earth-day.jpg   https://unpkg.com/three-globe/example/img/earth-blue-marble.jpg
curl -fL -o frontend/textures/earth-night.jpg https://unpkg.com/three-globe/example/img/earth-night.jpg
curl -fL -o frontend/textures/earth-water.png https://unpkg.com/three-globe/example/img/earth-water.png

cd backend
python app.py
```

Open http://127.0.0.1:5000. Flask serves both the API and the frontend. On first
start the backend downloads the active catalogue from CelesTrak into
`backend/tle/` (git-ignored). Later starts reuse the cache until it is older than
`TLE_MAX_AGE_HOURS`.

For production:

```bash
gunicorn --workers 1 --threads 4 --bind 0.0.0.0:8000 "app:create_app()"
```

One worker process keeps a single cache and a single background refresh thread.
Threads serve concurrent requests.

### Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `TLE_DIR` | `backend/tle` | Cache directory |
| `TLE_GROUPS` | `active` | Comma-separated CelesTrak groups |
| `TLE_FALLBACK_URL` | *(empty)* | Mirror to try when CelesTrak is unreachable; `{group}` is replaced by the group name |
| `TRAFFIC_URL` | *(empty)* | Serve a precomputed catalogue-wide screening from this URL instead of computing it in a worker process |
| `TLE_MAX_AGE_HOURS` | `6` | Re-download after this age (CelesTrak updates a few times a day) |
| `REFRESH_TOKEN` | *(empty)* | Enables `POST /refresh` when set; the client sends it as `X-Refresh-Token` |
| `REFRESH_MIN_INTERVAL_S` | `7200` | Minimum spacing between forced refreshes |
| `AUTO_FETCH` | `true` | Download stale TLEs at startup |
| `BACKGROUND_REFRESH` | `true` | Check the cache every `REFRESH_CHECK_INTERVAL_S` (600 s) |
| `CORS_ORIGINS` | `*` | Allowed origins for a separately hosted frontend |
| `MAX_WINDOW_HOURS` | `72` | Longest allowed analysis window |
| `MAX_SCREEN_HOURS` | `72` | Longest window for `/screen` (whole-catalogue screening uses roughly 2 MB of RAM per hour) |
| `MAX_SCREEN_RESULTS` | `50` | Upper bound for `top` in `/screen` |
| `HOST`, `PORT` | `127.0.0.1`, `5000` | For `python app.py` |
| `FLASK_DEBUG` | `false` | Never enable in production |

### Tests

```bash
pip install -r backend/requirements-dev.txt
cd backend
pytest
```

The tests use a fixed set of real TLEs (`backend/tests/data/sample.tle`) and
fixed start times, so they need no network and give the same results every run.

## Deploying to Render

`render.yaml` describes the whole deployment: a single Python web service that
serves the API and the frontend. In the Render dashboard choose **New ->
Blueprint**, pick this repository and apply. Every push to `main` redeploys.

- The free plan sleeps after 15 minutes without traffic. The first request after
  that waits while the server starts and downloads the catalogue (up to a minute
  or two). The `starter` plan stays awake.
- The free plan has 512 MB of RAM, so `MAX_SCREEN_HOURS` is set to 24 there.
  Screening the whole catalogue peaks at about 280 MB for 24 h and about 500 MB
  for 72 h. Pair predictions keep the full 72 h window.
- CelesTrak refuses connections from Render's servers. A scheduled GitHub
  Action (`.github/workflows/update-tle.yml`) copies the TLE files to the
  `tle-data` branch every 6 hours, and the server falls back to that copy
  through `TLE_FALLBACK_URL`. Run the workflow by hand from the Actions tab to
  refresh it sooner.
- The same workflow runs the catalogue-wide "space traffic" screening
  (`tools/compute_traffic.py`) and saves `traffic.json` next to the TLEs. The
  server serves that file (`TRAFFIC_URL`) instead of running the screening in a
  second process, which would need about 260 MB more and exceed the free plan's
  memory.
- `REFRESH_TOKEN` is generated by Render. Find it under the service's
  Environment tab if you want to call `POST /refresh`.

## API

All times are ISO 8601 UTC. Satellites can be given by NORAD ID (preferred,
since names are not unique) or exact name.

| Endpoint | Purpose |
|---|---|
| `GET /predict?sat1=25544&sat2=48274[&hours=24][&start=ISO]` | TCA, miss distance, relative speed, category, TLE ages, accuracy note, positions at TCA, 60 s distance samples |
| `GET /screen?sat=25544[&hours=24][&top=20][&start=ISO]` | Top N closest approaches against the catalogue, with filter statistics |
| `GET /tles[?ids=25544,48274]` | Element sets for in-browser propagation (ETag-cached) |
| `GET /satellite/<id>` | Orbital elements, TLE age, current geodetic position |
| `GET /traffic` | Catalogue-wide conjunctions for the next 24 h (computed in a worker process; `state` is `running` until ready) |
| `GET /density` | Altitude-vs-inclination histogram of LEO objects by type |
| `GET /list` | IDs, names, orbit regimes and object types |
| `GET /meta` | Categories, accuracy note, data freshness, limits |
| `POST /refresh` | Forced TLE download (token-protected, rate-limited) |

Errors are JSON `{"error": "..."}`. If SGP4 reports an error code (for example
error 6: decayed), `/predict` and `/screen` return **422** with
`sgp4_error_code` and the satellite name.

## Credits

- Orbital data: [CelesTrak](https://celestrak.org) (T.S. Kelso)
- Earth imagery: NASA Blue Marble and Black Marble (NASA Visible Earth / Earth Observatory)
- Moon, planet and cloud textures: [Solar System Scope](https://www.solarsystemscope.com/textures/) (CC BY 4.0)
- Stars: Yale Bright Star Catalogue, 5th rev. ed. (public domain)
- Satellite photos and descriptions: Wikipedia
- SGP4: David Vallado's implementation, via `sgp4` (Brandon Rhodes) and satellite.js

## License

MIT

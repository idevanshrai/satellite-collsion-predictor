// Propagates the whole catalogue off the main thread.
// Module workers do not see the page's import map, so the URL is spelled out.
import * as satellite from 'https://esm.sh/satellite.js@5.0.0';

let satrecs = [];
const EARTH_RADIUS_KM = 6378.137;
const DEG = Math.PI / 180;

// Unit vector to the Sun (Astronomical Almanac low precision), same as
// sun_direction() in backend/predictor.py.
function sunDirection(date) {
    const n = date.getTime() / 86400000 + 2440587.5 - 2451545.0;
    const L = (280.460 + 0.9856474 * n) * DEG;
    const g = (357.528 + 0.9856003 * n) * DEG;
    const lambda = L + 1.915 * DEG * Math.sin(g) + 0.020 * DEG * Math.sin(2 * g);
    const eps = (23.439 - 0.0000004 * n) * DEG;
    return [Math.cos(lambda), Math.cos(eps) * Math.sin(lambda), Math.sin(eps) * Math.sin(lambda)];
}

self.onmessage = (event) => {
    const msg = event.data;
    if (msg.type === 'init') {
        satrecs = msg.tles.map(([l1, l2]) => {
            try {
                return satellite.twoline2satrec(l1, l2);
            } catch {
                return null;
            }
        });
        self.postMessage({ type: 'ready', count: satrecs.length });
    } else if (msg.type === 'propagate') {
        const date = new Date(msg.time);
        const [sx, sy, sz] = sunDirection(date);
        const n = satrecs.length;
        const pos = new Float32Array(n * 3);
        const ok = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
            const s = satrecs[i];
            if (!s) continue;
            const pv = satellite.propagate(s, date);
            const p = pv && pv.position;
            if (!p || !Number.isFinite(p.x)) continue;  // decayed or invalid: left at origin, hidden inside Earth
            // TEME km -> scene units (1000 km, Y up). Must match astro.js temeToScene.
            pos[3 * i] = p.x / 1000;
            pos[3 * i + 1] = p.z / 1000;
            pos[3 * i + 2] = -p.y / 1000;
            // Cylindrical shadow test (see is_sunlit in backend/predictor.py).
            const along = p.x * sx + p.y * sy + p.z * sz;
            let lit = true;
            if (along < 0) {
                const dx = p.x - along * sx;
                const dy = p.y - along * sy;
                const dz = p.z - along * sz;
                lit = dx * dx + dy * dy + dz * dz > EARTH_RADIUS_KM * EARTH_RADIUS_KM;
            }
            ok[i] = lit ? 1 : 2;
        }
        self.postMessage({ type: 'positions', id: msg.id, time: msg.time, pos, ok }, [pos.buffer, ok.buffer]);
    }
};

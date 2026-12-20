// Frames, units and the Sun.
//
// Scene units are 1000 km. The scene is inertial (TEME, the frame SGP4
// outputs), with the axes remapped for three.js's Y-up convention:
//   TEME (x, y, z)  ->  scene (x, z, -y)
// The Earth mesh is rotated about the pole by Greenwich sidereal time, so a
// satellite's inertial position lines up with the ground below it.
import * as THREE from 'three';
import * as satellite from 'satellite.js';

export const KM_PER_UNIT = 1000;
export const EARTH_RADIUS_KM = 6378.137;
export const EARTH_RADIUS = EARTH_RADIUS_KM / KM_PER_UNIT;

const DEG = Math.PI / 180;

export function temeToScene(x, y, z, target = new THREE.Vector3()) {
    return target.set(x / KM_PER_UNIT, z / KM_PER_UNIT, -y / KM_PER_UNIT);
}

export function gmst(date) {
    return satellite.gstime(date);
}

export function julianDate(date) {
    return date.getTime() / 86400000 + 2440587.5;
}

// Unit vector to the Sun in the inertial frame. Low-precision solar
// coordinates from the Astronomical Almanac (about 0.01 degrees), which is
// plenty for drawing the day/night terminator.
export function sunDirection(date, target = new THREE.Vector3()) {
    const n = julianDate(date) - 2451545.0;
    const L = (280.460 + 0.9856474 * n) * DEG;
    const g = (357.528 + 0.9856003 * n) * DEG;
    const lambda = L + 1.915 * DEG * Math.sin(g) + 0.020 * DEG * Math.sin(2 * g);
    const eps = (23.439 - 0.0000004 * n) * DEG;
    const x = Math.cos(lambda);
    const y = Math.cos(eps) * Math.sin(lambda);
    const z = Math.sin(eps) * Math.sin(lambda);
    return temeToScene(x, y, z, target).normalize();
}

// --- satellite.js helpers (visual only: numbers shown in the UI come from the backend) ---

export function satrecFromTle(line1, line2) {
    try {
        return satellite.twoline2satrec(line1, line2);
    } catch {
        return null;
    }
}

export function positionAt(satrec, date, target = new THREE.Vector3()) {
    const pv = satellite.propagate(satrec, date);
    const p = pv && pv.position;
    if (!p || !Number.isFinite(p.x)) return null;
    return temeToScene(p.x, p.y, p.z, target);
}

export function periodMinutes(satrec) {
    return (2 * Math.PI) / satrec.no;  // satrec.no is mean motion in rad/min
}

// One revolution of inertial orbit, centred on centerMs.
export function sampleOrbit(satrec, centerMs, samples = 360) {
    const periodMs = periodMinutes(satrec) * 60000;
    const points = [];
    for (let i = 0; i <= samples; i++) {
        const t = centerMs + (i / samples - 0.5) * periodMs;
        const p = positionAt(satrec, new Date(t));
        if (p) points.push(p);
    }
    return points;
}

// Ground track in Earth-fixed scene coordinates (add it to the rotating Earth group).
export function sampleGroundTrack(satrec, startMs, durationMs, samples = 360) {
    const points = [];
    for (let i = 0; i <= samples; i++) {
        const date = new Date(startMs + (i / samples) * durationMs);
        const pv = satellite.propagate(satrec, date);
        const p = pv && pv.position;
        if (!p || !Number.isFinite(p.x)) continue;
        const ecf = satellite.eciToEcf(p, satellite.gstime(date));
        points.push(temeToScene(ecf.x, ecf.y, ecf.z).normalize().multiplyScalar(EARTH_RADIUS * 1.003));
    }
    return points;
}

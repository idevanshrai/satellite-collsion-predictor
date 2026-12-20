// Encounter close-up: the secondary's path relative to the primary, in the
// primary's RIC frame at TCA, at kilometre scale. All geometry comes from the
// backend (/predict -> encounter.relative_track); this file only draws it.
//
// RIC -> scene axes: in-track = x, radial = y (up), cross-track = -z
// (keeps the frame right-handed, since R x I = C).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DObject, CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';
import { fmtKm, rightInset } from './dom.js';

const ricToScene = ([r, i, c]) => new THREE.Vector3(i, r, -c);

function niceStep(x) {
    const p = 10 ** Math.floor(Math.log10(x));
    const m = x / p;
    return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
}

function label(text, cls = '') {
    const div = document.createElement('div');
    div.className = `enc-label ${cls}`;
    div.textContent = text;
    return new CSS2DObject(div);
}

// A small procedural satellite: bus, two solar wings, antenna. No external assets.
function satelliteModel(accent) {
    const g = new THREE.Group();
    const bus = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1.3),
        new THREE.MeshStandardMaterial({ color: 0xc9a227, metalness: 0.8, roughness: 0.35 }),  // gold foil
    );
    const edges = new THREE.LineSegments(
        new THREE.EdgesGeometry(bus.geometry),
        new THREE.LineBasicMaterial({ color: accent }),
    );
    const wingMat = new THREE.MeshStandardMaterial({ color: 0x1d3f8f, metalness: 0.4, roughness: 0.4, emissive: 0x081633 });
    const wingGeo = new THREE.BoxGeometry(3, 0.04, 1.1);
    for (const side of [-1, 1]) {
        const wing = new THREE.Mesh(wingGeo, wingMat);
        wing.position.x = side * 2.25;
        const strut = new THREE.Mesh(
            new THREE.CylinderGeometry(0.04, 0.04, 0.7),
            new THREE.MeshStandardMaterial({ color: 0x9ca3af, metalness: 0.7, roughness: 0.4 }),
        );
        strut.rotation.z = Math.PI / 2;
        strut.position.x = side * 0.85;
        g.add(wing, strut);
    }
    const dish = new THREE.Mesh(
        new THREE.ConeGeometry(0.45, 0.25, 24, 1, true),
        new THREE.MeshStandardMaterial({ color: 0xe5e7eb, metalness: 0.3, roughness: 0.5, side: THREE.DoubleSide }),
    );
    dish.position.y = -0.65;
    g.add(bus, edges, dish);
    return g;
}

export class EncounterView {
    constructor(container, canvas) {
        this.container = container;
        this.canvas = canvas;
        this.visible = false;
        this.needsRender = true;

        this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.scene = new THREE.Scene();
        this.scene.background = new THREE.Color(0x020617);
        this.camera = new THREE.PerspectiveCamera(40, 1, 1e-4, 1e5);

        this.labels = new CSS2DRenderer();
        this.labels.domElement.className = 'label-layer';
        container.appendChild(this.labels.domElement);

        this.controls = new OrbitControls(this.camera, canvas);
        this.controls.enableDamping = true;
        this.controls.addEventListener('change', () => { this.needsRender = true; });

        this.scene.add(new THREE.HemisphereLight(0xdbeafe, 0x0f172a, 1.2));
        const key = new THREE.DirectionalLight(0xffffff, 2.5);
        key.position.set(3, 5, 4);
        this.scene.add(key);

        this.content = new THREE.Group();
        this.scene.add(this.content);

        new ResizeObserver(() => this._resize()).observe(container);
        this._tick = this._tick.bind(this);
        requestAnimationFrame(this._tick);
    }

    setData(encounter, { name1, name2, color1, color2, missKm }) {
        this._clear();
        this.track = encounter.relative_track;
        const pts = this.track.ric_km.map(ricToScene);
        const mid = Math.floor(pts.length / 2);
        const tcaPoint = pts[mid];
        const extent = Math.max(missKm, 0.02);
        const modelSize = extent * 0.07;  // enlarged: real satellites are metres across

        // Relative path, brightest at TCA.
        const c1 = new THREE.Color(color2);
        const colors = [];
        pts.forEach((_, k) => {
            const w = 1 - Math.abs(k - mid) / mid;
            colors.push(c1.r * (0.25 + 0.75 * w), c1.g * (0.25 + 0.75 * w), c1.b * (0.25 + 0.75 * w));
        });
        const pathGeom = new THREE.BufferGeometry().setFromPoints(pts);
        pathGeom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
        this.content.add(new THREE.Line(pathGeom, new THREE.LineBasicMaterial({ vertexColors: true })));

        // Time ticks along the path.
        const tickEvery = Math.max(1, Math.round(pts.length / 8));
        for (let k = 0; k < pts.length; k += tickEvery) {
            if (k === mid) continue;
            const dot = new THREE.Mesh(new THREE.SphereGeometry(modelSize * 0.12, 8, 8), new THREE.MeshBasicMaterial({ color: color2 }));
            dot.position.copy(pts[k]);
            const t = this.track.t_s[k];
            const tag = label(`${t > 0 ? '+' : ''}${t.toFixed(t % 1 ? 1 : 0)} s`, 'enc-tick');
            tag.position.set(0, modelSize * 0.5, 0);
            dot.add(tag);
            this.content.add(dot);
        }

        // Miss vector, primary at the origin.
        const missLine = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), tcaPoint]),
            new THREE.LineDashedMaterial({ color: 0xef4444, dashSize: extent * 0.06, gapSize: extent * 0.04 }),
        );
        missLine.computeLineDistances();
        const missTag = label(`miss ${fmtKm(missKm)}`, 'enc-miss');
        missTag.position.copy(tcaPoint).multiplyScalar(0.5);
        missLine.add(missTag);
        this.content.add(missLine);

        const ghost = new THREE.Mesh(new THREE.SphereGeometry(modelSize * 0.25, 16, 16), new THREE.MeshBasicMaterial({ color: 0xef4444 }));
        ghost.position.copy(tcaPoint);
        const tcaTag = label('at TCA', 'enc-tick');
        tcaTag.position.set(0, modelSize * 0.6, 0);
        ghost.add(tcaTag);
        this.content.add(ghost);

        // Satellites.
        this.primary = satelliteModel(color1);
        this.primary.scale.setScalar(modelSize);
        const p1 = label(name1, 'enc-name');
        p1.position.set(0, 1.8, 0);
        this.primary.add(p1);
        this.secondary = satelliteModel(color2);
        this.secondary.scale.setScalar(modelSize);
        const p2 = label(name2, 'enc-name');
        p2.position.set(0, 1.8, 0);
        this.secondary.add(p2);
        this.content.add(this.primary, this.secondary);

        // RIC axes and a grid in the in-track/cross-track plane.
        const axisLen = extent * 1.2;
        for (const [dir, text, color] of [[[0, 1, 0], 'R (radial)', 0x34d399], [[1, 0, 0], 'I (in-track)', 0x60a5fa], [[0, 0, -1], 'C (cross-track)', 0xf472b6]]) {
            const v = new THREE.Vector3(...dir);
            const arrow = new THREE.ArrowHelper(v, new THREE.Vector3(), axisLen, color, axisLen * 0.08, axisLen * 0.04);
            const tag = label(text, 'enc-axis');
            tag.position.copy(v).multiplyScalar(axisLen * 1.08);
            arrow.add(tag);
            this.content.add(arrow);
        }
        const step = niceStep(extent / 2);
        const grid = new THREE.GridHelper(step * 20, 20, 0x334155, 0x1e293b);
        this.content.add(grid);
        this.gridStep = step;

        // Frame the encounter.
        const target = tcaPoint.clone().multiplyScalar(0.5);
        this.controls.target.copy(target);
        this.camera.position.copy(target).add(new THREE.Vector3(extent * 1.6, extent * 1.1, extent * 2.4));
        this.controls.update();
        this.setTimeOffset(0);
    }

    // Seconds from TCA; the secondary is placed by interpolating the backend track.
    setTimeOffset(seconds) {
        if (!this.track || !this.secondary) return;
        const t = this.track.t_s;
        const ric = this.track.ric_km;
        const clamped = Math.min(t[t.length - 1], Math.max(t[0], seconds));
        let k = 0;
        while (k < t.length - 2 && t[k + 1] < clamped) k++;
        const f = (clamped - t[k]) / (t[k + 1] - t[k]);
        const a = ricToScene(ric[k]);
        const b = ricToScene(ric[k + 1]);
        this.secondary.position.lerpVectors(a, b, f);
        this.outOfWindow = seconds < t[0] || seconds > t[t.length - 1];
        this.secondary.visible = true;
        this.needsRender = true;
    }

    show() {
        this.visible = true;
        this.container.hidden = false;
        this._resize();
    }

    hide() {
        this.visible = false;
        this.container.hidden = true;
    }

    _clear() {
        this.content.traverse((o) => {
            if (o.geometry) o.geometry.dispose();
            if (o.material) o.material.dispose();
            if (o.isCSS2DObject) o.element.remove();
        });
        this.content.clear();
    }

    _resize() {
        const w = this.container.clientWidth;
        const h = this.container.clientHeight;
        if (!w || !h) return;
        this.renderer.setSize(w, h, false);
        this.labels.setSize(w, h);
        this.camera.aspect = w / h;
        const inset = rightInset(this.renderer.domElement);
        if (inset > 0) this.camera.setViewOffset(w, h, inset / 2, 0, w, h);
        else this.camera.clearViewOffset();
        this.camera.updateProjectionMatrix();
        this.needsRender = true;
    }

    _tick() {
        requestAnimationFrame(this._tick);
        if (!this.visible) return;
        const moved = this.controls.update();
        if (moved || this.needsRender) {
            this.renderer.render(this.scene, this.camera);
            this.labels.render(this.scene, this.camera);
            this.needsRender = false;
        }
    }
}

// 2D encounter-plane plot: hard-body circle at the primary, miss point, and
// the worst-case uncertainty circle (the sigma that maximises Pc).
export function drawBPlane(canvas, encounter, missKm) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

    const { x, y } = encounter.bplane_km;
    const sigma = encounter.pc_max_sigma_km;
    const span = Math.max(missKm, sigma) * 1.9 || 1;
    const cx = w / 2;
    const cy = h / 2;
    const s = Math.min(w, h) / 2 / span;
    const px = (vx) => cx + vx * s;
    const py = (vy) => cy - vy * s;

    g.strokeStyle = css('--border-color');
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(0, cy); g.lineTo(w, cy);
    g.moveTo(cx, 0); g.lineTo(cx, h);
    g.stroke();
    g.font = '500 10.5px Archivo, -apple-system, sans-serif';
    g.fillStyle = css('--text-muted');
    g.fillText('radial (in plane) →', w - 118, cy - 6);
    g.save();
    g.translate(cx + 12, 12);
    g.fillText('↑ y (in plane, ⊥ radial)', 0, 0);
    g.restore();
    g.fillText(`±${fmtKm(span)}`, 6, h - 8);

    // worst-case uncertainty circle around the secondary
    g.setLineDash([4, 4]);
    g.strokeStyle = css('--warning-orange');
    g.beginPath();
    g.arc(px(x), py(y), Math.max(sigma * s, 2), 0, Math.PI * 2);
    g.stroke();
    g.setLineDash([]);

    // hard-body circle at the primary (drawn at least 3 px so it stays visible)
    g.strokeStyle = css('--sat1');
    g.beginPath();
    g.arc(cx, cy, Math.max((encounter.hard_body_radius_m / 1000) * s, 3), 0, Math.PI * 2);
    g.stroke();

    // miss point
    g.fillStyle = css('--danger-red');
    g.beginPath();
    g.arc(px(x), py(y), 4, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = css('--danger-red');
    g.beginPath();
    g.moveTo(cx, cy);
    g.lineTo(px(x), py(y));
    g.stroke();
}

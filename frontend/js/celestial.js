// Sun, Moon and planets at their real positions for the simulation time.
//
// - Planets: JPL "Approximate Positions of the Planets" (E. M. Standish),
//   Keplerian elements valid 1800-2050, accurate to well under a degree for
//   inner planets and a few arcminutes for the outer ones.
// - Moon: Astronomical Almanac low-precision lunar series (about 0.3 degrees),
//   drawn at its true distance and true size.
// - Sun: Astronomical Almanac low-precision solar coordinates (astro.js).
//
// The Sun and planets sit on a "sky shell" that moves with the camera, so
// their directions are exact from any viewpoint. Planet sizes are enlarged so
// they are visible; their directions and phases are real.
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { EARTH_RADIUS_KM, KM_PER_UNIT, julianDate, sunDirection, temeToScene } from './astro.js';

const DEG = Math.PI / 180;
const OBLIQUITY = 23.43928 * DEG;
const SKY_DISTANCE = 1500;  // scene units from the camera
const MOON_RADIUS = 1737.4 / KM_PER_UNIT;

// a (AU), e, I, L, longitude of perihelion, longitude of ascending node (deg) and rates per century.
const ELEMENTS = {
    mercury: [[0.38709927, 0.20563593, 7.00497902, 252.25032350, 77.45779628, 48.33076593],
        [0.00000037, 0.00001906, -0.00594749, 149472.67411175, 0.16047689, -0.12534081]],
    venus: [[0.72333566, 0.00677672, 3.39467605, 181.97909950, 131.60246718, 76.67984255],
        [0.00000390, -0.00004107, -0.00078890, 58517.81538729, 0.00268329, -0.27769418]],
    earth: [[1.00000261, 0.01671123, -0.00001531, 100.46457166, 102.93768193, 0.0],
        [0.00000562, -0.00004392, -0.01294668, 35999.37244981, 0.32327364, 0.0]],
    mars: [[1.52371034, 0.09339410, 1.84969142, -4.55343205, -23.94362959, 49.55953891],
        [0.00001847, 0.00007882, -0.00813131, 19140.30268499, 0.44441088, -0.29257343]],
    jupiter: [[5.20288700, 0.04838624, 1.30439695, 34.39644051, 14.72847983, 100.47390909],
        [-0.00011607, -0.00013253, -0.00183714, 3034.74612775, 0.21252668, 0.20469106]],
    saturn: [[9.53667594, 0.05386179, 2.48599187, 49.95424423, 92.59887831, 113.66242448],
        [-0.00125060, -0.00050991, 0.00193609, 1222.49362201, -0.41897216, -0.28867794]],
    uranus: [[19.18916464, 0.04725744, 0.77263783, 313.23810451, 170.95427630, 74.01692503],
        [-0.00196176, -0.00004397, -0.00242939, 428.48202785, 0.40805281, 0.04240589]],
    neptune: [[30.06992276, 0.00859048, 1.77004347, -55.12002969, 44.96476227, 131.78422574],
        [0.00026291, 0.00005105, 0.00035372, 218.45945325, -0.32241464, -0.00508664]],
};

// Display: label, texture, angular radius on screen (degrees, enlarged).
const PLANETS = {
    mercury: { label: 'Mercury', map: '2k_mercury.jpg', radiusDeg: 0.12 },
    venus: { label: 'Venus', map: '2k_venus_atmosphere.jpg', radiusDeg: 0.2 },
    mars: { label: 'Mars', map: '2k_mars.jpg', radiusDeg: 0.15 },
    jupiter: { label: 'Jupiter', map: '2k_jupiter.jpg', radiusDeg: 0.4 },
    saturn: { label: 'Saturn', map: '2k_saturn.jpg', radiusDeg: 0.33, ring: '2k_saturn_ring_alpha.png' },
    uranus: { label: 'Uranus', map: '2k_uranus.jpg', radiusDeg: 0.16 },
    neptune: { label: 'Neptune', map: '2k_neptune.jpg', radiusDeg: 0.15 },
};

// Saturn's north pole (IAU): RA 40.589 deg, Dec 83.537 deg. Its rings lie in its equator.
const SATURN_POLE = { ra: 40.589 * DEG, dec: 83.537 * DEG };

function solveKepler(M, e) {
    let E = M + e * Math.sin(M);
    for (let i = 0; i < 8; i++) E -= (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
    return E;
}

// Heliocentric ecliptic J2000 position (AU).
function heliocentric(name, T) {
    const [base, rate] = ELEMENTS[name];
    const [a, e, I, L, peri, node] = base.map((v, i) => v + rate[i] * T);
    const w = (peri - node) * DEG;
    const O = node * DEG;
    const inc = I * DEG;
    const M = ((L - peri) % 360) * DEG;
    const E = solveKepler(M, e);
    const xp = a * (Math.cos(E) - e);
    const yp = a * Math.sqrt(1 - e * e) * Math.sin(E);
    const cw = Math.cos(w); const sw = Math.sin(w);
    const cO = Math.cos(O); const sO = Math.sin(O);
    const ci = Math.cos(inc); const si = Math.sin(inc);
    return [
        (cw * cO - sw * sO * ci) * xp + (-sw * cO - cw * sO * ci) * yp,
        (cw * sO + sw * cO * ci) * xp + (-sw * sO + cw * cO * ci) * yp,
        sw * si * xp + cw * si * yp,
    ];
}

function eclipticToEquatorial([x, y, z]) {
    const c = Math.cos(OBLIQUITY);
    const s = Math.sin(OBLIQUITY);
    return [x, c * y - s * z, s * y + c * z];
}

const centuries = (date) => (julianDate(date) - 2451545.0) / 36525;

// Geocentric direction to a planet, plus the direction from the planet to the Sun (for its phase).
export function planetGeometry(name, date) {
    const T = centuries(date);
    const p = heliocentric(name, T);
    const earth = heliocentric('earth', T);
    const geo = eclipticToEquatorial([p[0] - earth[0], p[1] - earth[1], p[2] - earth[2]]);
    const toSun = eclipticToEquatorial([-p[0], -p[1], -p[2]]);
    return {
        direction: temeToScene(...geo).normalize(),
        sunFromPlanet: temeToScene(...toSun).normalize(),
    };
}

// Geocentric Moon position in scene units (Astronomical Almanac, low precision).
export function moonPosition(date, target = new THREE.Vector3()) {
    const T = centuries(date);
    const s = (deg) => Math.sin(deg * DEG);
    const c = (deg) => Math.cos(deg * DEG);
    const lambda = 218.32 + 481267.881 * T
        + 6.29 * s(135.0 + 477198.87 * T) - 1.27 * s(259.3 - 413335.36 * T)
        + 0.66 * s(235.7 + 890534.22 * T) + 0.21 * s(269.9 + 954397.74 * T)
        - 0.19 * s(357.5 + 35999.05 * T) - 0.11 * s(186.5 + 966404.03 * T);
    const beta = 5.13 * s(93.3 + 483202.02 * T) + 0.28 * s(228.2 + 960400.89 * T)
        - 0.28 * s(318.3 + 6003.15 * T) - 0.17 * s(217.6 - 407332.21 * T);
    const parallax = 0.9508 + 0.0518 * c(135.0 + 477198.87 * T) + 0.0095 * c(259.3 - 413335.36 * T)
        + 0.0078 * c(235.7 + 890534.22 * T) + 0.0028 * c(269.9 + 954397.74 * T);
    const rKm = EARTH_RADIUS_KM / Math.sin(parallax * DEG);
    const l = c(beta) * c(lambda);
    const m = 0.9175 * c(beta) * s(lambda) - 0.3978 * s(beta);
    const n = 0.3978 * c(beta) * s(lambda) + 0.9175 * s(beta);
    return temeToScene(l * rKm, m * rKm, n * rKm, target);
}

// --- rendering ---

const BODY_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vNormalW;
void main() {
    vUv = uv;
    vNormalW = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0);
}`;

// Lit only by the Sun, from the body's own position, so phases are real.
const BODY_FRAG = /* glsl */ `
uniform sampler2D map;
uniform vec3 sunDir;
uniform float ambient;
varying vec2 vUv;
varying vec3 vNormalW;
void main() {
    float d = max(dot(normalize(vNormalW), sunDir), 0.0);
    gl_FragColor = vec4(texture2D(map, vUv).rgb * (ambient + (1.0 - ambient) * d), 1.0);
    #include <colorspace_fragment>
}`;

function glowTexture() {
    const size = 256;
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0.0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.08, 'rgba(255,250,235,1)');
    grad.addColorStop(0.16, 'rgba(255,220,150,0.55)');
    grad.addColorStop(0.4, 'rgba(255,170,80,0.12)');
    grad.addColorStop(1.0, 'rgba(255,140,60,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
}

// --- stars (Yale Bright Star Catalogue, J2000) ---

const STAR_DISTANCE = 1800;  // behind the planets on the sky shell
const STAR_LABELS = 12;      // label the brightest named stars

const STAR_VERT = /* glsl */ `
attribute float size;
attribute vec3 color;
uniform float pixelRatio;
varying vec3 vColor;
void main() {
    vColor = color;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = size * pixelRatio;
}`;

const STAR_FRAG = /* glsl */ `
varying vec3 vColor;
void main() {
    float r = length(gl_PointCoord - 0.5);
    float a = smoothstep(0.5, 0.0, r);
    gl_FragColor = vec4(vColor * a, a);
}`;

// Approximate RGB of a black body (Tanner Helland's fit), 0..1.
function kelvinToRgb(kelvin) {
    const t = Math.min(40000, Math.max(1000, kelvin)) / 100;
    const r = t <= 66 ? 255 : 329.698727446 * (t - 60) ** -0.1332047592;
    const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * (t - 60) ** -0.0755148492;
    const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
    const c = (x) => Math.min(255, Math.max(0, x)) / 255;
    return [c(r), c(g), c(b)];
}

function placeholder() {
    const t = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    t.needsUpdate = true;
    return t;
}

function makeLabel(text, cls = '') {
    const div = document.createElement('div');
    div.className = `sky-label ${cls}`;
    div.textContent = text;
    return new CSS2DObject(div);
}

export class CelestialBodies {
    constructor(scene, { textureBase = 'textures/', maxAnisotropy = 1 } = {}) {
        this.loader = new THREE.TextureLoader();
        this.textureBase = textureBase;
        this.maxAnisotropy = maxAnisotropy;
        this.labels = [];

        this.sky = new THREE.Group();  // follows the camera
        scene.add(this.sky);
        this.world = new THREE.Group();  // true positions (the Moon)
        scene.add(this.world);

        // Sun: true angular size (0.53 deg) plus a soft glow.
        const glow = glowTexture();
        const sunRadius = SKY_DISTANCE * Math.tan(0.2666 * DEG);
        this.sun = new THREE.Group();
        const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
        halo.scale.setScalar(sunRadius * 2 * 12);
        // HDR colour (> 1): only values above 1 pass the bloom threshold, so the
        // Sun glows and the rest of the scene stays crisp.
        const core = new THREE.Mesh(
            new THREE.SphereGeometry(sunRadius, 32, 16),
            new THREE.MeshBasicMaterial({ color: new THREE.Color(6.0, 5.6, 4.9), toneMapped: false }),
        );
        this.sun.add(halo, core);
        this.sunLabel = this._label(this.sun, 'Sun', sunRadius * 3);
        this.sky.add(this.sun);

        // Moon: true size at true distance, near side facing Earth.
        this.moonUniforms = { map: { value: placeholder() }, sunDir: { value: new THREE.Vector3(1, 0, 0) }, ambient: { value: 0.015 } };
        this.moon = new THREE.Mesh(
            new THREE.SphereGeometry(MOON_RADIUS, 64, 32),
            new THREE.ShaderMaterial({ uniforms: this.moonUniforms, vertexShader: BODY_VERT, fragmentShader: BODY_FRAG }),
        );
        this._label(this.moon, 'Moon', MOON_RADIUS * 2.2);
        this.world.add(this.moon);
        this._loadInto(this.moonUniforms.map, '2k_moon.jpg');

        // Planets on the sky shell.
        this.planets = {};
        for (const [name, cfg] of Object.entries(PLANETS)) {
            const radius = SKY_DISTANCE * Math.tan(cfg.radiusDeg * DEG);
            const uniforms = { map: { value: placeholder() }, sunDir: { value: new THREE.Vector3(1, 0, 0) }, ambient: { value: 0.03 } };
            const mesh = new THREE.Mesh(
                new THREE.SphereGeometry(radius, 48, 24),
                new THREE.ShaderMaterial({ uniforms, vertexShader: BODY_VERT, fragmentShader: BODY_FRAG }),
            );
            this._loadInto(uniforms.map, cfg.map);
            if (cfg.ring) mesh.add(this._saturnRing(radius, cfg.ring));
            this._label(mesh, cfg.label, radius * 2.6);
            this.sky.add(mesh);
            this.planets[name] = { mesh, uniforms };
        }
    }

    async loadStars(url = 'data/stars.json', pixelRatio = 1) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`star catalogue: HTTP ${res.status}`);
        const data = await res.json();
        const n = data.stars.length;
        const pos = new Float32Array(n * 3);
        const col = new Float32Array(n * 3);
        const size = new Float32Array(n);
        const v = new THREE.Vector3();
        data.stars.forEach(([ra, dec, mag, kelvin], i) => {
            const a = ra * DEG;
            const d = dec * DEG;
            temeToScene(Math.cos(d) * Math.cos(a), Math.cos(d) * Math.sin(a), Math.sin(d), v).normalize().multiplyScalar(STAR_DISTANCE);
            pos.set([v.x, v.y, v.z], i * 3);
            // Brightness and size from visual magnitude (6.5 = naked-eye limit).
            const level = Math.min(1, Math.max(0, (6.5 - mag) / 8));
            const intensity = 0.18 + 1.1 * level ** 1.4;
            const [r, g, b] = kelvinToRgb(kelvin);
            col.set([r * intensity, g * intensity, b * intensity], i * 3);
            size[i] = 1.2 + 4.3 * level ** 1.6;
        });
        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
        geom.setAttribute('size', new THREE.BufferAttribute(size, 1));
        this.starUniforms = { pixelRatio: { value: pixelRatio } };
        const stars = new THREE.Points(geom, new THREE.ShaderMaterial({
            uniforms: this.starUniforms,
            vertexShader: STAR_VERT,
            fragmentShader: STAR_FRAG,
            transparent: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
        }));
        stars.frustumCulled = false;
        stars.renderOrder = -1;
        this.sky.add(stars);

        for (const [index, name] of data.names.slice(0, STAR_LABELS)) {
            const anchor = new THREE.Object3D();
            anchor.position.fromArray(pos, index * 3);
            this.sky.add(anchor);
            const tag = makeLabel(name, 'star-label');
            tag.position.set(0, 14, 0);
            anchor.add(tag);
            this.labels.push({ label: tag, object: anchor });
        }
        if (this.onChange) this.onChange();
        return n;
    }

    setPixelRatio(ratio) {
        if (this.starUniforms) this.starUniforms.pixelRatio.value = ratio;
    }

    _label(object, text, offset) {
        const label = makeLabel(text);
        label.position.set(0, offset, 0);
        object.add(label);
        this.labels.push({ label, object });
        return label;
    }

    _loadInto(uniform, file) {
        this.loader.load(this.textureBase + file, (tex) => {
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.anisotropy = this.maxAnisotropy;
            uniform.value = tex;
            if (this.onChange) this.onChange();
        });
    }

    _saturnRing(planetRadius, file) {
        const inner = planetRadius * 1.24;
        const outer = planetRadius * 2.27;
        const geom = new THREE.RingGeometry(inner, outer, 128, 1);
        // RingGeometry's default UVs are planar; remap u to the radius so the
        // 1D ring texture runs from the inner to the outer edge.
        const pos = geom.attributes.position;
        const uv = geom.attributes.uv;
        for (let i = 0; i < pos.count; i++) {
            const r = Math.hypot(pos.getX(i), pos.getY(i));
            uv.setXY(i, (r - inner) / (outer - inner), 0.5);
        }
        const mat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, transparent: true, depthWrite: false, color: 0xbbbbbb });
        this.loader.load(this.textureBase + file, (tex) => {
            tex.colorSpace = THREE.SRGBColorSpace;
            mat.map = tex;
            mat.needsUpdate = true;
            if (this.onChange) this.onChange();
        });
        const ring = new THREE.Mesh(geom, mat);
        // Ring plane = Saturn's equator. RingGeometry lies in local XY (normal +Z):
        // rotate +Z onto Saturn's pole.
        const { ra, dec } = SATURN_POLE;
        const pole = temeToScene(Math.cos(dec) * Math.cos(ra), Math.cos(dec) * Math.sin(ra), Math.sin(dec)).normalize();
        ring.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), pole);
        return ring;
    }

    update(date) {
        const sunDir = sunDirection(date);
        this.sun.position.copy(sunDir).multiplyScalar(SKY_DISTANCE);

        // Moon: position, lighting, and tidal lock (texture longitude 0 faces Earth).
        moonPosition(date, this.moon.position);
        this.moonUniforms.sunDir.value.copy(sunDir);
        const toEarth = this.moon.position.clone().negate().normalize();
        const eclipticPole = temeToScene(0, -Math.sin(OBLIQUITY), Math.cos(OBLIQUITY)).normalize();
        const y = eclipticPole.clone().addScaledVector(toEarth, -eclipticPole.dot(toEarth)).normalize();
        const z = new THREE.Vector3().crossVectors(toEarth, y);
        this.moon.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(toEarth, y, z));

        for (const [name, { mesh, uniforms }] of Object.entries(this.planets)) {
            const g = planetGeometry(name, date);
            mesh.position.copy(g.direction).multiplyScalar(SKY_DISTANCE);
            uniforms.sunDir.value.copy(g.sunFromPlanet);
        }
    }

    // Keep the sky shell centred on the camera, and hide labels of bodies behind the Earth.
    beforeRender(camera, earthRadius) {
        this.sky.position.copy(camera.position);
        const cam = camera.position;
        const p = new THREE.Vector3();
        for (const { label, object } of this.labels) {
            object.getWorldPosition(p);
            // CSS2DRenderer ignores hidden parents, so hide labels here as well.
            const hidden = !this.sky.visible || segmentHitsSphere(cam, p, earthRadius);
            label.element.style.visibility = hidden ? 'hidden' : '';
        }
    }

    setVisible(visible) {
        this.sky.visible = visible;
        this.world.visible = visible;
    }
}

function segmentHitsSphere(a, b, radius) {
    const ab = new THREE.Vector3().subVectors(b, a);
    const t = Math.max(0, Math.min(1, -a.dot(ab) / ab.lengthSq()));
    return a.clone().addScaledVector(ab, t).length() < radius;
}

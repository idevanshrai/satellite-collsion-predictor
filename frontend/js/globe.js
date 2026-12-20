// Three.js globe: textured Earth with a real day/night terminator, the
// satellite catalogue as one THREE.Points draw call, orbit lines and markers.
// Renders on demand: a frame is drawn only when something changed.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { EARTH_RADIUS, gmst, sunDirection } from './astro.js';
import { CelestialBodies } from './celestial.js';
import { rightInset } from './dom.js';

export const DEBRIS_COLOR = '#ff6b6b';
const SHADOW_DIM = 0.28;  // brightness of satellites inside Earth's shadow

export const REGIME_COLORS = {
    LEO: '#7cc4ff',
    MEO: '#b49cff',
    GEO: '#f0c36a',
    HEO: '#ffb38a',
    OTHER: '#a5aec0',
};

const TEXTURES = {
    day: 'textures/earth-day.jpg',
    night: 'textures/earth-night.jpg',
    water: 'textures/earth-water.png',
    bump: 'textures/earth-topology.png',
    clouds: 'textures/2k_earth_clouds.jpg',
};

const EARTH_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vNormalW;
varying vec3 vPosW;
void main() {
    vUv = uv;
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vPosW = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const EARTH_FRAG = /* glsl */ `
uniform sampler2D dayMap;
uniform sampler2D nightMap;
uniform sampler2D waterMap;
uniform sampler2D bumpMap;
uniform float bumpScale;
uniform vec3 sunDir;
varying vec2 vUv;
varying vec3 vNormalW;
varying vec3 vPosW;

// Derivative-based bump mapping (same method as three.js's bumpmap chunk):
// tilts the normal by the slope of the elevation map, so mountains catch the
// low sunlight near the terminator.
vec2 heightSlope() {
    vec2 dx = dFdx(vUv);
    vec2 dy = dFdy(vUv);
    float h = texture2D(bumpMap, vUv).r;
    return bumpScale * vec2(texture2D(bumpMap, vUv + dx).r - h, texture2D(bumpMap, vUv + dy).r - h);
}
vec3 perturbNormal(vec3 pos, vec3 n, vec2 slope) {
    vec3 sx = dFdx(pos);
    vec3 sy = dFdy(pos);
    vec3 r1 = cross(sy, n);
    vec3 r2 = cross(n, sx);
    float det = dot(sx, r1);
    vec3 grad = sign(det) * (slope.x * r1 + slope.y * r2);
    return normalize(abs(det) * n - grad);
}

void main() {
    vec3 n0 = normalize(vNormalW);                 // smooth sphere
    vec3 v = normalize(cameraPosition - vPosW);
    float water = texture2D(waterMap, vUv).r;
    vec3 n = perturbNormal(vPosW, n0, heightSlope() * (1.0 - water));  // relief on land only

    float cosSunGeo = dot(n0, sunDir);             // where the terminator is
    float cosSun = dot(n, sunDir);                 // how a slope is lit
    float dayMix = smoothstep(-0.1, 0.1, cosSunGeo);  // soft terminator (~6 degrees: twilight)

    vec3 day = texture2D(dayMap, vUv).rgb * (0.08 + 0.92 * max(cosSun, 0.0));
    vec3 night = texture2D(nightMap, vUv).rgb * 1.4;

    // Atmosphere seen through the limb: blue by day, reddened near the terminator.
    float fresnel = pow(1.0 - max(dot(n0, v), 0.0), 3.0);
    vec3 haze = mix(vec3(1.0, 0.45, 0.2), vec3(0.32, 0.56, 1.0), smoothstep(0.0, 0.35, cosSunGeo));
    day = mix(day, haze, fresnel * 0.5 * smoothstep(-0.05, 0.3, cosSunGeo));

    vec3 h = normalize(sunDir + v);
    float spec = pow(max(dot(n0, h), 0.0), 70.0) * water * 0.5 * dayMix;  // sun glint on oceans only
    vec3 color = mix(night, day, dayMix) + vec3(1.0, 0.95, 0.85) * spec;
    gl_FragColor = vec4(color, 1.0);
    #include <colorspace_fragment>
}`;

const CLOUD_FRAG = /* glsl */ `
uniform sampler2D cloudMap;
uniform vec3 sunDir;
varying vec2 vUv;
varying vec3 vNormalW;
void main() {
    vec3 n = normalize(vNormalW);
    float c = texture2D(cloudMap, vUv).r;
    float cosSun = dot(n, sunDir);
    float lit = smoothstep(-0.12, 0.2, cosSun);
    vec3 tint = mix(vec3(1.0, 0.6, 0.4), vec3(1.0), smoothstep(0.0, 0.3, cosSun));  // sunset-coloured edge
    vec3 col = tint * (0.04 + 0.96 * max(cosSun, 0.0));
    gl_FragColor = vec4(col, c * mix(0.12, 0.85, lit));
    #include <colorspace_fragment>
}`;

const ATMO_VERT = /* glsl */ `
varying vec3 vNormalW;
varying vec3 vPosW;
void main() {
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vPosW = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const ATMO_FRAG = /* glsl */ `
uniform vec3 sunDir;
varying vec3 vNormalW;
varying vec3 vPosW;
void main() {
    vec3 n = normalize(vNormalW);
    vec3 v = normalize(cameraPosition - vPosW);
    float rim = pow(1.0 - abs(dot(n, v)), 4.0);
    float cs = dot(n, sunDir);
    float lit = smoothstep(-0.3, 0.3, cs);
    vec3 col = mix(vec3(1.0, 0.5, 0.25), vec3(0.35, 0.6, 1.0), smoothstep(-0.05, 0.3, cs));  // orange at the terminator
    gl_FragColor = vec4(col * rim * (0.08 + 0.92 * lit), rim * 0.8);
}`;

function solidTexture(r, g, b) {
    const t = new THREE.DataTexture(new Uint8Array([r, g, b, 255]), 1, 1);
    t.needsUpdate = true;
    return t;
}

function circleTexture(ring = false) {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const g = c.getContext('2d');
    g.beginPath();
    g.arc(32, 32, ring ? 24 : 28, 0, Math.PI * 2);
    if (ring) {
        g.lineWidth = 8;
        g.strokeStyle = '#fff';
        g.stroke();
    } else {
        g.fillStyle = '#fff';
        g.fill();
    }
    return new THREE.CanvasTexture(c);
}

export class Globe {
    constructor(canvas, { onHover, onSelect, onTextureStatus } = {}) {
        this.canvas = canvas;
        this.onHover = onHover || (() => {});
        this.onSelect = onSelect || (() => {});
        this.onTextureStatus = onTextureStatus || (() => {});
        this.needsRender = true;
        this.orbitsVisible = true;
        this.groundVisible = false;
        this.skyVisible = true;
        this.sats = [];
        this.ok = new Uint8Array(0);

        this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
        this.maxPixelRatio = Math.min(window.devicePixelRatio, 2);
        this.pixelRatio = this.maxPixelRatio;
        this.renderer.setPixelRatio(this.pixelRatio);
        this.scene = new THREE.Scene();
        // Far plane covers the sky shell (Sun and planets 1500 units from the camera).
        this.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 4000);
        this.homePosition = new THREE.Vector3(0, 9, 24);
        this.camera.position.copy(this.homePosition);

        // HTML labels for the Sun, Moon and planets.
        this.labelRenderer = new CSS2DRenderer();
        this.labelRenderer.domElement.className = 'label-layer';
        canvas.parentElement.appendChild(this.labelRenderer.domElement);

        this.controls = new OrbitControls(this.camera, canvas);
        this.controls.enableDamping = true;
        this.controls.dampingFactor = 0.08;
        this.controls.minDistance = EARTH_RADIUS * 1.02;
        this.controls.maxDistance = 600;  // far enough to see the Moon's orbit (384,400 km)
        this.controls.addEventListener('change', () => this.requestRender());

        this._buildEarth();
        this._buildLayers();
        this.celestial = new CelestialBodies(this.scene, {
            maxAnisotropy: this.renderer.capabilities.getMaxAnisotropy(),
        });
        this.celestial.onChange = () => this.requestRender();
        this.celestial.loadStars('data/stars.json', this.pixelRatio)
            .catch((err) => console.warn('Star catalogue not loaded:', err));
        this._buildPostprocessing();
        this._bindPointer();

        new ResizeObserver(() => this._resize()).observe(canvas.parentElement);
        this._resize();
        this._tick = this._tick.bind(this);
        requestAnimationFrame(this._tick);
    }

    // ---------- scene construction ----------
    _buildPostprocessing() {
        // Render into a half-float, multisampled target so HDR values (the Sun's
        // core) survive to the bloom pass; OutputPass converts to sRGB at the end.
        const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
        this.composer = new EffectComposer(this.renderer, target);
        this.composer.addPass(new RenderPass(this.scene, this.camera));
        this.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.9, 0.6, 1.0);  // strength, radius, threshold
        this.composer.addPass(this.bloom);
        this.composer.addPass(new OutputPass());
    }

    // Opening shot: from beyond the Moon's distance down to the home view. Any input skips it.
    playIntro(durationMs = 3200) {
        const start = new THREE.Vector3(80, 150, 420);
        this.camera.position.copy(start);
        this.anim = {
            t0: performance.now(),
            dur: durationMs,
            fromPos: start,
            toPos: this.homePosition.clone(),
            fromTarget: new THREE.Vector3(),
            toTarget: new THREE.Vector3(),
        };
        const skip = () => {
            if (this.anim && this.anim.fromPos === start) {
                this.camera.position.copy(this.homePosition);
                this.controls.target.set(0, 0, 0);
                this.anim = null;
                this.requestRender();
            }
            for (const ev of ['pointerdown', 'wheel', 'keydown']) window.removeEventListener(ev, skip, true);
        };
        for (const ev of ['pointerdown', 'wheel', 'keydown']) window.addEventListener(ev, skip, true);
    }

    _buildEarth() {
        this.earthGroup = new THREE.Group();  // rotates with GMST: children are Earth-fixed
        this.scene.add(this.earthGroup);

        this.uniforms = {
            dayMap: { value: solidTexture(28, 52, 92) },
            nightMap: { value: solidTexture(0, 0, 0) },
            waterMap: { value: solidTexture(0, 0, 0) },
            bumpMap: { value: solidTexture(0, 0, 0) },
            bumpScale: { value: 0.03 },  // elevation map 0..1 -> about 4x true relief, for visibility
            sunDir: { value: new THREE.Vector3(1, 0, 0) },
        };
        const earth = new THREE.Mesh(
            new THREE.SphereGeometry(EARTH_RADIUS, 192, 96),
            new THREE.ShaderMaterial({ uniforms: this.uniforms, vertexShader: EARTH_VERT, fragmentShader: EARTH_FRAG }),
        );
        this.earthGroup.add(earth);

        // Cloud layer (a static image, not live weather), Earth-fixed, ~40 km up.
        this.cloudUniforms = { cloudMap: { value: solidTexture(0, 0, 0) }, sunDir: this.uniforms.sunDir };
        this.clouds = new THREE.Mesh(
            new THREE.SphereGeometry(EARTH_RADIUS * 1.006, 128, 64),
            new THREE.ShaderMaterial({
                uniforms: this.cloudUniforms,
                vertexShader: EARTH_VERT,
                fragmentShader: CLOUD_FRAG,
                transparent: true,
                depthWrite: false,
            }),
        );
        this.earthGroup.add(this.clouds);

        const atmosphere = new THREE.Mesh(
            new THREE.SphereGeometry(EARTH_RADIUS * 1.015, 96, 48),
            new THREE.ShaderMaterial({
                uniforms: { sunDir: this.uniforms.sunDir },
                vertexShader: ATMO_VERT,
                fragmentShader: ATMO_FRAG,
                transparent: true,
                depthWrite: false,
                blending: THREE.AdditiveBlending,
            }),
        );
        this.scene.add(atmosphere);

        this.groundTracks = new THREE.Group();
        this.groundTracks.visible = this.groundVisible;
        this.earthGroup.add(this.groundTracks);
        this._loadTextures();
    }

    async _loadTextures() {
        const loader = new THREE.TextureLoader();
        const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
        const load = async (key, srgb) => {
            const tex = await loader.loadAsync(TEXTURES[key]);
            tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
            tex.anisotropy = maxAniso;
            return tex;
        };
        const targets = [
            ['day', true, this.uniforms.dayMap],
            ['night', true, this.uniforms.nightMap],
            ['water', false, this.uniforms.waterMap],
            ['bump', false, this.uniforms.bumpMap],
            ['clouds', false, this.cloudUniforms.cloudMap],
        ];
        const results = await Promise.allSettled(targets.map(([key, srgb]) => load(key, srgb)));
        results.forEach((r, i) => {
            if (r.status === 'fulfilled') targets[i][2].value = r.value;
        });
        const missing = targets.filter((_, i) => results[i].status !== 'fulfilled').map(([key]) => TEXTURES[key]);
        this.onTextureStatus(missing);
        this.requestRender();
    }

    _buildLayers() {
        const emptyGeometry = () => new THREE.BufferGeometry()
            .setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3))
            .setAttribute('color', new THREE.BufferAttribute(new Float32Array(0), 3));
        this.points = new THREE.Points(
            emptyGeometry(),
            new THREE.PointsMaterial({
                size: 3,
                sizeAttenuation: false,
                vertexColors: true,
                map: circleTexture(),
                alphaTest: 0.5,
            }),
        );
        this.points.frustumCulled = false;
        this.scene.add(this.points);

        this.highlights = new THREE.Points(
            emptyGeometry(),
            new THREE.PointsMaterial({
                size: 14,
                sizeAttenuation: false,
                vertexColors: true,
                map: circleTexture(true),
                alphaTest: 0.5,
                depthTest: false,
            }),
        );
        this.highlights.frustumCulled = false;
        this.highlights.renderOrder = 10;
        this.scene.add(this.highlights);

        this.orbits = new THREE.Group();
        this.scene.add(this.orbits);
        this.tcaGroup = new THREE.Group();
        this.scene.add(this.tcaGroup);

        this.raycaster = new THREE.Raycaster();
        this.earthSphere = new THREE.Sphere(new THREE.Vector3(), EARTH_RADIUS);
    }

    // ---------- public API ----------
    requestRender() {
        this.needsRender = true;
    }

    setTime(date) {
        this.earthGroup.rotation.y = gmst(date);
        sunDirection(date, this.uniforms.sunDir.value);
        this.celestial.update(date);
        this.requestRender();
    }

    setSkyVisible(visible) {
        this.skyVisible = visible;
        this.celestial.setVisible(visible);
        this.requestRender();
    }

    setCatalog(sats) {
        this.sats = sats;
        const n = sats.length;
        const colors = new Float32Array(n * 3);
        const c = new THREE.Color();
        sats.forEach((s, i) => {
            c.set(s.kind === 'debris' ? DEBRIS_COLOR : (REGIME_COLORS[s.regime] || REGIME_COLORS.OTHER));
            colors.set([c.r, c.g, c.b], i * 3);
        });
        this.baseColors = colors.slice();
        const geom = this.points.geometry;
        geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
        geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1000);
        this.ok = new Uint8Array(n);
        this.requestRender();
    }

    updatePositions(pos, ok) {
        const attr = this.points.geometry.getAttribute('position');
        if (!attr || attr.array.length !== pos.length) return;
        attr.array.set(pos);
        attr.needsUpdate = true;
        this.ok = ok;
        // ok: 0 = no position, 1 = in sunlight, 2 = in Earth's shadow (dimmed).
        const colors = this.points.geometry.getAttribute('color');
        const base = this.baseColors;
        for (let i = 0; i < ok.length; i++) {
            const f = ok[i] === 2 ? SHADOW_DIM : 1;
            colors.array[3 * i] = base[3 * i] * f;
            colors.array[3 * i + 1] = base[3 * i + 1] * f;
            colors.array[3 * i + 2] = base[3 * i + 2] * f;
        }
        colors.needsUpdate = true;
        this.requestRender();
    }

    // markers: [{ position: Vector3, color: '#hex' }]
    setHighlights(markers) {
        const pos = new Float32Array(markers.length * 3);
        const col = new Float32Array(markers.length * 3);
        const c = new THREE.Color();
        markers.forEach((m, i) => {
            pos.set([m.position.x, m.position.y, m.position.z], i * 3);
            c.set(m.color);
            col.set([c.r, c.g, c.b], i * 3);
        });
        const geom = this.highlights.geometry;
        geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
        this.requestRender();
    }

    setOrbit(key, points, color, opacity = 0.85) {
        this.removeOrbit(key);
        if (points.length < 2) return;
        const line = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(points),
            new THREE.LineBasicMaterial({ color, transparent: true, opacity }),
        );
        line.name = key;
        this.orbits.add(line);
        this.requestRender();
    }

    removeOrbit(key) {
        const old = this.orbits.getObjectByName(key);
        if (old) {
            this.orbits.remove(old);
            old.geometry.dispose();
            old.material.dispose();
            this.requestRender();
        }
    }

    setGroundTrack(key, points, color) {
        const old = this.groundTracks.getObjectByName(key);
        if (old) {
            this.groundTracks.remove(old);
            old.geometry.dispose();
            old.material.dispose();
        }
        if (points.length > 1) {
            const line = new THREE.Line(
                new THREE.BufferGeometry().setFromPoints(points),
                new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.7 }),
            );
            line.name = key;
            this.groundTracks.add(line);
        }
        this.requestRender();
    }

    clearGroundTracks() {
        for (const child of [...this.groundTracks.children]) {
            this.groundTracks.remove(child);
            child.geometry.dispose();
            child.material.dispose();
        }
        this.requestRender();
    }

    setOrbitsVisible(visible) {
        this.orbitsVisible = visible;
        this.orbits.visible = visible;
        this.requestRender();
    }

    setGroundVisible(visible) {
        this.groundVisible = visible;
        this.groundTracks.visible = visible;
        this.requestRender();
    }

    // Backend positions at TCA (scene coords) with the miss vector between them.
    setTcaMarkers(p1, p2, color1, color2) {
        this.clearTca();
        const geom = new THREE.BufferGeometry().setFromPoints([p1, p2]);
        const line = new THREE.Line(geom, new THREE.LineBasicMaterial({ color: '#ef4444', depthTest: false }));
        line.renderOrder = 11;
        const markers = new THREE.Points(
            new THREE.BufferGeometry().setFromPoints([p1, p2]),
            new THREE.PointsMaterial({ size: 8, sizeAttenuation: false, map: circleTexture(), alphaTest: 0.5, vertexColors: true, depthTest: false }),
        );
        const c1 = new THREE.Color(color1);
        const c2 = new THREE.Color(color2);
        markers.geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array([c1.r, c1.g, c1.b, c2.r, c2.g, c2.b]), 3));
        markers.renderOrder = 12;
        this.tcaGroup.add(line, markers);
        this.tcaPoint = p1.clone().add(p2).multiplyScalar(0.5);
        this.tcaSpan = p1.distanceTo(p2);
        this.requestRender();
    }

    clearTca() {
        for (const child of [...this.tcaGroup.children]) {
            this.tcaGroup.remove(child);
            child.geometry.dispose();
            child.material.dispose();
        }
        this.tcaPoint = null;
        this.requestRender();
    }

    flyTo(target, distance, durationMs = 900) {
        const dir = target.clone().normalize().add(new THREE.Vector3(0, 0.35, 0)).normalize();
        this.controls.minDistance = 0.001;  // orbiting a point in space, not the Earth's centre
        this.anim = {
            t0: performance.now(),
            dur: durationMs,
            fromPos: this.camera.position.clone(),
            toPos: target.clone().add(dir.multiplyScalar(distance)),
            fromTarget: this.controls.target.clone(),
            toTarget: target.clone(),
        };
    }

    focusTca() {
        if (!this.tcaPoint) return;
        // Close enough to separate the two markers, far enough to keep context.
        this.flyTo(this.tcaPoint, Math.max(this.tcaSpan * 12, 0.05));
    }

    resetView() {
        this.anim = {
            t0: performance.now(),
            dur: 900,
            fromPos: this.camera.position.clone(),
            toPos: this.homePosition.clone(),
            fromTarget: this.controls.target.clone(),
            toTarget: new THREE.Vector3(),
            // Restore the clamp only once back at the home view, or it would snap mid-flight.
            onDone: () => { this.controls.minDistance = EARTH_RADIUS * 1.02; },
        };
    }

    // ---------- picking ----------
    pick(clientX, clientY) {
        if (!this.sats.length) return -1;
        const rect = this.canvas.getBoundingClientRect();
        const ndc = new THREE.Vector2(
            ((clientX - rect.left) / rect.width) * 2 - 1,
            -((clientY - rect.top) / rect.height) * 2 + 1,
        );
        this.raycaster.setFromCamera(ndc, this.camera);
        const distance = this.camera.position.distanceTo(this.controls.target) + this.controls.target.length();
        this.raycaster.params.Points.threshold = Math.max(distance * 0.008, 0.004);
        const hits = this.raycaster.intersectObject(this.points, false);
        // Raycasting ignores occlusion: drop points hidden behind the Earth.
        const earthHit = this.raycaster.ray.intersectSphere(this.earthSphere, new THREE.Vector3());
        const earthDistance = earthHit ? earthHit.distanceTo(this.raycaster.ray.origin) : Infinity;
        let best = -1;
        let bestRay = Infinity;
        for (const h of hits) {
            if (!this.ok[h.index] || h.distance > earthDistance) continue;
            if (h.distanceToRay < bestRay) {
                bestRay = h.distanceToRay;
                best = h.index;
            }
        }
        return best;
    }

    _bindPointer() {
        let down = null;
        let pending = null;
        this.canvas.addEventListener('pointermove', (e) => {
            if (e.buttons) return;
            if (!pending) {
                requestAnimationFrame(() => {
                    const { x, y } = pending;
                    pending = null;
                    const idx = this.pick(x, y);
                    const rect = this.canvas.getBoundingClientRect();
                    this.onHover(idx, x - rect.left, y - rect.top);
                });
            }
            pending = { x: e.clientX, y: e.clientY };
        });
        this.canvas.addEventListener('pointerleave', () => this.onHover(-1, 0, 0));
        this.canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
        this.canvas.addEventListener('pointerup', (e) => {
            if (!down) return;
            const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
            down = null;
            if (moved < 5) {
                const idx = this.pick(e.clientX, e.clientY);
                if (idx >= 0) this.onSelect(idx);
            }
        });
    }

    // ---------- loop ----------
    _resize() {
        const parent = this.canvas.parentElement;
        const w = parent.clientWidth;
        const h = parent.clientHeight;
        if (!w || !h) return;
        this.renderer.setSize(w, h, false);
        this.composer.setPixelRatio(this.pixelRatio);
        this.composer.setSize(w, h);
        this.labelRenderer.setSize(w, h);
        this.camera.aspect = w / h;
        // Centre the view in the part of the canvas the sidebar doesn't cover.
        const inset = rightInset(this.canvas);
        if (inset > 0) this.camera.setViewOffset(w, h, inset / 2, 0, w, h);
        else this.camera.clearViewOffset();
        this.camera.updateProjectionMatrix();
        this.requestRender();
    }

    _updateClipping() {
        // Keep depth precision when zoomed in close to a conjunction.
        const d = this.camera.position.distanceTo(this.controls.target);
        const near = Math.max(1e-4, Math.min(0.01, d * 0.01));
        if (Math.abs(near - this.camera.near) > 1e-6) {
            this.camera.near = near;
            this.camera.updateProjectionMatrix();
        }
    }

    _tick(now) {
        requestAnimationFrame(this._tick);
        let changed = false;
        if (this.anim) {
            const k = Math.min(1, (now - this.anim.t0) / this.anim.dur);
            const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
            this.camera.position.lerpVectors(this.anim.fromPos, this.anim.toPos, e);
            this.controls.target.lerpVectors(this.anim.fromTarget, this.anim.toTarget, e);
            if (k === 1) {
                const done = this.anim.onDone;
                this.anim = null;
                if (done) done();
            }
            changed = true;
        }
        if (this.controls.update()) changed = true;
        if (changed) this._updateClipping();
        if (changed || this.needsRender) {
            this.celestial.beforeRender(this.camera, EARTH_RADIUS);
            this.composer.render();
            this.labelRenderer.render(this.scene, this.camera);
            this.needsRender = false;
            this._trackFrameTime(now);
        } else {
            this._lastFrame = null;
        }
    }

    // Adaptive resolution: if continuous rendering (dragging, playback) runs
    // slower than ~45 fps, step the pixel ratio down; it is never raised again
    // in the session, to avoid oscillating.
    _trackFrameTime(now) {
        if (this._lastFrame != null) {
            const dt = now - this._lastFrame;
            this._frameSum = (this._frameSum || 0) + dt;
            this._frameCount = (this._frameCount || 0) + 1;
            if (this._frameCount >= 60) {
                const avg = this._frameSum / this._frameCount;
                if (avg > 22 && this.pixelRatio > 1) {
                    this.pixelRatio = Math.max(1, this.pixelRatio - 0.5);
                    this.renderer.setPixelRatio(this.pixelRatio);
                    this.celestial.setPixelRatio(this.pixelRatio);
                    this._resize();
                    console.info(`Frame time ${avg.toFixed(1)} ms: pixel ratio lowered to ${this.pixelRatio}`);
                }
                this._frameSum = 0;
                this._frameCount = 0;
            }
        }
        this._lastFrame = now;
    }
}

// App wiring: catalogue loading, simulation clock, pair analysis, screening.
//
// Rule: every number in the UI comes from the backend. satellite.js runs in
// the browser only to place dots and draw orbit lines on the globe.
import { api } from './api.js';
import { $, el, setText, fmtKm, fmtSpeed, fmtUtc, fmtUtcShort, fmtLocal, fmtAge, fmtDuration, isTyping } from './dom.js';
import { DEBRIS_COLOR, Globe, REGIME_COLORS } from './globe.js';
import { DistanceChart } from './chart.js';
import { SatPicker } from './picker.js';
import { captionFor, fetchMedia } from './media.js';
import { EncounterView, drawBPlane } from './encounter.js';
import { DensityChart } from './density.js';
import { initTabs, renderMiss, showTab } from './ui.js';
import { satrecFromTle, positionAt, sampleOrbit, sampleGroundTrack, periodMinutes, temeToScene } from './astro.js';

const COLORS = { sat1: '#5ce1e6', sat2: '#ff7eb0', selected: '#ffffff' };
const PLAY_SECONDS = 10;          // real seconds to play from the current time to TCA
const META_REFRESH_MS = 2 * 60 * 1000;  // cheap call; also how fast new TLEs reach an open page

const state = {
    catalog: [],
    byId: new Map(),
    satrecs: new Map(),
    meta: null,
    mode: 'live',
    simMs: Date.now(),
    selectedId: null,
    conj: null,
    playing: false,
    screening: null,
    sort: { key: 'miss_distance_km', dir: 1 },
};

// ---------- globe, chart, pickers ----------
const globe = new Globe($('#globe'), {
    onHover,
    onSelect: (idx) => selectSatellite(state.catalog[idx].id),
    onTextureStatus: (missing) => {
        if (missing.length) {
            showBanner(`Earth textures not found (${missing.join(', ')}). See frontend/textures/README.md.`);
        }
    },
});
const encounterView = new EncounterView($('#encounter'), $('#encounter-canvas'));
const densityChart = new DensityChart($('#density-chart'), $('#density-readout'));
const chart = new DistanceChart($('#distance-chart'), { onScrub: (ms) => scrubTo(ms) });
const onPickerChange = () => {
    updateButtons();
    updateHighlights();
};
const picker1 = new SatPicker($('#pick-1'), $('#pick-1-list'), { onChange: onPickerChange });
const picker2 = new SatPicker($('#pick-2'), $('#pick-2-list'), { onChange: onPickerChange });

// ---------- propagation worker ----------
const worker = new Worker(new URL('./propagation-worker.js', import.meta.url), { type: 'module' });
let workerReady = false;
let workerBusy = false;
let workerPending = false;

worker.onmessage = (e) => {
    const msg = e.data;
    if (msg.type === 'ready') {
        workerReady = true;
        requestPositions();
    } else if (msg.type === 'positions') {
        workerBusy = false;
        globe.updatePositions(msg.pos, msg.ok);
        if (workerPending) {
            workerPending = false;
            requestPositions();
        }
    }
};
worker.onerror = (e) => showBanner(`Satellite positions could not be computed: ${e.message || 'worker failed to load'}`);

// Back-pressure: at most one propagation in flight; the latest request wins.
function requestPositions() {
    if (!workerReady) return;
    if (workerBusy) {
        workerPending = true;
        return;
    }
    workerBusy = true;
    worker.postMessage({ type: 'propagate', time: state.simMs });
}

function getSatrec(id) {
    if (!state.satrecs.has(id)) {
        const entry = state.byId.get(id);
        state.satrecs.set(id, entry ? satrecFromTle(entry.sat.line1, entry.sat.line2) : null);
    }
    return state.satrecs.get(id);
}

// ---------- simulation clock ----------
function setSimTime(ms, mode) {
    state.simMs = ms;
    if (mode) state.mode = mode;
    globe.setTime(new Date(ms));
    requestPositions();
    updateHighlights();
    updateClock();
    updateTimelineUI();
    if (state.conj) {
        const fromTca = (ms - state.conj.tcaMs) / 1000;
        encounterView.setTimeOffset(fromTca);
        setText('#encounter-time', `T${fmtDuration(fromTca)}`);
    }
}

function updateClock() {
    setText('#sim-clock', fmtUtc(new Date(state.simMs)));
    const badge = $('#mode-badge');
    badge.textContent = state.mode === 'live' ? 'Live' : 'Simulated';
    badge.className = `badge ${state.mode === 'live' ? 'live' : 'sim'}`;
}

function goLive() {
    stopPlay();
    setSimTime(Date.now(), 'live');
}

setInterval(() => {
    if (state.mode === 'live') setSimTime(Date.now());
}, 1000);

// ---------- hover, selection, details ----------
function onHover(idx, x, y) {
    const tip = $('#tooltip');
    if (idx < 0) {
        tip.hidden = true;
        return;
    }
    const s = state.catalog[idx];
    tip.replaceChildren(el('span', { text: s.name }), el('span', { class: 'id', text: `#${s.id} · ${s.regime}` }));
    tip.style.left = `${x}px`;
    tip.style.top = `${y}px`;
    tip.hidden = false;
}

function updateHighlights() {
    const date = new Date(state.simMs);
    const markers = [];
    const add = (id, color) => {
        if (id == null) return;
        const rec = getSatrec(id);
        const p = rec && positionAt(rec, date);
        if (p) markers.push({ position: p, color });
    };
    add(picker1.value?.id, COLORS.sat1);
    add(picker2.value?.id, COLORS.sat2);
    add(state.selectedId, COLORS.selected);
    globe.setHighlights(markers);
}

function drawSelectedOrbit() {
    const rec = state.selectedId != null && getSatrec(state.selectedId);
    if (!rec) return;
    globe.setOrbit('selected', sampleOrbit(rec, state.simMs), COLORS.selected, 0.5);
    globe.setGroundTrack('selected', sampleGroundTrack(rec, state.simMs, periodMinutes(rec) * 60000), COLORS.selected);
}

function detailsSection(title, rows) {
    const visible = rows.filter(([, v]) => v != null && v !== '');
    if (!visible.length) return null;
    return el('section', { class: 'details-section' },
        el('h4', { text: title }),
        el('dl', { class: 'kv' }, ...visible.flatMap(([k, v, cls]) => [
            el('dt', { text: k }),
            el('dd', { class: cls ? `mono ${cls}` : 'mono', text: String(v) }),
        ])));
}

async function showMedia(id, name) {
    const fig = $('#details-media');
    const desc = $('#details-desc');
    fig.hidden = true;
    desc.hidden = true;
    $('#details-placeholder')?.remove();
    const media = await fetchMedia(name);
    if (state.selectedId !== id) return;
    if (!media || !media.image) {
        fig.after(el('div', { class: 'media-placeholder', id: 'details-placeholder', text: 'No photo on file for this object' }));
        if (!media) return;
    } else {
        const img = $('#details-img');
        img.src = media.image;
        img.alt = media.title;
        setText('#details-caption', captionFor(media));
        $('#details-wiki').href = media.url;
        fig.hidden = false;
    }
    const text = [media.description && `${media.description[0].toUpperCase()}${media.description.slice(1)}.`, media.extract]
        .filter(Boolean).join(' ');
    if (text) {
        desc.textContent = media.kind === 'exact' ? text : `About ${media.title}: ${text}`;
        desc.hidden = false;
    }
}

async function selectSatellite(id) {
    const entry = state.byId.get(id);
    if (!entry) return;
    state.selectedId = id;
    $('#details').hidden = false;
    setText('#details-name', entry.sat.name);
    const sections = $('#details-sections');
    sections.replaceChildren(el('p', { class: 'status busy', text: 'Loading…' }));
    $('#details-error').hidden = true;
    drawSelectedOrbit();
    updateHighlights();
    showMedia(id, entry.sat.name);
    try {
        const d = await api.satellite(id);
        if (state.selectedId !== id) return;
        const c = d.current;
        sections.replaceChildren(...[
            detailsSection('Identity', [
                ['NORAD ID', d.id],
                ['International designator', d.intl_designator],
                ['Launch year', d.launch_year],
                ['Orbit regime', d.regime],
            ]),
            c && detailsSection('Now', [
                ['Altitude', fmtKm(c.altitude_km)],
                ['Speed', fmtSpeed(c.speed_km_s)],
                ['Latitude, longitude', `${c.latitude_deg.toFixed(2)}°, ${c.longitude_deg.toFixed(2)}°`],
                ['Illumination', c.sunlit ? 'In sunlight' : "In Earth's shadow", c.sunlit ? 'sunlit' : 'shadow'],
            ]),
            detailsSection('Orbit', [
                ['Inclination', `${d.inclination_deg.toFixed(2)}°`],
                ['Period', `${d.period_min.toFixed(1)} min`],
                ['Revolutions per day', d.revs_per_day.toFixed(2)],
                ['Perigee altitude', fmtKm(d.perigee_alt_km)],
                ['Apogee altitude', fmtKm(d.apogee_alt_km)],
                ['Eccentricity', d.eccentricity.toFixed(5)],
            ]),
            detailsSection('Element set (TLE)', [
                ['Epoch', fmtUtc(new Date(d.epoch))],
                ['Age', fmtAge(d.tle_age_days), d.freshness],
                ['Element set number', d.element_set_number],
                ['Revolution at epoch', d.rev_number_at_epoch],
                ['Drag term B*', d.bstar.toExponential(3)],
            ]),
        ].filter(Boolean));
        if (d.current_error) {
            const err = $('#details-error');
            err.textContent = `Current position unavailable: ${d.current_error}`;
            err.hidden = false;
        }
    } catch (err) {
        if (state.selectedId === id) sections.replaceChildren(el('p', { class: 'status error', text: err.message }));
    }
}

function closeDetails() {
    state.selectedId = null;
    $('#details').hidden = true;
    globe.removeOrbit('selected');
    globe.setGroundTrack('selected', [], COLORS.selected);
    updateHighlights();
}

// ---------- pair analysis ----------
function setStatus(selector, text, kind = '') {
    const node = $(selector);
    node.textContent = text;
    node.className = `status ${kind}`;
}

function updateButtons() {
    const loaded = state.catalog.length > 0;
    $('#analyze-btn').disabled = !(loaded && picker1.value && picker2.value);
    $('#screen-btn').disabled = !(loaded && picker1.value);
}

async function analyze() {
    const a = picker1.value;
    const b = picker2.value;
    if (!a || !b) return;
    if (a.id === b.id) {
        setStatus('#analyze-status', 'Choose two different objects.', 'error');
        return;
    }
    const hours = Number($('#window-hours').value);
    setStatus('#analyze-status', `Propagating ${a.name} and ${b.name} over ${hours} h…`, 'busy');
    $('#analyze-btn').disabled = true;
    try {
        const res = await api.predict(a.id, b.id, hours);
        showConjunction(res);
        setStatus('#analyze-status', `Computed on the server at ${fmtUtc(new Date(res.window.start))}.`);
    } catch (err) {
        setStatus('#analyze-status', err.message, 'error');
    } finally {
        updateButtons();
    }
}

function buildSummary(res) {
    const toTca = (Date.parse(res.tca) - Date.parse(res.window.start)) / 1000;
    return `${res.sat1.name} and ${res.sat2.name} come closest at ${fmtUtc(new Date(res.tca))}, `
        + `${fmtDuration(toTca).slice(1)} after the start of the ${res.window.hours} h window, `
        + `with a predicted miss distance of ${fmtKm(res.miss_distance_km)} at a relative speed of `
        + `${fmtSpeed(res.relative_speed_km_s)}. The 60 s scan alone found ${fmtKm(res.coarse.miss_distance_km)}; `
        + `refining around each local minimum gave the value above. Category: ${res.category.label}.`;
}

function showConjunction(res) {
    stopPlay();
    const startMs = Date.parse(res.window.start);
    const endMs = startMs + res.window.hours * 3600 * 1000;
    const tcaMs = Date.parse(res.tca);
    state.conj = { res, startMs, endMs, tcaMs };

    // results card
    showTab('pair');
    $('#results').hidden = false;
    $('#res-pair').replaceChildren(
        el('span', { class: 's1', text: `● ${res.sat1.name} (#${res.sat1.id})` }),
        el('span', { class: 's2', text: `● ${res.sat2.name} (#${res.sat2.id})` }),
    );
    $('#res-category').className = `readout category ${res.category.key}`;
    setText('#res-category-label', res.category.label);
    setText('#res-category-desc', res.category.description);
    renderMiss(res.miss_distance_km);
    setText('#res-speed', fmtSpeed(res.relative_speed_km_s));
    setText('#res-tca-utc', fmtUtc(new Date(res.tca), true));
    setText('#res-tca-local', fmtLocal(new Date(res.tca)));
    setText('#res-coarse', `${fmtKm(res.coarse.miss_distance_km)} at ${fmtUtcShort(new Date(res.coarse.tca))}`);
    setText('#res-age1-label', `TLE age, ${res.sat1.name}`);
    setText('#res-age2-label', `TLE age, ${res.sat2.name}`);
    setText('#res-age1', fmtAge(res.sat1.tle_age_days)).className = `mono ${res.sat1.freshness}`;
    setText('#res-age2', fmtAge(res.sat2.tle_age_days)).className = `mono ${res.sat2.freshness}`;
    const enc = res.encounter;
    const ric = enc.ric_km;
    setText('#res-ric', `${ric.radial.toFixed(3)} / ${ric.in_track.toFixed(3)} / ${ric.cross_track.toFixed(3)} km`);
    setText('#res-pcmax', `${fmtPc(enc.pc_max)} (upper bound, ${enc.hard_body_radius_m} m radius)`);
    drawBPlane($('#bplane-chart'), enc, res.miss_distance_km);
    encounterView.setData(enc, {
        name1: res.sat1.name, name2: res.sat2.name, color1: COLORS.sat1, color2: COLORS.sat2, missKm: res.miss_distance_km,
    });
    setText('#res-summary', buildSummary(res));
    setText('#res-note', res.accuracy_note);

    chart.setData({
        startMs,
        stepS: res.samples.step_s,
        distances: res.samples.distance_km,
        tcaMs,
        missKm: res.miss_distance_km,
        coarseTcaMs: Date.parse(res.coarse.tca),
        coarseKm: res.coarse.miss_distance_km,
    });

    // globe: one revolution of each orbit centred on TCA, plus backend TCA positions
    const r1 = getSatrec(res.sat1.id);
    const r2 = getSatrec(res.sat2.id);
    for (const [key, rec, color] of [['sat1', r1, COLORS.sat1], ['sat2', r2, COLORS.sat2]]) {
        if (!rec) continue;
        const periodMs = periodMinutes(rec) * 60000;
        globe.setOrbit(key, sampleOrbit(rec, tcaMs), color);
        globe.setGroundTrack(key, sampleGroundTrack(rec, tcaMs - periodMs / 2, periodMs), color);
    }
    const [p1, p2] = ['sat1', 'sat2'].map((k) => temeToScene(...res.positions_at_tca_km[k]));
    globe.setTcaMarkers(p1, p2, COLORS.sat1, COLORS.sat2);

    // timeline
    const slider = $('#tl-slider');
    slider.max = String(Math.round((endMs - startMs) / 1000));
    $('#tl-tca').style.left = `${((tcaMs - startMs) / (endMs - startMs)) * 100}%`;
    setText('#tl-start', fmtUtcShort(new Date(startMs)));
    setText('#tl-end', fmtUtcShort(new Date(endMs)));
    $('#timeline').hidden = false;
    setSimTime(startMs, 'sim');
}

// ---------- timeline ----------
let playFrame = null;
let lastFrame = 0;
let dragging = false;

function updateTimelineUI() {
    if (!state.conj) return;
    const { startMs, endMs, tcaMs } = state.conj;
    if (!dragging) {
        const ms = Math.min(endMs, Math.max(startMs, state.simMs));
        $('#tl-slider').value = String(Math.round((ms - startMs) / 1000));
    }
    setText('#tl-now', `${fmtUtc(new Date(state.simMs))}  ·  T${fmtDuration((state.simMs - tcaMs) / 1000)}`);
    chart.setCursor(state.simMs);
}

function scrubTo(ms) {
    if (!state.conj) return;
    stopPlay();
    const { startMs, endMs } = state.conj;
    setSimTime(Math.min(endMs, Math.max(startMs, ms)), 'sim');
}

function setPlayIcon(playing) {
    $('#tl-play-icon').innerHTML = playing  // static markup, no data
        ? '<rect x="6" y="4" width="4" height="16" fill="currentColor"/><rect x="14" y="4" width="4" height="16" fill="currentColor"/>'
        : '<path d="M6 4l14 8-14 8z" fill="currentColor"/>';
    $('#tl-play').setAttribute('aria-label', playing ? 'Pause' : 'Play');
}

function startPlay() {
    if (!state.conj) return;
    const { startMs, tcaMs } = state.conj;
    if (state.simMs >= tcaMs - 500 || state.simMs < startMs) setSimTime(startMs, 'sim');
    const rate = (tcaMs - state.simMs) / (PLAY_SECONDS * 1000);  // simulated ms per real ms
    state.playing = true;
    setPlayIcon(true);
    lastFrame = performance.now();
    const step = (now) => {
        if (!state.playing) return;
        const next = state.simMs + (now - lastFrame) * rate;
        lastFrame = now;
        if (next >= tcaMs) {
            setSimTime(tcaMs, 'sim');
            stopPlay();
            return;
        }
        setSimTime(next, 'sim');
        playFrame = requestAnimationFrame(step);
    };
    playFrame = requestAnimationFrame(step);
}

function stopPlay() {
    if (!state.playing) return;
    state.playing = false;
    cancelAnimationFrame(playFrame);
    setPlayIcon(false);
}

const togglePlay = () => (state.playing ? stopPlay() : startPlay());

function fmtPc(p) {
    if (p >= 1e-3) return p.toFixed(4);
    if (p < 1e-15) return '< 1e-15';
    return p.toExponential(2);
}

function toggleEncounter(show = !encounterView.visible) {
    if (show && !state.conj) return;
    if (show) encounterView.show();
    else encounterView.hide();
}

new ResizeObserver(() => {
    if (state.conj) drawBPlane($('#bplane-chart'), state.conj.res.encounter, state.conj.res.miss_distance_km);
}).observe($('#bplane-chart'));

// ---------- screening ----------
async function runScreening() {
    const a = picker1.value;
    if (!a) return;
    const hours = Number($('#screen-hours').value);
    const top = Number($('#screen-top').value);
    setStatus('#screen-status', `Screening ${a.name} against ${state.catalog.length.toLocaleString('en-US')} objects over ${hours} h…`, 'busy');
    $('#screen-btn').disabled = true;
    try {
        const res = await api.screen(a.id, hours, top);
        state.screening = res;
        renderScreening();
        const s = res.stats;
        let text = `${res.results.length} closest approaches for ${res.primary.name}. `
            + `${s.after_apsis_filter.toLocaleString('en-US')} of ${s.catalog_objects.toLocaleString('en-US')} objects `
            + `passed the perigee/apogee filter; ${s.refinements} refinements; ${s.elapsed_s} s on the server.`;
        if (s.same_element_set.length) text += ` Excluded ${s.same_element_set.length} objects sharing its element set (e.g. docked modules).`;
        if (s.propagation_failures) text += ` ${s.propagation_failures} objects could not be propagated (decayed or invalid TLEs).`;
        setStatus('#screen-status', text);
    } catch (err) {
        setStatus('#screen-status', err.message, 'error');
    } finally {
        updateButtons();
    }
}

function renderScreening() {
    const table = $('#screen-table');
    const res = state.screening;
    if (!res || !res.results.length) {
        table.hidden = true;
        return;
    }
    const { key, dir } = state.sort;
    const rows = [...res.results].sort((a, b) => {
        const va = a[key];
        const vb = b[key];
        const cmp = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
        return cmp * dir;
    });
    const labels = Object.fromEntries((state.meta?.categories || []).map((c) => [c.key, c.label]));
    table.tBodies[0].replaceChildren(...rows.map((r) => el('tr', {
        tabindex: 0,
        onclick: () => openFromScreening(r),
        onkeydown: (e) => { if (e.key === 'Enter') openFromScreening(r); },
    },
    el('td', {}, el('span', { class: `dot ${r.category}`, title: labels[r.category] || r.category }), r.name),
    el('td', { class: 'num', text: fmtKm(r.miss_distance_km) }),
    el('td', { text: fmtUtcShort(new Date(r.tca)) }),
    el('td', { class: 'num', text: fmtSpeed(r.relative_speed_km_s) }))));
    for (const th of table.tHead.rows[0].cells) {
        if (th.dataset.key === key) th.setAttribute('aria-sort', dir === 1 ? 'ascending' : 'descending');
        else th.removeAttribute('aria-sort');
    }
    table.hidden = false;
}

function openFromScreening(row) {
    const entry = state.byId.get(row.id);
    if (!entry) return;
    picker2.set(entry.sat);
    const hours = String(state.screening.window.hours);
    if ([...$('#window-hours').options].some((o) => o.value === hours)) $('#window-hours').value = hours;
    analyze();
}

// ---------- space traffic (catalogue-wide screening) ----------
let trafficTimer = null;

async function loadTraffic() {
    clearTimeout(trafficTimer);
    let body;
    try {
        body = await api.traffic();
    } catch (err) {
        setStatus('#traffic-status', err.message, 'error');
        return;
    }
    const res = body.result;
    if (res) renderTraffic(res);
    if (body.state === 'running') {
        setStatus('#traffic-status', res
            ? 'Updating with the latest catalogue… (showing the previous run)'
            : `Screening ${state.catalog.length.toLocaleString('en-US')} objects against each other… this takes about half a minute.`, 'busy');
        trafficTimer = setTimeout(loadTraffic, 5000);
    } else if (body.state === 'error') {
        setStatus('#traffic-status', `Screening failed: ${body.error}`, 'error');
    } else if (res) {
        const s = res.stats;
        setStatus('#traffic-status',
            `${s.objects.toLocaleString('en-US')} objects, ${(s.pairs_possible / 1e6).toFixed(0)} million possible pairs. `
            + `The k-d tree checked ${(s.pair_checks / 1e6).toFixed(1)} million nearby pairs over ${res.window.hours} h `
            + `(${(res.window.hours * 3600 / res.window.step_s + 1).toLocaleString('en-US')} time steps) in ${s.elapsed_s} s, `
            + `and found ${s.encounters_under_threshold.toLocaleString('en-US')} approaches under ${res.threshold_km} km. `
            + `${s.co_located_pairs} co-located pairs (docked or formation flying) were excluded.`);
        trafficTimer = setTimeout(loadTraffic, 10 * 60 * 1000);
    }
}

function renderTraffic(res) {
    const table = $('#traffic-table');
    const rows = res.results.slice(0, 25).map((r) => el('tr', {
        tabindex: 0,
        onclick: () => openPair(r.sat1.id, r.sat2.id),
        onkeydown: (e) => { if (e.key === 'Enter') openPair(r.sat1.id, r.sat2.id); },
    },
    el('td', { class: 'pair-cell' }, el('span', { text: r.sat1.name }), el('span', {}, el('span', { class: 'x', text: '×' }), r.sat2.name)),
    el('td', { class: 'num', text: fmtKm(r.miss_distance_km) }),
    el('td', { text: fmtUtcShort(new Date(r.tca)) }),
    el('td', { class: 'num', text: fmtSpeed(r.relative_speed_km_s) })));
    table.tBodies[0].replaceChildren(...rows);
    table.hidden = !rows.length;
}

function openPair(id1, id2) {
    const a = state.byId.get(id1);
    const b = state.byId.get(id2);
    if (!a || !b) return;
    picker1.set(a.sat);
    picker2.set(b.sat);
    $('#window-hours').value = '24';
    analyze();
}

async function loadDensity() {
    try {
        densityChart.setData(await api.density());
    } catch (err) {
        setText('#density-readout', `Density map unavailable: ${err.message}`);
    }
}

for (const btn of document.querySelectorAll('.seg-btn')) {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
        densityChart.setMode(btn.dataset.mode);
    });
}

// ---------- catalogue, metadata, banner ----------
function showBanner(text, retry) {
    setText('#banner-text', text);
    const btn = $('#banner-retry');
    btn.hidden = !retry;
    btn.onclick = retry || null;
    $('#banner').hidden = false;
}

function hideBanner() {
    $('#banner').hidden = true;
}

function setGlobeStatus(text) {
    const node = $('#globe-status');
    node.hidden = !text;
    if (text) node.textContent = text;
}

function renderLegend() {
    const counts = {};
    let debris = 0;
    for (const s of state.catalog) {
        if (s.kind === 'debris') debris++;
        else counts[s.regime] = (counts[s.regime] || 0) + 1;
    }
    const row = (color, text, count) => el('div', { class: 'legend-row' },
        el('span', { class: 'swatch', style: `background:${color}` }),
        el('span', { text }),
        el('span', { class: 'count', text: count.toLocaleString('en-US') }));
    $('#legend').replaceChildren(
        ...Object.keys(REGIME_COLORS).filter((r) => counts[r]).map((r) => row(REGIME_COLORS[r], r, counts[r])),
        ...(debris ? [row(DEBRIS_COLOR, 'Debris', debris)] : []),
        el('div', { class: 'legend-note', text: "Dimmed: in Earth's shadow" }),
    );
}

async function loadCatalog() {
    hideBanner();
    setGlobeStatus('Loading satellite catalogue…');
    try {
        const data = await api.tles();
        state.catalogVersion = data.catalog_version;
        state.catalog = data.satellites;
        state.byId = new Map(data.satellites.map((s, i) => [s.id, { index: i, sat: s }]));
        state.satrecs.clear();
        globe.setCatalog(state.catalog);
        workerReady = false;
        worker.postMessage({ type: 'init', tles: state.catalog.map((s) => [s.line1, s.line2]) });
        picker1.setCatalog(state.catalog);
        picker2.setCatalog(state.catalog);
        if (!picker1.value && state.byId.has(25544)) picker1.set(state.byId.get(25544).sat);  // ISS as a starting point
        renderLegend();
        loadDensity();
        loadTraffic();
        setGlobeStatus(state.catalog.length ? null : 'The backend has no TLE data loaded.');
        updateButtons();
    } catch (err) {
        setGlobeStatus(null);
        showBanner(err.message, loadCatalog);
    }
}

async function loadMeta() {
    const badge = $('#freshness-badge');
    try {
        const m = await api.meta();
        state.meta = m;
        const c = m.catalog;
        if (!c.count) {
            badge.textContent = 'TLE data: none';
            badge.className = 'badge stale';
            return;
        }
        badge.textContent = `TLE median age ${fmtAge(c.median_tle_age_days)}`;
        badge.className = `badge ${c.freshness}`;
        badge.title = [
            `${c.count.toLocaleString('en-US')} objects`,
            ...m.sources.map((s) => `${s.group}: ${s.file_age_hours == null ? 'no file' : `file written ${s.file_age_hours.toFixed(1)} h ago`}`
                + (s.last_error ? `\n  ${s.last_error}` : '')
                + (s.next_attempt ? `\n  next download attempt ${fmtUtc(new Date(s.next_attempt))}` : '')),
            `Refreshed automatically every ${m.refresh_interval_hours} h`,
        ].join('\n');
        // The backend swapped in new TLEs: reload the catalogue without a page refresh.
        if (state.catalogVersion && c.version !== state.catalogVersion) {
            await loadCatalog();
            setStatus('#analyze-status', `TLE data updated (${c.count.toLocaleString('en-US')} objects). Re-run any analysis to use it.`);
        }
    } catch {
        badge.textContent = 'TLE data: unavailable';
        badge.className = 'badge stale';
    }
}

// ---------- controls ----------
function toggleOrbits() {
    globe.setOrbitsVisible(!globe.orbitsVisible);
    $('#btn-orbits').classList.toggle('active', globe.orbitsVisible);
    $('#btn-orbits').setAttribute('aria-pressed', String(globe.orbitsVisible));
}

function toggleGround() {
    globe.setGroundVisible(!globe.groundVisible);
    $('#btn-ground').classList.toggle('active', globe.groundVisible);
    $('#btn-ground').setAttribute('aria-pressed', String(globe.groundVisible));
}

function toggleSky() {
    globe.setSkyVisible(!globe.skyVisible);
    $('#btn-sky').classList.toggle('active', globe.skyVisible);
    $('#btn-sky').setAttribute('aria-pressed', String(globe.skyVisible));
}

function toggleHelp(show = $('#help').hidden) {
    $('#help').hidden = !show;
}

$('#analyze-btn').addEventListener('click', analyze);
$('#screen-btn').addEventListener('click', runScreening);
$('#focus-tca').addEventListener('click', () => { toggleEncounter(false); globe.focusTca(); });
$('#open-encounter').addEventListener('click', () => {
    // Fly the globe camera to the TCA first, then cut to the close-up.
    globe.focusTca();
    setTimeout(() => toggleEncounter(true), 950);
});
$('#encounter-close').addEventListener('click', () => toggleEncounter(false));
$('#btn-reset').addEventListener('click', () => globe.resetView());
$('#btn-orbits').addEventListener('click', toggleOrbits);
$('#btn-ground').addEventListener('click', toggleGround);
$('#btn-sky').addEventListener('click', toggleSky);
$('#help-btn').addEventListener('click', () => toggleHelp(true));
$('#help-close').addEventListener('click', () => toggleHelp(false));
$('#help').addEventListener('click', (e) => { if (e.target.id === 'help') toggleHelp(false); });
$('#details-close').addEventListener('click', closeDetails);
$('#details-primary').addEventListener('click', () => state.selectedId != null && picker1.set(state.byId.get(state.selectedId).sat));
$('#details-secondary').addEventListener('click', () => state.selectedId != null && picker2.set(state.byId.get(state.selectedId).sat));
$('#tl-play').addEventListener('click', togglePlay);
$('#tl-jump').addEventListener('click', () => state.conj && scrubTo(state.conj.tcaMs));
$('#tl-live').addEventListener('click', goLive);

const slider = $('#tl-slider');
slider.addEventListener('pointerdown', () => { dragging = true; });
slider.addEventListener('pointerup', () => { dragging = false; });
slider.addEventListener('change', () => { dragging = false; });
slider.addEventListener('input', () => state.conj && scrubTo(state.conj.startMs + Number(slider.value) * 1000));

for (const th of $('#screen-table').tHead.rows[0].cells) {
    th.addEventListener('click', () => {
        const key = th.dataset.key;
        state.sort = { key, dir: state.sort.key === key ? -state.sort.dir : 1 };
        renderScreening();
    });
}

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        toggleHelp(false);
        closeDetails();
        toggleEncounter(false);
        return;
    }
    if (isTyping(e) || e.metaKey || e.ctrlKey || e.altKey) return;
    switch (e.key) {
    case '/': e.preventDefault(); picker1.focus(); break;
    case ' ': if (state.conj) { e.preventDefault(); togglePlay(); } break;
    case 't': case 'T': if (state.conj) scrubTo(state.conj.tcaMs); break;
    case 'f': case 'F': toggleEncounter(false); globe.focusTca(); break;
    case 'e': case 'E': toggleEncounter(); break;
    case 'l': case 'L': goLive(); break;
    case 'r': case 'R': globe.resetView(); break;
    case 'o': case 'O': toggleOrbits(); break;
    case 'g': case 'G': toggleGround(); break;
    case 'c': case 'C': toggleSky(); break;
    case '?': toggleHelp(); break;
    default: break;
    }
});

// ---------- start ----------
initTabs();
setSimTime(Date.now(), 'live');
globe.playIntro();
loadMeta();
loadCatalog();
setInterval(loadMeta, META_REFRESH_MS);

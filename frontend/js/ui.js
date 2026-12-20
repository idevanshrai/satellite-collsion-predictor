// Interface-only behaviour: sidebar tabs and the miss-distance readout.
// Nothing here computes data; it only lays out numbers the backend returned.

import { $, fmtKm } from './dom.js';

const tabs = () => [...document.querySelectorAll('.tab')];

export function showTab(name, { focus = false } = {}) {
    for (const tab of tabs()) {
        const on = tab.dataset.tab === name;
        tab.classList.toggle('active', on);
        tab.setAttribute('aria-selected', String(on));
        tab.tabIndex = on ? 0 : -1;
        const pane = document.getElementById(tab.getAttribute('aria-controls'));
        if (pane) pane.hidden = !on;
        if (on && focus) tab.focus();
    }
}

export function initTabs() {
    const list = tabs();
    for (const tab of list) {
        tab.addEventListener('click', () => showTab(tab.dataset.tab));
        tab.addEventListener('keydown', (e) => {
            const i = list.indexOf(tab);
            let next = null;
            if (e.key === 'ArrowRight') next = list[(i + 1) % list.length];
            else if (e.key === 'ArrowLeft') next = list[(i - 1 + list.length) % list.length];
            else if (e.key === 'Home') next = list[0];
            else if (e.key === 'End') next = list[list.length - 1];
            if (next) {
                e.preventDefault();
                showTab(next.dataset.tab, { focus: true });
            }
        });
    }
}

// The scale spans 10 m to 1000 km on a log axis (five decades).
const SCALE_MIN_KM = 0.01;
const SCALE_DECADES = 5;

export function renderMiss(km) {
    const text = fmtKm(km);
    const cut = text.lastIndexOf(' ');
    $('#res-miss').textContent = cut > 0 ? text.slice(0, cut) : text;
    $('#res-miss-unit').textContent = cut > 0 ? text.slice(cut + 1) : '';
    const marker = $('#miss-marker');
    if (km == null || !Number.isFinite(km)) {
        marker.hidden = true;
        return;
    }
    const frac = Math.log10(Math.max(km, SCALE_MIN_KM) / SCALE_MIN_KM) / SCALE_DECADES;
    marker.hidden = false;
    marker.style.left = `${(Math.min(1, Math.max(0, frac)) * 100).toFixed(2)}%`;
}

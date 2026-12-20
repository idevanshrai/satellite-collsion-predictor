// Distance-vs-time chart drawn with Canvas 2D. Plots the backend's 60 s
// samples on a log scale, the best coarse sample (hollow) and the refined
// minimum (filled), so the effect of refinement is visible.
import { fmtKm, fmtUtcShort } from './dom.js';

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export class DistanceChart {
    constructor(canvas, { onScrub } = {}) {
        this.canvas = canvas;
        this.onScrub = onScrub || (() => {});
        this.data = null;
        this.cursorMs = null;
        this.hoverMs = null;
        new ResizeObserver(() => this.draw()).observe(canvas);
        canvas.addEventListener('mousemove', (e) => {
            this.hoverMs = this._msAt(e.offsetX);
            this.draw();
        });
        canvas.addEventListener('mouseleave', () => {
            this.hoverMs = null;
            this.draw();
        });
        canvas.addEventListener('click', (e) => {
            const ms = this._msAt(e.offsetX);
            if (ms != null) this.onScrub(ms);
        });
    }

    // { startMs, stepS, distances, tcaMs, missKm, coarseTcaMs, coarseKm }
    setData(data) {
        this.data = data;
        this.draw();
    }

    setCursor(ms) {
        this.cursorMs = ms;
        this.draw();
    }

    _layout() {
        const w = this.canvas.clientWidth;
        const h = this.canvas.clientHeight;
        return { w, h, left: 68, right: 12, top: 12, bottom: 24 };
    }

    _msAt(x) {
        if (!this.data) return null;
        const { w, left, right } = this._layout();
        const { startMs, stepS, distances } = this.data;
        const span = (distances.length - 1) * stepS * 1000;
        const k = Math.min(1, Math.max(0, (x - left) / (w - left - right)));
        return startMs + k * span;
    }

    _sampleIndex(ms) {
        const { startMs, stepS, distances } = this.data;
        const i = Math.round((ms - startMs) / (stepS * 1000));
        return Math.min(distances.length - 1, Math.max(0, i));
    }

    draw() {
        const { canvas } = this;
        const dpr = window.devicePixelRatio || 1;
        const { w, h, left, right, top, bottom } = this._layout();
        if (!w || !h) return;
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        const g = canvas.getContext('2d');
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, w, h);
        if (!this.data) return;

        const { startMs, stepS, distances, tcaMs, missKm, coarseTcaMs, coarseKm } = this.data;
        const span = (distances.length - 1) * stepS * 1000;
        const plotW = w - left - right;
        const plotH = h - top - bottom;
        const floorKm = 1e-3;  // log scale needs a floor; values below it are pinned to it
        const minVal = Math.max(floorKm, Math.min(missKm, ...distances));
        const maxVal = Math.max(...distances);
        const lo = Math.floor(Math.log10(minVal));
        const hi = Math.max(lo + 1, Math.ceil(Math.log10(maxVal)));
        const x = (ms) => left + ((ms - startMs) / span) * plotW;
        const y = (km) => top + (1 - (Math.log10(Math.max(km, floorKm)) - lo) / (hi - lo)) * plotH;

        const muted = css('--text-muted');
        const border = css('--border-color');
        g.font = '500 10.5px Archivo, -apple-system, sans-serif';
        g.lineWidth = 1;

        // grid + y labels at powers of ten
        g.fillStyle = muted;
        g.textAlign = 'right';
        g.textBaseline = 'middle';
        for (let p = lo; p <= hi; p++) {
            const yy = y(10 ** p);
            g.strokeStyle = border;
            g.globalAlpha = 0.6;
            g.beginPath();
            g.moveTo(left, yy);
            g.lineTo(w - right, yy);
            g.stroke();
            g.globalAlpha = 1;
            const tick = p < 0 ? Number((10 ** p).toFixed(-p)) : 10 ** p;
            g.fillText(`${tick.toLocaleString('en-US', { maximumFractionDigits: 3 })} km`, left - 6, yy);
        }

        // x labels every few hours
        const hours = span / 3600000;
        const stepH = hours <= 6 ? 1 : hours <= 24 ? 4 : 12;
        g.textAlign = 'center';
        g.textBaseline = 'top';
        for (let hh = 0; hh <= hours + 1e-9; hh += stepH) {
            g.fillText(`+${hh}h`, x(startMs + hh * 3600000), h - bottom + 6);
        }

        // sampled distance
        g.strokeStyle = css('--primary-blue');
        g.lineWidth = 1.5;
        g.beginPath();
        distances.forEach((d, i) => {
            const xx = x(startMs + i * stepS * 1000);
            const yy = y(d);
            if (i === 0) g.moveTo(xx, yy);
            else g.lineTo(xx, yy);
        });
        g.stroke();

        // coarse best sample (hollow) and refined minimum (filled)
        g.lineWidth = 1.5;
        g.strokeStyle = css('--text-secondary');
        g.beginPath();
        g.arc(x(coarseTcaMs), y(coarseKm), 4.5, 0, Math.PI * 2);
        g.stroke();
        g.fillStyle = css('--danger-red');
        g.beginPath();
        g.arc(x(tcaMs), y(missKm), 4, 0, Math.PI * 2);
        g.fill();

        g.textBaseline = 'bottom';
        const label = `min ${fmtKm(missKm)}`;
        const lx = Math.min(Math.max(x(tcaMs), left + 40), w - right - 40);
        g.fillStyle = css('--text-primary');
        g.fillText(label, lx, Math.max(top + 12, y(missKm) - 8));

        // simulation-time cursor
        if (this.cursorMs != null && this.cursorMs >= startMs && this.cursorMs <= startMs + span) {
            g.strokeStyle = css('--warning-orange');
            g.lineWidth = 1;
            g.beginPath();
            g.moveTo(x(this.cursorMs), top);
            g.lineTo(x(this.cursorMs), top + plotH);
            g.stroke();
        }

        // hover readout: the nearest backend sample, not an interpolated value
        if (this.hoverMs != null) {
            const i = this._sampleIndex(this.hoverMs);
            const ms = startMs + i * stepS * 1000;
            g.strokeStyle = muted;
            g.setLineDash([3, 3]);
            g.beginPath();
            g.moveTo(x(ms), top);
            g.lineTo(x(ms), top + plotH);
            g.stroke();
            g.setLineDash([]);
            const text = `${fmtUtcShort(new Date(ms))}  sample ${fmtKm(distances[i])}`;
            g.textAlign = 'left';
            g.textBaseline = 'top';
            const tw = g.measureText(text).width + 10;
            const tx = Math.min(x(ms) + 6, w - right - tw);
            g.fillStyle = 'rgba(2, 6, 23, 0.85)';
            g.fillRect(tx, top, tw, 16);
            g.fillStyle = css('--text-primary');
            g.fillText(text, tx + 5, top + 3);
        }
    }
}

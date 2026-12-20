// Altitude-vs-inclination heatmap of LEO objects, from the backend's /density
// histogram. Constellations appear as sharp spots (one altitude, one
// inclination); debris clouds as broad smears.

const KIND_COLORS = {
    payload: [124, 196, 255],    // light blue
    'rocket body': [180, 156, 255],
    debris: [255, 107, 107],     // red
};

export class DensityChart {
    constructor(canvas, readout) {
        this.canvas = canvas;
        this.readout = readout;
        this.data = null;
        this.mode = 'all';
        new ResizeObserver(() => this.draw()).observe(canvas);
        canvas.addEventListener('mousemove', (e) => this._hover(e.offsetX, e.offsetY));
        canvas.addEventListener('mouseleave', () => { this.readout.textContent = ''; });
    }

    setData(data) {
        this.data = data;
        this.draw();
    }

    setMode(mode) {
        this.mode = mode;
        this.draw();
    }

    _kinds() {
        return this.mode === 'all' ? Object.keys(KIND_COLORS) : [this.mode];
    }

    _layout() {
        return { w: this.canvas.clientWidth, h: this.canvas.clientHeight, left: 44, right: 8, top: 8, bottom: 22 };
    }

    draw() {
        const { w, h, left, right, top, bottom } = this._layout();
        if (!w || !h) return;
        const dpr = window.devicePixelRatio || 1;
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
        const g = this.canvas.getContext('2d');
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, w, h);
        if (!this.data) return;

        const { altitude_edges_km: alt, inclination_edges_deg: inc, counts } = this.data;
        const nAlt = alt.length - 1;
        const nInc = inc.length - 1;
        const kinds = this._kinds();
        let max = 1;
        for (let a = 0; a < nAlt; a++) {
            for (let i = 0; i < nInc; i++) {
                let total = 0;
                for (const k of kinds) total += counts[k][a][i];
                max = Math.max(max, total);
            }
        }
        const plotW = w - left - right;
        const plotH = h - top - bottom;
        const cw = plotW / nInc;
        const ch = plotH / nAlt;
        const logMax = Math.log1p(max);
        for (let a = 0; a < nAlt; a++) {
            for (let i = 0; i < nInc; i++) {
                let total = 0;
                let r = 0;
                let gr = 0;
                let b = 0;
                for (const k of kinds) {
                    const n = counts[k][a][i];
                    total += n;
                    r += KIND_COLORS[k][0] * n;
                    gr += KIND_COLORS[k][1] * n;
                    b += KIND_COLORS[k][2] * n;
                }
                if (!total) continue;
                const level = Math.log1p(total) / logMax;  // log scale: a few objects still show
                g.fillStyle = `rgba(${Math.round(r / total)},${Math.round(gr / total)},${Math.round(b / total)},${0.15 + 0.85 * level})`;
                g.fillRect(left + i * cw, top + (nAlt - 1 - a) * ch, Math.ceil(cw), Math.ceil(ch));
            }
        }

        const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
        g.strokeStyle = css('--border-color');
        g.strokeRect(left, top, plotW, plotH);
        g.fillStyle = css('--text-muted');
        g.font = '500 10.5px Archivo, -apple-system, sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'top';
        for (const deg of [0, 30, 60, 90, 120, 150, 180]) {
            g.fillText(`${deg}°`, left + (deg / 180) * plotW, h - bottom + 5);
        }
        g.textAlign = 'right';
        g.textBaseline = 'middle';
        const altMin = alt[0];
        const altMax = alt[alt.length - 1];
        for (const km of [200, 500, 1000, 1500, 2000]) {
            if (km < altMin || km > altMax) continue;
            g.fillText(`${km}`, left - 5, top + (1 - (km - altMin) / (altMax - altMin)) * plotH);
        }
        g.save();
        g.translate(10, top + plotH / 2);
        g.rotate(-Math.PI / 2);
        g.textAlign = 'center';
        g.fillText('altitude, km', 0, 0);
        g.restore();
    }

    _hover(x, y) {
        if (!this.data) return;
        const { w, h, left, right, top, bottom } = this._layout();
        const { altitude_edges_km: alt, inclination_edges_deg: inc, counts } = this.data;
        const i = Math.floor(((x - left) / (w - left - right)) * (inc.length - 1));
        const a = alt.length - 2 - Math.floor(((y - top) / (h - top - bottom)) * (alt.length - 1));
        if (i < 0 || a < 0 || i >= inc.length - 1 || a >= alt.length - 1) {
            this.readout.textContent = '';
            return;
        }
        const parts = this._kinds().map((k) => [k, counts[k][a][i]]).filter(([, n]) => n);
        const total = parts.reduce((s, [, n]) => s + n, 0);
        this.readout.textContent = `${alt[a]}–${alt[a + 1]} km, ${inc[i]}–${inc[i + 1]}°: ${total} objects`
            + (parts.length > 1 ? ` (${parts.map(([k, n]) => `${n} ${k}`).join(', ')})` : '');
    }
}

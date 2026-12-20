// DOM helpers and formatters. Data from the backend is only ever inserted
// with textContent (via el()), never as HTML.

export const $ = (sel, root = document) => root.querySelector(sel);

export function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value == null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat()) {
        if (child == null) continue;
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
}

export function setText(selector, text) {
    const node = typeof selector === 'string' ? $(selector) : selector;
    node.textContent = text;
    return node;
}

export function fmtKm(km) {
    if (km == null || !Number.isFinite(km)) return '—';
    if (km < 10) return `${km.toFixed(3)} km`;
    if (km < 1000) return `${km.toFixed(1)} km`;
    return `${Math.round(km).toLocaleString('en-US')} km`;
}

export const fmtSpeed = (v) => (v == null ? '—' : `${v.toFixed(2)} km/s`);

export function fmtUtc(date, withMs = false) {
    const iso = date.toISOString();
    return `${iso.slice(0, 10)} ${withMs ? iso.slice(11, 23) : iso.slice(11, 19)} UTC`;
}

export function fmtUtcShort(date) {
    return `${date.toISOString().slice(5, 10)} ${date.toISOString().slice(11, 16)}`;
}

export function fmtLocal(date) {
    return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
}

export function fmtAge(days) {
    if (days == null) return '—';
    const a = Math.abs(days);
    const text = a < 1 ? `${(a * 24).toFixed(1)} h` : `${a.toFixed(1)} d`;
    return days < 0 ? `epoch in ${text}` : text;
}

export function fmtDuration(seconds) {
    const sign = seconds < 0 ? '−' : '+';
    let s = Math.abs(Math.round(seconds));
    const h = Math.floor(s / 3600);
    s -= h * 3600;
    const m = Math.floor(s / 60);
    s -= m * 60;
    return `${sign}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function isTyping(event) {
    const t = event.target;
    return t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement;
}

// Width of the canvas hidden behind the docked sidebar on its right, so the
// 3D views can centre their subject in the part that is actually visible.
export function rightInset(canvas) {
    const side = document.querySelector('.sidebar');
    if (!side) return 0;
    const c = canvas.getBoundingClientRect();
    const s = side.getBoundingClientRect();
    const overlapsVertically = s.top < c.bottom - 40 && s.bottom > c.top + 40;
    const docked = s.left > c.left + c.width * 0.4;
    if (!overlapsVertically || !docked) return 0;
    return Math.max(0, c.right - s.left + 12);
}

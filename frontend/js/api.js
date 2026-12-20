// Thin client for the Flask API. There is deliberately no mock fallback:
// if the backend is unreachable, the UI says so.

const BASE = (window.APP_CONFIG?.apiBase ?? '').replace(/\/$/, '');

export class ApiError extends Error {
    constructor(message, status = 0, body = null) {
        super(message);
        this.status = status;
        this.body = body;
    }
}

async function request(path, { method = 'GET', timeoutMs = 30000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
        res = await fetch(BASE + path, { method, signal: controller.signal });
    } catch (err) {
        const where = BASE || window.location.origin;
        throw new ApiError(err.name === 'AbortError'
            ? 'The request timed out.'
            : `Cannot reach the backend at ${where}. Is it running?`);
    } finally {
        clearTimeout(timer);
    }
    let body = null;
    try {
        body = await res.json();
    } catch {
        /* non-JSON error page */
    }
    if (!res.ok) throw new ApiError(body?.error || `HTTP ${res.status}`, res.status, body);
    return body;
}

const query = (params) => new URLSearchParams(
    Object.entries(params).filter(([, v]) => v != null && v !== ''),
).toString();

export const api = {
    meta: () => request('/meta'),
    tles: () => request('/tles', { timeoutMs: 60000 }),
    satellite: (id) => request(`/satellite/${encodeURIComponent(id)}`),
    predict: (sat1, sat2, hours) => request(`/predict?${query({ sat1, sat2, hours })}`),
    traffic: () => request('/traffic'),
    density: () => request('/density'),
    screen: (sat, hours, top) => request(`/screen?${query({ sat, hours, top })}`, { timeoutMs: 180000 }),
};

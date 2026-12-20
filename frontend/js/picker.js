// Search-as-you-type picker for ~10k satellites (a <select> that size is unusable).
import { el } from './dom.js';

const MAX_RESULTS = 50;

export class SatPicker {
    constructor(input, list, { onChange } = {}) {
        this.input = input;
        this.list = list;
        this.onChange = onChange || (() => {});
        this.sats = [];
        this.matches = [];
        this.active = -1;
        this.selected = null;

        input.addEventListener('input', () => {
            this.selected = null;
            this.onChange(null);
            this._search();
        });
        input.addEventListener('focus', () => this._search());
        input.addEventListener('blur', () => setTimeout(() => this._close(), 120));
        input.addEventListener('keydown', (e) => this._onKey(e));
    }

    setCatalog(sats) {
        this.sats = sats.map((s) => ({ ...s, key: s.name.toLowerCase() }));
    }

    get value() {
        return this.selected;
    }

    set(sat) {
        this.selected = sat;
        this.input.value = sat ? sat.name : '';
        this._close();
        this.onChange(sat);
    }

    focus() {
        this.input.focus();
        this.input.select();
    }

    _search() {
        const q = this.input.value.trim().toLowerCase();
        if (!q) {
            this._close();
            return;
        }
        let matches;
        if (/^\d+$/.test(q)) {
            matches = this.sats.filter((s) => String(s.id).startsWith(q));
        } else {
            const starts = [];
            const contains = [];
            for (const s of this.sats) {
                const i = s.key.indexOf(q);
                if (i === 0) starts.push(s);
                else if (i > 0) contains.push(s);
                if (starts.length >= MAX_RESULTS) break;
            }
            matches = starts.concat(contains);
        }
        this.matches = matches.slice(0, MAX_RESULTS);
        this.active = this.matches.length ? 0 : -1;
        this._render();
    }

    _render() {
        const items = this.matches.map((s, i) => el('li', {
            id: `${this.list.id}-${i}`,
            role: 'option',
            'aria-selected': i === this.active ? 'true' : 'false',
            onmousedown: (e) => {
                e.preventDefault();
                this.set(s);
            },
        }, el('span', { text: s.name }), el('span', { class: 'id', text: String(s.id) })));
        if (!items.length) items.push(el('li', { class: 'empty', text: 'No matching object' }));
        this.list.replaceChildren(...items);
        this.list.hidden = false;
        this.input.setAttribute('aria-expanded', 'true');
        if (this.active >= 0) {
            this.input.setAttribute('aria-activedescendant', `${this.list.id}-${this.active}`);
            this.list.children[this.active].scrollIntoView({ block: 'nearest' });
        }
    }

    _close() {
        this.list.hidden = true;
        this.input.setAttribute('aria-expanded', 'false');
        this.input.removeAttribute('aria-activedescendant');
    }

    _onKey(e) {
        if (this.list.hidden && e.key === 'ArrowDown') {
            this._search();
            return;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (!this.matches.length) return;
            const d = e.key === 'ArrowDown' ? 1 : -1;
            this.active = (this.active + d + this.matches.length) % this.matches.length;
            this._render();
        } else if (e.key === 'Enter') {
            if (this.active >= 0 && !this.list.hidden) {
                e.preventDefault();
                this.set(this.matches[this.active]);
            }
        } else if (e.key === 'Escape') {
            this._close();
            this.input.blur();
        }
    }
}

// Declarative controls bound to paths in the settings object ("layout.near").

export type Getter = () => unknown;

export interface Base {
  path: string;
  label: string;
  hint?: string;
  show?: () => boolean;
}
export interface RangeCtl extends Base {
  k: 'range';
  min: number; // slider range; a typed value may go past it, up to lo / hi
  max: number;
  step: number;
  unit?: string;
  fmt?: (v: number) => string;
  lo?: number; // limits for a typed value (none when left out)
  hi?: number;
  scale?: number; // typed number = value * scale (100 for a 0..1 value shown as a percentage)
  wrap?: boolean; // angle: typed values wrap around into min..max
  int?: boolean; // whole numbers only (typed values are rounded); otherwise typed values keep their decimals
}
export interface SelectCtl extends Base { k: 'select'; options: [string, string][] }
export interface SegCtl extends Base { k: 'seg'; options: [string, string][] }
export interface ToggleCtl extends Base { k: 'toggle' }
export interface ColorCtl extends Base { k: 'color' }
export interface TextCtl extends Base { k: 'text'; placeholder?: string }
export type Ctl = RangeCtl | SelectCtl | SegCtl | ToggleCtl | ColorCtl | TextCtl;

export interface Binder {
  get(path: string): unknown;
  set(path: string, v: unknown, final: boolean): void;
}

let uid = 0;
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface Rendered {
  el: HTMLElement;
  refresh(): void; // re-read value and visibility
}

export function renderControl(c: Ctl, b: Binder): Rendered {
  const id = 'c' + ++uid + '-' + c.path.replace(/\W/g, '-');
  const row = document.createElement('div');
  row.className = 'ctl ctl-' + c.k;
  const hint = c.hint ? `<p class="hint">${esc(c.hint)}</p>` : '';
  let refreshValue = () => {};
  if (c.k === 'range') {
    // the value is a text field that looks like plain text: click it to type any number, also past the slider's ends
    row.innerHTML = `<div class="ctl-head"><label for="${id}">${esc(c.label)}</label><input type="text" class="ctl-num" id="${id}-n" inputmode="decimal" spellcheck="false" autocomplete="off" aria-label="${esc(c.label)}, type a value" title="Click to type a value"></div>
      <input type="range" id="${id}" min="${c.min}" max="${c.max}" step="${c.step}">${hint}`;
    const inp = row.querySelector<HTMLInputElement>('input[type=range]')!;
    const num = row.querySelector<HTMLInputElement>('.ctl-num')!;
    const scale = c.scale ?? 1;
    const label = (v: number) => (c.fmt ? c.fmt(v) : String(+v.toFixed(3))) + (c.unit ? ' ' + c.unit : '');
    const fit = () => { num.size = Math.max(3, num.value.length); };
    const show = (v: number) => { if (document.activeElement !== num) { num.value = label(v); fit(); } };
    const fill = () => row.style.setProperty('--fill', `${Math.max(0, Math.min(1, (+inp.value - c.min) / (c.max - c.min))) * 100}%`);
    const current = () => Number(b.get(c.path));
    const typed = (text: string): number | null => {
      const m = text.replace(',', '.').match(/-?\d*\.?\d+(e-?\d+)?/i);
      if (!m) return null;
      let v = parseFloat(m[0]) / scale;
      if (!Number.isFinite(v)) return null;
      if (c.wrap) { const span = c.max - c.min; v = ((((v - c.min) % span) + span) % span) + c.min; }
      v = Math.max(c.lo ?? -Infinity, Math.min(c.hi ?? Infinity, v));
      return c.int ? Math.round(v) : +v.toFixed(4);
    };
    inp.addEventListener('input', () => { show(+inp.value); fill(); b.set(c.path, +inp.value, false); });
    inp.addEventListener('change', () => b.set(c.path, +inp.value, true));
    let undo = '', cancel = false;
    num.addEventListener('focus', () => {
      cancel = false;
      undo = String(+(current() * scale).toFixed(3));
      num.value = undo;
      fit();
      num.select();
    });
    const commit = () => {
      const v = typed(num.value);
      if (v !== null && v !== current()) b.set(c.path, v, true);
      num.blur();
    };
    num.addEventListener('input', fit);
    num.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel = true; num.blur(); }
    });
    num.addEventListener('blur', () => {
      const v = cancel ? null : typed(num.value);
      if (v !== null && v !== current()) b.set(c.path, v, true);
      refreshValue();
    });
    refreshValue = () => {
      const v = current();
      inp.value = String(v);
      show(v);
      fill();
      row.classList.toggle('past', v > c.max || v < c.min);
    };
  } else if (c.k === 'select') {
    row.innerHTML = `<label for="${id}">${esc(c.label)}</label><select id="${id}">${c.options.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select>${hint}`;
    const sel = row.querySelector('select')!;
    sel.addEventListener('change', () => b.set(c.path, sel.value, true));
    refreshValue = () => { sel.value = String(b.get(c.path)); };
  } else if (c.k === 'seg') {
    row.innerHTML = `<span class="lbl" id="${id}">${esc(c.label)}</span><div class="seg" role="radiogroup" aria-labelledby="${id}">${c.options
      .map(([v, l]) => `<button type="button" role="radio" data-v="${esc(v)}">${esc(l)}</button>`).join('')}</div>${hint}`;
    const btns = [...row.querySelectorAll<HTMLButtonElement>('button')];
    btns.forEach(btn => btn.addEventListener('click', () => { b.set(c.path, btn.dataset.v, true); refreshValue(); }));
    refreshValue = () => { const v = String(b.get(c.path)); btns.forEach(x => x.setAttribute('aria-checked', String(x.dataset.v === v))); };
  } else if (c.k === 'toggle') {
    row.innerHTML = `<label class="switch" for="${id}"><input type="checkbox" role="switch" id="${id}"><span class="track"></span><span>${esc(c.label)}</span></label>${hint}`;
    const inp = row.querySelector('input')!;
    inp.addEventListener('change', () => b.set(c.path, inp.checked, true));
    refreshValue = () => { inp.checked = !!b.get(c.path); };
  } else if (c.k === 'color') {
    row.innerHTML = `<label for="${id}">${esc(c.label)}</label><input type="color" id="${id}">${hint}`;
    const inp = row.querySelector('input')!;
    inp.addEventListener('input', () => b.set(c.path, inp.value, false));
    inp.addEventListener('change', () => b.set(c.path, inp.value, true));
    refreshValue = () => { inp.value = String(b.get(c.path)); };
  } else {
    row.innerHTML = `<label for="${id}">${esc(c.label)}</label><input type="text" id="${id}" placeholder="${esc(c.placeholder || '')}" maxlength="40">${hint}`;
    const inp = row.querySelector('input')!;
    let t = 0;
    inp.addEventListener('input', () => { clearTimeout(t); t = window.setTimeout(() => b.set(c.path, inp.value, true), 350); });
    refreshValue = () => { if (document.activeElement !== inp) inp.value = String(b.get(c.path)); };
  }
  const refresh = () => {
    row.hidden = c.show ? !c.show() : false;
    refreshValue();
  };
  refresh();
  return { el: row, refresh };
}

export function section(title: string, open = true): { el: HTMLElement; body: HTMLElement } {
  const el = document.createElement('section');
  el.className = 'panel';
  const id = 's' + ++uid;
  el.innerHTML = `<h2><button type="button" aria-expanded="${open}" aria-controls="${id}">${esc(title)}<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg></button></h2><div class="panel-body" id="${id}"></div>`;
  const btn = el.querySelector('button')!;
  const body = el.querySelector<HTMLElement>('.panel-body')!;
  body.hidden = !open;
  btn.addEventListener('click', () => {
    const o = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(o));
    body.hidden = !o;
  });
  return { el, body };
}

export { esc };

// Declarative controls bound to paths in the settings object ("layout.near").

export type Getter = () => unknown;

export interface Base {
  path: string;
  label: string;
  help?: string; // explanation behind a round ? button
  note?: () => string; // a short line that stays visible, read again on every refresh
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

/** A round ? button that opens the explanation with id `helpId` (see helpText). */
export function helpButton(helpId: string, about: string) {
  return `<button type="button" class="help-btn" aria-expanded="false" aria-controls="${helpId}" aria-label="What is ${esc(about)}?" title="What is this?">?</button>`;
}
export function helpText(helpId: string, text: string) {
  return `<p class="help" id="${helpId}" hidden>${esc(text)}</p>`;
}
/** A ? button with its explanation, for code that builds its own markup. */
export function helpPair(text: string, about: string) {
  const id = 'h' + ++uid;
  return { button: helpButton(id, about), text: helpText(id, text) };
}
// one listener for every ? button on the page, also ones added later
document.addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest?.<HTMLButtonElement>('.help-btn');
  if (!b) return;
  e.preventDefault();
  const box = document.getElementById(b.getAttribute('aria-controls') || '');
  if (!box) return;
  const open = b.getAttribute('aria-expanded') !== 'true';
  b.setAttribute('aria-expanded', String(open));
  box.hidden = !open;
});

export interface Rendered {
  el: HTMLElement;
  refresh(): void; // re-read value and visibility
}

export function renderControl(c: Ctl, b: Binder): Rendered {
  const id = 'c' + ++uid + '-' + c.path.replace(/\W/g, '-');
  const row = document.createElement('div');
  row.className = 'ctl ctl-' + c.k;
  const hid = id + '-help';
  const q = c.help ? helpButton(hid, c.label) : '';
  const hint = (c.help ? helpText(hid, c.help) : '') + (c.note ? '<p class="note"></p>' : '');
  let refreshValue = () => {};
  if (c.k === 'range') {
    // the value is a text field that looks like plain text: click it to type any number, also past the slider's ends
    row.innerHTML = `<div class="ctl-head"><span class="ctl-lbl"><label for="${id}">${esc(c.label)}</label>${q}</span><input type="text" class="ctl-num" id="${id}-n" inputmode="decimal" spellcheck="false" autocomplete="off" aria-label="${esc(c.label)}, type a value" title="Click to type a value"></div>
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
    row.innerHTML = `<div class="ctl-head"><span class="ctl-lbl"><label for="${id}">${esc(c.label)}</label>${q}</span></div><select id="${id}">${c.options.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select>${hint}`;
    const sel = row.querySelector('select')!;
    sel.addEventListener('change', () => b.set(c.path, sel.value, true));
    refreshValue = () => { sel.value = String(b.get(c.path)); };
  } else if (c.k === 'seg') {
    row.innerHTML = `<div class="ctl-head"><span class="ctl-lbl"><span class="lbl" id="${id}">${esc(c.label)}</span>${q}</span></div><div class="seg" role="radiogroup" aria-labelledby="${id}">${c.options
      .map(([v, l]) => `<button type="button" role="radio" data-v="${esc(v)}">${esc(l)}</button>`).join('')}</div>${hint}`;
    const btns = [...row.querySelectorAll<HTMLButtonElement>('button')];
    btns.forEach(btn => btn.addEventListener('click', () => { b.set(c.path, btn.dataset.v, true); refreshValue(); }));
    refreshValue = () => { const v = String(b.get(c.path)); btns.forEach(x => x.setAttribute('aria-checked', String(x.dataset.v === v))); };
  } else if (c.k === 'toggle') {
    row.innerHTML = `<div class="ctl-head"><span class="ctl-lbl"><label class="switch" for="${id}"><input type="checkbox" role="switch" id="${id}"><span class="track"></span><span>${esc(c.label)}</span></label>${q}</span></div>${hint}`;
    const inp = row.querySelector('input')!;
    inp.addEventListener('change', () => b.set(c.path, inp.checked, true));
    refreshValue = () => { inp.checked = !!b.get(c.path); };
  } else if (c.k === 'color') {
    row.innerHTML = `<div class="ctl-head"><span class="ctl-lbl"><label for="${id}">${esc(c.label)}</label>${q}</span></div><input type="color" id="${id}">${hint}`;
    const inp = row.querySelector('input')!;
    inp.addEventListener('input', () => b.set(c.path, inp.value, false));
    inp.addEventListener('change', () => b.set(c.path, inp.value, true));
    refreshValue = () => { inp.value = String(b.get(c.path)); };
  } else {
    row.innerHTML = `<div class="ctl-head"><span class="ctl-lbl"><label for="${id}">${esc(c.label)}</label>${q}</span></div><input type="text" id="${id}" placeholder="${esc(c.placeholder || '')}" maxlength="40">${hint}`;
    const inp = row.querySelector('input')!;
    let t = 0;
    inp.addEventListener('input', () => { clearTimeout(t); t = window.setTimeout(() => b.set(c.path, inp.value, true), 350); });
    refreshValue = () => { if (document.activeElement !== inp) inp.value = String(b.get(c.path)); };
  }
  const noteEl = row.querySelector<HTMLElement>(':scope > .note');
  const refresh = () => {
    row.hidden = c.show ? !c.show() : false;
    refreshValue();
    if (noteEl && c.note) { const n = c.note(); noteEl.textContent = n; noteEl.hidden = !n; }
  };
  refresh();
  return { el: row, refresh };
}

export function section(title: string, open = true, help = ''): { el: HTMLElement; body: HTMLElement } {
  const el = document.createElement('section');
  el.className = 'panel';
  const id = 's' + ++uid;
  const q = help ? helpButton(id + '-help', title) : '';
  // the title and the chevron both open and close it; the ? sits right after the title
  el.innerHTML = `<h2 class="panel-head"><button type="button" class="panel-toggle" aria-expanded="${open}" aria-controls="${id}">${esc(title)}</button>${q}<button type="button" class="panel-chev" tabindex="-1" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M4 6l4 4 4-4"/></svg></button></h2>
    <div class="panel-body" id="${id}">${help ? helpText(id + '-help', help) : ''}</div>`;
  const btn = el.querySelector<HTMLButtonElement>('.panel-toggle')!;
  const body = el.querySelector<HTMLElement>('.panel-body')!;
  const set = (o: boolean) => {
    btn.setAttribute('aria-expanded', String(o));
    el.classList.toggle('closed', !o);
    body.hidden = !o;
  };
  set(open);
  btn.addEventListener('click', () => set(btn.getAttribute('aria-expanded') !== 'true'));
  el.querySelector('.panel-chev')!.addEventListener('click', () => set(btn.getAttribute('aria-expanded') !== 'true'));
  // the ? of a closed section opens it, so its explanation can be seen
  el.querySelector('.panel-head .help-btn')?.addEventListener('click', () => { if (btn.getAttribute('aria-expanded') !== 'true') set(true); });
  return { el, body };
}

/** A fold for the less used settings of a section: "More settings". */
export function more(parent: HTMLElement, label = 'More settings'): HTMLElement {
  const id = 'm' + ++uid;
  const wrap = document.createElement('div');
  wrap.className = 'more';
  wrap.innerHTML = `<button type="button" class="more-btn" aria-expanded="false" aria-controls="${id}"><span>${esc(label)}</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg></button><div class="more-body" id="${id}" hidden></div>`;
  const btn = wrap.querySelector<HTMLButtonElement>('.more-btn')!;
  const body = wrap.querySelector<HTMLElement>('.more-body')!;
  btn.addEventListener('click', () => {
    const o = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(o));
    body.hidden = !o;
  });
  parent.appendChild(wrap);
  return body;
}

export { esc };

/**
 * SVG string primitives ported from Relie-Study.html (docs/study/study.js), driven by a palette
 * instead of hard-coded colours so both themes work. Everything returns markup strings for one
 * 1600 × 840 viewBox; `button()` is the only interactive primitive (`data-do` + focusable hit rect).
 *
 * `makeKit(P)` returns the primitives bound to palette `P` (see `readPalette`), with their own caches
 * for the expensive generative shapes (core torus, goal peaks).
 */

const Pi = Math.PI;
const { cos, sin, exp } = Math;
export const seq = (k, cb) => Array.from({ length: k }, (_, i) => cb(i)).join('');
export const pad = (i) => String(i).padStart(2, '0');
export const safe = (s) => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

// Redrawn SVG and goal rows must pick up the current phase, even if a snapshot arrives mid-turn.
const continuous = new Set(['study-spin', 'study-flow', 'sg-sweep', 'sg-alert']);
export function syncMotion(container) {
  for (const animation of container.getAnimations?.({ subtree: true }) ?? []) {
    if (animation.startTime !== 0 && continuous.has(animation.animationName)) animation.startTime = 0;
  }
}

/*
 * The logo's layers, copied into the page once. A `<use>` pointing at an external file
 * (./icons/logo.svg#relie-ribbon) is resolved again every time its SVG is re-inserted, and the
 * browser paints it empty for a frame: the logo blinked on each redraw while a session streamed.
 * A local reference (#relie-ribbon) draws at once. Until the copy is in, keep the external one.
 */
const LOGO_SPRITE = 'relie-logo-sprite';
let logoLocal = false;
let logoLoading = null;
export const logoRef = () => (logoLocal ? '' : './icons/logo.svg');

/** Copies icons/logo.svg into `doc` as a hidden sprite. Resolves true once local references work. */
export function ensureLogoSprite(doc = globalThis.document, fetchFn = globalThis.fetch) {
  if (logoLocal && doc?.getElementById?.(LOGO_SPRITE)) return Promise.resolve(true);
  if (logoLoading) return logoLoading;
  if (!doc?.body || typeof fetchFn !== 'function') return Promise.resolve(false);
  logoLoading = Promise.resolve()
    .then(() => fetchFn('./icons/logo.svg'))
    .then((res) => (res?.ok ? res.text() : ''))
    .then((text) => {
      // Drop the file's own spin: the study spins `.study-ribbon` itself.
      const markup = String(text).replace(/<style[\s\S]*?<\/style>/, '').replace(/\sclass="ribbon"/, '');
      if (!/id="relie-ribbon"/.test(markup) || !/id="relie-prompt"/.test(markup)) return false;
      const box = doc.createElement('div');
      box.id = LOGO_SPRITE;
      box.setAttribute('aria-hidden', 'true');
      // Not display:none: referenced content inside it must stay renderable.
      box.setAttribute('style', 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none');
      box.innerHTML = markup.replace(/<svg\b[^>]*>/, '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" focusable="false">');
      doc.body.appendChild(box);
      logoLocal = true;
      return true;
    })
    .catch(() => false)
    .finally(() => { logoLoading = null; });
  return logoLoading;
}

/** CSS custom properties read by `readPalette` (from `study.css`), with the study's dark values as fallback. */
export const PALETTE_VARS = {
  bg: ['--study-bg', '#070908'], panel: ['--study-panel', '#101715'], hover: ['--study-hover', '#101a18'],
  ink: ['--study-ink', '#f5f3ec'], soft: ['--study-soft', '#d4dad5'], sub: ['--study-sub', '#bac2be'], muted: ['--study-muted', '#a8b1ae'], dim: ['--study-dim', '#596662'],
  line: ['--study-line', '#303834'], rule: ['--study-rule', '#3a423e'], sep: ['--study-sep', '#414744'],
  tick: ['--study-tick', '#57605d'], tickOn: ['--study-tick-on', '#a0a9a5'], tickOff: ['--study-tick-off', '#535e5b'],
  ice: ['--study-ice', '#a2f2ec'], amber: ['--study-amber', '#ffc15a'], coral: ['--study-coral', '#ff866b'],
  done: ['--study-done', '#d7e6df'], paused: ['--study-paused', '#c7bfdd'], peak: ['--study-peak', '#bdcdc9'], check: ['--study-check', '#bbd2ca'],
  glowIce: ['--study-glow-ice', '#75f9f6'], glowSun: ['--study-glow-sun', '#ffae32'], glowRed: ['--study-glow-red', '#ff744c'], glowFog: ['--study-glow-fog', '#d5f8ed'],
  silk1: ['--study-silk-1', '#65a8a5'], silk2: ['--study-silk-2', '#e3fffa'], silk3: ['--study-silk-3', '#83eeea'], silk4: ['--study-silk-4', '#eefff9'], silk5: ['--study-silk-5', '#4eb6bb'],
  glowAlpha: ['--study-glow-alpha', '1'],
};

/** Palette from the document's computed `--study-*` variables (theme-aware); fallbacks when absent. */
export function readPalette(doc = globalThis.document) {
  const css = doc?.defaultView?.getComputedStyle?.(doc.documentElement);
  const out = {};
  for (const [k, [name, fallback]] of Object.entries(PALETTE_VARS)) out[k] = String(css?.getPropertyValue?.(name) ?? '').trim() || fallback;
  out.glowAlpha = Number(out.glowAlpha) || 1;
  return out;
}

// ---------------------------------------------------------------- text measurement
let measureCtx = null;
const FONT_SANS = '"DM Sans", sans-serif';
const FONT_MONO = '"DM Mono", monospace';
function textWidth(str, size, weight = 400, ls = 0, mono = false) {
  const s = String(str ?? '');
  if (measureCtx === null) {
    try { measureCtx = globalThis.document?.createElement?.('canvas')?.getContext?.('2d') ?? false; } catch { measureCtx = false; }
  }
  if (measureCtx) {
    measureCtx.font = `${weight} ${size}px ${mono ? FONT_MONO : FONT_SANS}`;
    return measureCtx.measureText(s).width + ls * s.length;
  }
  return s.length * size * (mono ? 0.6 : 0.52) + ls * s.length;
}

/** Rendered width in px of `str` (DM Sans, or DM Mono when `mono`). */
export const measure = textWidth;

/** Truncates `str` with an ellipsis so it fits `max` px at the given size/weight. */
export function fit(str, max, size, weight = 400, ls = 0, mono = false) {
  const s = String(str ?? '');
  if (textWidth(s, size, weight, ls, mono) <= max) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(`${s.slice(0, mid).trimEnd()}…`, size, weight, ls, mono) <= max) lo = mid;
    else hi = mid - 1;
  }
  return `${s.slice(0, lo).trimEnd()}…`;
}

/** Greedy word wrap into at most `lines` lines of `max` px; the last line is ellipsised. */
export function wrap(str, max, size, weight = 400, lines = 2, ls = 0) {
  const words = String(str ?? '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const out = [];
  let cur = '';
  while (words.length) {
    const w = words.shift();
    const next = cur ? `${cur} ${w}` : w;
    if (!cur || textWidth(next, size, weight, ls) <= max) { cur = next; continue; }
    out.push(cur);
    cur = w;
    if (out.length === lines - 1) { cur = [cur, ...words].join(' '); words.length = 0; }
  }
  if (cur) out.push(cur);
  if (out.length) out[out.length - 1] = fit(out[out.length - 1], max, size, weight, ls);
  return out.slice(0, lines);
}

// ---------------------------------------------------------------- kit
export function makeKit(P) {
  const cache = {};
  const t = (x, y, s, size = 18, c = P.ink, w = 400, a = 'start', ls = 0, extra = '') =>
    `<text x="${x}" y="${y}" fill="${c}" font-family="DM Sans, sans-serif" font-size="${size}" font-weight="${w}" text-anchor="${a}" letter-spacing="${ls}" ${extra}>${safe(s)}</text>`;
  const mono = (x, y, s, size = 14, c = P.muted, a = 'start', ls = 0.6) =>
    `<text x="${x}" y="${y}" fill="${c}" font-family="DM Mono, monospace" font-size="${size}" text-anchor="${a}" letter-spacing="${ls}">${safe(s)}</text>`;
  const p = (d, c = P.ink, width = 1, op = 1, extra = '') =>
    `<path d="${d}" fill="none" stroke="${c}" stroke-width="${width}" stroke-opacity="${op}" stroke-linejoin="round" stroke-linecap="round" ${extra}/>`;
  const line = (x, y, X, Y, ...a) => p(`M${x} ${y}L${X} ${Y}`, ...a);
  const rect = (x, y, w, h, fill = 'none', other = '') => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" ${other}/>`;
  const circ = (x, y, r, c = 'none', s = 'none', sw = 1, o = 1, ext = '') => `<circle cx="${x}" cy="${y}" r="${r}" fill="${c}" stroke="${s}" stroke-width="${sw}" opacity="${o}" ${ext}/>`;
  const glow = (x, y, r, id = 'ice', op = 1) => circ(x, y, r, `url(#${id})`, 'none', 0, op * P.glowAlpha);
  const g = (x, y, s, k = 1, atts = '') => `<g transform="translate(${x} ${y}) scale(${k})" ${atts}>${s}</g>`;
  const grp = (name, s) => `<g id="${name}">${s}</g>`;
  const button = (d, name, x, y, w, h, s, hover = '') =>
    `<g data-do="${safe(d)}" tabindex="0" role="button" aria-label="${safe(name)}"><title>${safe(name)}</title><g class="hover">${hover || line(x, y + h, x + w, y + h, P.ice, 1.4, 0.75)}</g>${s}${rect(x, y, w, h, 'transparent', 'class="hit"')}</g>`;
  const check = (x, y, c = P.ink, k = 1) => g(x, y, p('M-8 0l5 5 12-12', c, 2), k);
  const arrow = (x, y, c = P.ink, up = true, k = 1) => g(x, y, p(up ? 'M-6 6L6-6M-5-6H6V5' : 'M-8 0H8M1-7L8 0 1 7', c, 1.7), k);
  const diamond = (x, y, r, c, fill = 'none') => `<path d="M${x} ${y - r}l${r} ${r} -${r} ${r} -${r} -${r}Z" fill="${fill}" stroke="${c}" stroke-width="1.6"/>`;
  const plus = (x, y, r, c) => p(`M${x - r} ${y}h${2 * r}M${x} ${y - r}v${2 * r}`, c, 1);
  const closeMark = (x, y, c = P.muted) => p(`M${x - 7} ${y - 7}l14 14m-14 0l14-14`, c, 1.8);
  const bg = (h = 840) => rect(0, 0, 1600, h, P.bg);
  const defs = `<defs>${[['ice', P.glowIce], ['sun', P.glowSun], ['red', P.glowRed], ['fog', P.glowFog]].map(([id, c]) => `<radialGradient id="${id}"><stop stop-color="${c}" stop-opacity=".65"/><stop offset=".34" stop-color="${c}" stop-opacity=".22"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></radialGradient>`).join('')}<linearGradient id="silk" x1="0" y1="0" x2="1" y2=".9"><stop stop-color="${P.silk1}"/><stop offset=".28" stop-color="${P.silk2}"/><stop offset=".58" stop-color="${P.silk3}"/><stop offset=".85" stop-color="${P.silk4}"/><stop offset="1" stop-color="${P.silk5}"/></linearGradient></defs>`;

  const logo = (x, y, k = 1, col = P.ink) => g(x, y, seq(3, (i) => `<ellipse rx="24" ry="9" transform="rotate(${-34 + i * 38})" stroke="${col}" stroke-width="1.25" fill="none"/>`) + circ(0, 0, 2, col), k);
  const range = (n, x0, x1, cb) => seq(n + 1, (i) => { const xy = cb(x0 + ((x1 - x0) * i) / n, i); return (i ? 'L' : 'M') + xy.map((v) => +v.toFixed(1)).join(' '); });

  const stateColor = (s) => ({ done: P.done, review: P.amber, blocked: P.coral, running: P.ice, queued: P.muted, paused: P.paused })[s] ?? P.muted;
  const glowId = (s) => (s === 'review' ? 'sun' : s === 'blocked' ? 'red' : 'ice');

  /** Main session: the Relie nucleus logo (icons/logo.svg, same as the classic canvas) on a soft halo. */
  function core(x, y, k = 1, dim = false) {
    // Reference the static layers so the document controls rotation and the prompt stays upright.
    const ref = logoRef();
    const logo = `<g class="study-ribbon"><use href="${ref}#relie-ribbon"/></g>` +
      `<use href="${ref}#relie-prompt"/>`;
    const art = glow(0, 0, 200, 'ice', 0.16) + glow(0, 0, 120, 'ice', 0.22) + g(0, 0, logo, 236 / 880);
    return g(x, y, art, k, dim ? 'opacity=".35"' : '');
  }

  function cable(x, y, X, Y, c = P.ice, intensity = 1, wave = 30, active = false, bend = 0) {
    const dx = X - x;
    const dy = Y - y;
    let s = '';
    let mid = '';
    for (let j = 0; j < 15; j++) {
      const u = (j - 7) / 7;
      const d = range(49, 0, 1, (v) => { const env = sin(Pi * v); return [x + dx * v, y + dy * (v * v * (3 - 2 * v)) + env * (bend + wave * (u * cos(4 * v + 0.3) + 0.43 * sin(7 * v + u * 1.2)))]; });
      s += p(d, c, j === 7 ? 1.2 : 0.76, intensity * (j === 7 ? 0.73 : 0.38));
      if (j === 7) mid = d;
    }
    if (active) s += p(mid, P.ink, 1.55, 0.95, 'stroke-dasharray="3 147" class="flux"');
    return s;
  }

  /** The state language: one mark per state, readable without colour or motion. */
  function symbol(x, y, state, k = 1) {
    const c = stateColor(state);
    const clean = glow(0, 0, 49, glowId(state), 0.36);
    let s = '';
    if (state === 'done') s = clean + circ(0, 0, 18, 'none', c, 0.85, 0.55) + circ(0, 0, 13, 'none', c, 0.9, 0.86) + circ(0, 0, 4.5, c);
    else if (state === 'queued') s = circ(0, 0, 9, P.bg, c, 1.6);
    else if (state === 'paused') s = circ(0, 0, 12, P.bg, c, 1.4) + p('M-3 -4v8M3 -4v8', c, 2);
    else if (state === 'review' || state === 'blocked') s = clean + circ(0, 0, 34, 'none', c, 1, 0.74, 'stroke-dasharray="3.5 5"') + circ(0, 0, 22, 'none', c, 0.85, 0.8) + p('M0 -42v15M0 27v15M-42 0h15M27 0h15', c, 1) + (state === 'review' ? diamond(0, 0, 8, c, c) : p('M-6 -6L6 6M6 -6L-6 6', c, 2.5));
    else s = clean + circ(0, 0, 19, 'none', c, 1, 0.8, 'stroke-dasharray="6 4"') + seq(7, (i) => { const xx = (i - 3) * 4; const h = [2, 5, 10, 4, 8, 3, 1.5][i]; return line(xx, -h, xx, h, c, 1.8); });
    return g(x, y, s, k);
  }

  /** A goal's "peak": ridge lines whose height shows selection (cached per shape). */
  function landscape(x, y, w, h, on, i, c = P.ice) {
    const id = ['m', w, h, on, i, c].join('|');
    if (!cache[id]) {
      let s = '';
      const count = on ? 44 : 26;
      const ref = `wave${i}${on ? 'on' : 'off'}${String(c).replace(/[^a-z0-9]/gi, '')}`;
      for (let j = 0; j < count; j++) {
        const v = j / (count - 1);
        const path = range(86, -1, 1, (u) => {
          const slope = u + 0.085 * sin(5 * v + 2 * i + u * 4) * sin(Pi * v);
          const height = exp(-((slope * 3.2) ** 2)) * (1 + 0.03 * sin(u * 15 + i * 4));
          const sh = height * (0.84 - 0.62 * v) + 0.115 * (1 - u * u) * (1 - v) + 0.06 * sin(8 * u + 4 * v + i) * (1 - u * u);
          return [(w * u) / 2, -h * sh + v * 15 * (1 - u * u) ** 2 - 3 * exp(-((u * 1.8) ** 2))];
        });
        if (!j) s += `<defs><linearGradient id="${ref}"><stop stop-color="${c}" stop-opacity="0"/><stop offset=".25" stop-color="${c}"/><stop offset=".75" stop-color="${c}"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></linearGradient></defs>`;
        s += p(path, `url(#${ref})`, on ? 0.88 : 0.74, (on ? 0.86 : 0.56) * (1 - v * 0.76));
      }
      cache[id] = s;
    }
    return g(x, y, cache[id]);
  }

  return { P, t, mono, p, line, rect, circ, glow, g, grp, button, check, arrow, diamond, plus, closeMark, bg, defs, logo, range, core, cable, symbol, landscape, stateColor, glowId, fit, wrap, measure: textWidth };
}

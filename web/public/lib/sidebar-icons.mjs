/**
 * Small inline SVG icon set for the left sidebar (stroke icons, 24×24 viewBox, `currentColor`),
 * plus a stable icon + tone pick per project name so each project keeps the same glyph and color.
 * No dependencies and no network: every icon is a handful of path strings.
 */
import { h } from './h.mjs';

const ICONS = Object.freeze({
  chevron: ['M6 9l6 6 6-6'],
  star: ['M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z'],
  pin: ['M9 4h6l-1 6 3 3H7l3-3z', 'M12 13v7'],
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-3.5-3.5'],
  tree: ['M4 5h6v4H4z', 'M14 15h6v4h-6z', 'M14 5h6v4h-6z', 'M7 9v8h7', 'M10 7h4'],
  list: ['M8 6h12', 'M8 12h12', 'M8 18h12', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
  plus: ['M12 5v14', 'M5 12h14'],
  filter: ['M3 6h18', 'M6 12h12', 'M10 18h4'],
  database: ['M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z', 'M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6', 'M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6'],
  layout: ['M3 5h18v14H3z', 'M3 9h18', 'M9 9v10'],
  sliders: ['M4 7h10', 'M18 7h2', 'M4 17h4', 'M12 17h8', 'M14 5v4', 'M8 15v4'],
  ticket: ['M3 8V6h18v2a2 2 0 0 0 0 4v0a2 2 0 0 0 0 4v2H3v-2a2 2 0 0 0 0-4 2 2 0 0 0 0-4z', 'M14 6v12'],
  folder: ['M3 7h6l2 2h10v10H3z'],
  code: ['M8 8l-4 4 4 4', 'M16 8l4 4-4 4', 'M14 5l-4 14'],
  box: ['M12 3l8 4.5v9L12 21l-8-4.5v-9z', 'M4 7.5l8 4.5 8-4.5', 'M12 12v9'],
  globe: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M3 12h18', 'M12 3c3 3.2 3 14.8 0 18', 'M12 3c-3 3.2-3 14.8 0 18'],
  server: ['M4 4h16v6H4z', 'M4 14h16v6H4z', 'M8 7h.01', 'M8 17h.01'],
  book: ['M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z', 'M5 17a3 3 0 0 1 3-3h11'],
  spark: ['M12 3v4', 'M12 17v4', 'M3 12h4', 'M17 12h4', 'M6 6l2.5 2.5', 'M15.5 15.5L18 18', 'M6 18l2.5-2.5', 'M15.5 8.5L18 6'],
});

export const PROJECT_TONES = Object.freeze(['azure', 'violet', 'apricot', 'emerald', 'sky', 'rose']);

// Keyword → icon (first match wins), so common project names get a fitting glyph.
const KEYWORD_ICONS = [
  [/\b(back ?end|api|server|db|data(base)?|sql|infra)\b/i, 'database', 'azure'],
  [/\b(front ?end|ui|web|app|client|site|design)\b/i, 'layout', 'violet'],
  [/\b(config|settings|program|flags?|platform)\b/i, 'sliders', 'apricot'],
  [/\b(tickets?|support|help ?desk|issues?|bugs?)\b/i, 'ticket', 'emerald'],
  [/\b(docs?|wiki|library|notes?)\b/i, 'book', 'sky'],
  [/\b(ops|deploy|cloud|k8s|devops)\b/i, 'server', 'rose'],
  [/\b(market|growth|ads?|seo|sales)\b/i, 'globe', 'sky'],
];
const FALLBACK_ICONS = ['folder', 'code', 'box', 'spark'];

function hashName(name) {
  let hash = 0;
  for (const ch of String(name ?? '')) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return hash;
}

/** Stable `{ icon, tone }` for a project name; `(no project)` / null gets a neutral folder. */
export function projectIconFor(name) {
  const label = String(name ?? '').trim();
  if (!label || label === '(no project)') return { icon: 'folder', tone: 'muted' };
  const spaced = label.replace(/[-_.]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  for (const [re, icon, tone] of KEYWORD_ICONS) if (re.test(spaced)) return { icon, tone };
  const hash = hashName(label.toLowerCase());
  return { icon: FALLBACK_ICONS[hash % FALLBACK_ICONS.length], tone: PROJECT_TONES[hash % PROJECT_TONES.length] };
}

/** Renders icon `name` as an inline SVG element (`aria-hidden`). Unknown names render nothing. */
export function icon(name, { size = 14, className = '' } = {}) {
  const paths = ICONS[name];
  if (!paths) return null;
  return h(
    'svg',
    {
      class: ['ico', `ico-${name}`, className].filter(Boolean).join(' '),
      width: String(size),
      height: String(size),
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    ...paths.map((d) => h('path', { d })),
  );
}

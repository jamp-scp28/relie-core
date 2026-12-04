/**
 * Pure TUI view for workspace configuration: links, projects, notes, and reminders.
 * No I/O or side effects; key handling returns declarative action intents.
 */

import { fitRow, highlightRow } from './style.mjs';

export const CONFIG_SECTIONS = Object.freeze([
  'links',
  'projects',
  'notes',
  'reminders',
  'settings',
]);

const SECTION_LABELS = Object.freeze({
  links: 'Links',
  projects: 'Projects',
  notes: 'Notes',
  reminders: 'Reminders',
  settings: 'Settings',
});

/**
 * Resolve the active section from state, defaulting to the first section.
 * @param {object} [state]
 * @returns {'links' | 'projects' | 'notes' | 'reminders'}
 */
function activeSection(state) {
  const section = state?.section;
  return CONFIG_SECTIONS.includes(section) ? section : CONFIG_SECTIONS[0];
}

/**
 * Return the list of items for the active section.
 * @param {object} [state]
 * @param {string} [section]
 * @returns {Array<object>}
 */
function sectionItems(state, section = activeSection(state)) {
  if (Array.isArray(state?.[section])) {
    return state[section];
  }
  if (Array.isArray(state?.items)) {
    return state.items;
  }
  return [];
}

/**
 * Clamp selectedIndex to valid bounds for the given item count.
 * @param {object} [state]
 * @param {number} count
 * @returns {number}
 */
function resolveSelectedIndex(state, count) {
  if (count <= 0) return -1;
  const raw = Number.isInteger(state?.selectedIndex)
    ? state.selectedIndex
    : Number.isInteger(state?.cursor)
      ? state.cursor
      : 0;
  return Math.max(0, Math.min(raw, count - 1));
}

/**
 * Normalize a key input (string or key event object) into a canonical descriptor.
 * @param {string | { name?: string, key?: string, shift?: boolean, ctrl?: boolean, meta?: boolean }} key
 * @returns {{ name: string, raw: string, shift: boolean, ctrl: boolean, meta: boolean }}
 */
function normalizeKey(key) {
  if (typeof key === 'string') {
    const shift = key.length === 1 && key !== key.toLowerCase() && key === key.toUpperCase();
    return {
      name: key === ' ' ? 'space' : key.toLowerCase(),
      raw: key,
      shift,
      ctrl: false,
      meta: false,
    };
  }
  if (key && typeof key === 'object') {
    const raw = String(key.name ?? key.key ?? '');
    const lower = raw === ' ' ? 'space' : raw.toLowerCase();
    return {
      name: lower,
      raw,
      shift: Boolean(key.shift),
      ctrl: Boolean(key.ctrl),
      meta: Boolean(key.meta),
    };
  }
  return { name: '', raw: '', shift: false, ctrl: false, meta: false };
}

/**
 * Format a single item row for the given section.
 * @param {string} section
 * @param {object} item
 * @returns {string}
 */
function formatItem(section, item) {
  if (!item || typeof item !== 'object') {
    return String(item ?? '');
  }

  switch (section) {
    case 'links': {
      const name = item.name ? `@${String(item.name).replace(/^@/, '')}` : '(unnamed)';
      const path = item.path ? ` -> ${item.path}` : '';
      const project = item.project ? ` [${item.project}]` : '';
      const mapped = item.mapped ? ' (mapped)' : '';
      return `${name}${path}${project}${mapped}`;
    }
    case 'projects': {
      const name = item.name ?? '(unnamed)';
      const desc = item.description ? ` - ${item.description}` : '';
      const path = item.path ? ` (${item.path})` : '';
      return `${name}${desc}${path}`;
    }
    case 'notes': {
      const firstLine = String(item.text ?? item.title ?? '')
        .split(/\r?\n/)[0]
        .trim();
      const title = firstLine || '(empty note)';
      const project = item.project ? ` [${item.project}]` : '';
      return `${title}${project}`;
    }
    case 'reminders': {
      const enabled = item.enabled !== false;
      const check = enabled ? '[x]' : '[ ]';
      const label = item.title ?? item.text ?? item.message ?? '(untitled)';
      const when = item.schedule ?? item.cron ?? item.dueAt ?? item.when ?? '';
      const whenPart = when ? ` (${when})` : '';
      const project = item.project ? ` [${item.project}]` : '';
      return `${check} ${label}${whenPart}${project}`;
    }
    case 'settings': {
      const label = item.label ?? item.key ?? '(setting)';
      const val =
        item.kind === 'secret'
          ? item.value
            ? String(item.value)
            : '(not set)'
          : item.kind === 'enum' && item.value === ''
            ? `inherit (${item.effective || 'auto'})`
            : item.value === '' || item.value == null
              ? '(CLI default)'
              : String(item.value);
      const hint = item.hint ? `  - ${item.hint}` : '';
      return `${label}: ${val}${hint}`;
    }
    default:
      return String(item.name ?? item.title ?? '');
  }
}

/**
 * Build footer key hints for the active section.
 * @param {string} section
 * @returns {string}
 */
function renderHints(section) {
  if (section === 'settings') {
    return ['j/k move', 'h/l/Tab section', 'Space/Enter change'].join('  |  ');
  }
  const common = ['j/k move', '1-5/h/l/Tab section', 'a add'];
  if (section === 'links') common.push('A add_each');
  common.push('e edit');
  if (section === 'links' || section === 'projects') common.push('r rename');
  if (section !== 'projects') common.push('t tag');
  if (section === 'reminders') common.push('Space toggle');
  common.push('d delete');
  return common.join('  |  ');
}

/**
 * Render the pure TUI config view for the given state.
 * @param {object} [state]
 * @returns {string}
 */
export function renderConfigView(state = {}) {
  const section = activeSection(state);
  const items = sectionItems(state, section);
  const selectedIndex = resolveSelectedIndex(state, items.length);

  const tabs = CONFIG_SECTIONS.map((sec, idx) => {
    const label = `${idx + 1}:${SECTION_LABELS[sec]}`;
    return sec === section ? `[${label}]` : ` ${label} `;
  }).join(' ');

  const lines = [`Config  ${tabs}`, '─'.repeat(Math.max(40, tabs.length + 8))];

  if (items.length === 0) {
    lines.push(`  (no ${section} configured)`);
  } else {
    items.forEach((item, idx) => {
      const selected = idx === selectedIndex;
      const row = `${selected ? '>' : ' '} ${formatItem(section, item)}`;
      lines.push(selected ? highlightRow(row, state.width) : fitRow(row, state.width));
    });
  }

  lines.push('─'.repeat(Math.max(40, tabs.length + 8)));
  lines.push(renderHints(section));

  return lines.join('\n');
}

/**
 * Map a key press and current state into a declarative action intent.
 * @param {string | { name?: string, key?: string, shift?: boolean, ctrl?: boolean, meta?: boolean }} key
 * @param {object} [state]
 * @returns {object}
 */
export function configViewKey(key, state = {}) {
  const { name, raw, shift, ctrl, meta } = normalizeKey(key);
  if (!name || ctrl || meta) {
    return { type: 'noop' };
  }

  const section = activeSection(state);
  const items = sectionItems(state, section);
  const selectedIndex = resolveSelectedIndex(state, items.length);
  const selectedItem = selectedIndex >= 0 ? items[selectedIndex] : null;

  // Vertical list navigation
  if (name === 'j' || name === 'down' || name === 'arrowdown') {
    return { type: 'move', delta: 1 };
  }
  if (name === 'k' || name === 'up' || name === 'arrowup') {
    return { type: 'move', delta: -1 };
  }

  // Direct section selection (1..5)
  if (/^[1-5]$/.test(name)) {
    return { type: 'section', section: CONFIG_SECTIONS[Number(name) - 1] };
  }

  // Cycling sections
  const currentIdx = CONFIG_SECTIONS.indexOf(section);
  if (
    name === 'backtab' ||
    (name === 'tab' && shift) ||
    name === 'h' ||
    name === 'left' ||
    name === 'arrowleft'
  ) {
    const prevIdx = (currentIdx - 1 + CONFIG_SECTIONS.length) % CONFIG_SECTIONS.length;
    return { type: 'section', section: CONFIG_SECTIONS[prevIdx] };
  }
  if (name === 'tab' || name === 'l' || name === 'right' || name === 'arrowright') {
    const nextIdx = (currentIdx + 1) % CONFIG_SECTIONS.length;
    return { type: 'section', section: CONFIG_SECTIONS[nextIdx] };
  }

  // Batch add subfolders (links only)
  if (raw === 'A' || (name === 'a' && shift)) {
    return section === 'links' ? { type: 'add_each', section } : { type: 'noop' };
  }

  // Add new item (not applicable to fixed settings rows)
  if (name === 'a' || name === 'n') {
    return section === 'settings' ? { type: 'noop' } : { type: 'add', section };
  }

  // Item-targeted actions require a selected item
  if (!selectedItem) {
    return { type: 'noop' };
  }

  if (name === 'e' || name === 'enter' || name === 'return') {
    if (section === 'settings' && selectedItem.kind === 'enum') {
      return { type: 'toggle', section, index: selectedIndex, item: selectedItem };
    }
    return { type: 'edit', section, index: selectedIndex, item: selectedItem };
  }

  if (name === 'r') {
    if (section === 'links' || section === 'projects') {
      return { type: 'rename', section, index: selectedIndex, item: selectedItem };
    }
    return { type: 'noop' };
  }

  if (name === 't') {
    if (section !== 'projects' && section !== 'settings') {
      return { type: 'tag', section, index: selectedIndex, item: selectedItem };
    }
    return { type: 'noop' };
  }

  if (name === 'space') {
    if (section === 'reminders' || (section === 'settings' && selectedItem.kind === 'enum')) {
      return { type: 'toggle', section, index: selectedIndex, item: selectedItem };
    }
    return { type: 'noop' };
  }

  if (name === 'd' || name === 'x' || name === 'delete' || name === 'backspace') {
    if (section === 'settings') {
      return { type: 'noop' };
    }
    return { type: 'delete', section, index: selectedIndex, item: selectedItem };
  }

  return { type: 'noop' };
}

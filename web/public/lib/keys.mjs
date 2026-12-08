/**
 * Keyboard shortcut resolution ported from relie `desktop/island-gpui/src/console/view.rs`
 * (`resolve_shell_key` + `ConsoleTab::from_shortcut`) with `Ctrl+K` command palette support.
 */

export const CONSOLE_TABS = Object.freeze([
  { id: 'projects', label: 'Projects', glyph: '▦', group: 'work', shortcut: '1' },
  { id: 'jobs', label: 'Jobs', glyph: '⏱', group: 'work', shortcut: '2' },
  { id: 'launchpad', label: 'Launchpad', glyph: '➚', group: 'work', shortcut: '3' },
  { id: 'plugins', label: 'Plugins', glyph: '⧉', group: 'system', shortcut: '4' },
  { id: 'mcps', label: 'MCPs', glyph: '⇄', group: 'system', shortcut: '5' },
  { id: 'library', label: 'Library', glyph: '▤', group: 'work', shortcut: '6' },
  { id: 'links', label: 'Links', glyph: '⛓', group: 'work', shortcut: '7' },
  { id: 'history', label: 'History', glyph: '↺', group: 'work', shortcut: '8' },
  { id: 'learn', label: 'Learn', glyph: '✎', group: 'work', shortcut: '9' },
  { id: 'routines', label: 'Routines', glyph: '↻', group: 'work', shortcut: '0' },
  { id: 'memories', label: 'Memories', glyph: '◈', group: 'work', shortcut: null },
  { id: 'notes', label: 'Notes', glyph: '✐', group: 'work', shortcut: null },
  { id: 'settings', label: 'Settings', glyph: '⚙', group: 'settings', shortcut: null },
  { id: 'core-brain', label: 'Core Info', glyph: '◉', group: 'system', shortcut: null },
]);

/**
 * Resolves a number-row shortcut ('1'..'9' -> index 0..8, '0' -> index 9) to a tab id.
 * @param {string} ch
 * @returns {string | null}
 */
export function tabFromShortcut(ch) {
  if (typeof ch !== 'string' || ch.length !== 1) return null;
  let idx = -1;
  if (ch >= '1' && ch <= '9') {
    idx = ch.charCodeAt(0) - '1'.charCodeAt(0);
  } else if (ch === '0') {
    idx = 9;
  }
  return idx >= 0 && idx < CONSOLE_TABS.length ? CONSOLE_TABS[idx].id : null;
}

/**
 * Step a tab id forward or backward in `CONSOLE_TABS` order (wraps around).
 * @param {string} currentId
 * @param {number} delta
 * @returns {string}
 */
export function stepTabId(currentId, delta = 1) {
  const n = CONSOLE_TABS.length;
  const idx = Math.max(0, CONSOLE_TABS.findIndex((t) => t.id === currentId));
  const next = ((idx + delta) % n + n) % n;
  return CONSOLE_TABS[next].id;
}

/**
 * `Ctrl+N` opens the Notes hub.
 */
export function isNotesKey(key, ctrl = false, alt = false, shift = false) {
  return Boolean(ctrl) && !alt && !shift && String(key ?? '').toLowerCase() === 'n';
}

/**
 * Pure port of `resolve_shell_key` from `console/view.rs` plus `Ctrl+K` (command palette).
 *
 * Actions returned:
 * - `{ type: 'back' }` (`Escape`, no modifiers)
 * - `{ type: 'home' }` (`h` or `Ctrl+h`, no alt/shift)
 * - `{ type: 'select_tab', tab: string }` (`Ctrl+1..9` / `Ctrl+0`)
 * - `{ type: 'step_tab', delta: 1 | -1 }` (`Ctrl+Tab` / `Ctrl+Shift+Tab`)
 * - `{ type: 'jump_to_goal' }` (`Ctrl+G`)
 * - `{ type: 'refresh' }` (`Ctrl+R`)
 * - `{ type: 'command_palette' }` (`Ctrl+K`)
 *
 * @param {string} key
 * @param {boolean} [ctrl=false]
 * @param {boolean} [alt=false]
 * @param {boolean} [shift=false]
 * @returns {{ type: string, tab?: string, delta?: number } | null}
 */
export function resolveShellKey(key, ctrl = false, alt = false, shift = false) {
  if (alt) return null;
  const k = String(key ?? '').toLowerCase();

  if (!ctrl) {
    if (k === 'escape' && !shift) return { type: 'back' };
    if (k === 'h' && !shift) return { type: 'home' };
    return null;
  }

  if (k === 'h' && !shift) return { type: 'home' };
  if (k === 'tab') return { type: 'step_tab', delta: shift ? -1 : 1 };
  if (k === 'g' && !shift) return { type: 'jump_to_goal' };
  if (k === 'r' && !shift) return { type: 'refresh' };
  if (k === 'k' && !shift) return { type: 'command_palette' };

  if (!shift && k.length === 1) {
    const tab = tabFromShortcut(k);
    if (tab) return { type: 'select_tab', tab };
  }

  return null;
}

export { resolveShellKey as resolve_shell_key };

/**
 * Returns true if the DOM event target is an editable text input.
 */
export function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(target.isContentEditable);
}

/**
 * Resolve a browser KeyboardEvent into a shell key action, ignoring plain `h` while typing in inputs.
 */
export function resolveShellKeyEvent(event) {
  if (!event) return null;
  const ctrl = Boolean(event.ctrlKey || event.metaKey);
  const alt = Boolean(event.altKey);
  const shift = Boolean(event.shiftKey);
  const key = String(event.key ?? '');

  if (!ctrl && key.toLowerCase() === 'h' && isEditableTarget(event.target)) {
    return null;
  }

  return resolveShellKey(key, ctrl, alt, shift);
}

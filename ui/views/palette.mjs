/**
 * Ink command palette overlay (Ctrl+K).
 *
 * The searchable item model, ranking, and key handling live in the pure
 * `src/app/palette.mjs` module (shared with the zero-dependency cockpit); this
 * file only adapts it to Ink and adds the context-aware action list.
 */

import React, { createElement as h, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  PALETTE_FOOTER_HINT,
  buildPaletteItems,
  filterPaletteItems,
  paletteKey,
  paletteState,
} from '../../src/app/palette.mjs';
import { SPACING, THEME } from '../theme.mjs';

export { PALETTE_FOOTER_HINT };

export const PALETTE_TABS = Object.freeze(['goals', 'config', 'files']);

const TAB_SHORTCUT = Object.freeze({ goals: '1', config: '2', files: '3' });

/**
 * Context-aware command list shown alongside goals and sessions.
 *
 * `hasGoal` gates goal-scoped commands; `tab` gates the focus commands (they
 * only make sense on the split-pane goals tab).
 */
export function buildPaletteActionItems({ tab = 'goals', hasGoal = false } = {}) {
  const actions = [];
  for (const next of PALETTE_TABS) {
    if (next === tab) continue;
    actions.push({
      id: `tab:${next}`,
      label: `Switch to ${next} tab`,
      hint: TAB_SHORTCUT[next],
    });
  }

  if (tab === 'goals') {
    actions.push({ id: 'action:focus-left', label: 'Focus goal list', hint: 'h' });
    actions.push({ id: 'action:focus-right', label: 'Focus detail pane', hint: 'l' });
  }

  if (tab === 'goals' && hasGoal) {
    actions.push({ id: 'action:open', label: 'Open goal', hint: 'Enter' });
    actions.push({ id: 'action:chat', label: 'Open chat', hint: 'v' });
    actions.push({ id: 'action:launch', label: 'Launch session', hint: 'n' });
    actions.push({ id: 'action:attach-loop', label: 'Attach loop', hint: 'L' });
    actions.push({ id: 'action:autopilot', label: 'Toggle autopilot', hint: 'a' });
    actions.push({ id: 'action:pause', label: 'Pause goal', hint: 'u' });
    actions.push({ id: 'action:resume', label: 'Resume goal', hint: 'u' });
    actions.push({ id: 'action:done', label: 'Mark goal done', hint: 'd' });
    actions.push({ id: 'action:dismiss', label: 'Dismiss session or pending step', hint: 'x' });
  }

  actions.push({ id: 'overlay:approvals', label: 'Open approvals', hint: 'A' });
  actions.push({ id: 'overlay:batches', label: 'Open batches', hint: 'B' });
  actions.push({ id: 'action:help', label: 'Help', hint: '?' });
  return actions;
}

/**
 * Flat palette list: commands first, then goals, then sessions.
 *
 * Commands lead so Ctrl+K + Enter immediately runs the first contextual
 * action instead of jumping to an arbitrary goal.
 */
export function buildCommandPaletteItems({ goals = [], sessions = [], actions = [] } = {}) {
  return [
    ...buildPaletteItems({ actions }),
    ...buildPaletteItems({ goals }),
    ...buildPaletteItems({ sessions }),
  ];
}

/** True when the keypress is the primary Ctrl+K palette toggle (including raw VT \x0b). */
export function isPaletteToggleKey(input, key = {}) {
  return Boolean((key?.ctrl && (input === 'k' || input === 'K' || key?.name === 'k')) || input === '\x0b');
}

/** True when the keypress is the conflict-free secondary palette trigger (`:`). */
export function isPaletteSecondaryKey(input, key = {}) {
  return input === ':' && !key?.ctrl && !key?.meta;
}

/** Translate Ink's key flags into the `{ name }` shape paletteKey expects. */
export function normalizePaletteKey(input, key = {}) {
  let name = key.name;
  if (!name) {
    if (key.upArrow) name = 'up';
    else if (key.downArrow) name = 'down';
    else if (key.return) name = 'return';
    else if (key.escape) name = 'escape';
    else if (key.backspace || key.delete) name = 'backspace';
    else if (key.tab) name = 'tab';
    else if (key.ctrl) name = ctrlLetter(input);
  }
  return { ...key, name };
}

function ctrlLetter(input) {
  if (typeof input !== 'string' || input.length !== 1) return undefined;
  const code = input.charCodeAt(0);
  if (code >= 1 && code <= 26) return String.fromCharCode(96 + code);
  return input.toLowerCase();
}

function truncate(str, max) {
  const text = String(str ?? '');
  if (max <= 0) return '';
  if (text.length <= max) return text;
  return max > 1 ? `${text.slice(0, max - 1)}…` : text.slice(0, max);
}

const KIND_COLOR = Object.freeze({
  goal: THEME.success,
  session: THEME.warning,
  action: THEME.accent,
});

function PaletteRow({ entry, selected, width }) {
  const kind = String(entry?.kind ?? 'action').toLowerCase();
  const marker = selected ? '›' : ' ';
  const hint = entry?.hint ? `  ${entry.hint}` : '';
  return h(
    Box,
    {
      width,
      height: 1,
      overflow: 'hidden',
      backgroundColor: selected ? THEME.activeFill : undefined,
    },
    h(
      Text,
      { wrap: 'truncate-end' },
      h(Text, { color: selected ? THEME.text : THEME.textDim }, `${marker} `),
      h(Text, { color: KIND_COLOR[kind] ?? THEME.accent }, `[${kind}] `),
      h(Text, { bold: selected, color: selected ? THEME.text : THEME.textSecondary }, entry?.label ?? ''),
      h(Text, { color: THEME.textDim }, hint),
    ),
  );
}

/**
 * Ctrl+K palette overlay.
 *
 * @param {object} props
 * @param {Array<object>} [props.items] Items from buildCommandPaletteItems.
 * @param {(item: object) => void} [props.onPick]
 * @param {() => void} [props.onClose]
 * @param {number} [props.width]
 * @param {number} [props.height]
 */
export function PaletteView({
  items = [],
  query: initialQuery = '',
  onPick = null,
  onClose = null,
  width = 80,
  height = 20,
}) {
  const [state, setState] = useState(() => ({ ...paletteState(items), query: initialQuery ?? '' }));
  useEffect(() => {
    const nextItems = Array.isArray(items) ? items.filter(Boolean) : [];
    setState((prev) => {
      if (
        prev.items.length === nextItems.length &&
        prev.items.every((it, idx) => it === nextItems[idx])
      ) {
        return prev;
      }
      return { ...prev, items: nextItems };
    });
  }, [items]);
  const filtered = useMemo(() => filterPaletteItems(state.items, state.query), [state.items, state.query]);

  useInput((input, key) => {
    if (isPaletteToggleKey(input, key)) {
      onClose?.();
      return;
    }
    const res = paletteKey(state, input, normalizePaletteKey(input, key));
    if (res.cancel) {
      onClose?.();
      return;
    }
    if (res.pick) {
      onPick?.(res.pick);
      return;
    }
    if (res.state !== state) setState(res.state);
  });

  const safeHeight = Math.max(6, Math.floor(height || 20));
  const safeWidth = Math.max(10, Math.floor(width || 80));
  // Round border (2 cols) plus paddingX on both sides.
  const innerWidth = Math.max(1, safeWidth - 4);
  // Border (2 rows) + prompt/divider/list/divider/hint chrome (4 rows).
  const listHeight = Math.max(1, safeHeight - 6);

  const cursor = filtered.length === 0 ? 0 : Math.max(0, Math.min(state.cursor, filtered.length - 1));
  const start = Math.max(0, Math.min(cursor - Math.floor(listHeight / 2), filtered.length - listHeight));
  const visible = filtered.slice(start, start + listHeight);

  const count = `${filtered.length}/${state.items.length}`;
  const promptWidth = Math.max(6, innerWidth - count.length - 1);
  const prompt = truncate(state.query ?? '', Math.max(1, promptWidth - 2));
  const emptyLabel = state.items.length === 0 ? '(no items)' : '(no matches)';

  return h(
    Box,
    {
      flexDirection: 'column',
      width: safeWidth,
      height: safeHeight,
      overflow: 'hidden',
      backgroundColor: THEME.base,
      borderStyle: 'round',
      borderColor: THEME.accent,
      paddingX: SPACING.xs,
    },
    h(
      Box,
      { width: innerWidth, height: 1, justifyContent: 'space-between', overflow: 'hidden' },
      h(
        Text,
        { wrap: 'truncate-end' },
        h(Text, { bold: true, color: THEME.accent }, '› '),
        h(Text, { color: THEME.text }, prompt),
        h(Text, { color: THEME.accent }, '█'),
      ),
      h(Text, { color: THEME.textDim }, count),
    ),
    h(
      Box,
      { width: innerWidth, height: 1, overflow: 'hidden' },
      h(Text, { color: THEME.border, wrap: 'truncate-end' }, '─'.repeat(innerWidth)),
    ),
    h(
      Box,
      { flexDirection: 'column', width: innerWidth, height: listHeight, overflow: 'hidden' },
      visible.length === 0
        ? h(Text, { color: THEME.textDim, wrap: 'truncate-end' }, `  ${emptyLabel}`)
        : visible.map((entry, idx) =>
            h(PaletteRow, {
              key: `${entry.kind}:${entry.id}:${start + idx}`,
              entry,
              selected: start + idx === cursor,
              width: innerWidth,
            }),
          ),
    ),
    h(
      Box,
      { width: innerWidth, height: 1, overflow: 'hidden' },
      h(Text, { color: THEME.border, wrap: 'truncate-end' }, '─'.repeat(innerWidth)),
    ),
    h(
      Box,
      { width: innerWidth, height: 1, overflow: 'hidden' },
      h(Text, { color: THEME.textDim, wrap: 'truncate-end' }, PALETTE_FOOTER_HINT),
    ),
  );
}

/**
 * Shared design tokens and status helpers for the relie-core terminal UI.
 */

export const THEME = Object.freeze({
  base: '#080D14',
  activeFill: '#12263A',
  accent: '#7DD3FC',
  border: '#1E3A4C',

  text: '#F1F5F9',
  textSecondary: '#94A3B8',
  textMuted: '#94A3B8',
  textDim: '#64748B',

  warning: '#FBBF24',
  success: '#34D399',
  error: '#F87171',
  info: '#7DD3FC',
  muted: '#64748B',

  attention: '#FBBF24',
  subtle: '#64748B',

  activeText: '#F1F5F9',
  activeBorder: '#7DD3FC',
  // The active pane's border is a step brighter than a resting panel border.
  focusBorder: '#7DD3FC',
  // Engine/model labels are context, not alerts: keep them quiet and readable.
  modelMuted: '#64748B',
});

export const BORDERS = Object.freeze({
  panel: Object.freeze({ borderStyle: 'round', borderColor: THEME.border }),
  focused: Object.freeze({ borderStyle: 'round', borderColor: THEME.accent }),
  header: Object.freeze({ borderStyle: 'round', borderColor: THEME.border }),
  modal: Object.freeze({ borderStyle: 'round', borderColor: THEME.accent }),
  warning: Object.freeze({ borderStyle: 'round', borderColor: THEME.warning }),
  error: Object.freeze({ borderStyle: 'round', borderColor: THEME.error }),
});

export const SPACING = Object.freeze({
  none: 0,
  xs: 1,
  sm: 1,
  md: 2,
  lg: 3,
  panelPaddingX: 1,
  panelPaddingY: 0,
  gap: 1,
  sectionGap: 2,
});

export const STATUS_GLYPHS = Object.freeze({
  working: '●',
  running: '●',
  active: '●',
  open: '○',
  idle: '◦',
  waiting: '◐',
  paused: '◐',
  reviewing: '◐',
  pending: '◌',
  queued: '◌',
  reopened: '↻',
  done: '◆',
  completed: '◆',
  passed: '◆',
  approved: '◆',
  merged: '◆',
  closed: '·',
  draft: '·',
  blocked: '▲',
  failed: '✕',
  error: '✕',
  rejected: '✕',
  dropped: '–',
  cancelled: '–',
  aborted: '–',
});

/**
 * Marker for finished sessions the user has not opened yet. Uses a distinct
 * glyph from STATUS_GLYPHS.working ('●') so "unseen" is not mistaken for
 * "working" without relying on color.
 */
export const UNSEEN_INDICATOR = Object.freeze({
  symbol: '◆',
  color: THEME.attention,
});

const STATUS_COLOR_MAP = Object.freeze({
  working: THEME.success,
  running: THEME.success,
  active: THEME.success,
  passed: THEME.success,
  approved: THEME.success,

  open: THEME.accent,
  reopened: THEME.accent,
  completed: THEME.accent,
  merged: THEME.accent,

  waiting: THEME.warning,
  paused: THEME.warning,
  pending: THEME.warning,
  queued: THEME.warning,
  reviewing: THEME.warning,
  draft: THEME.warning,

  blocked: THEME.error,
  failed: THEME.error,
  error: THEME.error,
  rejected: THEME.error,
  dropped: THEME.error,

  idle: THEME.textMuted,
  done: THEME.textDim,
  closed: THEME.textDim,
  cancelled: THEME.textDim,
  aborted: THEME.textDim,
});

/**
 * Resolve a hex color from THEME for a given goal, session, batch, or task status.
 * @param {string | null | undefined} status
 * @returns {string}
 */
export function statusColor(status) {
  const key = String(status ?? '').trim().toLowerCase();
  return STATUS_COLOR_MAP[key] ?? THEME.text;
}

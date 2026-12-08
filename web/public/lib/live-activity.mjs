/**
 * Browser-side port of Ink UI's live activity logic (`ui/views/sessions.mjs`):
 * health diagnostics (active / quiet / waiting / stalled), elapsed & silent timers,
 * status line formatting, tool-step tracking, partialText / thoughtText / agentNotes,
 * and log line tone classification (`✕`/`!`/`⏳` warning, `✓` success, `▸` accent).
 */

const TOOL_BULLET = /^(?:Now|Last|Changed|Step): /;
const WAITING_BULLET = /^Waiting for approval: /;
const TOOL_LOG = /^(?:📄|✎|🗑|📁|🔎|⚡|🌐|🤖|⚙)\s*/u;

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
export const COMPACT_LOG_LINES = 3;
export const QUIET_THRESHOLD_SEC = 15;
export const STALLED_THRESHOLD_SEC = 60;
const MAX_STEPS = 2;

export function isSidecar(activity) {
  return (
    Boolean(activity) &&
    ('updatedAt' in activity ||
      'partialText' in activity ||
      'startedAt' in activity ||
      'lastEventAt' in activity ||
      'phase' in activity ||
      '_noActivity' in activity)
  );
}

/** What the agent itself said in a live activity snapshot, without the tool log. */
export function agentNotes(activity) {
  if (!Array.isArray(activity?.bullets) || isSidecar(activity)) return [];
  return activity.bullets.filter((b) => !TOOL_BULLET.test(b) && !WAITING_BULLET.test(b));
}

/** Tracks the last tool calls from non-sidecar activity snapshots. */
export function nextToolSteps(prev, activity) {
  if (!activity || isSidecar(activity)) return prev;
  const now = activity.bullets?.find?.((b) => b.startsWith('Now: '))?.slice(5);
  let log = null;
  if (Array.isArray(activity.logs)) {
    for (let i = activity.logs.length - 1; i >= 0; i--) {
      if (TOOL_LOG.test(activity.logs[i])) {
        log = activity.logs[i];
        break;
      }
    }
  }
  const last = prev[prev.length - 1];
  const sameCall = Boolean(last) && log !== null && last.log === log;
  const text = now ?? (sameCall ? null : log?.replace(TOOL_LOG, ''));
  if (!text || text === last?.text) return prev;
  return [...(sameCall ? prev.slice(0, -1) : prev), { log, text }].slice(-MAX_STEPS);
}

export function formatDurationSeconds(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

function secondsSince(isoOrMs, nowMs = Date.now()) {
  if (!isoOrMs) return null;
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts)) return null;
  return Math.max(0, Math.floor((nowMs - ts) / 1000));
}

function formatWaitElapsed(updatedAt, nowMs = Date.now()) {
  const sec = secondsSince(updatedAt, nowMs);
  if (sec == null || sec < QUIET_THRESHOLD_SEC) return '';
  return formatDurationSeconds(sec);
}

/**
 * Computes live health diagnostics matching Ink UI's `evaluateLiveHealth`:
 * `active` | `quiet` (>=15s) | `waiting` | `stalled` (>=60s).
 */
export function evaluateLiveHealth(activity, { nowMs = Date.now(), fallbackStartedAt = null } = {}) {
  const startedSec = secondsSince(activity?.startedAt ?? fallbackStartedAt, nowMs);
  const lastSignal = activity?.lastEventAt ?? activity?.updatedAt ?? null;
  const silentSec = secondsSince(lastSignal, nowMs);
  const hasWaiting = Boolean(
    (typeof activity?.waiting === 'string' && activity.waiting.trim()) ||
      activity?.bullets?.some?.((b) => WAITING_BULLET.test(b)),
  );
  const noActivity = Boolean(activity?._noActivity);
  const effectiveSilentSec = noActivity ? startedSec : silentSec;
  const state = hasWaiting
    ? 'waiting'
    : effectiveSilentSec != null && effectiveSilentSec >= STALLED_THRESHOLD_SEC
      ? 'stalled'
      : effectiveSilentSec != null && effectiveSilentSec >= QUIET_THRESHOLD_SEC
        ? 'quiet'
        : 'active';

  return {
    state,
    startedSec,
    silentSec: effectiveSilentSec,
    elapsedLabel: startedSec != null ? formatDurationSeconds(startedSec) : '',
    silentLabel:
      effectiveSilentSec != null && effectiveSilentSec >= QUIET_THRESHOLD_SEC
        ? formatDurationSeconds(effectiveSilentSec)
        : '',
  };
}

/** Formats the primary live status line, mirroring Ink UI's `liveStatus`. */
export function liveStatus(activity, nowMs = Date.now()) {
  if (!activity) return 'Working…';
  const lastSignal = activity.lastEventAt ?? activity.updatedAt;
  const elapsed = formatWaitElapsed(lastSignal, nowMs);
  const suffix = elapsed ? ` (${elapsed})` : '';

  if (typeof activity.waiting === 'string' && activity.waiting.trim()) {
    return `${activity.waiting.trim()}${suffix}`;
  }
  const waiting = activity.bullets?.find?.((b) => WAITING_BULLET.test(b));
  if (waiting) return `${waiting}${suffix}`;

  if (activity._noActivity) {
    const waitSec = secondsSince(activity.startedAt, nowMs);
    if (waitSec != null && waitSec >= STALLED_THRESHOLD_SEC) {
      return `⚠ No live activity for ${formatDurationSeconds(waitSec)} — agent may be stuck or running externally`;
    }
    if (waitSec != null && waitSec >= QUIET_THRESHOLD_SEC) {
      return `Waiting for agent output… (${formatDurationSeconds(waitSec)})`;
    }
    return 'Starting…';
  }

  const step =
    typeof activity.activeStep === 'string' && activity.activeStep.trim()
      ? activity.activeStep.trim()
      : typeof activity.step === 'string' && activity.step.trim()
        ? activity.step.trim()
        : '';
  const silentSec = secondsSince(lastSignal, nowMs);
  if (silentSec != null && silentSec >= STALLED_THRESHOLD_SEC) {
    const lastPart = step ? ` · last: ${step}` : '';
    return `⚠ No updates for ${formatDurationSeconds(silentSec)}${lastPart}`;
  }

  const files = (activity.filesChanged ?? []).map((f) => String(f).split(/[\\/]/).pop());
  if (files.length === 0) {
    if (step === 'Thinking…') return `Thinking…${suffix}`;
    if (step) return `Working · ${step}${suffix}`;
    if (elapsed) return `Working · waiting (${elapsed})`;
    return 'Working…';
  }
  const more = files.length > 3 ? ` +${files.length - 3} more` : '';
  return `Working · changed ${files.slice(-3).join(', ')}${more}${suffix}`;
}

/** Classifies a log entry's tone just like Ink UI's `classifyLogLineColor`. */
export function classifyLogLineTone(line) {
  const body = String(line ?? '').replace(/^\d{2}:\d{2}:\d{2}\s+/, '');
  if (body.startsWith('✕ ') || body.startsWith('! ') || body.startsWith('⏳ ')) return 'warning';
  if (body.startsWith('✓ ')) return 'success';
  if (body.startsWith('▸ ')) return 'accent';
  return 'dim';
}

/**
 * Builds the structured live activity view model for a running session.
 * Preserves every log entry (never strips), while computing `hiddenCount` for collapsed 3-line display.
 */
export function buildLiveActivityModel(
  activity,
  { nowMs = Date.now(), fallbackStartedAt = null, notes = null, steps = null, compactLimit = COMPACT_LOG_LINES } = {},
) {
  const effective = activity
    ? { ...activity, ...(notes ? { notes } : {}), ...(steps ? { steps } : {}) }
    : { _noActivity: true, startedAt: fallbackStartedAt, notes: notes ?? [], steps: steps ?? [] };

  const health = evaluateLiveHealth(effective, { nowMs, fallbackStartedAt });
  const statusText = liveStatus(effective, nowMs);
  const resolvedNotes = Array.isArray(effective.notes) ? effective.notes : agentNotes(effective);
  const partialText = typeof effective.partialText === 'string' ? effective.partialText.trim() : '';

  let thoughtText = '';
  if (isSidecar(effective) && !partialText && effective.phase === 'thinking') {
    const rawThought = typeof effective.thoughtText === 'string' ? effective.thoughtText.replace(/\s+/g, ' ').trim() : '';
    if (rawThought) thoughtText = rawThought;
  }

  let rawEntries = [];
  if (isSidecar(effective)) {
    if (Array.isArray(effective.logs) && effective.logs.length > 0) {
      rawEntries = effective.logs.map((entry) => ({
        text: String(entry ?? ''),
        tone: classifyLogLineTone(entry),
      }));
    } else if (Array.isArray(effective.bullets) && effective.bullets.length > 0) {
      rawEntries = effective.bullets.map((b) => ({
        text: String(b ?? ''),
        tone: 'dim',
      }));
    }
  } else if (Array.isArray(effective.logs) && effective.logs.length > 0) {
    rawEntries = effective.logs.map((entry) => ({
      text: String(entry ?? ''),
      tone: classifyLogLineTone(entry),
    }));
  } else if (Array.isArray(effective.steps) && effective.steps.length > 0) {
    rawEntries = effective.steps.map((s) => ({
      text: String(s?.text ?? s ?? ''),
      tone: 'dim',
    }));
  }

  return {
    effective,
    health,
    statusText,
    notes: resolvedNotes,
    partialText,
    thoughtText,
    logs: rawEntries,
    totalLogs: rawEntries.length,
    hiddenCount: Math.max(0, rawEntries.length - compactLimit),
  };
}

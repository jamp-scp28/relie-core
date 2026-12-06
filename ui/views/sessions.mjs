import React, { createElement as h, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import { isPaletteToggleKey } from './palette.mjs';
import { osc52Copy } from '../../src/app/links.mjs';
import { renderMarkdownCached } from '../../src/app/markdown.mjs';
import {
  extractLocalImagePath,
  handleClipboardPaste,
  handlePastedText,
  isPasteShortcut,
  shouldOffloadPaste,
} from '../../src/app/paste.mjs';
import { readActivity } from '../../src/infra/activity.mjs';
import { getSession, getTurns } from '../../src/infra/db/sessions.mjs';
import { listBatchPlans } from '../../src/app/batch-draft.mjs';
import { BUILTIN_COMMANDS, lastAssistantReply, parseChatCommand, reconcilePendingTurns } from '../../src/app/chat.mjs';
import { SPINNER_FRAMES, age } from '../../src/app/views/sessions.mjs';
import { SuggestionList, useCompletion, useCompletionSources } from '../completion.mjs';
import { useTextField } from '../text-field.mjs';

import { THEME, statusColor } from '../theme.mjs';

// The shared status vocabulary: active ●, finished ◆, blocked/waiting ▲, idle/open ◦.
const STATUS_SYMBOLS = Object.freeze({
  working: '●',
  running: '●',
  open: '◦',
  idle: '◦',
  paused: '▲',
  waiting: '▲',
  done: '◆',
  closed: '◆',
  dropped: '✕',
  failed: '✕',
  error: '✕',
});

const STATUS_LABELS = Object.freeze({
  working: 'working',
  running: 'running',
  open: 'open',
  idle: 'idle',
  paused: 'paused',
  waiting: 'waiting',
  done: 'done',
  closed: 'closed',
  dropped: 'dropped',
  failed: 'failed',
  error: 'error',
});

export { statusColor };

function statusSymbol(status) {
  return STATUS_SYMBOLS[String(status ?? '').trim().toLowerCase()] ?? '◦';
}

function statusLabel(status) {
  const key = String(status ?? '').trim().toLowerCase();
  return STATUS_LABELS[key] ?? (key || 'unknown');
}

/** Compact, right-aligned age for a session row/header ("now", "5m", "3h", "2d"). */
function sessionAge(session) {
  if (!session) return '';
  return age(session.updatedAt || session.createdAt);
}

function truncateText(str, max) {
  if (!str) return '';
  const single = String(str).replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  if (single.length <= max) return single;
  return max > 1 ? `${single.slice(0, max - 1)}…` : single.slice(0, max);
}

export function groupSessionsByProject(sessions) {
  const groups = [];
  const byProject = new Map();

  sessions.forEach((session, index) => {
    const project = session?.project ? String(session.project) : 'General';
    let group = byProject.get(project);
    if (!group) {
      group = { project, items: [] };
      byProject.set(project, group);
      groups.push(group);
    }
    group.items.push({ session, index });
  });

  // Keep named projects first in order of appearance, General last
  groups.sort((a, b) => {
    if (a.project === 'General' && b.project !== 'General') return 1;
    if (b.project === 'General' && a.project !== 'General') return -1;
    return 0;
  });

  const rows = [];
  const navOrder = [];
  for (const group of groups) {
    rows.push({ type: 'header', project: group.project, count: group.items.length });
    for (const item of group.items) {
      rows.push({ type: 'session', session: item.session, index: item.index });
      navOrder.push(item);
    }
  }

  return { rows, navOrder };
}

export function wrapComposerText(text, maxWidth) {
  const width = Math.max(8, maxWidth);
  const rawLines = String(text ?? '').split(/\r?\n/);
  const out = [];
  for (const raw of rawLines) {
    if (raw.length === 0) {
      out.push('');
      continue;
    }
    let remaining = raw;
    while (remaining.length > width) {
      let cut = remaining.lastIndexOf(' ', width);
      if (cut <= 0) cut = width;
      out.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut).replace(/^\s+/, '');
    }
    out.push(remaining);
  }
  return out.length > 0 ? out : [''];
}

// Relie's bullets about tool calls and files. The rest are the agent's own notes and plan steps.
const TOOL_BULLET = /^(Now: |Searched: |Inspecting \d|Changes \(\d|Checks: |Check \(|Running check: |Ran \d+ commands|Read \d+ file)/;
const WAITING_BULLET = /^Waiting for approval: /;

const MAX_STEPS = 2;
const COMPACT_LOG_LINES = 5;
const EXPANDED_LOG_LINES = 15;
const QUIET_THRESHOLD_SEC = 15;
const STALLED_THRESHOLD_SEC = 60;
// Relie's log lines for tool calls start with one of these icons. Plan steps, warnings and approvals don't.
const TOOL_LOG = /^(?:📄|✎|🗑|📁|🔎|⚡|🌐|🤖|⚙)\s*/u;

// Sidecar activity (the only kind with these fields) lists tool calls and structured logs:
// there the agent's words arrive as turns and `partialText`.
const isSidecar = (activity) =>
  Boolean(activity) &&
  ('updatedAt' in activity ||
    'partialText' in activity ||
    'startedAt' in activity ||
    'lastEventAt' in activity ||
    'phase' in activity ||
    '_noActivity' in activity);

/** What the agent itself said in a live activity snapshot, without the tool log. */
export function agentNotes(activity) {
  if (!Array.isArray(activity?.bullets) || isSidecar(activity)) return [];
  return activity.bullets.filter((b) => !TOOL_BULLET.test(b) && !WAITING_BULLET.test(b));
}

/**
 * The last tool calls, as `{ log, text }`, after a new Relie snapshot. `Now:` has the full command but only while
 * the tool runs; the log also has the calls that finished between two polls.
 */
export function nextToolSteps(prev, activity) {
  if (!activity || isSidecar(activity)) return prev;
  const now = activity.bullets?.find?.((b) => b.startsWith('Now: '))?.slice(5);
  const log = activity.logs?.findLast?.((line) => TOOL_LOG.test(line)) ?? null;
  const last = prev[prev.length - 1];
  const sameCall = Boolean(last) && log !== null && last.log === log;
  const text = now ?? (sameCall ? null : log?.replace(TOOL_LOG, ''));
  if (!text || text === last?.text) return prev;
  return [...(sameCall ? prev.slice(0, -1) : prev), { log, text }].slice(-MAX_STEPS);
}

function formatDurationSeconds(sec) {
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
 * Computes live health diagnostics for a running session so the user can tell at a glance
 * whether the agent is actively streaming events, waiting, quiet, or potentially stuck.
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
    silentLabel: effectiveSilentSec != null && effectiveSilentSec >= QUIET_THRESHOLD_SEC ? formatDurationSeconds(effectiveSilentSec) : '',
  };
}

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

  const step = typeof activity.activeStep === 'string' && activity.activeStep.trim()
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
    if (step === 'Thinking…') {
      return `Thinking…${suffix}`;
    }
    if (step) {
      return `Working · ${step}${suffix}`;
    }
    if (elapsed) {
      return `Working · waiting (${elapsed})`;
    }
    return 'Working…';
  }
  const more = files.length > 3 ? ` +${files.length - 3} more` : '';
  return `Working · changed ${files.slice(-3).join(', ')}${more}${suffix}`;
}

function classifyLogLineColor(line) {
  const body = String(line ?? '').replace(/^\d{2}:\d{2}:\d{2}\s+/, '');
  if (body.startsWith('✕ ') || body.startsWith('! ') || body.startsWith('⏳ ')) return THEME.warning;
  if (body.startsWith('✓ ')) return THEME.success;
  if (body.startsWith('▸ ')) return THEME.accent;
  return undefined;
}

function Spinner() {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setFrame((f) => (f + 1) % SPINNER_FRAMES.length), 200);
    return () => clearInterval(timer);
  }, []);
  return h(Text, null, `${SPINNER_FRAMES[frame]} `);
}

/** Transcript rows. `activity` is set while the agent works: `notes` are its remarks and `steps` its last tool calls. */
export function buildTranscriptLines(turns, contentWidth, activity = null, opts = {}) {
  const { nowMs = Date.now(), showAllLogs = false } = typeof opts === 'number' ? { nowMs: opts } : (opts ?? {});
  const lines = [];
  const textWidth = Math.max(12, contentWidth - 2);
  const mdOpts = { ansi: true, hyperlinks: false };

  turns.forEach((turn, turnIdx) => {
    const role = turn.role || 'assistant';
    const isUser = role === 'user';
    const roleColor = isUser ? THEME.accent : role === 'system' ? THEME.warning : THEME.success;
    const textColor = isUser ? THEME.accent : undefined;
    const rendered = renderMarkdownCached(String(turn.text ?? ''), textWidth, mdOpts).split('\n');

    if (turnIdx > 0) {
      lines.push({
        key: `${turn.id ?? lines.length}-sep`,
        roleLabel: '',
        roleColor,
        text: ' ',
        isHeader: false,
      });
    }

    rendered.forEach((segment, i) => {
      lines.push({
        key: `${turn.id ?? lines.length}-${i}`,
        roleLabel: isUser ? '│ ' : i === 0 ? '● ' : '  ',
        roleColor,
        textColor,
        text: segment,
        isHeader: !isUser && i === 0,
      });
    });
  });

  if (activity) {
    const notes = activity.notes ?? agentNotes(activity);
    const partialText = typeof activity.partialText === 'string' ? activity.partialText.trim() : '';
    const health = evaluateLiveHealth(activity, { nowMs });
    const isWarnStatus = health.state === 'waiting' || health.state === 'stalled';
    const add = (key, text, extra = {}) =>
      lines.push({ key: `live-${key}`, roleLabel: '  ', roleColor: THEME.success, text, isHeader: false, ...extra });
    const addMarkdown = (key, text, extra) =>
      renderMarkdownCached(text, textWidth, mdOpts)
        .split('\n')
        .forEach((segment, i) => add(`${key}-${i}`, segment, { ...extra, ...(i === 0 ? { roleLabel: '● ' } : {}) }));

    if (lines.length > 0) add('sep', ' ');
    notes.forEach((note, i) => addMarkdown(`note-${i}`, note, { dim: Boolean(partialText) || i < notes.length - 1 }));
    if (partialText) addMarkdown('partial', partialText);

    add('status', truncateText(liveStatus(activity, nowMs), textWidth), {
      roleColor: isWarnStatus ? THEME.warning : THEME.accent,
      textColor: isWarnStatus ? THEME.warning : undefined,
      spinner: true,
      dim: !isWarnStatus,
    });

    if (isSidecar(activity)) {
      const thought = typeof activity.thoughtText === 'string' ? activity.thoughtText.replace(/\s+/g, ' ').trim() : '';
      if (thought && !partialText && activity.phase === 'thinking') {
        const tail = thought.length > textWidth - 4 ? `…${thought.slice(-(textWidth - 5))}` : thought;
        add('thought', `💭 ${tail}`, { dim: true });
      }
      const logLimit = showAllLogs ? EXPANDED_LOG_LINES : COMPACT_LOG_LINES;
      const rawLogs = Array.isArray(activity.logs) && activity.logs.length > 0 ? activity.logs : null;
      if (rawLogs) {
        const visibleLogs = rawLogs.slice(-logLimit);
        const hiddenCount = rawLogs.length - visibleLogs.length;
        if (hiddenCount > 0) {
          add('logs-more', `… ${hiddenCount} earlier log ${hiddenCount === 1 ? 'entry' : 'entries'} (L: expand)`, { dim: true });
        }
        visibleLogs.forEach((entry, i) => {
          const color = classifyLogLineColor(entry);
          add(`log-${i}`, truncateText(entry, textWidth), {
            dim: color !== THEME.warning,
            ...(color ? { textColor: color } : {}),
          });
        });
      } else {
        const steps = (activity.bullets ?? []).slice(-logLimit);
        steps.forEach((step, i) => add(`step-${i}`, truncateText(step, textWidth), { dim: true }));
      }
    } else {
      const steps = (activity.steps ?? []).map((s) => s.text);
      steps.forEach((step, i) => add(`step-${i}`, truncateText(step, textWidth), { dim: true }));
    }
  }

  return lines;
}

function computeTurnsSignature(db, sessionId) {
  if (!db || !sessionId) return '0:0:0';
  try {
    const rows = getTurns(db, sessionId);
    const last = rows[rows.length - 1];
    return `${rows.length}:${last?.id ?? 0}:${String(last?.text ?? '').length}`;
  } catch {
    return 'err';
  }
}

function computeActivitySignature(act) {
  if (!act || typeof act !== 'object') return '';
  const step = act.activeStep ?? act.step ?? '';
  const bullets = Array.isArray(act.bullets) ? act.bullets.join('|') : '';
  const files = Array.isArray(act.filesChanged)
    ? act.filesChanged.length
    : Array.isArray(act.files)
      ? act.files.length
      : 0;
  const logsLen = Array.isArray(act.logs) ? act.logs.length : 0;
  const lastLog = logsLen > 0 ? (act.logs[logsLen - 1] ?? '') : '';
  return [
    act.updatedAt ?? '',
    act.lastEventAt ?? '',
    act.startedAt ?? '',
    act.phase ?? '',
    act.eventCount ?? 0,
    step,
    act.waiting ?? '',
    String(act.partialText ?? '').length,
    String(act.thoughtText ?? '').length,
    bullets,
    files,
    logsLen,
    lastLog,
  ].join(':');
}

export function SessionChatPane({
  db,
  workspace = null,
  api = null,
  session = null,
  refreshTick = 0,
  onSend,
  onOpenBatchPlan = null,
  onStatus = null,
  onInputCapture,
  isFocused = true,
  isInputActive = true,
  onExitFocus,
  emptyMessage = 'Select a session to inspect or press n to create a new session.',
  width = 64,
  height = 24,
}) {
  const [composing, setComposing] = useState(false);
  const field = useTextField(width - 6);
  const { stdout } = useStdout();
  const draft = field.text;
  const [scrollOffset, setScrollOffset] = useState(0);
  const [liveTick, setLiveTick] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showAllLogs, setShowAllLogs] = useState(false);
  const [optimisticLive, setOptimisticLive] = useState(null);
  const [polledStatus, setPolledStatus] = useState(() => session?.status ?? null);
  const [activity, setActivity] = useState(() => (workspace && session?.id ? readActivity(workspace, session.id) : null));
  const [notes, setNotes] = useState([]);
  const [steps, setSteps] = useState([]);
  const [pendingTurns, setPendingTurns] = useState([]);
  const [queue, setQueue] = useState([]);

  const prevSessionIdRef = useRef(session?.id ?? null);
  const turnsSigRef = useRef(computeTurnsSignature(db, session?.id));
  const actSigRef = useRef(computeActivitySignature(workspace && session?.id ? readActivity(workspace, session.id) : null));
  const queueLenRef = useRef(0);
  const statusRef = useRef(session?.status ?? null);
  queueLenRef.current = queue.length;

  useEffect(() => {
    const nextId = session?.id ?? null;
    if (prevSessionIdRef.current === nextId) return;
    prevSessionIdRef.current = nextId;
    setScrollOffset(0);
    setPendingTurns([]);
    setQueue([]);
    setOptimisticLive(null);
    setPolledStatus(session?.status ?? null);
    setShowAllLogs(false);
    turnsSigRef.current = computeTurnsSignature(db, nextId);
    statusRef.current = session?.status ?? null;
    const initialAct = workspace && nextId ? readActivity(workspace, nextId) : null;
    setActivity(initialAct);
    actSigRef.current = computeActivitySignature(initialAct);
  }, [db, workspace, session?.id, session?.status]);

  useEffect(() => {
    if (session?.status && session.status !== statusRef.current) {
      statusRef.current = session.status;
      setPolledStatus(session.status);
    }
  }, [session?.status]);

  useEffect(() => {
    onInputCapture?.(composing);
    return () => onInputCapture?.(false);
  }, [composing, onInputCapture]);

  const effectiveStatus = polledStatus ?? session?.status ?? null;
  // Relie keeps the last turn's activity after it ends, so only the status (or immediate post-send optimistic state) says whether the agent is working.
  const isDbLive = effectiveStatus === 'running' || effectiveStatus === 'working';
  const isLive = isDbLive || Boolean(optimisticLive);

  useEffect(() => {
    if (isDbLive && optimisticLive) {
      setOptimisticLive(null);
    }
  }, [isDbLive, optimisticLive]);
  useEffect(() => {
    setNotes([]);
    setSteps([]);
  }, [session?.id, isLive]);

  useEffect(() => {
    if (!isLive) return undefined;
    const clock = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(clock);
  }, [isLive, session?.id]);

  useEffect(() => {
    if (!session?.id || (!db && !workspace && typeof api?.getActivity !== 'function')) return undefined;
    let cancelled = false;
    let polling = false;
    const poll = async () => {
      if (polling || cancelled) return;
      polling = true;
      try {
        if (db) {
          try {
            const fresh = getSession(db, session.id);
            const nextStatus = fresh?.status ?? null;
            if (!cancelled && nextStatus && nextStatus !== statusRef.current) {
              statusRef.current = nextStatus;
              setPolledStatus(nextStatus);
              if (nextStatus !== 'running' && nextStatus !== 'working') {
                setOptimisticLive(null);
              }
              setLiveTick((t) => t + 1);
            }
          } catch {
            // Ignore transient DB read errors.
          }
        }

        const nextTurnsSig = computeTurnsSignature(db, session.id);
        if (!cancelled && nextTurnsSig !== turnsSigRef.current) {
          turnsSigRef.current = nextTurnsSig;
          setLiveTick((t) => t + 1);
        }

        let nextAct = null;
        if (typeof api?.getActivity === 'function') {
          try {
            nextAct = await api.getActivity(session.id);
          } catch {
            nextAct = null;
          }
        }
        // Always fall back to sidecar activity if API returned null, so relie-core worker
        // sessions remain live even when Relie Desktop is also running in the workspace.
        if (!nextAct && workspace) {
          nextAct = readActivity(workspace, session.id);
        }
        if (cancelled) return;
        const nextActSig = computeActivitySignature(nextAct);
        if (nextActSig !== actSigRef.current) {
          actSigRef.current = nextActSig;
          setActivity(nextAct);
          setSteps((prev) => nextToolSteps(prev, nextAct));
          const said = agentNotes(nextAct);
          // A note is only reported between tool calls, so the last few are kept on screen.
          if (said.length > 0) setNotes((prev) => [...prev.filter((n) => !said.includes(n)), ...said].slice(-4));
        }

        if (typeof api?.getQueue === 'function' && (isLive || queueLenRef.current > 0)) {
          try {
            const nextQueue = await api.getQueue(session.id);
            if (!cancelled && Array.isArray(nextQueue)) {
              setQueue((prev) => (JSON.stringify(prev) === JSON.stringify(nextQueue) ? prev : nextQueue));
            }
          } catch {
            // Ignore transient queue polling errors
          }
        }
      } finally {
        polling = false;
      }
    };

    void poll();
    const intervalMs = isLive ? 350 : 1000;
    const timer = setInterval(() => {
      void poll();
    }, intervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [db, workspace, api, session?.id, isLive]);

  const dbTurns = useMemo(() => {
    if (!db || !session?.id) return [];
    try {
      return getTurns(db, session.id);
    } catch {
      return [];
    }
  }, [db, session?.id, session?.updatedAt, refreshTick, liveTick]);

  const reconciled = useMemo(() => reconcilePendingTurns(dbTurns, pendingTurns), [dbTurns, pendingTurns]);
  useEffect(() => {
    if (reconciled.pending.length !== pendingTurns.length) {
      setPendingTurns(reconciled.pending);
    }
  }, [reconciled.pending, pendingTurns.length]);

  const turns = reconciled.turns;

  const batchPlan = useMemo(() => {
    if (!db || !session?.id || !onOpenBatchPlan) return null;
    try {
      return listBatchPlans(db, { sessionId: session.id })[0] ?? null;
    } catch {
      return null;
    }
  }, [db, session?.id, onOpenBatchPlan, refreshTick, liveTick]);

  const completion = useCompletion({
    text: field.before,
    setText: field.setBefore,
    sources: useCompletionSources(api, db, { extraSkills: BUILTIN_COMMANDS }),
    active: composing && field.atWordEnd,
  });

  const queueDisplayLines = useMemo(() => {
    if (!Array.isArray(queue) || queue.length === 0) return [];
    const out = [{ key: 'q-hdr', kind: 'header', text: `Queue (${queue.length} next — /queue rm <n> to cancel):` }];
    const shown = queue.slice(0, 3);
    shown.forEach((item, idx) => {
      const label = typeof item === 'string' ? item : item?.prompt ?? item?.text ?? item?.message ?? '';
      out.push({ key: `q-${idx}`, kind: 'item', index: idx, text: truncateText(label, Math.max(8, width - 18)) });
    });
    if (queue.length > shown.length) {
      out.push({ key: 'q-more', kind: 'more', text: `… +${queue.length - shown.length} more (/queue)` });
    }
    return out;
  }, [queue, width]);

  const paneHeight = Math.max(1, height);
  const composerInnerWidth = Math.max(12, width - 6);
  const hintLines =
    composing || draft
      ? null
      : wrapComposerText(
          isLive
            ? 'Press i to redirect · /queue to queue · /stop · h back'
            : 'Press i to type · / skills · @ mentions · Ctrl+V paste · h back',
          composerInnerWidth,
        );
  const composerHeight = Math.min(8, Math.max(3, (hintLines?.length ?? field.rowCount) + 2));
  const visibleComposerLines = hintLines ?? field.lines(composing, composerHeight - 2);

  const headerHeight = 4;
  const transcriptRoom = paneHeight - headerHeight - composerHeight - queueDisplayLines.length - 2;
  const popupLines = completion.lines(width - 4, transcriptRoom - 2);
  const transcriptHeight = Math.max(2, transcriptRoom - popupLines.length);
  const transcriptContentWidth = Math.max(20, width - 4);

  const submitDraft = (rawText) => {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed || typeof onSend !== 'function') {
      field.setText('');
      setScrollOffset(0);
      setComposing(false);
      return;
    }
    const cmd = session?.id ? parseChatCommand(trimmed) : null;
    const optimisticText = !cmd ? trimmed : cmd.type === 'queue-add' && !isLive ? cmd.prompt : null;
    const optimisticTurn = optimisticText
      ? {
          id: `pending-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          role: 'user',
          text: optimisticText,
          afterIndex: dbTurns.length,
        }
      : null;
    if (optimisticTurn) {
      setPendingTurns((prev) => [...prev, optimisticTurn]);
      setOptimisticLive({ startedAt: new Date().toISOString() });
    }
    field.setText('');
    setScrollOffset(0);
    setComposing(false);

    void Promise.resolve(onSend(trimmed, session))
      .then((res) => {
        if (Array.isArray(res?.queue)) {
          setQueue(res.queue);
        }
        if (res?.ok === false) {
          setOptimisticLive(null);
          if (optimisticTurn) {
            setPendingTurns((prev) => prev.filter((p) => p !== optimisticTurn));
          }
          if (res.restoreDraft !== false) {
            field.setText(trimmed);
          }
        } else if (res?.queued && optimisticTurn) {
          setOptimisticLive(null);
          setPendingTurns((prev) => prev.filter((p) => p !== optimisticTurn));
        }
        setLiveTick((t) => t + 1);
      })
      .catch((err) => {
        setOptimisticLive(null);
        if (optimisticTurn) {
          setPendingTurns((prev) => prev.filter((p) => p !== optimisticTurn));
        }
        field.setText(trimmed);
        onStatus?.(err?.message || 'Send failed');
      });
  };

  const liveStartedAt = optimisticLive?.startedAt ?? activity?.startedAt ?? session?.updatedAt ?? session?.createdAt ?? null;
  const effectiveActivity = isLive
    ? activity
      ? { ...activity, notes, steps }
      : { _noActivity: true, startedAt: liveStartedAt, notes, steps }
    : null;
  const liveHealth = isLive ? evaluateLiveHealth(effectiveActivity, { nowMs, fallbackStartedAt: liveStartedAt }) : null;
  const hasExpandableLogs = Boolean(
    isLive && isSidecar(effectiveActivity) && Array.isArray(effectiveActivity?.logs) && effectiveActivity.logs.length > COMPACT_LOG_LINES,
  );

  const transcriptLines = useMemo(
    () => buildTranscriptLines(turns, transcriptContentWidth, effectiveActivity, { nowMs, showAllLogs }),
    [turns, transcriptContentWidth, effectiveActivity, nowMs, showAllLogs],
  );

  const maxScroll = Math.max(0, transcriptLines.length - transcriptHeight);
  const effectiveScroll = Math.max(0, Math.min(scrollOffset, maxScroll));
  const endLine = Math.max(0, transcriptLines.length - effectiveScroll);
  const startLine = Math.max(0, endLine - transcriptHeight);
  const visibleTranscript = transcriptLines.slice(startLine, endLine);

  useInput(
    (input, key) => {
      if (isPaletteToggleKey(input, key)) return;
      const pageStep = Math.max(1, Math.floor(transcriptHeight / 2));

      if (key.pageUp || (key.ctrl && input === 'u')) {
        setScrollOffset((prev) => Math.min(maxScroll, prev + pageStep));
        return;
      }
      if (key.pageDown || (key.ctrl && input === 'd')) {
        setScrollOffset((prev) => Math.max(0, prev - pageStep));
        return;
      }

      if (key.ctrl && input === 'y') {
        const reply = lastAssistantReply(turns);
        // OSC 52: the terminal sets the clipboard itself, so no subprocess is spawned.
        if (reply) stdout.write(osc52Copy(reply));
        onStatus?.(reply ? `Copied last reply (${reply.length} chars)` : 'No assistant reply to copy');
        return;
      }

      if (composing) {
        if (completion.handleKey(input, key)) return;
        if (key.escape) {
          setComposing(false);
          return;
        }
        if (
          isPasteShortcut(input, key) ||
          (key.ctrl && input === 'v') ||
          (key.meta && (input === 'v' || input === 'V'))
        ) {
          onStatus?.('Pasting from clipboard…');
          void handleClipboardPaste({ currentText: field.before, api, workspace })
            .then((res) => {
              if (res?.nextText !== undefined) field.setBefore(res.nextText);
              if (res?.status) onStatus?.(res.status);
            })
            .catch((err) => {
              onStatus?.(err?.message || 'Clipboard paste failed');
            });
          return;
        }
        if ((key.return && (key.shift || key.meta)) || (key.ctrl && input === 'j')) {
          field.insert('\n');
          return;
        }
        if (key.return) {
          submitDraft(draft);
          return;
        }
        if (field.handleKey(input, key)) return;
        if (input && !key.ctrl && !key.meta && input !== '\x0b') {
          if (
            input.length > 1 &&
            (extractLocalImagePath(input) || shouldOffloadPaste(draft.length, input))
          ) {
            void handlePastedText({ text: input, currentText: field.before, api, workspace })
              .then((res) => {
                if (res?.nextText !== undefined) field.setBefore(res.nextText);
                if (res?.status) onStatus?.(res.status);
              })
              .catch((err) => {
                onStatus?.(err?.message || 'Paste failed');
              });
          } else {
            field.insert(input);
          }
        }
        return;
      }
      if (key.ctrl || (key.meta && !key.escape)) return;

      if (input === 'i' || input === 'c') {
        setComposing(true);
        return;
      }
      if (input === '/' || input === '@') {
        field.setText(draft === '' || /\s$/.test(draft) ? draft + input : `${draft} ${input}`);
        setComposing(true);
        return;
      }
      if (input === 'b' && batchPlan) {
        onOpenBatchPlan(session.id);
        return;
      }
      if (input === 'L' && isLive) {
        setShowAllLogs((prev) => !prev);
        return;
      }

      if (key.return) {
        const trimmed = draft.trim();
        if (trimmed && typeof onSend === 'function') {
          submitDraft(trimmed);
        } else {
          setComposing(true);
        }
        return;
      }

      if (isFocused && (input === 'h' || key.leftArrow || key.escape)) {
        onExitFocus?.();
        return;
      }

      if (input === 'u' || (isFocused && (key.upArrow || input === 'k'))) {
        setScrollOffset((prev) => Math.min(maxScroll, prev + (input === 'u' ? pageStep : 1)));
      } else if (input === 'd' || (isFocused && (key.downArrow || input === 'j'))) {
        setScrollOffset((prev) => Math.max(0, prev - (input === 'd' ? pageStep : 1)));
      } else if (input === 'g') {
        setScrollOffset(maxScroll);
      } else if (input === 'G') {
        setScrollOffset(0);
      }
    },
    { isActive: isInputActive && (isFocused || composing) },
  );

  const displayStatus = isLive ? 'running' : effectiveStatus;
  const sessionElapsed = isLive ? (liveHealth?.elapsedLabel || sessionAge(session)) : sessionAge(session);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height: paneHeight,
      overflow: 'hidden',
      borderStyle: 'round',
      borderColor: isFocused || composing ? THEME.activeBorder : THEME.border,
      paddingX: 1,
      justifyContent: 'space-between',
    },
    session
      ? h(
          Box,
          { flexDirection: 'column', overflow: 'hidden' },
          h(
            Box,
            { gap: 1, height: 1, overflow: 'hidden', justifyContent: 'space-between' },
            h(
              Box,
              { gap: 1, flexShrink: 1, overflow: 'hidden' },
              h(
                Text,
                { color: THEME.textMuted, wrap: 'truncate-end' },
                session.model ? `${session.engine || 'cli'} · ${session.model}` : session.engine || 'cli',
              ),
              session.project
                ? h(Text, { color: THEME.accent, wrap: 'truncate-end' }, `@${session.project}`)
                : h(Text, { color: THEME.textDim, wrap: 'truncate-end' }, 'General'),
              session.goalId
                ? h(Text, { color: THEME.textSecondary, wrap: 'truncate-end' }, `Goal #${session.goalId}`)
                : null,
            ),
            h(
              Box,
              { flexShrink: 0 },
              h(
                Text,
                { wrap: 'truncate-end' },
                h(Text, { color: statusColor(displayStatus), bold: true }, statusSymbol(displayStatus)),
                h(Text, { color: statusColor(displayStatus) }, ` ${statusLabel(displayStatus)}`),
                sessionElapsed ? h(Text, { color: THEME.textDim }, ` · ${sessionElapsed}`) : null,
                isLive && liveHealth?.state === 'stalled' && liveHealth.silentLabel
                  ? h(Text, { color: THEME.warning, bold: true }, ` · ⚠ stalled ${liveHealth.silentLabel}`)
                  : isLive && liveHealth?.state === 'quiet' && liveHealth.silentLabel
                    ? h(Text, { color: THEME.textDim }, ` · quiet ${liveHealth.silentLabel}`)
                    : null,
              ),
            ),
          ),
          h(Text, { bold: true, color: THEME.text, wrap: 'truncate-end' }, truncateText(session.title || session.id, width - 4)),
          h(
            Box,
            { justifyContent: 'space-between', gap: 1 },
            h(
              Box,
              { flexShrink: 0 },
              h(Text, { color: THEME.textSecondary }, `Transcript (${turns.length} turns)`),
            ),
            h(
              Text,
              { color: THEME.textDim, wrap: 'truncate-end' },
              composing
                ? isLive
                  ? 'Enter redirects · /queue to queue · Esc done'
                  : '←/→ ↑/↓ Home/End: move cursor'
                : effectiveScroll > 0
                  ? `+${effectiveScroll} lines · PgUp/PgDn`
                  : hasExpandableLogs || showAllLogs
                    ? `L:${showAllLogs ? 'compact' : 'logs'} · PgUp/PgDn · ^Y copy · h back`
                    : 'PgUp/PgDn · ^Y copy · h back',
            ),
          ),
          batchPlan
            ? h(
                Text,
                { bold: true, color: THEME.warning, wrap: 'truncate-end' },
                `Batch plan ready (${batchPlan.tasks.length} tasks) · b: review & launch`,
              )
            : h(Text, { color: THEME.border, wrap: 'truncate-end' }, '─'.repeat(Math.max(10, width - 4))),
          h(
            Box,
            { flexDirection: 'column', height: transcriptHeight, overflow: 'hidden' },
            visibleTranscript.length === 0
              ? h(Text, { color: THEME.textDim }, 'No turns recorded yet.')
              : visibleTranscript.map((line) =>
                  h(
                    Text,
                    {
                      key: line.key,
                      wrap: 'truncate-end',
                      dimColor: Boolean(line.dim),
                      color: line.textColor ?? (line.dim ? THEME.textDim : THEME.text),
                    },
                    h(Text, { bold: line.isHeader, color: line.roleColor }, line.spinner ? h(Spinner) : line.roleLabel),
                    line.text,
                  ),
                ),
          ),
        )
      : h(
          Box,
          { flexDirection: 'column', height: Math.max(1, paneHeight - composerHeight - 2), overflow: 'hidden' },
          h(Text, { color: THEME.textMuted }, emptyMessage),
        ),
    h(SuggestionList, { lines: popupLines }),
    queueDisplayLines.length > 0
      ? h(
          Box,
          { flexDirection: 'column', flexShrink: 0, overflow: 'hidden' },
          queueDisplayLines.map((line) =>
            line.kind === 'item'
              ? h(
                  Text,
                  { key: line.key, wrap: 'truncate-end', color: THEME.text },
                  h(Text, { color: THEME.warning }, `queued [${line.index}] `),
                  line.text,
                )
              : h(
                  Text,
                  {
                    key: line.key,
                    wrap: 'truncate-end',
                    color: line.kind === 'header' ? THEME.accent : THEME.textDim,
                  },
                  line.text,
                ),
          ),
        )
      : null,
    h(
      Box,
      {
        flexDirection: 'column',
        borderStyle: 'round',
        borderColor: composing ? THEME.accent : THEME.border,
        paddingX: 1,
        height: composerHeight,
        flexShrink: 0,
        overflow: 'hidden',
      },
      visibleComposerLines.map((lineText, idx) =>
        h(
          Text,
          { key: `comp-${idx}`, wrap: 'truncate-end', color: composing ? THEME.text : THEME.textDim },
          lineText,
        ),
      ),
    ),
  );
}

export function SessionsView({
  db,
  workspace = null,
  api = null,
  sessions = [],
  selectedIndex = 0,
  onSelect,
  onSend,
  onStatus = null,
  onNewSession,
  onInputCapture,
  width = 100,
  height = 24,
}) {
  const safeSessions = Array.isArray(sessions) ? sessions : [];
  const clampedIndex =
    safeSessions.length > 0 ? Math.max(0, Math.min(selectedIndex, safeSessions.length - 1)) : -1;
  const selectedSession = clampedIndex >= 0 ? safeSessions[clampedIndex] : null;
  const [focusPane, setFocusPane] = useState('left');
  const [composingChild, setComposingChild] = useState(false);

  const handleChildCapture = useMemo(
    () => (capturing) => {
      setComposingChild(capturing);
      onInputCapture?.(capturing);
    },
    [onInputCapture],
  );

  const { rows: groupedRows, navOrder } = useMemo(
    () => groupSessionsByProject(safeSessions),
    [safeSessions],
  );

  const leftWidth = Math.max(28, Math.floor(width * 0.36));
  const rightWidth = Math.max(32, width - leftWidth);
  const paneHeight = Math.max(10, height);

  const moveSelection = (delta) => {
    if (navOrder.length === 0) return;
    const currentNavPos = navOrder.findIndex((item) => item.index === clampedIndex);
    const basePos = currentNavPos >= 0 ? currentNavPos : 0;
    const nextPos = Math.max(0, Math.min(navOrder.length - 1, basePos + delta));
    const nextItem = navOrder[nextPos];
    if (nextItem && typeof onSelect === 'function') {
      onSelect(nextItem.index, nextItem.session);
    }
  };

  useInput(
    (input, key) => {
      if (key.ctrl || (key.meta && !key.escape) || input === '\x0b') return;
      if (input === 'n') {
        if (typeof onNewSession === 'function') {
          onNewSession();
        }
        return;
      }
      if (input === 'l' || key.rightArrow) {
        setFocusPane('right');
        return;
      }
      if (key.downArrow || input === 'j') {
        moveSelection(1);
      } else if (key.upArrow || input === 'k') {
        moveSelection(-1);
      }
    },
    { isActive: focusPane === 'left' && !composingChild },
  );

  const leftVisibleCount = Math.max(4, paneHeight - 2);
  const selectedRowPos = groupedRows.findIndex(
    (r) => r.type === 'session' && r.index === clampedIndex,
  );
  const leftStart =
    selectedRowPos >= 0
      ? Math.max(
          0,
          Math.min(
            selectedRowPos - Math.floor(leftVisibleCount / 2),
            groupedRows.length - leftVisibleCount,
          ),
        )
      : 0;
  const visibleLeftRows = groupedRows.slice(leftStart, leftStart + leftVisibleCount);
  // Borders (2) + paddingX (2 each side) leave this much usable row width.
  const leftInnerWidth = Math.max(8, leftWidth - 6);

  return h(
    Box,
    { flexDirection: 'row', width, height: paneHeight },
    h(
      Box,
      {
        flexDirection: 'column',
        width: leftWidth,
        height: paneHeight,
        borderStyle: 'round',
        borderColor: focusPane === 'left' && !composingChild ? THEME.activeBorder : THEME.border,
        paddingX: 2,
        overflow: 'hidden',
      },
      groupedRows.length === 0
        ? h(Text, { color: THEME.textDim }, 'No sessions. Press n for new.')
        : visibleLeftRows.map((row, idx) => {
            if (row.type === 'header') {
              return h(
                Text,
                {
                  key: `hdr-${row.project}-${leftStart + idx}`,
                  bold: true,
                  color: THEME.accent,
                  wrap: 'truncate-end',
                },
                truncateText(
                  `${row.project === 'General' ? 'General' : `@${row.project}`} (${row.count})`,
                  leftInnerWidth,
                ),
              );
            }
            const s = row.session;
            const isSelected = row.index === clampedIndex;
            const statusText = `${statusSymbol(s.status)} ${sessionAge(s)}`.trim();
            const modelText = truncateText(s.model || '', 12);
            // Keep the title, marker and right-hand metadata on one line without wrapping.
            const titleMax = Math.max(
              4,
              leftInnerWidth - 2 - (modelText ? modelText.length + 1 : 0) - statusText.length - 1,
            );
            const titleText = truncateText(s.shortTitle || s.title || s.id, titleMax);
            const rowBg = isSelected ? THEME.activeFill : undefined;
            return h(
              Box,
              {
                key: s.id ?? `sess-${row.index}`,
                flexDirection: 'row',
                justifyContent: 'space-between',
                height: 1,
                overflow: 'hidden',
              },
              h(
                Box,
                { flexGrow: 1, flexShrink: 1, overflow: 'hidden' },
                h(
                  Text,
                  {
                    bold: isSelected,
                    color: isSelected ? THEME.activeText : THEME.text,
                    backgroundColor: rowBg,
                    wrap: 'truncate-end',
                  },
                  h(Text, { color: isSelected ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
                  titleText,
                ),
              ),
              h(
                Box,
                { flexShrink: 0 },
                h(
                  Text,
                  { backgroundColor: rowBg, wrap: 'truncate-end' },
                  modelText ? h(Text, { color: THEME.textMuted }, `${modelText} `) : null,
                  h(Text, { color: statusColor(s.status), bold: isSelected }, statusText),
                ),
              ),
            );
          }),
    ),
    h(SessionChatPane, {
      db,
      workspace,
      api,
      session: selectedSession,
      onSend,
      onStatus,
      onInputCapture: handleChildCapture,
      isFocused: focusPane === 'right',
      isInputActive: true,
      onExitFocus: () => setFocusPane('left'),
      width: rightWidth,
      height: paneHeight,
    }),
  );
}

export default SessionsView;

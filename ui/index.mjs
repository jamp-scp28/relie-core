import { basename } from 'node:path';
import React, { createElement as h, useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text, render, useApp, useInput, useStdout } from 'ink';
import { getDataVersion } from '../src/infra/db/mod.mjs';
import { listGoals } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, ensureLoopsSchema, getGoalLoop } from '../src/infra/db/loops.mjs';
import { getSession, listSessions } from '../src/infra/db/sessions.mjs';
import { listProposals } from '../src/infra/db/board.mjs';
import { listPendingApprovals } from '../src/infra/approvals-store.mjs';
import { parseChatCommand } from '../src/app/chat.mjs';
import { loopStatus } from '../src/app/loop-status.mjs';
import { listBatchPlans } from '../src/app/batch-draft.mjs';
import { createSeenStore, defaultSeenPath } from '../src/app/seen.mjs';
import { createPinsStore, defaultPinsPath } from '../src/app/pins.mjs';
import { connectApi } from '../src/infra/standalone-api.mjs';
import { GoalsView } from './views/goals.mjs';
import { ConfigView } from './views/config.mjs';
import { FilesView } from './views/files.mjs';
import { ApprovalsView } from './views/approvals.mjs';
import { BatchView } from './views/batch.mjs';
import {
  PaletteView,
  buildCommandPaletteItems,
  buildPaletteActionItems,
  isPaletteSecondaryKey,
  isPaletteToggleKey,
} from './views/palette.mjs';
import { BORDERS, SPACING, STATUS_GLYPHS, THEME, statusColor } from './theme.mjs';
import { RESET_KEY_MODES } from '../src/app/input.mjs';

export const TABS = Object.freeze(['goals', 'config', 'files']);

const HELP_SECTIONS = Object.freeze([
  {
    title: 'Global',
    entries: [
      ['1-3 / Tab', 'goals · config · files'],
      ['A / B', 'approvals / batches'],
      ['Ctrl+K / :', 'command palette'],
      ['0 / r', 'MAIN goal · refresh'],
      ['? / q', 'help · quit'],
    ],
  },
  {
    title: 'Goals list',
    entries: [
      ['j/k', 'move selection'],
      ['Enter', 'open goal'],
      ['l / →', 'focus goal pane'],
      ['p / s', 'project / status'],
      ['c', 'clear filters'],
      ['g / m', 'group · sessions list'],
      ['z', 'collapse pane'],
      ['n / S', 'new goal / session'],
      ['P', 'pin goal to MAIN'],
    ],
  },
  {
    title: 'Goal overview',
    entries: [
      ['1-5', 'overview · batches · notes · gates · tasks'],
      ['j/k', 'hop gates / sessions'],
      ['Enter / v', 'open chat'],
      ['x', 'dismiss session / gate'],
      ['n / S', 'launch session'],
      ['a', 'approve gate / autopilot'],
      ['u', 'pause / resume goal'],
      ['y / X', 'run / dismiss pending'],
      ['d / x', 'done / drop (y)'],
      ['r', 'reopen closed goal'],
      ['e / R', 'done when / rules'],
      ['P / L', 'pin / attach loop'],
      ['w', 'open batch plan'],
      ['h / Esc', 'back to list'],
    ],
  },
]);

function HelpSection({ section, width }) {
  return h(
    Box,
    { flexDirection: 'column', width, overflow: 'hidden' },
    h(Text, { bold: true, color: THEME.accent, wrap: 'truncate-end' }, section.title),
    section.entries.map(([key, label]) =>
      h(
        Text,
        { key: `${key}:${label}`, wrap: 'wrap' },
        h(Text, { color: THEME.accent, bold: true }, key.padEnd(10)),
        h(Text, { color: THEME.textDim }, label),
      ),
    ),
  );
}

function HelpView({ onClose, onQuit, width = 80, height = 20 }) {
  // The overlay owns input while it is visible; the shell's key handler is paused.
  useInput((input, key) => {
    if (key.ctrl || (key.meta && !key.escape) || input === '\x0b') return;
    if (input === 'q') {
      onQuit?.();
      return;
    }
    if (key.escape || input === '?') onClose?.();
  });

  const innerWidth = Math.max(20, width - 4);
  const twoColumns = innerWidth >= 76;
  const columnWidth = twoColumns ? Math.floor((innerWidth - SPACING.gap) / 2) : innerWidth;
  // The section list is too wide for a 37-col column, so abbreviate it there.
  const sections =
    columnWidth < 50
      ? HELP_SECTIONS.map((section) => ({
          ...section,
          entries: section.entries.map(([key, label]) =>
            key === '1-5' ? [key, 'overview → tasks'] : [key, label],
          ),
        }))
      : HELP_SECTIONS;
  const leftSections = twoColumns ? sections.slice(0, 2) : sections;
  const rightSections = twoColumns ? sections.slice(2) : [];

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      overflow: 'hidden',
      borderStyle: 'round',
      borderColor: THEME.accent,
      paddingX: SPACING.panelPaddingX,
    },
    h(
      Box,
      { flexDirection: 'row', gap: SPACING.gap, flexShrink: 0 },
      h(
        Box,
        { flexDirection: 'column', width: columnWidth, overflow: 'hidden' },
        leftSections.map((section) => h(HelpSection, { key: section.title, section, width: columnWidth })),
      ),
      twoColumns
        ? h(
            Box,
            { flexDirection: 'column', width: columnWidth, overflow: 'hidden' },
            rightSections.map((section) => h(HelpSection, { key: section.title, section, width: columnWidth })),
          )
        : null,
    ),
    h(Text, { color: THEME.textDim, wrap: 'truncate-end' }, '? / Esc: close · q: quit'),
  );
}

function truncateText(str, max) {
  if (!str) return '';
  const single = String(str).replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  if (single.length <= max) return single;
  return max > 1 ? `${single.slice(0, max - 1)}…` : single.slice(0, max);
}

function safeReadApprovals(workspace) {
  if (!workspace) return [];
  try {
    return listPendingApprovals(workspace) ?? [];
  } catch {
    return [];
  }
}

function getDbSignature(db) {
  if (!db) return '';
  try {
    const row = db
      .prepare(
        `SELECT
          (SELECT IFNULL(MAX(id), 0) FROM turns) AS maxTurn,
          (SELECT IFNULL(MAX(updated_at), '') FROM sessions) AS maxSessUpd,
          (SELECT COUNT(*) FROM sessions) AS sessCount,
          (SELECT COUNT(*) FROM proposals) AS propCount,
          (SELECT IFNULL(MAX(id), 0) FROM goal_events) AS maxEvent,
          (SELECT COUNT(*) FROM goals) AS goalCount`,
      )
      .get();
    return `${row?.maxTurn ?? 0}:${row?.maxSessUpd ?? ''}:${row?.sessCount ?? 0}:${row?.propCount ?? 0}:${row?.maxEvent ?? 0}:${row?.goalCount ?? 0}`;
  } catch {
    return '';
  }
}

function loadSnapshot(db, workspace) {
  return {
    goals: db ? listGoals(db) : [],
    sessions: db ? listSessions(db, { open: true, limit: 50 }) : [],
    proposals: db ? listProposals(db) : [],
    approvals: safeReadApprovals(workspace),
    batchPlans: db ? listBatchPlans(db).length : 0,
  };
}

function Header({ workspace, tab, overlay, mode, counts, cols }) {
  const showWorkspace = cols >= 120 && workspace;
  // Only non-zero counts are worth the space; zeros are dropped so the status fits at 80 cols.
  const statusItems = [
    { key: 'working', label: 'working', count: counts.working ?? 0 },
    { key: 'waiting', label: 'waiting', count: counts.waiting ?? 0 },
    { key: 'open', label: 'open', count: counts.open ?? 0 },
    { key: 'blocked', label: 'blocked', count: counts.blocked ?? 0 },
  ].filter((item) => item.count > 0);

  // Four header densities: full labels + counts, labels only, bare keys, then numbers only.
  const wide = cols >= 80;
  const mid = cols >= 66;
  const tiny = cols < 32;
  const tabLabels = TABS.map((t, i) => {
    if (tiny) return `${i + 1}`;
    if (!wide) return mid ? ` ${i + 1}:${t} ` : `${i + 1}:${t}`;
    const count = t === 'goals' ? counts.goals : null;
    return count != null ? ` ${i + 1}:${t} (${count}) ` : ` ${i + 1}:${t} `;
  });
  const approvalsLabel = wide
    ? ` A:approvals (${counts.approvals}) `
    : mid
      ? ' A:approvals '
      : 'A';
  const plans = counts.batchPlans ?? 0;
  const batchesLabel = wide
    ? plans > 0
      ? ` B:batches (${plans} to launch) `
      : ' B:batches '
    : mid
      ? ' B:batches '
      : 'B';

  // Keep the tabs readable on narrow terminals: drop the brand for status, then status, then the gaps.
  const nav = [...tabLabels, '│', approvalsLabel, batchesLabel];
  const widthOf = (parts) => parts.join(' ').length;
  const statusLabels = statusItems.map((item) => `${STATUS_GLYPHS[item.key] ?? '·'}${item.count}`);
  const hasStatus = statusLabels.length > 0;
  let showStatus = false;
  let showBrand = false;
  if (hasStatus && widthOf(['relie-ui', ...nav, ...statusLabels]) <= cols) {
    showStatus = true;
    showBrand = true;
  } else if (hasStatus && widthOf([...nav, ...statusLabels]) <= cols) {
    // Drop the brand before dropping useful counts.
    showStatus = true;
  } else {
    showBrand = widthOf(['relie-ui', ...nav]) <= cols;
  }
  const gap = widthOf(nav) <= cols ? SPACING.gap : 0;

  return h(
    Box,
    {
      width: cols,
      justifyContent: 'center',
      marginBottom: SPACING.xs,
    },
    h(
      Box,
      { gap },
      showBrand ? h(Text, { bold: true, color: THEME.accent, wrap: 'truncate-end' }, 'relie-ui') : null,
      TABS.map((t, i) => {
        const active = !overlay && t === tab;
        return h(
          Text,
          {
            key: t,
            bold: active,
            color: active ? THEME.accent : THEME.textDim,
            backgroundColor: active ? THEME.activeFill : undefined,
            wrap: 'truncate-end',
          },
          tabLabels[i],
        );
      }),
      h(Text, { color: THEME.border }, '│'),
      h(
        Text,
        {
          bold: overlay === 'approvals' || counts.approvals > 0,
          color: overlay === 'approvals' || counts.approvals > 0 ? THEME.warning : THEME.textDim,
          backgroundColor: overlay === 'approvals' ? THEME.activeFill : undefined,
          wrap: 'truncate-end',
        },
        approvalsLabel,
      ),
      h(
        Text,
        {
          bold: overlay === 'batch' || plans > 0,
          color: plans > 0 ? THEME.warning : overlay === 'batch' ? THEME.accent : THEME.textDim,
          backgroundColor: overlay === 'batch' ? THEME.activeFill : undefined,
          wrap: 'truncate-end',
        },
        batchesLabel,
      ),
      // One status line: the per-status glyphs stay coloured but are grouped
      // into a single text run so the header never renders duplicate fragments.
      showStatus
        ? h(
            Text,
            { wrap: 'truncate-end' },
            statusItems.map((item, i) =>
              h(
                Text,
                { key: item.key, color: statusColor(item.key) },
                `${i > 0 ? ' ' : ''}${statusLabels[i]}`,
              ),
            ),
          )
        : null,
      showWorkspace
        ? h(Text, { color: THEME.textDim, wrap: 'truncate-end' }, `${mode}:${truncateText(workspace, 16)}`)
        : null,
    ),
  );
}

function CockpitApp({
  db,
  workspace,
  initialTab = 'goals',
  mode = 'standalone',
  api = null,
  seenFile = null,
  pinsFile = null,
}) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [dims, setDims] = useState(() => ({
    cols: stdout?.columns ?? 100,
    rows: stdout?.rows ?? 28,
  }));

  useEffect(() => {
    if (!stdout?.on) return undefined;
    const onResize = () => {
      setDims({
        cols: stdout.columns ?? 100,
        rows: stdout.rows ?? 28,
      });
    };
    stdout.on('resize', onResize);
    return () => {
      stdout.off?.('resize', onResize);
    };
  }, [stdout]);

  const cols = dims.cols;
  const rows = dims.rows;

  const [tab, setTab] = useState(TABS.includes(initialTab) ? initialTab : 'goals');
  const [overlay, setOverlay] = useState(null);
  const [planSessionId, setPlanSessionId] = useState(null);
  const [inputCaptured, setInputCaptured] = useState(false);
  const [goalRightFocused, setGoalRightFocused] = useState(false);
  const [selected, setSelected] = useState({ goals: 0, sessions: 0 });
  const [activeSessionId, setActiveSessionId] = useState(null);
  const [data, setData] = useState(() => loadSnapshot(db, workspace));
  const [version, setVersion] = useState(() => (db ? getDataVersion(db) : 0));
  const [dbSig, setDbSig] = useState(() => getDbSignature(db));
  const [refreshTick, setRefreshTick] = useState(0);
  const [seenTick, setSeenTick] = useState(0);
  const [pinsTick, setPinsTick] = useState(0);
  const [jumpGoalRequest, setJumpGoalRequest] = useState(null);
  const [currentGoal, setCurrentGoal] = useState(null);
  const [commandRequest, setCommandRequest] = useState(null);
  const [lastPinnedJumpIdx, setLastPinnedJumpIdx] = useState(-1);
  const [statusMessage, setStatusMessage] = useState('');
  const [models, setModels] = useState(null);

  const seenStore = useMemo(() => createSeenStore({ file: seenFile ?? null }), [seenFile]);
  const pinsStore = useMemo(() => createPinsStore({ file: pinsFile ?? null }), [pinsFile]);
  const pinnedGoalIds = useMemo(() => pinsStore.ids(), [pinsStore, pinsTick]);
  const isUnseen = useCallback((s) => seenStore.isUnseen(s), [seenStore, seenTick]);
  const markSeen = useCallback(
    (s) => {
      if (!s?.id) return;
      seenStore.markSeen(s);
      setSeenTick((t) => t + 1);
    },
    [seenStore],
  );

  useEffect(() => {
    if (pinsStore.pruneClosed(data.goals)) {
      setPinsTick((t) => t + 1);
    }
  }, [pinsStore, data.goals]);

  const handleTogglePin = useCallback(
    (goal) => {
      if (!goal?.id) return;
      const res = pinsStore.toggle(goal.id);
      setPinsTick((t) => t + 1);
      if (res.action === 'pinned') {
        setStatusMessage(`Pinned goal #${goal.id} to MAIN.`);
      } else if (res.action === 'unpinned') {
        setStatusMessage(`Unpinned goal #${goal.id} from MAIN.`);
      }
    },
    [pinsStore],
  );

  const handleJumpToPinned = useCallback(() => {
    const activePinned = pinnedGoalIds
      .map((id) => data.goals.find((g) => Number(g.id) === Number(id)))
      .filter(Boolean);
    if (activePinned.length === 0) {
      setStatusMessage('No pinned MAIN goals yet. Press P on a goal to pin it.');
      return;
    }
    const nextIdx = (lastPinnedJumpIdx + 1) % activePinned.length;
    const target = activePinned[nextIdx];
    setLastPinnedJumpIdx(nextIdx);
    pinsStore.markVisited(target.id);
    setPinsTick((t) => t + 1);
    setActiveSessionId(null);
    setTab('goals');
    setJumpGoalRequest({ goalId: target.id, seq: Date.now() + Math.random() });

    const goalSessions = data.sessions.filter((s) => Number(s.goalId) === Number(target.id));
    const unseenFinished = goalSessions.filter((s) => isUnseen(s)).length;
    const summaryParts = [];
    if (target.liveSessions > 0) summaryParts.push(`${target.liveSessions} live`);
    if (target.gates > 0) summaryParts.push(`${target.gates} gate${target.gates === 1 ? '' : 's'}`);
    if (unseenFinished > 0) summaryParts.push(`${unseenFinished} finished`);
    const detail = summaryParts.length > 0 ? summaryParts.join(' · ') : target.status;
    setStatusMessage(`MAIN #${target.id}: ${detail}`);
  }, [pinnedGoalIds, data.goals, data.sessions, lastPinnedJumpIdx, pinsStore, isUnseen]);

  useEffect(() => {
    let cancelled = false;
    if (typeof api?.models === 'function') {
      Promise.resolve(api.models())
        .then((res) => {
          if (!cancelled && res) setModels(res);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [api]);

  const refresh = useCallback(() => {
    setData(loadSnapshot(db, workspace));
    if (db) {
      setVersion(getDataVersion(db));
      setDbSig(getDbSignature(db));
    }
    setRefreshTick((t) => t + 1);
  }, [db, workspace]);

  useEffect(() => {
    if (!db) return undefined;
    const timer = setInterval(() => {
      try {
        const nextVer = getDataVersion(db);
        const nextSig = getDbSignature(db);
        const nextApprovals = safeReadApprovals(workspace);
        if (nextVer !== version || nextSig !== dbSig || nextApprovals.length !== data.approvals.length) {
          setVersion(nextVer);
          setDbSig(nextSig);
          setData(loadSnapshot(db, workspace));
          setRefreshTick((t) => t + 1);
        }
      } catch {
        // Keep UI alive if DB is briefly busy
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [db, workspace, version, dbSig, data.approvals.length]);

  const runApiAction = useCallback(
    async (fn, successMsg) => {
      if (!api) {
        setStatusMessage('API unavailable in this mode.');
        return;
      }
      try {
        await fn(api);
        if (successMsg) setStatusMessage(successMsg);
        refresh();
      } catch (err) {
        setStatusMessage(err?.message || 'Action failed');
      }
    },
    [api, refresh],
  );

  const handleGoalAction = useCallback(
    async (action, goal) => {
      if (!goal) return;
      if (action === 'done') {
        await runApiAction((a) => a.updateGoal(goal.id, { status: 'done' }), `Goal #${goal.id} marked done.`);
      } else if (action === 'drop') {
        await runApiAction((a) => a.updateGoal(goal.id, { status: 'dropped' }), `Goal #${goal.id} dropped.`);
      } else if (action === 'resume') {
        let note = '';
        await runApiAction(async (a) => {
          const res = await a.resumeGoal(goal.id);
          const status = loopStatus({ db, workspace, goal: res?.goal ?? goal });
          // The batch outcome explains why the loop goes on (or still can't).
          note = `Goal #${goal.id} resumed. ${res?.batch?.message ? `${res.batch.message}. ` : ''}${status?.text ?? ''}`;
        });
        if (note) setStatusMessage(note);
      } else if (action === 'pause') {
        await runApiAction((a) => a.pauseGoal(goal.id), `Goal #${goal.id} paused.`);
      } else if (action === 'run-pending') {
        await runApiAction(async (a) => {
          await a.resumeGoal(goal.id);
          await a.approveProposal(goal.pendingId);
        }, `Goal #${goal.id}: pending step started.`);
      } else if (action === 'dismiss-pending') {
        await runApiAction((a) => a.dismissProposal(goal.pendingId), `Goal #${goal.id}: pending item dismissed.`);
      } else if (action === 'reopen') {
        await runApiAction((a) => a.reopenGoal(goal.id, 'Reopened from relie-ui'), `Goal #${goal.id} reopened.`);
      } else if (action === 'toggle-autopilot') {
        await runApiAction(
          (a) => a.updateGoal(goal.id, { autopilot: !goal.autopilot }),
          `Goal #${goal.id} autopilot ${!goal.autopilot ? 'on' : 'off'}.`,
        );
      } else if (action === 'new-session') {
        await runApiAction(async (a) => {
          const created = await a.startForGoal(goal.id);
          if (created?.id) {
            markSeen(created);
            setActiveSessionId(created.id);
          }
          setTab('goals');
        }, `Started session for goal #${goal.id}.`);
      } else if (action === 'open-session') {
        if (goal?.id) {
          markSeen(goal);
          setActiveSessionId(goal.id);
          setTab('goals');
        }
      } else if (action === 'dismiss-session') {
        if (goal?.id) {
          await runApiAction((a) => a.closeSession(goal.id), `Session ${goal.id} dismissed.`);
        }
      } else if (action === 'approve-gate') {
        if (goal?.id) {
          await runApiAction((a) => a.approveProposal(goal.id), `Gate #${goal.id} approved.`);
        }
      } else if (action === 'dismiss-gate') {
        if (goal?.id) {
          await runApiAction((a) => a.dismissProposal(goal.id), `Gate #${goal.id} dismissed.`);
        }
      } else if (action === 'open') {
        const match = data.sessions.find((s) => s.goalId === goal.id);
        if (match) {
          markSeen(match);
          setActiveSessionId(match.id);
          setTab('goals');
        } else {
          setStatusMessage(`Goal #${goal.id}: ${goal.status}`);
        }
      } else if (action === 'set-done-when') {
        await runApiAction(
          (a) => a.updateGoal(goal.id, { doneWhen: goal.doneWhen }),
          `Goal #${goal.id} "done when" saved.`,
        );
      } else if (action === 'set-rules') {
        await runApiAction(
          (a) => a.updateGoal(goal.id, { rules: goal.rules }),
          `Goal #${goal.id} orchestrator rules saved.`,
        );
      } else if (action === 'add-note') {
        setStatusMessage(`Use relie goal note ${goal.id} to add notes.`);
      } else if (action === 'loop-changed') {
        refresh();
      }
    },
    [runApiAction, data.sessions, markSeen, refresh],
  );

  const handleSessionSend = useCallback(
    async (text, session) => {
      const cmd = session?.id ? parseChatCommand(text) : null;
      if (cmd?.type === 'queue-usage') {
        setStatusMessage('Usage: /queue [<prompt> | rm <index>]');
        return { ok: true };
      }
      if (cmd?.type === 'goal-usage') {
        setStatusMessage('Usage: /goal <id> | none');
        return { ok: true };
      }
      if (cmd?.type === 'remember-usage') {
        setStatusMessage('Usage: /remember [--project <p>] [--repo <r>] [--kind <k>] <key>: <content>');
        return { ok: true };
      }
      if (cmd?.type === 'goal-show') {
        setStatusMessage(
          session?.goalId
            ? `Current goal: #${session.goalId} (use /goal <id> or /goal none)`
            : 'Usage: /goal <id> | none',
        );
        return { ok: true };
      }
      if (cmd?.type === 'approvals') {
        setOverlay('approvals');
        setStatusMessage('');
        return { ok: true };
      }

      if (!api || (typeof api.available === 'function' && !api.available())) {
        setStatusMessage('API unavailable in this mode.');
        return { ok: false, restoreDraft: !cmd || cmd.type === 'queue-add' || cmd.type === 'remember' };
      }

      const fetchQueue = async (id) => {
        if (typeof api.getQueue !== 'function') return [];
        try {
          const list = await api.getQueue(id);
          return Array.isArray(list) ? list : [];
        } catch {
          return [];
        }
      };

      try {
        if (!session?.id) {
          await api.createSession({ prompt: text });
          setStatusMessage('Session created.');
          refresh();
          return { ok: true };
        }

        const id = session.id;
        if (cmd) {
          if (cmd.type === 'stop') {
            await api.stopSession(id);
            setStatusMessage('Stopped current turn.');
            refresh();
            return { ok: true, queue: [] };
          }
          if (cmd.type === 'close') {
            await api.closeSession(id);
            setStatusMessage('Session closed.');
            refresh();
            return { ok: true, queue: [] };
          }
          if (cmd.type === 'queue-add') {
            await api.sendMessage(id, cmd.prompt, { queue: true });
            const nextQueue = await fetchQueue(id);
            setStatusMessage(nextQueue.length > 0 ? `Queued (#${nextQueue.length - 1} next).` : 'Message sent.');
            refresh();
            return { ok: true, queued: nextQueue.length > 0, queue: nextQueue };
          }
          if (cmd.type === 'queue-list') {
            const nextQueue = await fetchQueue(id);
            setStatusMessage(nextQueue.length > 0 ? `Queue (${nextQueue.length}).` : 'Queue is empty.');
            return { ok: true, queue: nextQueue };
          }
          if (cmd.type === 'queue-remove') {
            const nextQueue =
              typeof api.removeQueueItem === 'function' ? await api.removeQueueItem(id, cmd.index) : [];
            setStatusMessage(
              nextQueue.length > 0 ? `Removed #${cmd.index}; ${nextQueue.length} queued.` : 'Queue cleared.',
            );
            refresh();
            return { ok: true, queue: nextQueue };
          }
          if (cmd.type === 'goal-set') {
            await api.setSessionGoal(id, cmd.goalId);
            setStatusMessage(cmd.goalId != null ? `Linked to goal #${cmd.goalId}.` : 'Unlinked from goal.');
            refresh();
            return { ok: true };
          }
          if (cmd.type === 'remember') {
            if (typeof api.saveMemory !== 'function') {
              throw new Error('Memory saving is not supported by this connection');
            }
            const project = cmd.project ?? session.project ?? null;
            const repo = cmd.repo ?? session.repo ?? (session.dirs?.[0] ? basename(session.dirs[0]) : null);
            const kind = cmd.kind ?? null;
            await api.saveMemory({
              key: cmd.key,
              content: cmd.content,
              ...(project ? { project } : {}),
              ...(repo ? { repo } : {}),
              ...(kind ? { kind } : {}),
            });
            setStatusMessage(`Saved memory: ${cmd.key}.`);
            return { ok: true };
          }
        }

        // Normal message: immediately redirect if the agent is currently running.
        const freshStatus = db ? getSession(db, id)?.status ?? session.status : session.status;
        const isActive = freshStatus === 'running' || freshStatus === 'working';
        const canRedirect = isActive && typeof api.stopSession === 'function';
        if (canRedirect) {
          setStatusMessage('Redirecting…');
          await api.stopSession(id);
        }
        await api.sendMessage(id, text);
        const nextQueue = await fetchQueue(id);
        setStatusMessage(canRedirect ? 'Redirected.' : 'Message sent.');
        refresh();
        return { ok: true, redirected: canRedirect, queue: nextQueue };
      } catch (err) {
        setStatusMessage(err?.message || 'Action failed');
        return { ok: false, error: err, restoreDraft: !cmd || cmd.type === 'queue-add' || cmd.type === 'remember' };
      }
    },
    [api, db, refresh],
  );

  const handleCreateNew = useCallback(
    async ({ prompt = '', engine = null, project = null, model = null, loopId = null, isGoal = false, goalId = null } = {}) => {
      if (!goalId && !prompt) return;
      await runApiAction(
        async (a) => {
          const created = goalId
            ? await a.startForGoal(goalId, { prompt, engine, model })
            : await a.createSession({ prompt, engine, project, model, ...(loopId != null ? { loopId } : {}) });
          const createdGoalId = created?.raw?.goalId ?? null;
          if (!goalId && isGoal && loopId != null && createdGoalId != null && db) {
            try {
              ensureLoopsSchema(db);
              if (!getGoalLoop(db, createdGoalId)) {
                attachGoalLoop(db, { goalId: createdGoalId, templateId: loopId });
              }
            } catch {
              // Best-effort attach if API did not already persist it.
            }
          }
          if (created?.id) {
            markSeen(created);
            setActiveSessionId(created.id);
          }
          setTab('goals');
        },
        goalId
          ? `Started session for goal #${goalId}.`
          : isGoal
            ? loopId != null
              ? 'Goal created with loop pinned.'
              : 'Goal created and focused.'
            : 'Chat created and focused.',
      );
    },
    [runApiAction, markSeen, db],
  );

  const handleLaunchBatch = useCallback(
    async (payload) => {
      if (payload?.request) {
        // Errors go back to the draft so it stays open to retry.
        if (!api?.startBatch) throw new Error('Relie is not connected: cannot launch batches.');
        const created = await api.startBatch(payload.request);
        const id = created?.batch?.id ?? created?.id;
        setStatusMessage(id != null ? `Started batch #${id}.` : 'Started batch.');
        refresh();
        return;
      }
      if (!api?.startBatch || !payload?.batch) return;
      await runApiAction(
        (a) => a.startBatch({ goalId: payload.goalId ?? payload.batch.goalId, tasks: payload.batch.tasks ?? [] }),
        `Launched batch #${payload.batch.id}.`,
      );
    },
    [api, runApiAction, refresh],
  );

  const handleOpenBatchPlan = useCallback((sessionId) => {
    setPlanSessionId(sessionId);
    setOverlay('batch');
  }, []);

  const paletteActions = useMemo(
    () => buildPaletteActionItems({ tab, hasGoal: Boolean(currentGoal) }),
    [tab, currentGoal],
  );

  const paletteItems = useMemo(
    () => buildCommandPaletteItems({ goals: data.goals, sessions: data.sessions, actions: paletteActions }),
    [data.goals, data.sessions, paletteActions],
  );

  const handleCommandComplete = useCallback((seq) => {
    setCommandRequest((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handleJumpGoalComplete = useCallback((seq) => {
    setJumpGoalRequest((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handlePalettePick = useCallback(
    (item) => {
      setOverlay(null);
      if (!item) return;
      const id = String(item.id ?? '');
      if (item.kind === 'goal') {
        setTab('goals');
        setActiveSessionId(null);
        setJumpGoalRequest({ goalId: item.id, focusRight: true, seq: Date.now() + Math.random() });
        setStatusMessage(`Goal #${item.id}`);
        return;
      }
      if (item.kind === 'session') {
        markSeen(item.item ?? item);
        setTab('goals');
        setActiveSessionId(item.id);
        setStatusMessage(`Opened session ${item.label ?? item.id}.`);
        return;
      }
      if (id.startsWith('tab:')) {
        const next = id.slice(4);
        if (TABS.includes(next)) setTab(next);
        setStatusMessage('');
        return;
      }
      if (id === 'overlay:batches') {
        setPlanSessionId(null);
        setOverlay('batch');
        return;
      }
      if (id === 'overlay:approvals') {
        setOverlay('approvals');
        return;
      }
      if (id === 'action:help') {
        setOverlay('help');
        return;
      }
      if (id.startsWith('action:')) {
        const action = id.slice('action:'.length);
        setTab('goals');
        setCommandRequest({
          id: action === 'focus-left' || action === 'focus-right' ? `focus:${action.slice(6)}` : `goal:${action}`,
          seq: Date.now() + Math.random(),
        });
      }
    },
    [markSeen],
  );

  useInput(
    (input, key) => {
      if (isPaletteToggleKey(input, key) || (!inputCaptured && isPaletteSecondaryKey(input, key))) {
        setInputCaptured(false);
        setOverlay('palette');
        setStatusMessage('');
      }
    },
    { isActive: overlay !== 'palette' },
  );

  useInput(
    (input, key) => {
      if (input === 'q' || (key.ctrl && input === 'c')) {
        exit();
        return;
      }
      if (/^[1-3]$/.test(input) && !(tab === 'goals' && goalRightFocused)) {
        setTab(TABS[Number(input) - 1]);
        setStatusMessage('');
        return;
      }
      if (key.tab) {
        setTab((prev) => {
          const delta = key.shift ? -1 : 1;
          return TABS[(TABS.indexOf(prev) + delta + TABS.length) % TABS.length];
        });
        setStatusMessage('');
        return;
      }
      if (input === '0') {
        handleJumpToPinned();
        return;
      }
      if (input === 'A') {
        setOverlay('approvals');
        return;
      }
      if (input === 'B') {
        setPlanSessionId(null);
        setOverlay('batch');
        return;
      }
      if (input === '?') {
        setOverlay('help');
        return;
      }
      if (input === 'r') {
        refresh();
        setStatusMessage('Refreshed.');
        return;
      }
    },
    { isActive: !overlay && !inputCaptured },
  );

  // Keep rendered height strictly below stdout.rows - 1 so Ink's trailing
  // newline never touches the bottom terminal row (preventing Windows ConPTY
  // scroll/erase flicker) and Ink uses incremental log-update.
  const renderHeight = rows > 2 ? rows - 2 : 1;
  const bodyHeight = Math.max(1, renderHeight - 3);

  let body;
  if (overlay === 'palette') {
    body = h(PaletteView, {
      items: paletteItems,
      onPick: handlePalettePick,
      onClose: () => setOverlay(null),
      width: cols,
      height: bodyHeight,
    });
  } else if (overlay === 'help') {
    body = h(HelpView, {
      onClose: () => setOverlay(null),
      onQuit: exit,
      width: cols,
      height: bodyHeight,
    });
  } else if (overlay === 'approvals') {
    body = h(ApprovalsView, {
      workspace,
      proposals: data.proposals,
      onClose: () => setOverlay(null),
      onRefresh: refresh,
      onInputCapture: setInputCaptured,
      width: cols,
      height: bodyHeight,
    });
  } else if (overlay === 'batch') {
    body = h(BatchView, {
      db,
      goalId: null,
      models,
      planSessionId,
      api,
      onLaunchBatch: handleLaunchBatch,
      onClose: () => setOverlay(null),
      width: cols,
      height: bodyHeight,
    });
  } else if (tab === 'goals') {
    body = h(GoalsView, {
      db,
      workspace,
      api,
      goals: data.goals,
      sessions: data.sessions,
      models,
      refreshTick,
      selectedIndex: selected.goals ?? 0,
      selectedSessionIndex: selected.sessions ?? 0,
      activeSessionId,
      pinnedGoalIds,
      jumpGoalRequest,
      onJumpGoalComplete: handleJumpGoalComplete,
      commandRequest,
      onCommandComplete: handleCommandComplete,
      onActiveGoalChange: setCurrentGoal,
      isUnseen,
      onMarkSessionSeen: markSeen,
      onTogglePin: handleTogglePin,
      onSelect: (idx) => setSelected((prev) => ({ ...prev, goals: idx })),
      onSelectSession: (idx) => setSelected((prev) => ({ ...prev, sessions: idx })),
      onSendSession: handleSessionSend,
      onCreateNew: handleCreateNew,
      onStatus: setStatusMessage,
      onAction: handleGoalAction,
      onLaunchBatch: handleLaunchBatch,
      onOpenBatchPlan: handleOpenBatchPlan,
      onInputCapture: setInputCaptured,
      onRightFocusChange: setGoalRightFocused,
      onClearActiveSession: () => setActiveSessionId(null),
      width: cols,
      height: bodyHeight,
    });
  } else if (tab === 'config') {
    body = h(ConfigView, {
      db,
      workspace,
      api,
      onRefresh: refresh,
      onInputCapture: setInputCaptured,
      width: cols,
      height: bodyHeight,
    });
  } else {
    body = h(FilesView, {
      workspace,
      onInputCapture: setInputCaptured,
      width: cols,
      height: bodyHeight,
    });
  }

  const statusCounts = useMemo(() => {
    let working = 0;
    let waiting = 0;
    let open = 0;
    let blocked = 0;
    for (const goal of data.goals) {
      const s = String(goal.status ?? '').toLowerCase();
      if (s === 'working' || s === 'running' || s === 'active') working += 1;
      else if (s === 'waiting' || s === 'paused') waiting += 1;
      else if (s === 'open' || s === 'reopened') open += 1;
      else if (s === 'blocked' || s === 'failed' || s === 'error') blocked += 1;
    }
    return { working, waiting, open, blocked };
  }, [data.goals]);

  // Slim footer: focus indicator plus the three global entry points. The
  // detailed key map lives in the `?` help overlay, not in a keybind dump.
  const focusLabel = tab === 'goals' && goalRightFocused ? 'detail' : 'list';
  const keybinds = [
    ['focus', focusLabel],
    ['Ctrl+K', 'palette'],
    ['?', 'help'],
    ['q', 'quit'],
  ];
  const keybindWidth = (binds) =>
    binds.reduce((sum, [key, label], idx) => sum + key.length + 1 + label.length + (idx > 0 ? 3 : 0), 0);
  const footerWidth = Math.max(20, cols - SPACING.panelPaddingX * 2);
  const versionText = `${mode} · v${version}`;
  const plainStatus = statusMessage ? truncateText(statusMessage, 1000) : '';
  const keybindUsed = keybindWidth(keybinds);
  const showVersion = keybindUsed + versionText.length + SPACING.md <= footerWidth;
  const statusBudget = footerWidth - keybindUsed - (showVersion ? versionText.length + SPACING.md : 0);
  // Hide feedback rather than clipping it with an ellipsis on narrow terminals.
  const visibleStatus = plainStatus && plainStatus.length <= statusBudget ? plainStatus : '';
  const rightParts = [visibleStatus, showVersion ? versionText : ''].filter(Boolean);

  return h(
    Box,
    { flexDirection: 'column', width: cols, height: renderHeight, overflow: 'hidden', backgroundColor: THEME.base },
    h(Header, {
      workspace,
      tab,
      overlay,
      mode,
      cols,
      counts: {
        goals: data.goals.length,
        sessions: data.sessions.length,
        approvals: data.approvals.length,
        batchPlans: data.batchPlans,
        ...statusCounts,
      },
    }),
    body,
    h(
      Box,
      { paddingX: SPACING.panelPaddingX, height: 1, overflow: 'hidden', justifyContent: 'space-between', width: cols },
      h(
        Text,
        { wrap: 'truncate-end' },
        keybinds.map(([key, label], idx) => [
          idx > 0 ? h(Text, { key: `sep-${key}`, color: THEME.textDim }, ' · ') : null,
          h(Text, { key: `k-${key}`, color: THEME.accent }, key),
          h(Text, { key: `l-${key}`, color: THEME.textDim }, ` ${label}`),
        ]),
      ),
      h(
        Box,
        { gap: SPACING.md },
        rightParts.map((part, idx) =>
          h(
            Text,
            {
              key: `right-${idx}`,
              color: idx === 0 && part === visibleStatus ? THEME.success : THEME.textDim,
              wrap: 'truncate-end',
            },
            part,
          ),
        ),
      ),
    ),
  );
}

const ERASE_LINES_RE = /^(?:\x1b\[2K\x1b\[1A)*\x1b\[2K\x1b\[1?G/;
const CLEAR_TERMINAL_RE = /^(?:\x1b\[2J(?:\x1b\[3J)?\x1b\[H|\x1b\[2J\x1b\[0f)/;

/**
 * Wraps a TTY stdout stream to replace Ink's eraseLines/clearTerminal repaints
 * with line-diffed in-place updates wrapped in DEC 2026 synchronized output,
 * preventing Windows ConPTY black-screen flicker in the lower viewport.
 */
export function createFlickerFreeStdout(target) {
  let prevLines = [];
  const onResize = () => {
    prevLines = [];
  };
  target?.on?.('resize', onResize);

  const writeDiffed = (chunk, encoding, cb) => {
    const str = typeof chunk === 'string' ? chunk : chunk?.toString?.('utf8') ?? '';
    if (!str.includes('\n') && !ERASE_LINES_RE.test(str) && !CLEAR_TERMINAL_RE.test(str)) {
      return target.write(chunk, encoding, cb);
    }

    const stripped = str.replace(ERASE_LINES_RE, '').replace(CLEAR_TERMINAL_RE, '');
    const nextLines = stripped.split('\n');
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] === '') {
      nextLines.pop();
    }

    const total = Math.max(prevLines.length, nextLines.length);
    let buf = '\x1b[?2026h';
    let changed = false;
    for (let i = 0; i < total; i += 1) {
      if (i < nextLines.length) {
        if (nextLines[i] !== prevLines[i]) {
          buf += `\x1b[${i + 1};1H${nextLines[i]}\x1b[K`;
          changed = true;
        }
      } else {
        buf += `\x1b[${i + 1};1H\x1b[K`;
        changed = true;
      }
    }

    if (!changed) {
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    }

    buf += `\x1b[${nextLines.length + 1};1H\x1b[?2026l`;
    prevLines = nextLines;
    return target.write(buf, encoding, cb);
  };

  const cleanup = () => {
    target?.off?.('resize', onResize);
  };

  return new Proxy(target, {
    get(obj, prop) {
      if (prop === 'write') return writeDiffed;
      if (prop === '__cleanupFlickerFree') return cleanup;
      const val = Reflect.get(obj, prop, obj);
      return typeof val === 'function' ? val.bind(obj) : val;
    },
  });
}

export async function runInkCockpit({
  db,
  workspace,
  tab = 'goals',
  mode,
  api: injectedApi = null,
  seenFile,
  pinsFile,
  stdout,
  stdin,
} = {}) {
  let api = injectedApi;
  if (!api && db) {
    try {
      api = await connectApi({ db, workspace });
    } catch {
      api = null;
    }
  }
  const resolvedMode = mode ?? (api ? (api.isStandalone === false ? 'connected' : 'standalone') : 'standalone');
  const resolvedSeenFile = seenFile !== undefined ? seenFile : (db ? defaultSeenPath() : null);
  const resolvedPinsFile =
    pinsFile !== undefined ? pinsFile : (db && !stdout && !stdin ? defaultPinsPath() : null);

  const opts = {};
  if (stdin) opts.stdin = stdin;
  const targetStdout = stdout ?? process.stdout;
  const useAltScreen = Boolean(targetStdout?.isTTY);
  const renderStdout = useAltScreen ? createFlickerFreeStdout(targetStdout) : stdout;
  if (renderStdout) opts.stdout = renderStdout;
  if (useAltScreen) {
    // A claude/agy that ran here may have left extended key reporting on, which turns
    // Shift+P into a CSI-u sequence Ink can't read (see goal 107).
    targetStdout.write(`\x1b[?1049h${RESET_KEY_MODES}`);
  }
  const instance = render(
    h(CockpitApp, {
      db,
      workspace,
      initialTab: tab,
      mode: resolvedMode,
      api,
      seenFile: resolvedSeenFile,
      pinsFile: resolvedPinsFile,
    }),
    opts,
  );
  try {
    await instance.waitUntilExit();
  } finally {
    renderStdout?.__cleanupFlickerFree?.();
    if (useAltScreen) {
      targetStdout.write('\x1b[?1049l');
    }
  }
}

export { CockpitApp };

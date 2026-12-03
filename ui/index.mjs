import React, { createElement as h, useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text, render, useApp, useInput, useStdout } from 'ink';
import { getDataVersion } from '../src/infra/db/mod.mjs';
import { listGoals } from '../src/infra/db/goals.mjs';
import { listSessions } from '../src/infra/db/sessions.mjs';
import { listProposals } from '../src/infra/db/board.mjs';
import { listPendingApprovals } from '../src/infra/approvals-store.mjs';
import { createSeenStore, defaultSeenPath } from '../src/app/seen.mjs';
import { connectApi } from '../src/infra/standalone-api.mjs';
import { GoalsView } from './views/goals.mjs';
import { ConfigView } from './views/config.mjs';
import { FilesView } from './views/files.mjs';
import { ApprovalsView } from './views/approvals.mjs';
import { BatchView } from './views/batch.mjs';
import { BORDERS, SPACING, STATUS_GLYPHS, THEME, statusColor } from './theme.mjs';

export const TABS = Object.freeze(['goals', 'board', 'config', 'files']);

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
  };
}

function Header({ workspace, tab, overlay, mode, counts, cols }) {
  const showWorkspace = cols >= 120 && workspace;
  const statusItems = [
    { key: 'working', label: 'working', count: counts.working ?? 0 },
    { key: 'waiting', label: 'waiting', count: counts.waiting ?? 0 },
    { key: 'open', label: 'open', count: counts.open ?? 0 },
  ];
  if ((counts.blocked ?? 0) > 0) {
    statusItems.push({ key: 'blocked', label: 'blocked', count: counts.blocked });
  }

  return h(
    Box,
<<<<<<< HEAD
    { borderStyle: 'round', borderColor: 'cyan', paddingX: 1, height: 3, overflow: 'hidden', justifyContent: 'space-between' },
    h(
      Box,
      { gap: 1 },
      h(Text, { bold: true, color: 'cyan', wrap: 'truncate-end' }, '◆ relie-ui'),
      h(Text, { dimColor: true }, '│'),
=======
    {
      width: cols,
      justifyContent: 'center',
      marginBottom: SPACING.xs,
    },
    h(
      Box,
      { gap: SPACING.gap },
      h(Text, { bold: true, color: THEME.accent, wrap: 'truncate-end' }, 'relie-ui'),
>>>>>>> relie/goal-130-b56
      TABS.map((t, i) => {
        const active = !overlay && t === tab;
        const count =
          t === 'goals'
            ? counts.goals
            : t === 'board'
              ? counts.proposals
              : null;
        const label = count != null ? ` ${i + 1}:${t} (${count}) ` : ` ${i + 1}:${t} `;
        return h(
          Text,
          {
            key: t,
            bold: active,
            color: active ? THEME.accent : THEME.textDim,
            backgroundColor: active ? THEME.activeFill : undefined,
            wrap: 'truncate-end',
          },
          label,
        );
      }),
      h(Text, { dimColor: true }, '│'),
      h(
        Text,
        {
          bold: overlay === 'approvals' || counts.approvals > 0,
          color: overlay === 'approvals' || counts.approvals > 0 ? THEME.warning : THEME.textDim,
          backgroundColor: overlay === 'approvals' ? THEME.activeFill : undefined,
          wrap: 'truncate-end',
        },
        ` A:approvals (${counts.approvals}) `,
      ),
      h(
        Text,
        {
          bold: overlay === 'batch',
<<<<<<< HEAD
          color: overlay === 'batch' ? 'black' : 'gray',
          backgroundColor: overlay === 'batch' ? 'white' : undefined,
=======
          color: overlay === 'batch' ? THEME.accent : THEME.textDim,
          backgroundColor: overlay === 'batch' ? THEME.activeFill : undefined,
>>>>>>> relie/goal-130-b56
          wrap: 'truncate-end',
        },
        ' B:batches ',
      ),
      statusItems.map((item) =>
        h(
          Text,
          { key: item.key, color: statusColor(item.key), wrap: 'truncate-end' },
          `${STATUS_GLYPHS[item.key] ?? '·'}${item.count}`,
        ),
      ),
      showWorkspace
        ? h(Text, { color: THEME.textDim, wrap: 'truncate-end' }, `${mode}:${truncateText(workspace, 16)}`)
        : null,
    ),
  );
}

function ListPane({ items, selectedIndex, emptyText, renderRow, width, height, focused = false }) {
  const visibleCount = Math.max(4, height - 2);
  const start = Math.max(0, Math.min(selectedIndex - Math.floor(visibleCount / 2), items.length - visibleCount));
  const slice = items.slice(start, start + visibleCount);
  const borderProps = focused ? BORDERS.focused : BORDERS.panel;

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      ...borderProps,
      paddingX: SPACING.panelPaddingX,
    },
    items.length === 0
      ? h(Text, { color: THEME.textDim }, emptyText)
      : slice.map((item, idx) => {
          const actualIdx = start + idx;
          return renderRow(item, actualIdx === selectedIndex, actualIdx);
        }),
  );
}

function BoardDetail({ proposal }) {
  if (!proposal) return h(Text, { color: THEME.textDim }, 'Select a proposal to inspect.');
  return h(
    Box,
    { flexDirection: 'column', gap: SPACING.gap },
    h(
      Box,
      { gap: SPACING.gap },
      h(Text, { bold: true, color: THEME.accent }, `#${proposal.id}`),
      h(Text, { color: THEME.warning }, `[${proposal.kind || 'next'}]`),
      proposal.project ? h(Text, { color: THEME.info }, `@${proposal.project}`) : null,
    ),
    h(Text, { color: THEME.text, wrap: 'wrap' }, proposal.text),
    proposal.goalTitle
      ? h(Text, { color: THEME.textMuted }, `Goal #${proposal.goal}: ${truncateText(proposal.goalTitle, 60)}`)
      : null,
    h(Text, { color: THEME.textDim }, `Session: ${truncateText(proposal.title || proposal.session, 56)}`),
    h(Text, { color: THEME.textDim }, 'a/Enter: approve · d/x: dismiss · p: promote to goal'),
  );
}

function BoardPane({ proposals, selectedIndex, width, height }) {
  const leftWidth = Math.max(28, Math.floor(width * 0.45));
  const rightWidth = Math.max(28, width - leftWidth);
  const clampedIdx = proposals.length === 0 ? 0 : Math.max(0, Math.min(selectedIndex, proposals.length - 1));
  const currentItem = proposals[clampedIdx] ?? null;
  const rowTextWidth = Math.max(8, leftWidth - 6);

  return h(
    Box,
    { flexDirection: 'row', width, height },
    h(ListPane, {
      items: proposals,
      selectedIndex: clampedIdx,
      width: leftWidth,
      height,
      focused: true,
      emptyText: 'No board proposals found.',
      renderRow: (item, isSelected, idx) => {
        const label = `[${item.kind || 'next'}] ${item.shortTitle || item.text}`;
        const text = truncateText(label, rowTextWidth).padEnd(rowTextWidth);
        return h(
          Text,
          {
            key: item.id ?? idx,
<<<<<<< HEAD
            bold: isSelected,
            color: isSelected ? 'black' : undefined,
            backgroundColor: isSelected ? 'white' : undefined,
=======
            backgroundColor: isSelected ? THEME.activeFill : undefined,
>>>>>>> relie/goal-130-b56
            wrap: 'truncate-end',
          },
          h(Text, { color: isSelected ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
          h(
            Text,
            {
              bold: isSelected,
              color: isSelected ? THEME.activeText : THEME.text,
            },
            text,
          ),
        );
      },
    }),
    h(
      Box,
      {
        flexDirection: 'column',
        width: rightWidth,
        height,
        ...BORDERS.panel,
        paddingX: SPACING.panelPaddingX,
      },
      h(BoardDetail, { proposal: currentItem }),
    ),
  );
}

function CockpitApp({ db, workspace, initialTab = 'goals', mode = 'standalone', api = null, seenFile = null }) {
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
  const [selected, setSelected] = useState({ goals: 0, sessions: 0, board: 0 });
  const [activeSessionId, setActiveSessionId] = useState(null);
  const [data, setData] = useState(() => loadSnapshot(db, workspace));
  const [version, setVersion] = useState(() => (db ? getDataVersion(db) : 0));
  const [dbSig, setDbSig] = useState(() => getDbSignature(db));
  const [refreshTick, setRefreshTick] = useState(0);
  const [seenTick, setSeenTick] = useState(0);
  const [statusMessage, setStatusMessage] = useState('');
  const [models, setModels] = useState(null);

  const seenStore = useMemo(() => createSeenStore({ file: seenFile ?? null }), [seenFile]);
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
      } else if (action === 'add-note') {
        setStatusMessage(`Use relie goal note ${goal.id} to add notes.`);
      }
    },
    [runApiAction, data.sessions, markSeen],
  );

  const handleSessionSend = useCallback(
    async (text, session) => {
      await runApiAction(async (a) => {
        if (session?.id) {
          await a.sendMessage(session.id, text);
        } else {
          await a.createSession({ prompt: text });
        }
      }, session?.id ? 'Message sent.' : 'Session created.');
    },
    [runApiAction],
  );

  const handleCreateNew = useCallback(
    async ({ prompt = '', engine = null, project = null, model = null, isGoal = false, goalId = null } = {}) => {
      if (!goalId && !prompt) return;
      await runApiAction(
        async (a) => {
          const created = goalId
            ? await a.startForGoal(goalId, { prompt, engine, model })
            : await a.createSession({ prompt, engine, project, model });
          if (created?.id) {
            markSeen(created);
            setActiveSessionId(created.id);
          }
          setTab('goals');
        },
        goalId
          ? `Started session for goal #${goalId}.`
          : isGoal
            ? 'Goal created and focused.'
            : 'Chat created and focused.',
      );
    },
    [runApiAction, markSeen],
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

  const boardIdx = useMemo(
    () => (data.proposals.length === 0 ? 0 : Math.max(0, Math.min(selected.board ?? 0, data.proposals.length - 1))),
    [data.proposals.length, selected.board],
  );

  useInput(
    (input, key) => {
      if (input === 'q' || (key.ctrl && input === 'c')) {
        exit();
        return;
      }
      if (/^[1-4]$/.test(input) && !(tab === 'goals' && goalRightFocused)) {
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
      if (input === 'A') {
        setOverlay('approvals');
        return;
      }
      if (input === 'B') {
        setPlanSessionId(null);
        setOverlay('batch');
        return;
      }
      if (input === 'r') {
        refresh();
        setStatusMessage('Refreshed.');
        return;
      }

      if (tab === 'board') {
        const proposal = data.proposals[boardIdx] ?? null;
        if (key.downArrow || input === 'j') {
          setSelected((prev) => ({
            ...prev,
            board: Math.min(Math.max(0, data.proposals.length - 1), (prev.board ?? 0) + 1),
          }));
        } else if (key.upArrow || input === 'k') {
          setSelected((prev) => ({ ...prev, board: Math.max(0, (prev.board ?? 0) - 1) }));
        } else if (proposal && (input === 'a' || key.return)) {
          runApiAction((a) => a.approveProposal(proposal.id), `Approved #${proposal.id}.`);
        } else if (proposal && (input === 'd' || input === 'x')) {
          runApiAction((a) => a.dismissProposal(proposal.id), `Dismissed #${proposal.id}.`);
        } else if (proposal && input === 'p') {
          runApiAction((a) => a.promoteProposal(proposal.id), `Promoted #${proposal.id} to goal.`);
        }
      }
    },
    { isActive: !overlay && !inputCaptured },
  );

<<<<<<< HEAD
  // Keep rendered height strictly below stdout.rows - 1 so Ink's trailing
  // newline never touches the bottom terminal row (preventing Windows ConPTY
  // scroll/erase flicker) and Ink uses incremental log-update.
  const renderHeight = rows > 2 ? rows - 2 : 1;
  const bodyHeight = Math.max(1, renderHeight - 4);
=======
  const renderHeight = Math.max(12, rows - 2);
  const bodyHeight = Math.max(10, renderHeight - 3);
>>>>>>> relie/goal-130-b56

  let body;
  if (overlay === 'approvals') {
    body = h(ApprovalsView, {
      workspace,
      proposals: data.proposals,
      onClose: () => setOverlay(null),
      onRefresh: refresh,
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
      isUnseen,
      onMarkSessionSeen: markSeen,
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
  } else if (tab === 'board') {
    body = h(BoardPane, {
      proposals: data.proposals,
      selectedIndex: boardIdx,
      width: cols,
      height: bodyHeight,
    });
  } else if (tab === 'config') {
    body = h(ConfigView, {
      db,
      workspace,
      onRefresh: refresh,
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

  const keybinds = [
    ['1-4/Tab', 'tabs'],
    ['A', 'approvals'],
    ['B', 'batches'],
    ['r', 'refresh'],
    ['q', 'quit'],
  ];

  return h(
    Box,
<<<<<<< HEAD
    { flexDirection: 'column', width: cols, height: renderHeight, overflow: 'hidden' },
=======
    { flexDirection: 'column', width: cols, height: renderHeight, backgroundColor: THEME.base },
>>>>>>> relie/goal-130-b56
    h(Header, {
      workspace,
      tab,
      overlay,
      mode,
      cols,
      counts: {
        goals: data.goals.length,
        sessions: data.sessions.length,
        proposals: data.proposals.length,
        approvals: data.approvals.length,
        ...statusCounts,
      },
    }),
    body,
    h(
      Box,
<<<<<<< HEAD
      { paddingX: 1, height: 1, overflow: 'hidden', justifyContent: 'space-between' },
      h(
        Text,
        { dimColor: true, wrap: 'truncate-end' },
        truncateText('1-4 or Tab: tabs · A: approvals · B: batches · r: refresh · q: quit', Math.max(16, cols - 48)),
      ),
      h(
        Box,
        { gap: 2 },
        statusMessage ? h(Text, { color: 'green', wrap: 'truncate-end' }, truncateText(statusMessage, 28)) : null,
        h(Text, { dimColor: true, wrap: 'truncate-end' }, `${mode} · v${version}`),
=======
      { paddingX: SPACING.panelPaddingX, justifyContent: 'space-between', width: cols },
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
        statusMessage ? h(Text, { color: THEME.success }, truncateText(statusMessage, 28)) : null,
        h(Text, { color: THEME.textDim }, `${mode} · v${version}`),
>>>>>>> relie/goal-130-b56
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

  const opts = {};
  if (stdin) opts.stdin = stdin;
  const targetStdout = stdout ?? process.stdout;
  const useAltScreen = Boolean(targetStdout?.isTTY);
  const renderStdout = useAltScreen ? createFlickerFreeStdout(targetStdout) : stdout;
  if (renderStdout) opts.stdout = renderStdout;
  if (useAltScreen) {
    targetStdout.write('\x1b[?1049h');
  }
  const instance = render(
    h(CockpitApp, { db, workspace, initialTab: tab, mode: resolvedMode, api, seenFile: resolvedSeenFile }),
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

import React, { createElement as h, useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text, render, useApp, useInput, useStdout } from 'ink';
import { getDataVersion } from '../src/infra/db/mod.mjs';
import { listGoals } from '../src/infra/db/goals.mjs';
import { listSessions } from '../src/infra/db/sessions.mjs';
import { listProposals } from '../src/infra/db/board.mjs';
import { listPendingApprovals } from '../src/infra/approvals-store.mjs';
import { connectApi } from '../src/infra/standalone-api.mjs';
import { GoalsView } from './views/goals.mjs';
import { ConfigView } from './views/config.mjs';
import { FilesView } from './views/files.mjs';
import { ApprovalsView } from './views/approvals.mjs';
import { BatchView } from './views/batch.mjs';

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
  return h(
    Box,
    { borderStyle: 'round', borderColor: 'cyan', paddingX: 1, height: 3, justifyContent: 'space-between' },
    h(
      Box,
      { gap: 1 },
      h(Text, { bold: true, color: 'cyan', wrap: 'truncate-end' }, 'relie-ui'),
      TABS.map((t, i) => {
        const active = !overlay && t === tab;
        const count =
          t === 'goals'
            ? counts.goals
            : t === 'board'
              ? counts.proposals
              : null;
        const label = count != null ? `${i + 1}:${t} (${count})` : `${i + 1}:${t}`;
        return h(
          Text,
          {
            key: t,
            bold: active,
            color: active ? 'black' : 'gray',
            backgroundColor: active ? 'cyan' : undefined,
            wrap: 'truncate-end',
          },
          label,
        );
      }),
      h(
        Text,
        {
          bold: overlay === 'approvals' || counts.approvals > 0,
          color: overlay === 'approvals' ? 'black' : counts.approvals > 0 ? 'yellow' : 'gray',
          backgroundColor: overlay === 'approvals' ? 'yellow' : undefined,
          wrap: 'truncate-end',
        },
        `A:approvals (${counts.approvals})`,
      ),
      h(
        Text,
        {
          bold: overlay === 'batch',
          color: overlay === 'batch' ? 'black' : 'gray',
          backgroundColor: overlay === 'batch' ? 'cyan' : undefined,
          wrap: 'truncate-end',
        },
        'B:batches',
      ),
    ),
    showWorkspace
      ? h(
          Box,
          { gap: 1 },
          h(Text, { dimColor: true }, mode),
          h(Text, { dimColor: true }, truncateText(workspace, 20)),
        )
      : null,
  );
}

function ListPane({ items, selectedIndex, emptyText, renderRow, width, height }) {
  const visibleCount = Math.max(4, height - 2);
  const start = Math.max(0, Math.min(selectedIndex - Math.floor(visibleCount / 2), items.length - visibleCount));
  const slice = items.slice(start, start + visibleCount);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'single',
      borderColor: 'gray',
      paddingX: 1,
    },
    items.length === 0
      ? h(Text, { dimColor: true }, emptyText)
      : slice.map((item, idx) => {
          const actualIdx = start + idx;
          return renderRow(item, actualIdx === selectedIndex, actualIdx);
        }),
  );
}

function BoardDetail({ proposal }) {
  if (!proposal) return h(Text, { dimColor: true }, 'Select a proposal to inspect.');
  return h(
    Box,
    { flexDirection: 'column', gap: 1 },
    h(
      Box,
      { gap: 1 },
      h(Text, { bold: true, color: 'cyan' }, `#${proposal.id}`),
      h(Text, { color: 'yellow' }, `[${proposal.kind || 'next'}]`),
      proposal.project ? h(Text, { color: 'magenta' }, `@${proposal.project}`) : null,
    ),
    h(Text, { wrap: 'wrap' }, proposal.text),
    proposal.goalTitle ? h(Text, { dimColor: true }, `Goal #${proposal.goal}: ${truncateText(proposal.goalTitle, 60)}`) : null,
    h(Text, { dimColor: true }, `Session: ${truncateText(proposal.title || proposal.session, 56)}`),
    h(Text, { dimColor: true }, 'a/Enter: approve · d/x: dismiss · p: promote to goal'),
  );
}

function BoardPane({ proposals, selectedIndex, width, height }) {
  const leftWidth = Math.max(28, Math.floor(width * 0.45));
  const rightWidth = Math.max(28, width - leftWidth);
  const clampedIdx = proposals.length === 0 ? 0 : Math.max(0, Math.min(selectedIndex, proposals.length - 1));
  const currentItem = proposals[clampedIdx] ?? null;

  return h(
    Box,
    { flexDirection: 'row', width, height },
    h(ListPane, {
      items: proposals,
      selectedIndex: clampedIdx,
      width: leftWidth,
      height,
      emptyText: 'No board proposals found.',
      renderRow: (item, isSelected, idx) => {
        const label = `[${item.kind || 'next'}] ${item.shortTitle || item.text}`;
        return h(
          Text,
          {
            key: item.id ?? idx,
            bold: isSelected,
            color: isSelected ? 'black' : undefined,
            backgroundColor: isSelected ? 'cyan' : undefined,
            wrap: 'truncate-end',
          },
          `${isSelected ? '› ' : '  '}${truncateText(label, leftWidth - 6)}`,
        );
      },
    }),
    h(
      Box,
      {
        flexDirection: 'column',
        width: rightWidth,
        height,
        borderStyle: 'single',
        borderColor: 'gray',
        paddingX: 1,
      },
      h(BoardDetail, { proposal: currentItem }),
    ),
  );
}

function CockpitApp({ db, workspace, initialTab = 'goals', mode = 'standalone', api = null }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const cols = stdout?.columns ?? 100;
  const rows = stdout?.rows ?? 28;

  const [tab, setTab] = useState(TABS.includes(initialTab) ? initialTab : 'goals');
  const [overlay, setOverlay] = useState(null);
  const [planSessionId, setPlanSessionId] = useState(null);
  const [inputCaptured, setInputCaptured] = useState(false);
  const [goalRightFocused, setGoalRightFocused] = useState(false);
  const [selected, setSelected] = useState({ goals: 0, sessions: 0, board: 0 });
  const [activeSessionId, setActiveSessionId] = useState(null);
  const [data, setData] = useState(() => loadSnapshot(db, workspace));
  const [version, setVersion] = useState(() => (db ? getDataVersion(db) : 0));
  const [statusMessage, setStatusMessage] = useState('');
  const [models, setModels] = useState(null);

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
    }
  }, [db, workspace]);

  useEffect(() => {
    if (!db) return undefined;
    const timer = setInterval(() => {
      try {
        const nextVer = getDataVersion(db);
        const nextApprovals = safeReadApprovals(workspace);
        if (nextVer !== version || nextApprovals.length !== data.approvals.length) {
          setVersion(nextVer);
          setData(loadSnapshot(db, workspace));
        }
      } catch {
        // Keep UI alive if DB is briefly busy
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [db, workspace, version, data.approvals.length]);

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
          if (created?.id) setActiveSessionId(created.id);
          setTab('goals');
        }, `Started session for goal #${goal.id}.`);
      } else if (action === 'open-session') {
        if (goal?.id) {
          setActiveSessionId(goal.id);
          setTab('goals');
        }
      } else if (action === 'open') {
        const match = data.sessions.find((s) => s.goalId === goal.id);
        if (match) {
          setActiveSessionId(match.id);
          setTab('goals');
        } else {
          setStatusMessage(`Goal #${goal.id}: ${goal.status}`);
        }
      } else if (action === 'add-note') {
        setStatusMessage(`Use relie goal note ${goal.id} to add notes.`);
      }
    },
    [runApiAction, data.sessions],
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

  const handleNewSession = useCallback(async () => {
    await runApiAction(
      async (a) => {
        const created = await a.createSession({ prompt: 'New session' });
        if (created?.id) setActiveSessionId(created.id);
        setTab('goals');
      },
      'New session created.',
    );
  }, [runApiAction]);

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

  const bodyHeight = Math.max(10, rows - 4);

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
      selectedIndex: selected.goals ?? 0,
      selectedSessionIndex: selected.sessions ?? 0,
      activeSessionId,
      onSelect: (idx) => setSelected((prev) => ({ ...prev, goals: idx })),
      onSelectSession: (idx) => setSelected((prev) => ({ ...prev, sessions: idx })),
      onSendSession: handleSessionSend,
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

  return h(
    Box,
    { flexDirection: 'column', height: rows },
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
      },
    }),
    body,
    h(
      Box,
      { paddingX: 1, justifyContent: 'space-between' },
      h(Text, { dimColor: true }, '1-4 or Tab: tabs · A: approvals · B: batches · r: refresh · q: quit'),
      h(
        Box,
        { gap: 2 },
        statusMessage ? h(Text, { color: 'green' }, truncateText(statusMessage, 28)) : null,
        h(Text, { dimColor: true }, `${mode} · v${version}`),
      ),
    ),
  );
}

export async function runInkCockpit({
  db,
  workspace,
  tab = 'goals',
  mode,
  api: injectedApi = null,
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

  const opts = {};
  if (stdout) opts.stdout = stdout;
  if (stdin) opts.stdin = stdin;
  const instance = render(h(CockpitApp, { db, workspace, initialTab: tab, mode: resolvedMode, api }), opts);
  await instance.waitUntilExit();
}

export { CockpitApp };

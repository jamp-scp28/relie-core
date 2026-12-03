import React, { createElement as h, useEffect, useMemo, useState } from 'react';
import { Box, Text, render, useApp, useInput, useStdout } from 'ink';
import { getDataVersion } from '../src/infra/db/mod.mjs';
import { goalNotes, listGoalGates, listGoals } from '../src/infra/db/goals.mjs';
import { getTurns, listGoalSessions, listSessions } from '../src/infra/db/sessions.mjs';
import { listProposals } from '../src/infra/db/board.mjs';

const TABS = ['goals', 'sessions', 'board'];

const STATUS_COLORS = {
  working: 'green',
  running: 'green',
  open: 'cyan',
  idle: 'cyan',
  paused: 'yellow',
  waiting: 'yellow',
  done: 'gray',
  closed: 'gray',
  dropped: 'red',
  failed: 'red',
};

function statusColor(status) {
  return STATUS_COLORS[status] ?? 'white';
}

function truncateText(str, max) {
  if (!str) return '';
  const single = String(str).replace(/\s+/g, ' ').trim();
  if (single.length <= max) return single;
  return max > 1 ? `${single.slice(0, max - 1)}…` : single.slice(0, max);
}

function loadSnapshot(db) {
  return {
    goals: listGoals(db),
    sessions: listSessions(db, { open: true, limit: 50 }),
    proposals: listProposals(db),
  };
}

function Header({ workspace, tab, mode, counts }) {
  return h(
    Box,
    { borderStyle: 'round', borderColor: 'cyan', paddingX: 1, justifyContent: 'space-between' },
    h(
      Box,
      { gap: 2 },
      h(Text, { bold: true, color: 'cyan' }, 'relie-ui'),
      TABS.map((t, i) => {
        const active = t === tab;
        const count =
          t === 'goals' ? counts.goals : t === 'sessions' ? counts.sessions : counts.proposals;
        return h(
          Text,
          { key: t, bold: active, color: active ? 'black' : 'gray', backgroundColor: active ? 'cyan' : undefined },
          ` ${i + 1}:${t} (${count}) `,
        );
      }),
    ),
    h(
      Box,
      { gap: 1 },
      h(Text, { dimColor: true }, mode),
      h(Text, { dimColor: true }, truncateText(workspace, 32)),
    ),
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

function GoalDetail({ db, goal }) {
  if (!goal) return h(Text, { dimColor: true }, 'Select a goal to inspect.');
  const notes = goalNotes(db, goal.id, 3);
  const gates = listGoalGates(db, goal.id);
  const sessions = listGoalSessions(db, goal.id, { includeClosed: false });

  return h(
    Box,
    { flexDirection: 'column', gap: 1 },
    h(
      Box,
      { gap: 1 },
      h(Text, { bold: true, color: 'cyan' }, `#${goal.id}`),
      h(Text, { color: statusColor(goal.status), bold: true }, `[${goal.status}]`),
      goal.project ? h(Text, { color: 'magenta' }, `@${goal.project}`) : null,
    ),
    h(Text, { bold: true, wrap: 'wrap' }, goal.title),
    goal.doneWhen
      ? h(Box, { flexDirection: 'column' }, h(Text, { dimColor: true }, 'Done when:'), h(Text, { wrap: 'wrap' }, truncateText(goal.doneWhen, 180)))
      : null,
    h(
      Text,
      { dimColor: true },
      `Sessions: ${goal.sessions ?? 0} (${goal.liveSessions ?? 0} live) · Gates: ${gates.length} · Tasks: ${goal.tasks ?? 0}`,
    ),
    sessions.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, dimColor: true }, 'Active Sessions:'),
          sessions.slice(0, 3).map((s) =>
            h(
              Text,
              { key: s.id },
              `• `,
              h(Text, { color: statusColor(s.status) }, `[${s.status}] `),
              truncateText(s.shortTitle || s.title || s.id, 46),
            ),
          ),
        )
      : null,
    notes.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, dimColor: true }, 'Recent Notes:'),
          notes.map((n, idx) => h(Text, { key: idx, dimColor: true }, `• ${truncateText(n.text ?? n.note ?? '', 64)}`)),
        )
      : null,
  );
}

function SessionDetail({ db, session }) {
  if (!session) return h(Text, { dimColor: true }, 'Select a session to inspect.');
  const turns = getTurns(db, session.id);
  const recent = turns.slice(-3);

  return h(
    Box,
    { flexDirection: 'column', gap: 1 },
    h(
      Box,
      { gap: 1 },
      h(Text, { color: statusColor(session.status), bold: true }, `[${session.status}]`),
      h(Text, { color: 'yellow' }, session.engine || 'cli'),
      session.project ? h(Text, { color: 'magenta' }, `@${session.project}`) : null,
    ),
    h(Text, { bold: true, wrap: 'wrap' }, session.title || session.id),
    h(Text, { dimColor: true }, `ID: ${session.id}${session.goalId ? ` · Goal #${session.goalId}` : ''}`),
    recent.length > 0
      ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { bold: true, dimColor: true }, `Recent Turns (${turns.length} total):`),
          recent.map((t, idx) =>
            h(
              Text,
              { key: t.id ?? idx, wrap: 'truncate-end' },
              h(Text, { bold: true, color: t.role === 'user' ? 'cyan' : 'green' }, `${t.role}: `),
              truncateText(t.text, 120),
            ),
          ),
        )
      : h(Text, { dimColor: true }, 'No turns recorded yet.'),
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
  );
}

function CockpitApp({ db, workspace, initialTab = 'goals', mode = 'standalone' }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const cols = stdout?.columns ?? 100;
  const rows = stdout?.rows ?? 28;

  const [tab, setTab] = useState(TABS.includes(initialTab) ? initialTab : 'goals');
  const [selected, setSelected] = useState({ goals: 0, sessions: 0, board: 0 });
  const [data, setData] = useState(() => loadSnapshot(db));
  const [version, setVersion] = useState(() => getDataVersion(db));

  useEffect(() => {
    const timer = setInterval(() => {
      try {
        const nextVer = getDataVersion(db);
        if (nextVer !== version) {
          setVersion(nextVer);
          setData(loadSnapshot(db));
        }
      } catch {
        // Keep UI alive if DB is briefly busy
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [db, version]);

  const items = useMemo(() => {
    if (tab === 'goals') return data.goals;
    if (tab === 'sessions') return data.sessions;
    return data.proposals;
  }, [tab, data]);

  const currentIdx = Math.min(selected[tab] ?? 0, Math.max(0, items.length - 1));
  const currentItem = items[currentIdx] ?? null;

  useInput((input, key) => {
    if (input === 'q' || (key.ctrl && input === 'c')) {
      exit();
      return;
    }
    if (input === '1') setTab('goals');
    else if (input === '2') setTab('sessions');
    else if (input === '3') setTab('board');
    else if (key.tab || key.rightArrow) {
      setTab((prev) => TABS[(TABS.indexOf(prev) + 1) % TABS.length]);
    } else if (key.leftArrow) {
      setTab((prev) => TABS[(TABS.indexOf(prev) - 1 + TABS.length) % TABS.length]);
    } else if (input === 'r') {
      setData(loadSnapshot(db));
      setVersion(getDataVersion(db));
    } else if (key.downArrow || input === 'j') {
      setSelected((prev) => ({ ...prev, [tab]: Math.min(items.length - 1, (prev[tab] ?? 0) + 1) }));
    } else if (key.upArrow || input === 'k') {
      setSelected((prev) => ({ ...prev, [tab]: Math.max(0, (prev[tab] ?? 0) - 1) }));
    }
  });

  const bodyHeight = Math.max(10, rows - 6);
  const leftWidth = Math.max(32, Math.floor(cols * 0.45));
  const rightWidth = Math.max(32, cols - leftWidth);

  return h(
    Box,
    { flexDirection: 'column', height: rows },
    h(Header, {
      workspace,
      tab,
      mode,
      counts: {
        goals: data.goals.length,
        sessions: data.sessions.length,
        proposals: data.proposals.length,
      },
    }),
    h(
      Box,
      { flexDirection: 'row', height: bodyHeight },
      h(ListPane, {
        items,
        selectedIndex: currentIdx,
        width: leftWidth,
        height: bodyHeight,
        emptyText: `No ${tab} found.`,
        renderRow: (item, isSelected, idx) => {
          const label =
            tab === 'goals'
              ? `#${item.id} [${item.status}] ${item.shortTitle || item.title}`
              : tab === 'sessions'
                ? `[${item.status}] ${item.shortTitle || item.title || item.id}`
                : `[${item.kind || 'next'}] ${item.shortTitle || item.text}`;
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
          height: bodyHeight,
          borderStyle: 'single',
          borderColor: 'gray',
          paddingX: 1,
        },
        tab === 'goals'
          ? h(GoalDetail, { db, goal: currentItem })
          : tab === 'sessions'
            ? h(SessionDetail, { db, session: currentItem })
            : h(BoardDetail, { proposal: currentItem }),
      ),
    ),
    h(
      Box,
      { paddingX: 1, justifyContent: 'space-between' },
      h(Text, { dimColor: true }, '↑/↓ or j/k: navigate · Tab or 1-3: switch tab · r: refresh · q: quit'),
      h(Text, { dimColor: true }, `v${version}`),
    ),
  );
}

export async function runInkCockpit({ db, workspace, tab = 'goals', mode = 'standalone', stdout, stdin } = {}) {
  const opts = {};
  if (stdout) opts.stdout = stdout;
  if (stdin) opts.stdin = stdin;
  const instance = render(h(CockpitApp, { db, workspace, initialTab: tab, mode }), opts);
  await instance.waitUntilExit();
}

export { CockpitApp };

import React, { createElement as h, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { getTurns } from '../../src/infra/db/sessions.mjs';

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
  error: 'red',
};

function statusColor(status) {
  return STATUS_COLORS[status] ?? 'white';
}

function truncateText(str, max) {
  if (!str) return '';
  const single = String(str).replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  if (single.length <= max) return single;
  return max > 1 ? `${single.slice(0, max - 1)}…` : single.slice(0, max);
}

function wrapLine(text, maxWidth) {
  const width = Math.max(10, maxWidth);
  const rawLines = String(text ?? '').split(/\r?\n/);
  const out = [];
  for (const raw of rawLines) {
    if (raw.length <= width) {
      out.push(raw);
      continue;
    }
    let idx = 0;
    while (idx < raw.length) {
      out.push(raw.slice(idx, idx + width));
      idx += width;
    }
  }
  return out.length > 0 ? out : [''];
}

function groupSessionsByProject(sessions) {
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

function buildTranscriptLines(turns, contentWidth) {
  const lines = [];
  const prefixWidth = 10;
  const textWidth = Math.max(12, contentWidth - prefixWidth);

  for (const turn of turns) {
    const role = turn.role || 'assistant';
    const roleLabel = role === 'user' ? 'you' : role;
    const roleColor = role === 'user' ? 'cyan' : role === 'system' ? 'yellow' : 'green';
    const wrapped = wrapLine(turn.text ?? '', textWidth);

    wrapped.forEach((segment, i) => {
      lines.push({
        key: `${turn.id ?? lines.length}-${i}`,
        roleLabel: i === 0 ? `${roleLabel}: ` : '  ',
        roleColor,
        text: segment,
        isFirst: i === 0,
      });
    });
  }

  return lines;
}

export function SessionsView({
  db,
  sessions = [],
  selectedIndex = 0,
  onSelect,
  onSend,
  onNewSession,
  onInputCapture,
  width = 100,
  height = 24,
}) {
  const safeSessions = Array.isArray(sessions) ? sessions : [];
  const clampedIndex =
    safeSessions.length > 0 ? Math.max(0, Math.min(selectedIndex, safeSessions.length - 1)) : -1;
  const selectedSession = clampedIndex >= 0 ? safeSessions[clampedIndex] : null;

  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState('');
  const [scrollOffset, setScrollOffset] = useState(0);

  useEffect(() => {
    setScrollOffset(0);
  }, [selectedSession?.id]);

  useEffect(() => {
    onInputCapture?.(composing);
    return () => onInputCapture?.(false);
  }, [composing, onInputCapture]);

  const { rows: groupedRows, navOrder } = useMemo(
    () => groupSessionsByProject(safeSessions),
    [safeSessions],
  );

  const turns = useMemo(() => {
    if (!db || !selectedSession?.id) return [];
    try {
      return getTurns(db, selectedSession.id);
    } catch {
      return [];
    }
  }, [db, selectedSession?.id, selectedSession?.updatedAt]);

  const leftWidth = Math.max(28, Math.floor(width * 0.36));
  const rightWidth = Math.max(32, width - leftWidth);
  const paneHeight = Math.max(10, height);
  const headerHeight = 3;
  const composerHeight = 3;
  const transcriptHeight = Math.max(3, paneHeight - headerHeight - composerHeight - 4);
  const transcriptContentWidth = Math.max(20, rightWidth - 4);

  const transcriptLines = useMemo(
    () => buildTranscriptLines(turns, transcriptContentWidth),
    [turns, transcriptContentWidth],
  );

  const maxScroll = Math.max(0, transcriptLines.length - transcriptHeight);
  const effectiveScroll = Math.max(0, Math.min(scrollOffset, maxScroll));
  const endLine = Math.max(0, transcriptLines.length - effectiveScroll);
  const startLine = Math.max(0, endLine - transcriptHeight);
  const visibleTranscript = transcriptLines.slice(startLine, endLine);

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

  useInput((input, key) => {
    const pageStep = Math.max(1, Math.floor(transcriptHeight / 2));

    if (key.pageUp || (key.ctrl && input === 'u')) {
      setScrollOffset((prev) => Math.min(maxScroll, prev + pageStep));
      return;
    }
    if (key.pageDown || (key.ctrl && input === 'd')) {
      setScrollOffset((prev) => Math.max(0, prev - pageStep));
      return;
    }

    if (composing) {
      if (key.escape) {
        setComposing(false);
        return;
      }
      if (key.return) {
        const trimmed = draft.trim();
        if (trimmed && typeof onSend === 'function') {
          onSend(trimmed, selectedSession);
        }
        setDraft('');
        setScrollOffset(0);
        setComposing(false);
        return;
      }
      if (key.backspace || key.delete) {
        setDraft((prev) => prev.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setDraft((prev) => prev + input);
      }
      return;
    }

    if (input === 'n') {
      if (typeof onNewSession === 'function') {
        onNewSession();
      }
      return;
    }

    if (input === 'i' || input === 'c' || input === '/') {
      setComposing(true);
      return;
    }

    if (key.return) {
      const trimmed = draft.trim();
      if (trimmed && typeof onSend === 'function') {
        onSend(trimmed, selectedSession);
        setDraft('');
        setScrollOffset(0);
      } else {
        setComposing(true);
      }
      return;
    }

    if (key.downArrow || input === 'j') {
      moveSelection(1);
    } else if (key.upArrow || input === 'k') {
      moveSelection(-1);
    } else if (input === 'u') {
      setScrollOffset((prev) => Math.min(maxScroll, prev + pageStep));
    } else if (input === 'd') {
      setScrollOffset((prev) => Math.max(0, prev - pageStep));
    } else if (input === 'g') {
      setScrollOffset(maxScroll);
    } else if (input === 'G') {
      setScrollOffset(0);
    }
  });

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

  return h(
    Box,
    { flexDirection: 'row', width, height: paneHeight },
    h(
      Box,
      {
        flexDirection: 'column',
        width: leftWidth,
        height: paneHeight,
        borderStyle: 'single',
        borderColor: composing ? 'gray' : 'cyan',
        paddingX: 1,
      },
      groupedRows.length === 0
        ? h(Text, { dimColor: true }, 'No sessions. Press n for new.')
        : visibleLeftRows.map((row, idx) => {
            if (row.type === 'header') {
              return h(
                Text,
                { key: `hdr-${row.project}-${leftStart + idx}`, bold: true, color: 'magenta', wrap: 'truncate-end' },
                truncateText(`${row.project === 'General' ? 'General' : `@${row.project}`} (${row.count})`, leftWidth - 4),
              );
            }
            const s = row.session;
            const isSelected = row.index === clampedIndex;
            const label = `[${s.status}] ${s.shortTitle || s.title || s.id}`;
            return h(
              Text,
              {
                key: s.id ?? `sess-${row.index}`,
                bold: isSelected,
                color: isSelected ? 'black' : undefined,
                backgroundColor: isSelected ? 'cyan' : undefined,
                wrap: 'truncate-end',
              },
              `${isSelected ? '› ' : '  '}${truncateText(label, leftWidth - 6)}`,
            );
          }),
    ),
    h(
      Box,
      {
        flexDirection: 'column',
        width: rightWidth,
        height: paneHeight,
        borderStyle: 'single',
        borderColor: 'gray',
        paddingX: 1,
        justifyContent: 'space-between',
      },
      selectedSession
        ? h(
            Box,
            { flexDirection: 'column' },
            h(
              Box,
              { gap: 1 },
              h(Text, { color: statusColor(selectedSession.status), bold: true }, `[${selectedSession.status}]`),
              h(Text, { color: 'yellow' }, selectedSession.engine || 'cli'),
              selectedSession.project
                ? h(Text, { color: 'magenta' }, `@${selectedSession.project}`)
                : h(Text, { dimColor: true }, 'General'),
              selectedSession.goalId ? h(Text, { dimColor: true }, `Goal #${selectedSession.goalId}`) : null,
            ),
            h(Text, { bold: true, wrap: 'truncate-end' }, truncateText(selectedSession.title || selectedSession.id, rightWidth - 4)),
            h(
              Box,
              { justifyContent: 'space-between' },
              h(Text, { dimColor: true }, `Transcript (${turns.length} turns)`),
              h(
                Text,
                { dimColor: true },
                effectiveScroll > 0 ? `+${effectiveScroll} lines · PgUp/PgDn` : 'PgUp/PgDn scroll · n new',
              ),
            ),
            h(
              Box,
              { flexDirection: 'column', height: transcriptHeight },
              visibleTranscript.length === 0
                ? h(Text, { dimColor: true }, 'No turns recorded yet.')
                : visibleTranscript.map((line) =>
                    h(
                      Text,
                      { key: line.key, wrap: 'truncate-end' },
                      h(Text, { bold: line.isFirst, color: line.roleColor }, line.roleLabel),
                      line.text,
                    ),
                  ),
            ),
          )
        : h(
            Box,
            { flexDirection: 'column', height: paneHeight - composerHeight - 2 },
            h(Text, { dimColor: true }, 'Select a session to inspect or press n to create a new session.'),
          ),
      h(
        Box,
        {
          borderStyle: 'single',
          borderColor: composing ? 'cyan' : 'gray',
          paddingX: 1,
          height: composerHeight,
        },
        h(
          Text,
          { wrap: 'truncate-end', color: composing ? 'white' : 'gray' },
          composing
            ? `> ${truncateText(draft, Math.max(10, rightWidth - 10))}█`
            : draft
              ? `> ${truncateText(draft, Math.max(10, rightWidth - 10))} (Enter send)`
              : 'Press i to type · Enter send · n new',
        ),
      ),
    ),
  );
}

export default SessionsView;

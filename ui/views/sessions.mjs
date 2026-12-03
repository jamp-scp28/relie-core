import React, { createElement as h, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { renderMarkdownCached } from '../../src/app/markdown.mjs';
import { readActivity } from '../../src/infra/activity.mjs';
import { getTurns } from '../../src/infra/db/sessions.mjs';

import { THEME, statusColor } from '../theme.mjs';

export { statusColor };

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

export function buildTranscriptLines(turns, contentWidth, activity = null) {
  const lines = [];
  const textWidth = Math.max(12, contentWidth - 2);
  const mdOpts = { ansi: true, hyperlinks: false };

  for (const turn of turns) {
    const role = turn.role || 'assistant';
    const roleLabel = role === 'user' ? 'you' : role;
    const roleColor = role === 'user' ? THEME.accent : role === 'system' ? THEME.warning : THEME.success;
    const rendered = renderMarkdownCached(String(turn.text ?? ''), textWidth, mdOpts).split('\n');

    lines.push({
      key: `${turn.id ?? lines.length}-hdr`,
      roleLabel: `${roleLabel}:`,
      roleColor,
      text: '',
      isHeader: true,
    });

    rendered.forEach((segment, i) => {
      lines.push({
        key: `${turn.id ?? lines.length}-${i}`,
        roleLabel: '  ',
        roleColor,
        text: segment,
        isHeader: false,
      });
    });
  }

  if (activity && typeof activity === 'object') {
    const bullets = Array.isArray(activity.bullets) ? activity.bullets.slice(-5) : [];
    const activeStep = typeof activity.activeStep === 'string' ? activity.activeStep : '';
    const partialText = typeof activity.partialText === 'string' ? activity.partialText : '';

    if (bullets.length > 0 || activeStep) {
      lines.push({
        key: `act-hdr-${lines.length}`,
        roleLabel: 'working:',
        roleColor: THEME.warning,
        text: '',
        isHeader: true,
      });
      if (bullets.length > 0) {
        bullets.forEach((b, i) => {
          const isLatest = i === bullets.length - 1;
          lines.push({
            key: `act-b-${lines.length}-${i}`,
            roleLabel: '  ',
            roleColor: THEME.warning,
            text: `${isLatest ? '›' : '•'} ${truncateText(b, textWidth - 2)}`,
            isHeader: false,
            dim: !isLatest,
          });
        });
      } else if (activeStep) {
        lines.push({
          key: `act-step-${lines.length}`,
          roleLabel: '  ',
          roleColor: THEME.warning,
          text: `› ${truncateText(activeStep, textWidth - 2)}`,
          isHeader: false,
        });
      }
    }

    if (partialText.trim() !== '') {
      const renderedPartial = renderMarkdownCached(partialText, textWidth, mdOpts).split('\n');
      lines.push({
        key: `partial-hdr-${lines.length}`,
        roleLabel: 'assistant (streaming):',
        roleColor: THEME.success,
        text: '',
        isHeader: true,
      });
      renderedPartial.forEach((segment, i) => {
        lines.push({
          key: `partial-${lines.length}-${i}`,
          roleLabel: '  ',
          roleColor: THEME.success,
          text: segment,
          isHeader: false,
        });
      });
    }
  }

  return lines;
}

export function SessionChatPane({
  db,
  workspace = null,
  session = null,
  onSend,
  onInputCapture,
  isFocused = true,
  isInputActive = true,
  onExitFocus,
  emptyMessage = 'Select a session to inspect or press n to create a new session.',
  width = 64,
  height = 24,
}) {
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState('');
  const [scrollOffset, setScrollOffset] = useState(0);
  const [activityTick, setActivityTick] = useState(0);

  useEffect(() => {
    setScrollOffset(0);
  }, [session?.id]);

  useEffect(() => {
    onInputCapture?.(composing);
    return () => onInputCapture?.(false);
  }, [composing, onInputCapture]);

  const isLive = session?.status === 'running' || session?.status === 'working';
  useEffect(() => {
    if (!workspace || !session?.id || !isLive) return undefined;
    const timer = setInterval(() => {
      setActivityTick((t) => t + 1);
    }, 350);
    return () => clearInterval(timer);
  }, [workspace, session?.id, isLive]);

  const turns = useMemo(() => {
    if (!db || !session?.id) return [];
    try {
      return getTurns(db, session.id);
    } catch {
      return [];
    }
  }, [db, session?.id, session?.updatedAt, activityTick]);

  const activity = useMemo(() => {
    if (!workspace || !session?.id) return null;
    return readActivity(workspace, session.id);
  }, [workspace, session?.id, session?.updatedAt, activityTick]);

  const paneHeight = Math.max(10, height);
  const headerHeight = 3;
  const composerHeight = 3;
  const transcriptHeight = Math.max(3, paneHeight - headerHeight - composerHeight - 4);
  const transcriptContentWidth = Math.max(20, width - 4);

  const transcriptLines = useMemo(
    () => buildTranscriptLines(turns, transcriptContentWidth, activity),
    [turns, transcriptContentWidth, activity],
  );

  const maxScroll = Math.max(0, transcriptLines.length - transcriptHeight);
  const effectiveScroll = Math.max(0, Math.min(scrollOffset, maxScroll));
  const endLine = Math.max(0, transcriptLines.length - effectiveScroll);
  const startLine = Math.max(0, endLine - transcriptHeight);
  const visibleTranscript = transcriptLines.slice(startLine, endLine);

  useInput(
    (input, key) => {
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
            onSend(trimmed, session);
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

      if (input === 'i' || input === 'c' || input === '/') {
        setComposing(true);
        return;
      }

      if (key.return) {
        const trimmed = draft.trim();
        if (trimmed && typeof onSend === 'function') {
          onSend(trimmed, session);
          setDraft('');
          setScrollOffset(0);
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

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height: paneHeight,
      borderStyle: 'round',
      borderColor: isFocused || composing ? THEME.accent : THEME.border,
      paddingX: 1,
      justifyContent: 'space-between',
    },
    session
      ? h(
          Box,
          { flexDirection: 'column' },
          h(
            Box,
            { gap: 1 },
            h(Text, { color: statusColor(session.status), bold: true }, `[${session.status}]`),
            h(Text, { color: THEME.warning }, session.engine || 'cli'),
            session.project
              ? h(Text, { color: THEME.accent }, `@${session.project}`)
              : h(Text, { color: THEME.textDim }, 'General'),
            session.goalId ? h(Text, { color: THEME.textSecondary }, `Goal #${session.goalId}`) : null,
          ),
          h(Text, { bold: true, color: THEME.text, wrap: 'truncate-end' }, truncateText(session.title || session.id, width - 4)),
          h(
            Box,
            { justifyContent: 'space-between' },
            h(
              Text,
              { color: THEME.textSecondary },
              activity?.activeStep
                ? `Transcript (${turns.length} turns) · ${truncateText(activity.activeStep, 32)}`
                : `Transcript (${turns.length} turns)`,
            ),
            h(
              Text,
              { color: THEME.textDim },
              effectiveScroll > 0 ? `+${effectiveScroll} lines · PgUp/PgDn` : 'PgUp/PgDn scroll · h back',
            ),
          ),
          h(
            Box,
            { flexDirection: 'column', height: transcriptHeight },
            visibleTranscript.length === 0
              ? h(Text, { color: THEME.textDim }, 'No turns recorded yet.')
              : visibleTranscript.map((line) =>
                  h(
                    Text,
                    { key: line.key, wrap: 'truncate-end', color: line.dim ? THEME.textDim : THEME.text },
                    h(Text, { bold: line.isHeader, color: line.roleColor }, line.roleLabel),
                    line.text,
                  ),
                ),
          ),
        )
      : h(
          Box,
          { flexDirection: 'column', height: paneHeight - composerHeight - 2 },
          h(Text, { color: THEME.textMuted }, emptyMessage),
        ),
    h(
      Box,
      {
        borderStyle: 'round',
        borderColor: composing ? THEME.accent : THEME.border,
        paddingX: 1,
        height: composerHeight,
      },
      h(
        Text,
        { wrap: 'truncate-end', color: composing ? THEME.text : THEME.textDim },
        composing
          ? `> ${truncateText(draft, Math.max(10, width - 10))}█`
          : draft
            ? `> ${truncateText(draft, Math.max(10, width - 10))} (Enter send)`
            : 'Press i to type · Enter send · h back',
      ),
    ),
  );
}

export function SessionsView({
  db,
  workspace = null,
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
        borderColor: focusPane === 'left' && !composingChild ? THEME.accent : THEME.border,
        paddingX: 1,
      },
      groupedRows.length === 0
        ? h(Text, { color: THEME.textDim }, 'No sessions. Press n for new.')
        : visibleLeftRows.map((row, idx) => {
            if (row.type === 'header') {
              return h(
                Text,
                { key: `hdr-${row.project}-${leftStart + idx}`, bold: true, color: THEME.accent, wrap: 'truncate-end' },
                truncateText(`${row.project === 'General' ? 'General' : `@${row.project}`} (${row.count})`, leftWidth - 4),
              );
            }
            const s = row.session;
            const isSelected = row.index === clampedIndex;
            const statusTag = `[${s.status}]`;
            const titleMax = Math.max(4, leftWidth - 6 - statusTag.length - 1);
            const titleText = truncateText(s.shortTitle || s.title || s.id, titleMax);
            return h(
              Text,
              {
                key: s.id ?? `sess-${row.index}`,
                bold: isSelected,
                color: isSelected ? THEME.activeText : THEME.text,
                backgroundColor: isSelected ? THEME.activeFill : undefined,
                wrap: 'truncate-end',
              },
              h(Text, { color: isSelected ? THEME.accent : THEME.textDim }, isSelected ? '▎ ' : '  '),
              h(Text, { color: statusColor(s.status), bold: isSelected }, statusTag),
              ` ${titleText}`,
            );
          }),
    ),
    h(SessionChatPane, {
      db,
      workspace,
      session: selectedSession,
      onSend,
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

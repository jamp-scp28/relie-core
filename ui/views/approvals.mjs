import React, { createElement as h, useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { listPendingApprovals, writeApprovalAnswer } from '../../src/infra/approvals-store.mjs';
import { THEME } from '../theme.mjs';

function oneLine(value, max = 80) {
  const collapsed = String(value ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  const chars = Array.from(collapsed);
  return chars.length > max ? `${chars.slice(0, Math.max(1, max - 1)).join('')}\u2026` : collapsed;
}

function isQuestionApproval(item) {
  if (!item || typeof item !== 'object') return false;
  if (Array.isArray(item.questions) && item.questions.length > 0) return true;
  const tool = String(item.tool ?? '').trim().toLowerCase();
  return tool === 'askuserquestion' || tool === 'question';
}

function approvalPreview(item) {
  return oneLine(
    item?.summary ||
      item?.prompt ||
      item?.questions?.[0]?.question ||
      item?.tool ||
      item?.id,
    64,
  );
}

function sessionLabel(item) {
  return item?.sessionTitle || item?.sessionId || item?.session || '';
}

function resolveActiveQuestion(item, questionIndex) {
  if (!isQuestionApproval(item)) return null;
  const questions = Array.isArray(item.questions) ? item.questions : [];
  if (questions.length === 0) {
    return {
      header: item.tool || 'AskUserQuestion',
      question: item.prompt || item.summary || 'Reply to prompt',
      multiSelect: false,
      options: [],
      index: 0,
      total: 1,
    };
  }
  const idx = Math.max(0, Math.min(questionIndex, questions.length - 1));
  const q = questions[idx] ?? {};
  return {
    header: q.header ?? '',
    question: q.question ?? item.prompt ?? item.summary ?? '',
    multiSelect: Boolean(q.multiSelect ?? q.multi_select),
    options: Array.isArray(q.options) ? q.options : [],
    index: idx,
    total: questions.length,
  };
}

function formatToolInputLines(input) {
  if (!input || typeof input !== 'object') return [];
  const primary = input.command || input.file_path || input.path;
  if (primary) {
    return String(primary)
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .slice(0, 6);
  }
  const keys = Object.keys(input);
  if (keys.length === 0) return [];
  try {
    return [oneLine(JSON.stringify(input), 140)];
  } catch {
    return [];
  }
}

function ApprovalList({ approvals, cursor, focused = true, width, height }) {
  const visibleCount = Math.max(4, height - 2);
  const start = Math.max(0, Math.min(cursor - Math.floor(visibleCount / 2), approvals.length - visibleCount));
  const slice = approvals.slice(start, start + visibleCount);

  return h(
    Box,
    {
      flexDirection: 'column',
      width,
      height,
      borderStyle: 'round',
      borderColor: focused ? THEME.accent : THEME.border,
      paddingX: 1,
    },
    approvals.length === 0
      ? h(Text, { color: THEME.textDim }, 'No pending approvals.')
      : slice.map((item, idx) => {
          const actualIdx = start + idx;
          const selected = actualIdx === cursor;
          const isQuestion = isQuestionApproval(item);
          const badge = isQuestion ? '[ANSWER]' : '[APPROVE]';
          const badgeColor = isQuestion ? THEME.accent : THEME.warning;
          const session = sessionLabel(item);
          const textBudget = Math.max(12, width - 18);
          const preview = oneLine(approvalPreview(item), textBudget);

          return h(
<<<<<<< HEAD
            Box,
            { key: item.id ?? actualIdx, gap: 1 },
            h(
              Text,
              {
                bold: selected,
                color: selected ? 'black' : badgeColor,
                backgroundColor: selected ? 'white' : undefined,
              },
              `${selected ? '\u203a' : ' '} ${badge}`,
            ),
            h(
              Text,
              {
                bold: selected,
                color: selected ? 'white' : undefined,
                wrap: 'truncate-end',
              },
              session ? `${preview} (${oneLine(session, 16)})` : preview,
            ),
=======
            Text,
            {
              key: item.id ?? actualIdx,
              bold: selected,
              color: selected ? THEME.activeText : THEME.text,
              backgroundColor: selected ? THEME.activeFill : undefined,
              wrap: 'truncate-end',
            },
            h(Text, { color: selected ? THEME.accent : THEME.textDim }, selected ? '▎ ' : '  '),
            h(Text, { bold: selected, color: badgeColor }, badge),
            ` ${session ? `${preview} (${oneLine(session, 16)})` : preview}`,
>>>>>>> relie/goal-130-b56
          );
        }),
  );
}

function QuestionDetail({ item, question, optionCursor, selectedIndices, replyMode, replyText }) {
  const session = sessionLabel(item);
  const progress = question.total > 1 ? ` (${question.index + 1}/${question.total})` : '';
  const header = question.header ? `${question.header}` : 'AskUserQuestion';
  const optCount = question.options.length;
  const clampedOptCursor = Math.max(0, Math.min(optionCursor, optCount));

  return h(
    Box,
    { flexDirection: 'column', gap: 1 },
    h(
      Box,
      { gap: 1 },
      h(Text, { bold: true, color: THEME.accent }, `${header}${progress}`),
      session ? h(Text, { color: THEME.textDim }, `(${session})`) : null,
    ),
    question.question ? h(Text, { bold: true, color: THEME.text, wrap: 'wrap' }, question.question) : null,
    h(
      Box,
      { flexDirection: 'column' },
      question.options.map((opt, idx) => {
        const focused = !replyMode && clampedOptCursor === idx;
        const checked = question.multiSelect ? (selectedIndices.includes(idx) ? '[x] ' : '[ ] ') : '';
        const desc = opt?.description ? ` - ${oneLine(opt.description, 56)}` : '';
        return h(
          Text,
          {
            key: idx,
            bold: focused,
<<<<<<< HEAD
            color: focused ? 'black' : undefined,
            backgroundColor: focused ? 'white' : undefined,
=======
            color: focused ? THEME.activeText : THEME.text,
            backgroundColor: focused ? THEME.activeFill : undefined,
>>>>>>> relie/goal-130-b56
            wrap: 'truncate-end',
          },
          h(Text, { color: focused ? THEME.accent : THEME.textDim }, focused ? '▎ ' : '  '),
          `[${idx + 1}] ${checked}${opt?.label ?? ''}${desc}`,
        );
      }),
      h(
        Text,
        {
          bold: !replyMode && clampedOptCursor === optCount,
<<<<<<< HEAD
          color: !replyMode && clampedOptCursor === optCount ? 'black' : 'gray',
          backgroundColor: !replyMode && clampedOptCursor === optCount ? 'white' : undefined,
=======
          color: !replyMode && clampedOptCursor === optCount ? THEME.activeText : THEME.textSecondary,
          backgroundColor: !replyMode && clampedOptCursor === optCount ? THEME.activeFill : undefined,
>>>>>>> relie/goal-130-b56
        },
        h(
          Text,
          { color: !replyMode && clampedOptCursor === optCount ? THEME.accent : THEME.textDim },
          !replyMode && clampedOptCursor === optCount ? '▎ ' : '  ',
        ),
        '[r] Other (free-text reply)',
      ),
    ),
    replyMode
      ? h(
          Box,
          { borderStyle: 'round', borderColor: THEME.accent, paddingX: 1 },
          h(Text, { bold: true, color: THEME.accent }, 'Reply: '),
          h(Text, { color: THEME.text }, `${replyText}_`),
        )
      : null,
  );
}

function ToolApprovalDetail({ item, replyMode, replyText }) {
  const session = sessionLabel(item);
  const inputLines = formatToolInputLines(item?.input);

  return h(
    Box,
    { flexDirection: 'column', gap: 1 },
    h(
      Box,
      { gap: 1 },
      h(Text, { bold: true, color: THEME.warning }, item?.tool || 'Tool Approval'),
      session ? h(Text, { color: THEME.textDim }, `(${session})`) : null,
    ),
    item?.summary ? h(Text, { color: THEME.text, wrap: 'wrap' }, item.summary) : null,
    item?.prompt && item.prompt !== item.summary ? h(Text, { color: THEME.textSecondary, wrap: 'wrap' }, item.prompt) : null,
    inputLines.length > 0
      ? h(
          Box,
          { flexDirection: 'column', paddingLeft: 1 },
          inputLines.map((line, idx) => h(Text, { key: idx, color: THEME.accent, wrap: 'truncate-end' }, line)),
        )
      : null,
    Array.isArray(item?.suggestions) && item.suggestions.length > 0
      ? h(Text, { color: THEME.textDim }, `Session rule available (press A to allow for session)`)
      : null,
    replyMode
      ? h(
          Box,
          { borderStyle: 'round', borderColor: THEME.warning, paddingX: 1 },
          h(Text, { bold: true, color: THEME.warning }, 'Deny message: '),
          h(Text, { color: THEME.text }, `${replyText}_`),
        )
      : null,
  );
}

/**
 * Interactive Ink view for listing and answering pending tool approvals and AskUserQuestion prompts.
 */
export function ApprovalsView({ workspace, proposals, onClose, onRefresh, width = 96, height = 24 }) {
  const readApprovals = useCallback(() => {
    if (workspace) return listPendingApprovals(workspace);
    return Array.isArray(proposals) ? proposals : [];
  }, [workspace, proposals]);

  const [approvals, setApprovals] = useState(() => readApprovals());
  const [cursor, setCursor] = useState(0);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [optionCursor, setOptionCursor] = useState(0);
  const [selectedOptions, setSelectedOptions] = useState({});
  const [answers, setAnswers] = useState({});
  const [replyMode, setReplyMode] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [statusMessage, setStatusMessage] = useState('');

  useEffect(() => {
    setApprovals(readApprovals());
  }, [readApprovals]);

  useEffect(() => {
    if (!workspace) return undefined;
    const timer = setInterval(() => {
      const next = listPendingApprovals(workspace);
      setApprovals((prev) => {
        if (prev.length !== next.length) return next;
        const same = prev.every((item, idx) => item.id === next[idx]?.id && item.updatedAt === next[idx]?.updatedAt);
        return same ? prev : next;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [workspace]);

  const clampedCursor = approvals.length === 0 ? -1 : Math.max(0, Math.min(cursor, approvals.length - 1));
  const activeItem = clampedCursor >= 0 ? approvals[clampedCursor] : null;
  const activeQuestion = useMemo(
    () => (activeItem ? resolveActiveQuestion(activeItem, questionIndex) : null),
    [activeItem, questionIndex],
  );

  const resetPromptState = useCallback(() => {
    setQuestionIndex(0);
    setOptionCursor(0);
    setReplyMode(false);
    setReplyText('');
  }, []);

  const commitAnswer = useCallback(
    (item, payload, status) => {
      if (!item?.id) return;
      const ok = workspace ? writeApprovalAnswer(workspace, item.id, payload) : true;
      if (ok) {
        setStatusMessage(status);
        setApprovals((prev) => (workspace ? listPendingApprovals(workspace) : prev.filter((x) => x.id !== item.id)));
        setAnswers({});
        resetPromptState();
        onRefresh?.();
      } else {
        setStatusMessage(`Failed to write answer for ${item.id}`);
      }
    },
    [workspace, onRefresh, resetPromptState],
  );

  const submitQuestionStep = useCallback(
    (item, q, answerText) => {
      const qKey = q.question || item.prompt || item.summary || 'answer';
      const nextAnswers = { ...answers, [qKey]: answerText };
      if (q.index + 1 < q.total) {
        setAnswers(nextAnswers);
        setQuestionIndex(q.index + 1);
        setOptionCursor(0);
        setReplyMode(false);
        setReplyText('');
        return;
      }
      commitAnswer(item, { allow: true, answers: nextAnswers }, `Answered ${item.id}`);
    },
    [answers, commitAnswer],
  );

  const toggleMultiOption = useCallback(
    (itemId, qIdx, optIdx) => {
      const key = `${itemId}:${qIdx}`;
      setSelectedOptions((prev) => {
        const current = Array.isArray(prev[key]) ? prev[key] : [];
        const next = current.includes(optIdx)
          ? current.filter((x) => x !== optIdx)
          : [...current, optIdx].sort((a, b) => a - b);
        return { ...prev, [key]: next };
      });
    },
    [],
  );

  useInput((input, key) => {
    if (replyMode) {
      if (key.escape) {
        setReplyMode(false);
        setReplyText('');
        return;
      }
      if (key.backspace || key.delete) {
        setReplyText((prev) => {
          const chars = Array.from(prev);
          chars.pop();
          return chars.join('');
        });
        return;
      }
      if (key.return) {
        const trimmed = replyText.trim();
        if (!activeItem || !trimmed) return;
        if (activeQuestion) {
          submitQuestionStep(activeItem, activeQuestion, trimmed);
        } else {
          commitAnswer(
            activeItem,
            { allow: false, message: trimmed },
            `Denied ${activeItem.tool || activeItem.id}`,
          );
        }
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setReplyText((prev) => `${prev}${input}`);
      }
      return;
    }

    if (key.escape || input === 'q') {
      onClose?.();
      return;
    }

    if (key.upArrow || input === 'k') {
      if (approvals.length === 0) return;
      setCursor((prev) => (prev <= 0 || prev >= approvals.length ? approvals.length - 1 : prev - 1));
      setAnswers({});
      resetPromptState();
      return;
    }

    if (key.downArrow || input === 'j') {
      if (approvals.length === 0) return;
      setCursor((prev) => (prev < 0 || prev >= approvals.length - 1 ? 0 : prev + 1));
      setAnswers({});
      resetPromptState();
      return;
    }

    if (!activeItem) return;

    if (input === 'r' || input === 't') {
      setReplyMode(true);
      setReplyText('');
      return;
    }

    if (activeQuestion) {
      const optCount = activeQuestion.options.length;
      const clampedOpt = Math.max(0, Math.min(optionCursor, optCount));

      if (key.leftArrow || input === 'h') {
        setOptionCursor(clampedOpt <= 0 ? optCount : clampedOpt - 1);
        return;
      }
      if (key.rightArrow || input === 'l') {
        setOptionCursor(clampedOpt >= optCount ? 0 : clampedOpt + 1);
        return;
      }
      if (input >= '1' && input <= '9') {
        const idx = Number(input) - 1;
        if (idx >= optCount) return;
        if (activeQuestion.multiSelect) {
          setOptionCursor(idx);
          toggleMultiOption(activeItem.id, activeQuestion.index, idx);
        } else {
          const label = activeQuestion.options[idx]?.label ?? String(idx + 1);
          submitQuestionStep(activeItem, activeQuestion, label);
        }
        return;
      }
      if (input === ' ' && activeQuestion.multiSelect && clampedOpt < optCount) {
        toggleMultiOption(activeItem.id, activeQuestion.index, clampedOpt);
        return;
      }
      if (key.return) {
        if (clampedOpt === optCount) {
          setReplyMode(true);
          setReplyText('');
          return;
        }
        if (activeQuestion.multiSelect) {
          const keyId = `${activeItem.id}:${activeQuestion.index}`;
          const picked = Array.isArray(selectedOptions[keyId]) && selectedOptions[keyId].length > 0
            ? selectedOptions[keyId]
            : [clampedOpt];
          const text = picked
            .map((idx) => activeQuestion.options[idx]?.label)
            .filter(Boolean)
            .join(', ');
          submitQuestionStep(activeItem, activeQuestion, text);
        } else {
          const label = activeQuestion.options[clampedOpt]?.label ?? '';
          submitQuestionStep(activeItem, activeQuestion, label);
        }
      }
      return;
    }

    if (input === 'A' || (key.shift && input === 'a')) {
      commitAnswer(
        activeItem,
        { allow: true, always: true },
        `Approved ${activeItem.tool || activeItem.id} (session)`,
      );
      return;
    }
    if (input === 'a' || input === 'y' || key.return) {
      commitAnswer(activeItem, { allow: true }, `Approved ${activeItem.tool || activeItem.id}`);
      return;
    }
    if (input === 'd' || input === 'n') {
      commitAnswer(activeItem, { allow: false }, `Denied ${activeItem.tool || activeItem.id}`);
    }
  });

  const safeWidth = Math.max(48, width);
  const safeHeight = Math.max(12, height);
  const bodyHeight = Math.max(8, safeHeight - 4);
  const splitHorizontal = safeWidth >= 72;
  const leftWidth = splitHorizontal ? Math.max(28, Math.floor(safeWidth * 0.44)) : safeWidth;
  const rightWidth = splitHorizontal ? Math.max(28, safeWidth - leftWidth) : safeWidth;
  const listHeight = splitHorizontal ? bodyHeight : Math.max(5, Math.floor(bodyHeight * 0.45));
  const detailHeight = splitHorizontal ? bodyHeight : Math.max(5, bodyHeight - listHeight);

  const selectedKey = activeItem && activeQuestion ? `${activeItem.id}:${activeQuestion.index}` : '';
  const selectedIndices = selectedKey && Array.isArray(selectedOptions[selectedKey])
    ? selectedOptions[selectedKey]
    : [];

  const footerHint = replyMode
    ? 'Enter submit · Esc cancel'
    : activeQuestion
      ? 'j/k item · h/l option · 1-9 pick · Space toggle · Enter submit · r reply · Esc close'
      : activeItem
        ? 'j/k item · a/Enter allow · A session · d/n deny · r reply · Esc close'
        : 'j/k move · Esc/q close';

  return h(
    Box,
    { flexDirection: 'column', width: safeWidth, height: safeHeight },
    h(
      Box,
      {
        borderStyle: 'round',
        borderColor: approvals.length > 0 ? THEME.warning : THEME.border,
        paddingX: 1,
        justifyContent: 'space-between',
      },
      h(
        Box,
        { gap: 1 },
        h(Text, { bold: true, color: approvals.length > 0 ? THEME.warning : THEME.accent }, 'Pending Approvals'),
        h(Text, { color: THEME.textDim }, `(${approvals.length})`),
      ),
      statusMessage
        ? h(Text, { color: THEME.success, wrap: 'truncate-end' }, oneLine(statusMessage, 36))
        : h(Text, { color: THEME.textDim }, 'Esc/q close'),
    ),
    h(
      Box,
      { flexDirection: splitHorizontal ? 'row' : 'column', height: bodyHeight },
      h(ApprovalList, {
        approvals,
        cursor: clampedCursor,
        focused: !replyMode,
        width: leftWidth,
        height: listHeight,
      }),
      h(
        Box,
        {
          flexDirection: 'column',
          width: rightWidth,
          height: detailHeight,
          borderStyle: 'round',
          borderColor: replyMode ? THEME.accent : THEME.border,
          paddingX: 1,
        },
        !activeItem
          ? h(Text, { color: THEME.textDim }, 'Select a pending approval to inspect.')
          : activeQuestion
            ? h(QuestionDetail, {
                item: activeItem,
                question: activeQuestion,
                optionCursor,
                selectedIndices,
                replyMode,
                replyText,
              })
            : h(ToolApprovalDetail, {
                item: activeItem,
                replyMode,
                replyText,
              }),
      ),
    ),
    h(
      Box,
      { paddingX: 1 },
      h(Text, { color: THEME.textDim, wrap: 'truncate-end' }, footerHint),
    ),
  );
}

export default ApprovalsView;

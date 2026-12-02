import { isEscapeKey } from '../input.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reverse: '\x1b[7m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
};

const TRIAGE_STYLES = {
  needs_answer: { label: 'ANSWER', color: `${ANSI.bold}${ANSI.cyan}` },
  needs_approve: { label: 'APPROVE', color: `${ANSI.bold}${ANSI.yellow}` },
  failed: { label: 'FAILED', color: `${ANSI.bold}${ANSI.red}` },
  stalled: { label: 'STALLED', color: `${ANSI.bold}${ANSI.magenta}` },
  running: { label: 'RUNNING', color: ANSI.green },
  done: { label: 'DONE', color: ANSI.dim },
  not_started: { label: 'IDLE', color: ANSI.dim },
};

function oneLine(s, max = 80) {
  const collapsed = String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  const chars = Array.from(collapsed);
  return chars.length > max ? `${chars.slice(0, max).join('')}\u2026` : collapsed;
}

function isQuestionApproval(item) {
  if (!item || typeof item !== 'object') return false;
  if (Array.isArray(item.questions) && item.questions.length > 0) return true;
  const tool = String(item.tool ?? '').trim().toLowerCase();
  return tool === 'askuserquestion' || tool === 'question';
}

function normalizeTriageState(input) {
  if (typeof input === 'string') {
    const key = input
      .trim()
      .replace(/([a-z])([A-Z])/g, '$1_$2')
      .replace(/[\s-]+/g, '_')
      .toLowerCase();
    if (TRIAGE_STYLES[key]) return key;
    if (key === 'error') return 'failed';
    if (key === 'waiting' || key === 'blocked') return 'needs_answer';
    if (key === 'working') return 'running';
    if (key === 'closed' || key === 'completed' || key === 'finished') return 'done';
    return 'not_started';
  }

  if (input && typeof input === 'object') {
    if (typeof input.triage === 'string') {
      return normalizeTriageState(input.triage);
    }
    if (isQuestionApproval(input)) {
      return 'needs_answer';
    }
    if (input.tool || input.prompt || input.summary) {
      return 'needs_approve';
    }
    if (input.error) return 'failed';
    if (typeof input.status === 'string') {
      return normalizeTriageState(input.status);
    }
  }

  return 'not_started';
}

/**
 * Renders a compact triage badge for a triage state string, approval item, or session/goal object.
 */
export function triageBadge(triageOrItem, options = {}) {
  const state = normalizeTriageState(triageOrItem);
  const spec = TRIAGE_STYLES[state] ?? TRIAGE_STYLES.not_started;
  const text = `[${spec.label}]`;
  if (options?.plain) return text;
  return `${spec.color}${text}${ANSI.reset}`;
}

const RAW_ARROWS = {
  '\x1b[A': 'up',
  '\x1b[B': 'down',
  '\x1b[C': 'right',
  '\x1b[D': 'left',
  '\x1bOA': 'up',
  '\x1bOB': 'down',
  '\x1bOC': 'right',
  '\x1bOD': 'left',
};

function normalizeKey(key) {
  // Before the ctrl/meta drop: Node reports a doubled Esc as { name: 'escape', meta: true }.
  if (isEscapeKey(typeof key === 'string' ? key : undefined, key)) return { name: 'escape', char: '', shift: false };
  if (typeof key === 'string') {
    if (RAW_ARROWS[key]) return { name: RAW_ARROWS[key], char: '', shift: false };
    if (key === '\r' || key === '\n') return { name: 'return', char: '', shift: false };
    if (key === '\x7f' || key === '\b') return { name: 'backspace', char: '', shift: false };
    // Any other escape sequence (F-keys, modified arrows, Alt+letter) is ignored.
    if (key.startsWith('\x1b')) return { name: '', char: '', shift: false };
    const char = key.length === 1 && key >= ' ' && key !== '\x7f' ? key : '';
    return { name: key.toLowerCase(), char, shift: char >= 'A' && char <= 'Z' };
  }
  if (key && typeof key === 'object') {
    if (key.ctrl || key.meta) return { name: '', char: '', shift: false };
    const rawName = String(key.name ?? '').toLowerCase();
    const seq = typeof key.sequence === 'string' ? key.sequence : '';
    const shift = Boolean(key.shift) || (seq.length === 1 && seq >= 'A' && seq <= 'Z');
    if (rawName === 'enter' || rawName === 'return' || seq === '\r' || seq === '\n') {
      return { name: 'return', char: '', shift };
    }
    if (rawName === 'backspace' || seq === '\x7f' || seq === '\b') {
      return { name: 'backspace', char: '', shift };
    }
    if (rawName === 'space' || seq === ' ') {
      return { name: 'space', char: ' ', shift };
    }
    const char = seq.length === 1 && seq >= ' ' && seq !== '\x7f'
      ? seq
      : (rawName.length === 1 ? (shift ? rawName.toUpperCase() : rawName) : '');
    return { name: rawName || seq.toLowerCase(), char, shift };
  }
  return { name: '', char: '', shift: false };
}

function activeQuestion(item, state) {
  if (!isQuestionApproval(item)) return null;
  const questions = Array.isArray(item.questions) ? item.questions : [];
  if (questions.length === 0) {
    return {
      header: item.tool || 'Question',
      question: item.prompt || item.summary || 'Reply to prompt',
      multiSelect: false,
      options: [],
      index: 0,
      total: 1,
    };
  }
  const rawIdx = Number.isInteger(state?.questionIndex) ? state.questionIndex : 0;
  const idx = Math.max(0, Math.min(rawIdx, questions.length - 1));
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

function getSelectedIndices(state, itemId, qIndex) {
  const key = `${itemId}:${qIndex}`;
  const raw = state?.selectedOptions?.[key];
  if (Array.isArray(raw)) return raw;
  return [];
}

function setSelectedIndices(state, itemId, qIndex, indices) {
  const key = `${itemId}:${qIndex}`;
  return {
    ...(state?.selectedOptions ?? {}),
    [key]: indices,
  };
}

function approvalPreview(item) {
  return oneLine(
    item?.summary ||
      item?.prompt ||
      item?.questions?.[0]?.question ||
      item?.tool ||
      item?.id,
    72
  );
}

function formatToolDetails(item) {
  const lines = [];
  const tool = item?.tool || 'Tool';
  const session = item?.sessionTitle || item?.sessionId || item?.session || '';
  const meta = session ? ` ${ANSI.dim}(${session})${ANSI.reset}` : '';
  lines.push(`${ANSI.bold}${tool}${ANSI.reset}${meta}`);
  if (item?.summary) {
    lines.push(`  ${oneLine(item.summary, 100)}`);
  }
  if (item?.prompt && item.prompt !== item.summary) {
    lines.push(`  ${ANSI.dim}${oneLine(item.prompt, 100)}${ANSI.reset}`);
  }
  if (item?.input && typeof item.input === 'object') {
    const cmd = item.input.command || item.input.file_path || item.input.path;
    if (cmd) {
      for (const line of String(cmd).replace(/\r\n?/g, '\n').split('\n')) {
        lines.push(`  ${ANSI.cyan}${line}${ANSI.reset}`);
      }
    }
  }
  return lines;
}

function renderDetailSection(item, state) {
  const lines = [];
  if (!item) return lines;

  if (isQuestionApproval(item)) {
    const q = activeQuestion(item, state);
    const session = item?.sessionTitle || item?.sessionId || item?.session || '';
    const sessionTag = session ? ` ${ANSI.dim}(${session})${ANSI.reset}` : '';
    const progress = q.total > 1 ? ` ${ANSI.dim}(${q.index + 1}/${q.total})${ANSI.reset}` : '';
    const header = q.header ? `${q.header}` : 'AskUserQuestion';
    lines.push(`${ANSI.bold}${ANSI.cyan}${header}${ANSI.reset}${progress}${sessionTag}`);
    if (q.question) {
      lines.push(`  ${q.question}`);
    }

    const optCount = q.options.length;
    const rawOptCursor = Number.isInteger(state?.optionCursor) ? state.optionCursor : 0;
    const optCursor = Math.max(0, Math.min(rawOptCursor, optCount));
    const selected = getSelectedIndices(state, item.id, q.index);

    for (let i = 0; i < optCount; i += 1) {
      const opt = q.options[i] ?? {};
      const focused = !state?.replyMode && optCursor === i;
      const marker = focused ? '>' : ' ';
      const check = q.multiSelect ? (selected.includes(i) ? '[x] ' : '[ ] ') : '';
      const desc = opt.description ? ` ${ANSI.dim}- ${oneLine(opt.description, 60)}${ANSI.reset}` : '';
      const row = `  ${marker} [${i + 1}] ${check}${opt.label ?? ''}${desc}`;
      lines.push(focused ? `${ANSI.reverse}${row}${ANSI.reset}` : row);
    }

    const otherFocused = !state?.replyMode && optCursor === optCount;
    const otherMarker = otherFocused ? '>' : ' ';
    const otherRow = `  ${otherMarker} [r] Other (free-text reply)`;
    lines.push(otherFocused ? `${ANSI.reverse}${otherRow}${ANSI.reset}` : otherRow);
  } else {
    lines.push(...formatToolDetails(item));
  }

  if (state?.replyMode) {
    const label = isQuestionApproval(item) ? 'Reply' : 'Message';
    lines.push(`  ${ANSI.bold}${label}:${ANSI.reset} ${state.replyText ?? ''}_`);
  }

  return lines;
}

/**
 * Pure renderer for the pending approvals and AskUserQuestion view.
 */
export function renderApprovalsView(state = {}) {
  const approvals = state?.approvals ?? [];
  const cursor = Number.isInteger(state?.cursor) ? state.cursor : 0;
  const lines = [];

  const countTag = approvals.length > 0 ? ` ${ANSI.dim}(${approvals.length})${ANSI.reset}` : '';
  lines.push(`${ANSI.bold}Pending Approvals${ANSI.reset}${countTag}`);
  lines.push('');

  if (approvals.length === 0) {
    lines.push(`  ${ANSI.dim}(no pending approvals)${ANSI.reset}`);
    if (state?.statusMessage) {
      lines.push('');
      lines.push(`${ANSI.yellow}${state.statusMessage}${ANSI.reset}`);
    }
    lines.push('');
    lines.push(`${ANSI.dim}\u2191/\u2193 move \u00b7 q back${ANSI.reset}`);
    return lines.join('\n');
  }

  for (let i = 0; i < approvals.length; i += 1) {
    const item = approvals[i];
    const selected = i === cursor;
    const marker = selected ? '>' : ' ';
    const badge = triageBadge(item);
    const preview = approvalPreview(item);
    const session = item?.sessionTitle || item?.sessionId || item?.session || '';
    const sessionTag = session ? ` ${ANSI.dim}(${session})${ANSI.reset}` : '';
    const row = `  ${marker} ${badge} ${preview}${sessionTag}`;
    lines.push(selected ? `${ANSI.reverse}${row}${ANSI.reset}` : row);
  }

  const activeItem = cursor >= 0 && cursor < approvals.length ? approvals[cursor] : null;
  if (activeItem) {
    lines.push('');
    lines.push(...renderDetailSection(activeItem, state));
  }

  if (state?.statusMessage) {
    lines.push('');
    lines.push(`${ANSI.yellow}${state.statusMessage}${ANSI.reset}`);
  }

  lines.push('');
  if (state?.replyMode) {
    lines.push(`${ANSI.dim}Type reply \u00b7 Enter submit \u00b7 Esc cancel${ANSI.reset}`);
  } else if (activeItem && isQuestionApproval(activeItem)) {
    lines.push(
      `${ANSI.dim}\u2191/\u2193 item \u00b7 \u2190/\u2192 option \u00b7 1-9 pick \u00b7 Enter submit \u00b7 r reply${ANSI.reset}`
    );
  } else {
    lines.push(`${ANSI.dim}\u2191/\u2193 item \u00b7 a/y allow \u00b7 A allow session \u00b7 d/n deny \u00b7 r reply${ANSI.reset}`);
  }

  return lines.join('\n');
}

function submitQuestionAnswer(state, item, q, answerText) {
  const qKey = q.question || item.prompt || item.summary || 'answer';
  const nextAnswers = {
    ...(state?.answers ?? {}),
    [qKey]: answerText,
  };

  if (q.index + 1 < q.total) {
    return {
      state: {
        ...state,
        questionIndex: q.index + 1,
        optionCursor: 0,
        replyMode: false,
        replyText: '',
        answers: nextAnswers,
      },
      intent: null,
    };
  }

  return {
    state: {
      ...state,
      questionIndex: 0,
      optionCursor: 0,
      replyMode: false,
      replyText: '',
      answers: {},
    },
    intent: {
      type: 'answer',
      id: item.id,
      allow: true,
      answers: nextAnswers,
      answer: answerText,
    },
  };
}

/**
 * Pure key handler for the approvals view.
 * Returns `{ state, intent }` where `intent` is `null` or one of:
 * - `{ type: 'approve', id, allow: true, always?: boolean }`
 * - `{ type: 'deny', id, allow: false, message? }`
 * - `{ type: 'answer', id, allow: true, answers, answer }`
 */
export function approvalsKey(state = {}, key) {
  const approvals = state?.approvals ?? [];
  const cur = Number.isInteger(state?.cursor) ? state.cursor : 0;
  const activeItem = cur >= 0 && cur < approvals.length ? approvals[cur] : null;
  const { name, char, shift } = normalizeKey(key);

  if (state?.replyMode) {
    if (name === 'escape') {
      return {
        state: { ...state, replyMode: false, replyText: '' },
        intent: null,
      };
    }
    if (name === 'backspace') {
      const currentText = String(state.replyText ?? '');
      const chars = Array.from(currentText);
      chars.pop();
      return {
        state: { ...state, replyText: chars.join('') },
        intent: null,
      };
    }
    if (name === 'return') {
      const text = String(state.replyText ?? '').trim();
      if (!activeItem || !text) {
        return { state, intent: null };
      }
      if (isQuestionApproval(activeItem)) {
        const q = activeQuestion(activeItem, state);
        return submitQuestionAnswer(state, activeItem, q, text);
      }
      return {
        state: { ...state, replyMode: false, replyText: '' },
        intent: {
          type: 'deny',
          id: activeItem.id,
          allow: false,
          message: text,
        },
      };
    }
    if (char) {
      return {
        state: { ...state, replyText: `${state.replyText ?? ''}${char}` },
        intent: null,
      };
    }
    return { state, intent: null };
  }

  if (name === 'up' || name === 'k') {
    if (approvals.length === 0) {
      return { state: { ...state, cursor: -1 }, intent: null };
    }
    const next = cur <= 0 || cur >= approvals.length ? approvals.length - 1 : cur - 1;
    return {
      state: {
        ...state,
        cursor: next,
        optionCursor: 0,
        questionIndex: 0,
        replyMode: false,
        replyText: '',
      },
      intent: null,
    };
  }

  if (name === 'down' || name === 'j') {
    if (approvals.length === 0) {
      return { state: { ...state, cursor: -1 }, intent: null };
    }
    const next = cur < 0 || cur >= approvals.length - 1 ? 0 : cur + 1;
    return {
      state: {
        ...state,
        cursor: next,
        optionCursor: 0,
        questionIndex: 0,
        replyMode: false,
        replyText: '',
      },
      intent: null,
    };
  }

  if (!activeItem) {
    return { state, intent: null };
  }

  if (name === 'r' || name === 't') {
    return {
      state: { ...state, replyMode: true, replyText: '' },
      intent: null,
    };
  }

  if (isQuestionApproval(activeItem)) {
    const q = activeQuestion(activeItem, state);
    const optCount = q.options.length;
    const rawOpt = Number.isInteger(state?.optionCursor) ? state.optionCursor : 0;
    const optCursor = Math.max(0, Math.min(rawOpt, optCount));

    if (name === 'left' || name === 'h') {
      const nextOpt = optCursor <= 0 ? optCount : optCursor - 1;
      return { state: { ...state, optionCursor: nextOpt }, intent: null };
    }

    if (name === 'right' || name === 'l') {
      const nextOpt = optCursor >= optCount ? 0 : optCursor + 1;
      return { state: { ...state, optionCursor: nextOpt }, intent: null };
    }

    if (name >= '1' && name <= '9') {
      const idx = Number(name) - 1;
      if (idx < optCount) {
        if (q.multiSelect) {
          const prev = getSelectedIndices(state, activeItem.id, q.index);
          const nextSel = prev.includes(idx)
            ? prev.filter((x) => x !== idx)
            : [...prev, idx].sort((a, b) => a - b);
          return {
            state: {
              ...state,
              optionCursor: idx,
              selectedOptions: setSelectedIndices(state, activeItem.id, q.index, nextSel),
            },
            intent: null,
          };
        }
        const label = q.options[idx]?.label ?? String(idx + 1);
        return submitQuestionAnswer(state, activeItem, q, label);
      }
      return { state, intent: null };
    }

    if (name === 'space' && q.multiSelect && optCursor < optCount) {
      const prev = getSelectedIndices(state, activeItem.id, q.index);
      const nextSel = prev.includes(optCursor)
        ? prev.filter((x) => x !== optCursor)
        : [...prev, optCursor].sort((a, b) => a - b);
      return {
        state: {
          ...state,
          selectedOptions: setSelectedIndices(state, activeItem.id, q.index, nextSel),
        },
        intent: null,
      };
    }

    if (name === 'return') {
      if (optCursor === optCount) {
        return {
          state: { ...state, replyMode: true, replyText: '' },
          intent: null,
        };
      }
      if (q.multiSelect) {
        const selected = getSelectedIndices(state, activeItem.id, q.index);
        const indices = selected.length > 0 ? selected : [optCursor];
        const answer = indices
          .map((idx) => q.options[idx]?.label)
          .filter(Boolean)
          .join(', ');
        return submitQuestionAnswer(state, activeItem, q, answer);
      }
      const label = q.options[optCursor]?.label ?? '';
      return submitQuestionAnswer(state, activeItem, q, label);
    }

    return { state, intent: null };
  }

  // Standard tool approval keys
  if (char === 'A' || (shift && name === 'a')) {
    return {
      state,
      intent: { type: 'approve', id: activeItem.id, allow: true, always: true },
    };
  }

  if (name === 'a' || name === 'y' || name === 'return') {
    return {
      state,
      intent: { type: 'approve', id: activeItem.id, allow: true },
    };
  }

  if (name === 'd' || name === 'n') {
    return {
      state,
      intent: { type: 'deny', id: activeItem.id, allow: false },
    };
  }

  return { state, intent: null };
}

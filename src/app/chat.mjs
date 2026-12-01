import readline from 'node:readline';
import { listProjects } from '../infra/db/projects.mjs';
import { getSession, getTurns } from '../infra/db/sessions.mjs';
import { buildSources, emptyInput, inputKey, renderInputLine, renderSuggestions, suggestions } from './input.mjs';
import { approvalsKey, renderApprovalsView, triageBadge } from './views/approvals.mjs';
import { buildTranscriptLines } from './views/transcript.mjs';

/**
 * A chat window for one Relie session: the live transcript plus a prompt line that sends
 * messages, session controls (`/stop`, `/close`, `/queue`, `/goal <id>`), and pending
 * approval/question responses through the running Relie server.
 */

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  clearScreen: '\x1b[2J\x1b[H',
};

const BUILTIN_COMMANDS = [
  { name: 'stop', description: 'Stop the current running turn.' },
  { name: 'close', description: 'Close and archive this session.' },
  { name: 'queue', description: 'List or remove queued prompts (/queue [rm <index>]).' },
  { name: 'goal', description: 'Link or unlink a goal (/goal <id> | none).' },
  { name: 'approvals', description: 'Review pending approvals or questions.' },
];

function clip(text, width) {
  const s = String(text ?? '');
  if (s.length <= width) return s;
  return `${s.slice(0, Math.max(0, width - 1))}\u2026`;
}

function queueItemLabel(item) {
  if (typeof item === 'string') return item;
  return item?.prompt ?? item?.text ?? item?.message ?? JSON.stringify(item);
}

/**
 * Parses built-in chat control slash commands (`/stop`, `/close`, `/queue`, `/goal`, `/approvals`).
 * Returns `null` for normal prompts and skill invocations (e.g. `/brief`).
 */
export function parseChatCommand(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const cmd = match[1].toLowerCase();
  const rest = (match[2] ?? '').trim();

  if (cmd === 'stop') return { type: 'stop' };
  if (cmd === 'close') return { type: 'close' };
  if (cmd === 'approvals' || cmd === 'approve') return { type: 'approvals' };

  if (cmd === 'queue') {
    if (!rest || rest.toLowerCase() === 'list') return { type: 'queue-list' };
    const rmMatch = /^(?:rm|remove|del|delete)\s+(\d+)$/i.exec(rest);
    if (rmMatch) return { type: 'queue-remove', index: Number.parseInt(rmMatch[1], 10) };
    return { type: 'queue-usage' };
  }

  if (cmd === 'goal') {
    if (!rest) return { type: 'goal-show' };
    if (/^(?:none|clear|unlink|null)$/i.test(rest)) return { type: 'goal-set', goalId: null };
    const idMatch = /^#?(\d+)$/.exec(rest);
    if (idMatch) {
      const goalId = Number.parseInt(idMatch[1], 10);
      if (goalId > 0) return { type: 'goal-set', goalId };
    }
    return { type: 'goal-usage' };
  }

  return null;
}

/** Pure frame renderer. `scroll` = lines up from the bottom (0 = follow the newest turn). */
export function renderChat({
  session = {},
  turns = [],
  input = emptyInput(),
  sources = {},
  scroll = 0,
  status = '',
  queue = [],
  approvals = [],
  approvalState = null,
  approvalMode = false,
  width = 80,
  height = 24,
} = {}) {
  const w = Math.max(30, width || 80);
  const h = Math.max(10, height || 24);
  const title = session.shortTitle || session.title || session.id || 'Chat';
  const running = session.status === 'running';
  const head = `${ANSI.bold}${title}${ANSI.reset} ${ANSI.dim}[${session.engine ?? '?'}] ${session.project ?? 'General'}${session.goalId ? ` · goal #${session.goalId}` : ''}${ANSI.reset} ${running ? `${ANSI.green}● running${ANSI.reset}` : `${ANSI.dim}(${session.status ?? '?'})${ANSI.reset}`}`;
  const rule = `${ANSI.dim}${'─'.repeat(w)}${ANSI.reset}`;

  if (approvalMode && approvals.length > 0) {
    const panelLines = renderApprovalsView({
      ...(approvalState ?? {}),
      approvals,
      statusMessage: status,
    }).split('\n');
    const footer = [
      rule,
      `${ANSI.dim}Ctrl+A / Esc back to chat · Ctrl+C exit${ANSI.reset}`,
    ];
    const bodyHeight = Math.max(1, h - 2 - footer.length);
    const body = panelLines.slice(0, bodyHeight);
    while (body.length < bodyHeight) body.push('');
    return [head, rule, ...body, ...footer].join('\n');
  }

  const queueLines = [];
  if (queue.length > 0) {
    const shown = queue.slice(0, 3);
    shown.forEach((item, idx) => {
      queueLines.push(`${ANSI.dim}  queued [${idx}] ${clip(queueItemLabel(item), w - 16)}${ANSI.reset}`);
    });
    if (queue.length > shown.length) {
      queueLines.push(`${ANSI.dim}  … +${queue.length - shown.length} more (/queue)${ANSI.reset}`);
    }
  }

  const approvalBanner = [];
  if (approvals.length > 0) {
    const first = approvals[0];
    const summary = clip(first.summary || first.prompt || first.questions?.[0]?.question || first.tool || first.id, w - 36);
    approvalBanner.push(
      `${ANSI.yellow}  ${triageBadge(first)} ${approvals.length} pending: ${summary} ${ANSI.cyan}(Ctrl+A)${ANSI.reset}`,
    );
  }

  const popup = renderSuggestions(input, sources, { width: w });
  const footer = [
    rule,
    ...queueLines,
    ...approvalBanner,
    renderInputLine(input, { width: w, placeholder: running ? 'Message (queues after the current turn)…' : 'Message…  /skill  @repo' }),
    ...popup,
    status
      ? `${ANSI.yellow}${status}${ANSI.reset}`
      : `${ANSI.dim}Enter send · /stop /close /queue /goal · PgUp/PgDn scroll · Esc/Ctrl+C close${ANSI.reset}`,
  ];
  const bodyHeight = Math.max(1, h - 2 - footer.length);
  const all = buildTranscriptLines(turns, w);
  const maxScroll = Math.max(0, all.length - bodyHeight);
  const s = Math.max(0, Math.min(scroll, maxScroll));
  const end = all.length - s;
  const body = all.slice(Math.max(0, end - bodyHeight), end);
  while (body.length < bodyHeight) body.unshift('');
  return [head, rule, ...body, ...footer].join('\n');
}

function setRaw(stdin, on) {
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(on);
}

function sessionMatchesApproval(item, sessionId) {
  if (!item || typeof item !== 'object') return false;
  return (item.sessionId ?? item.session) === sessionId;
}

/** Runs the interactive chat window until Esc / Ctrl+C. */
export async function runChat({ db, id, api, stdin = process.stdin, stdout = process.stdout, refreshMs = 1500 } = {}) {
  let session = getSession(db, id);
  if (!session) throw new Error(`Session not found: ${id}`);
  let turns = getTurns(db, id);
  let input = emptyInput();
  let scroll = 0;
  let status = api?.available?.() ? '' : 'Relie is not running: you can read this chat but not send to it';
  let sources = buildSources({ skills: BUILTIN_COMMANDS, projects: safe(() => listProjects(db), []) });
  let sending = false;
  let queue = [];
  let approvals = [];
  let approvalMode = false;
  let approvalState = {
    cursor: 0,
    optionCursor: 0,
    questionIndex: 0,
    replyMode: false,
    replyText: '',
    selectedOptions: {},
    answers: {},
  };

  if (stdout.isTTY) stdout.write(`\x1b]0;${(session.shortTitle || session.title || id).replace(/[\x00-\x1f]/g, '')}\x07`);

  const draw = () => {
    stdout.write(
      `${ANSI.clearScreen}${renderChat({
        session,
        turns,
        input,
        sources,
        scroll,
        status,
        queue,
        approvals,
        approvalState,
        approvalMode,
        width: stdout.columns,
        height: stdout.rows,
      })}`,
    );
  };

  const syncApprovals = async () => {
    if (!api?.available?.() || typeof api.listApprovals !== 'function') return false;
    try {
      const all = await api.listApprovals();
      const next = (Array.isArray(all) ? all : []).filter((a) => sessionMatchesApproval(a, id));
      const prevIds = approvals.map((a) => a.id).join(',');
      const nextIds = next.map((a) => a.id).join(',');
      approvals = next;
      if (approvals.length === 0) {
        approvalMode = false;
        approvalState = { ...approvalState, cursor: 0, replyMode: false, replyText: '' };
      } else if (approvalState.cursor >= approvals.length || approvalState.cursor < 0) {
        approvalState = { ...approvalState, cursor: 0 };
      }
      return prevIds !== nextIds;
    } catch {
      return false;
    }
  };

  // Completion lists and pending approvals come from the server; the window works without them.
  if (api?.available?.()) {
    Promise.all([
      api.skills?.().catch(() => []) ?? [],
      api.links?.().catch(() => []) ?? [],
      api.plugins?.().catch(() => []) ?? [],
      syncApprovals(),
    ]).then(([skills, links, plugins]) => {
      sources = buildSources({
        skills: [...BUILTIN_COMMANDS, ...(Array.isArray(skills) ? skills : [])],
        links,
        plugins,
        projects: safe(() => listProjects(db), []),
      });
      draw();
    });
  }

  readline.emitKeypressEvents(stdin);
  setRaw(stdin, true);
  stdin.resume?.();
  draw();

  await new Promise((resolve) => {
    const timer = refreshMs > 0
      ? setInterval(async () => {
          const next = getSession(db, id);
          const nextTurns = getTurns(db, id);
          const changed = nextTurns.length !== turns.length || next?.status !== session.status;
          session = next ?? session;
          turns = nextTurns;
          const approvalsChanged = await syncApprovals();
          if (changed || approvalsChanged) draw();
        }, refreshMs)
      : null;

    const stop = () => {
      if (timer) clearInterval(timer);
      stdin.off('keypress', onKey);
      setRaw(stdin, false);
      if (stdin === process.stdin) stdin.pause?.();
      resolve();
    };

    const runCommand = async (cmd) => {
      if (cmd.type === 'queue-usage') {
        status = 'Usage: /queue [rm <index>]';
        return draw();
      }
      if (cmd.type === 'goal-usage') {
        status = 'Usage: /goal <id> | none';
        return draw();
      }
      if (cmd.type === 'goal-show') {
        status = session.goalId
          ? `Current goal: #${session.goalId} (use /goal <id> or /goal none)`
          : 'Usage: /goal <id> | none';
        return draw();
      }
      if (!api?.available?.()) {
        status = 'Relie is not running: start the app to control this session';
        return draw();
      }
      if (sending) return;
      sending = true;
      status = 'Working…';
      draw();
      try {
        if (cmd.type === 'stop') {
          await api.stopSession(id);
          status = 'Stopped current turn';
        } else if (cmd.type === 'close') {
          await api.closeSession(id);
          status = 'Session closed';
        } else if (cmd.type === 'queue-list') {
          queue = await api.getQueue(id);
          status = queue.length > 0 ? `Queue (${queue.length})` : 'Queue is empty';
        } else if (cmd.type === 'queue-remove') {
          queue = await api.removeQueueItem(id, cmd.index);
          status = queue.length > 0 ? `Removed #${cmd.index}; ${queue.length} queued` : 'Queue cleared';
        } else if (cmd.type === 'goal-set') {
          await api.setSessionGoal(id, cmd.goalId);
          status = cmd.goalId != null ? `Linked to goal #${cmd.goalId}` : 'Unlinked from goal';
        } else if (cmd.type === 'approvals') {
          await syncApprovals();
          if (approvals.length > 0) {
            approvalMode = true;
            status = '';
          } else {
            status = 'No pending approvals';
          }
        }
      } catch (err) {
        status = `Command failed: ${err?.message ?? err}`;
      } finally {
        sending = false;
        turns = getTurns(db, id);
        session = getSession(db, id) ?? session;
        if (cmd.type === 'close' && status === 'Session closed') {
          session = { ...session, status: 'closed' };
        } else if (cmd.type === 'goal-set' && !status.startsWith('Command failed')) {
          session = { ...session, goalId: cmd.goalId };
        }
        draw();
      }
    };

    const onKey = async (str, key = {}) => {
      if (key.ctrl && key.name === 'c') return stop();

      if (key.ctrl && key.name === 'a' && approvals.length > 0) {
        approvalMode = !approvalMode;
        status = '';
        return draw();
      }

      if (approvalMode && approvals.length > 0) {
        if (!approvalState.replyMode && key.name === 'escape') {
          approvalMode = false;
          status = '';
          return draw();
        }
        const { state: nextApprovalState, intent } = approvalsKey({ ...approvalState, approvals }, key);
        approvalState = { ...nextApprovalState };
        if (intent) {
          if (!api?.available?.()) {
            status = 'Relie is not running: start the app to answer approvals';
            return draw();
          }
          if (sending) return;
          sending = true;
          status = 'Submitting…';
          draw();
          try {
            await api.answerApproval(intent.id, {
              allow: intent.allow,
              answers: intent.answers ?? null,
              message: intent.message ?? null,
            });
            status = intent.type === 'approve' ? 'Approved' : intent.type === 'deny' ? 'Denied' : 'Answer sent';
            await syncApprovals();
          } catch (err) {
            status = `Approval failed: ${err?.message ?? err}`;
          } finally {
            sending = false;
            turns = getTurns(db, id);
            session = getSession(db, id) ?? session;
            draw();
          }
          return;
        }
        return draw();
      }

      const open = suggestions(input, sources).items.length > 0;
      if (!open) {
        if (key.name === 'escape' && !input.text) return stop();
        const page = Math.max(1, (stdout.rows || 24) - 8);
        const scrollKeys = { pageup: page, pagedown: -page, home: 1e9, end: -1e9 };
        if (key.name in scrollKeys || (!input.text && (key.name === 'up' || key.name === 'down'))) {
          const delta = scrollKeys[key.name] ?? (key.name === 'up' ? 1 : -1);
          scroll = Math.max(0, scroll + delta);
          return draw();
        }
      }
      const res = inputKey(input, str, key, sources);
      input = res.state;
      if (res.cancel) {
        input = emptyInput();
        return draw();
      }
      if (res.submit) {
        const text = res.submit;
        const cmd = parseChatCommand(text);
        if (cmd) {
          input = emptyInput();
          return runCommand(cmd);
        }
        if (!api?.available?.()) {
          status = 'Relie is not running: start the app to send messages';
          return draw();
        }
        if (sending) return;
        sending = true;
        input = emptyInput();
        status = 'Sending…';
        draw();
        try {
          await api.sendMessage(id, text);
          status = '';
          scroll = 0;
        } catch (err) {
          input = emptyInput(text);
          status = `Not sent: ${err?.message ?? err}`;
        } finally {
          sending = false;
          turns = getTurns(db, id);
          session = getSession(db, id) ?? session;
          draw();
        }
        return;
      }
      if (res.handled) {
        status = status.startsWith('Relie is not running') ? status : '';
        draw();
      }
    };
    stdin.on('keypress', onKey);
  });
}

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

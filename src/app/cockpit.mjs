import readline from 'node:readline';
import {
  completeTask,
  decide,
  listParked,
  listProposals,
  listTasks,
  takeParked,
} from '../infra/db/board.mjs';
import {
  addNote,
  getGoal,
  goalEvents,
  listGoalClaims,
  listGoalGates,
  listGoals,
  reopenGoal,
  setGoalStatus,
  updateGoal,
} from '../infra/db/goals.mjs';
import { projectTree } from '../infra/db/projects.mjs';
import { getSession, getTurns, mapSession, SESSION_COLS } from '../infra/db/sessions.mjs';
import { createApi } from '../infra/api.mjs';
import { resumeCommand, runResume } from './resume.mjs';
import { approvalsKey, renderApprovalsView, triageBadge } from './views/approvals.mjs';
import { boardKey, renderBoardView } from './views/board.mjs';
import { goalViewKey, renderGoalView } from './views/goal.mjs';
import { renderTranscript, transcriptKey } from './views/transcript.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reverse: '\x1b[7m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  clearScreen: '\x1b[2J\x1b[H',
};

/** Flattens a projectTree into an ordered list of selectable session entries. */
export function flattenSessions(tree) {
  const items = [];
  for (const cat of tree ?? []) {
    for (const proj of cat.projects ?? []) {
      for (const session of proj.sessions ?? []) {
        items.push({
          category: cat.category,
          project: proj.name,
          session,
        });
      }
    }
  }
  return items;
}

function keepCursorById(prevItems, prevCursor, nextItems, getId) {
  if (nextItems.length === 0) return -1;
  if (prevCursor >= 0 && prevCursor < prevItems.length) {
    const selectedId = getId(prevItems[prevCursor]);
    const idx = nextItems.findIndex((item) => getId(item) === selectedId);
    if (idx !== -1) return idx;
    return Math.min(prevCursor, nextItems.length - 1);
  }
  return 0;
}

function readSessionsState(db, showClosed, prevItems = [], prevCursor = -1) {
  const tree = projectTree(db, { includeClosed: showClosed });
  const items = flattenSessions(tree);
  const cursor = keepCursorById(prevItems, prevCursor, items, (it) => it.session.id);
  return { tree, items, cursor };
}

function boardSelectionItems({ proposals = [], tasks = [], parked = [] }) {
  return [
    ...proposals.map((p) => `p:${p.id}`),
    ...tasks.map((t) => `t:${t.id}`),
    ...parked.map((k) => `k:${k.id}`),
  ];
}

function readBoardState(db, prevState = null) {
  const goals = listGoals(db);
  const proposals = listProposals(db);
  const tasks = listTasks(db);
  const parked = listParked(db);
  const prevKeys = prevState ? boardSelectionItems(prevState) : [];
  const nextKeys = boardSelectionItems({ proposals, tasks, parked });
  const prevCursor = prevState?.cursor ?? -1;
  let cursor = keepCursorById(prevKeys, prevCursor, nextKeys, (k) => k);
  if (prevCursor >= 0 && prevCursor < prevKeys.length && nextKeys.length > 0) {
    const prevKey = prevKeys[prevCursor];
    if (!nextKeys.includes(prevKey)) {
      if (prevKey.startsWith('p:') && proposals.length > 0) {
        cursor = Math.min(prevCursor, proposals.length - 1);
      } else if (prevKey.startsWith('t:') && tasks.length > 0) {
        cursor = Math.min(Math.max(prevCursor, proposals.length), proposals.length + tasks.length - 1);
      }
    }
  }
  return { goals, proposals, tasks, parked, cursor };
}

function readGoalDetailState(db, goalId, prevSessions = [], prevCursor = 0) {
  const goal = getGoal(db, goalId);
  if (!goal) return null;
  const sessions = db
    .prepare(`SELECT ${SESSION_COLS} FROM sessions s WHERE goal_id = ? ORDER BY updated_at DESC, created_at DESC`)
    .all(goalId)
    .map(mapSession);
  const events = goalEvents(db, goalId, { limit: 20 });
  const claims = listGoalClaims(db, goalId);
  const gates = listGoalGates(db, goalId);
  const cursor = sessions.length === 0 ? 0 : Math.max(0, keepCursorById(prevSessions, prevCursor, sessions, (s) => s.id));
  return { goal, sessions, events, claims, gates, cursor };
}

function formatEngineLimit(engine, info) {
  if (info == null) return '';
  if (typeof info === 'string' || typeof info === 'number') {
    return `${engine} ${info}`;
  }
  if (typeof info === 'object') {
    if (info.limited || info.exhausted) return `${engine} limited`;
    if (typeof info.remaining === 'number') {
      const pct = info.remaining >= 0 && info.remaining <= 1 ? Math.round(info.remaining * 100) : Math.round(info.remaining);
      return `${engine} ${pct}%`;
    }
    if (typeof info.remainingPct === 'number') return `${engine} ${Math.round(info.remainingPct)}%`;
    if (typeof info.percent === 'number') return `${engine} ${Math.round(info.percent)}%`;
    if (info.status) return `${engine} ${info.status}`;
  }
  return '';
}

/** Formats `/limits` payload into a compact header summary, or empty string when unavailable. */
export function formatLimitsSummary(limits) {
  if (!limits || typeof limits !== 'object') return '';
  const parts = [];
  for (const [engine, info] of Object.entries(limits)) {
    const formatted = formatEngineLimit(engine, info);
    if (formatted) parts.push(formatted);
  }
  return parts.length > 0 ? `limits: ${parts.join(' · ')}` : '';
}

function renderTabs(tab, { approvalsCount = 0, limits = null } = {}) {
  const sessions =
    tab === 'sessions'
      ? `${ANSI.reverse}${ANSI.bold}[1: Sessions]${ANSI.reset}`
      : `${ANSI.dim}1: Sessions${ANSI.reset}`;
  const board =
    tab === 'board'
      ? `${ANSI.reverse}${ANSI.bold}[2: Board]${ANSI.reset}`
      : `${ANSI.dim}2: Board${ANSI.reset}`;
  const aprBadge =
    approvalsCount > 0
      ? `  ${ANSI.yellow}[A: Approvals (${approvalsCount})]${ANSI.reset}`
      : '';
  const limitsText = formatLimitsSummary(limits);
  const limitsBadge = limitsText ? `  ${ANSI.dim}${limitsText}${ANSI.reset}` : '';
  return `${ANSI.bold}Relie Cockpit${ANSI.reset}  ${sessions}  ${board}${aprBadge}${limitsBadge}`;
}

function findApprovalForSession(approvals, sessionId) {
  if (!Array.isArray(approvals) || !sessionId) return null;
  return approvals.find((a) => (a?.sessionId ?? a?.session) === sessionId) ?? null;
}

function renderPromptOrStatus(prompt, statusMessage) {
  if (prompt) {
    return `${ANSI.bold}${prompt.label}:${ANSI.reset} ${prompt.text ?? ''}_`;
  }
  if (statusMessage) {
    return `${ANSI.yellow}${statusMessage}${ANSI.reset}`;
  }
  return '';
}

/**
 * Pure renderer for the cockpit TUI.
 * Supports Sessions tab, Board tab, Approvals overlay, Goal Detail sub-view, and Transcript sub-view.
 */
export function render(state = {}) {
  if (state?.approvalsOverlay) {
    return renderApprovalsView({
      ...state.approvalsOverlay,
      statusMessage: state.statusMessage ?? state.approvalsOverlay.statusMessage ?? '',
    });
  }

  if (state?.goalDetail) {
    return renderGoalView({
      ...state.goalDetail,
      height: state.height,
      statusMessage: state.prompt
        ? `${state.prompt.label}: ${state.prompt.text ?? ''}_`
        : (state.statusMessage ?? ''),
    });
  }

  if (state?.transcript) {
    return renderTranscript({
      ...state.transcript,
      height: state.height,
      width: state.width,
    });
  }

  const tab = state?.tab === 'board' ? 'board' : 'sessions';
  const statusMessage = state?.statusMessage ?? '';
  const approvals = state?.approvals ?? [];
  const limits = state?.limits ?? null;
  const prompt = state?.prompt ?? null;
  const header = renderTabs(tab, { approvalsCount: approvals.length, limits });

  if (tab === 'board') {
    const boardFrame = renderBoardView({
      goals: state?.goals ?? [],
      proposals: state?.proposals ?? [],
      tasks: state?.tasks ?? [],
      parked: state?.parked ?? [],
      cursor: state?.cursor ?? 0,
    });
    const lines = [header, '', boardFrame];
    const extra = renderPromptOrStatus(prompt, statusMessage);
    if (extra) lines.push('', extra);
    lines.push(`${ANSI.dim}G goal · A approvals · Tab/1-2 tabs · q quit${ANSI.reset}`);
    return lines.join('\n');
  }

  const tree = state?.tree ?? [];
  const cursor = state?.cursor ?? 0;
  const showClosed = Boolean(state?.showClosed);
  const lines = [header, ''];

  if (tree.length === 0) {
    lines.push(`${ANSI.dim}(no projects)${ANSI.reset}`);
  } else {
    let sessionIdx = 0;
    for (const cat of tree) {
      lines.push(`${ANSI.bold}${ANSI.cyan}${cat.category}${ANSI.reset}`);
      for (const proj of cat.projects ?? []) {
        const archivedTag = proj.archived ? ` ${ANSI.dim}(archived)${ANSI.reset}` : '';
        lines.push(`  ${ANSI.bold}${proj.name}${ANSI.reset}${archivedTag}`);
        const sessions = proj.sessions ?? [];
        if (sessions.length === 0) {
          lines.push(`    ${ANSI.dim}(no open sessions)${ANSI.reset}`);
          continue;
        }
        for (const s of sessions) {
          const selected = sessionIdx === cursor;
          const marker = selected ? '>' : ' ';
          const bullet = s.status === 'running' ? `${ANSI.green}●${ANSI.reset}` : `${ANSI.dim}○${ANSI.reset}`;
          const badge = triageBadge(findApprovalForSession(approvals, s.id) ?? s);
          const label = s.shortTitle || s.title || s.id;
          const goalTag = s.goalId != null ? ` ${ANSI.cyan}goal:#${s.goalId}${ANSI.reset}` : '';
          const meta = `${ANSI.dim}[${s.engine}] (${s.status})${ANSI.reset}`;
          const row = `  ${marker} ${bullet} ${badge} ${label} ${meta}${goalTag}`;
          lines.push(selected ? `${ANSI.reverse}${row}${ANSI.reset}` : row);
          sessionIdx += 1;
        }
      }
    }
  }

  lines.push('');
  const extra = renderPromptOrStatus(prompt, statusMessage);
  if (extra) lines.push(extra);
  const closedState = showClosed ? 'on' : 'off';
  lines.push(
    `${ANSI.dim}↑/↓ move · →/v view · Enter resume · x stop · X close · g link · G goal · A approvals · c closed (${closedState}) · Tab/1-2 tabs · q quit${ANSI.reset}`
  );

  return lines.join('\n');
}

/**
 * Renders a single cockpit frame for the given DB and tab ('sessions' | 'board').
 */
export function snapshot({
  db,
  tab = 'sessions',
  includeClosed = false,
  cursor,
  statusMessage = '',
  approvals = [],
  limits = null,
} = {}) {
  const activeTab = tab === 'board' ? 'board' : 'sessions';
  if (activeTab === 'board') {
    const board = readBoardState(db);
    return render({
      tab: 'board',
      ...board,
      cursor: cursor ?? board.cursor,
      statusMessage,
      approvals,
      limits,
    });
  }
  const sessions = readSessionsState(db, includeClosed);
  return render({
    tab: 'sessions',
    ...sessions,
    cursor: cursor ?? sessions.cursor,
    showClosed: includeClosed,
    statusMessage,
    approvals,
    limits,
  });
}

function setRaw(stdin, enabled) {
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(enabled);
  }
}

/**
 * Renders a single non-interactive cockpit frame for the given tab (`sessions` or `board`).
 */
export function snapshotCockpit({ db, tab = 'sessions' } = {}) {
  return snapshot({ db, tab });
}

function handlePromptKey(prompt, str, key) {
  const name = String(key?.name ?? '').toLowerCase();
  const seq = typeof key?.sequence === 'string' ? key.sequence : '';
  if (name === 'escape' || seq === '\x1b') {
    return { action: 'cancel' };
  }
  if (name === 'return' || name === 'enter' || seq === '\r' || seq === '\n') {
    return { action: 'submit', text: prompt.text ?? '' };
  }
  if (name === 'backspace' || seq === '\x7f' || seq === '\b') {
    const chars = Array.from(prompt.text ?? '');
    chars.pop();
    return { action: 'update', prompt: { ...prompt, text: chars.join('') } };
  }
  if (!key?.ctrl && !key?.meta) {
    const ch =
      typeof str === 'string' && str.length === 1 && str >= ' ' && str !== '\x7f'
        ? str
        : (seq.length === 1 && seq >= ' ' && seq !== '\x7f' ? seq : '');
    if (ch) {
      return { action: 'update', prompt: { ...prompt, text: `${prompt.text ?? ''}${ch}` } };
    }
  }
  return { action: 'noop' };
}

/**
 * Runs the interactive cockpit loop using readline keypresses and ANSI rendering,
 * or prints a single frame when `snapshot` is true.
 */
export async function runCockpit({
  db,
  workspace = null,
  api: injectedApi = null,
  stdin = process.stdin,
  stdout = process.stdout,
  spawn,
  refreshMs = 2000,
  snapshot: isSnapshot = false,
  tab: initialTab = 'sessions',
} = {}) {
  let tab = initialTab === 'board' ? 'board' : 'sessions';

  if (isSnapshot) {
    stdout.write(`${snapshot({ db, tab })}\n`);
    return;
  }

  const api = injectedApi ?? (workspace ? createApi({ workspace }) : null);
  const apiReady = () => Boolean(api && (typeof api.available !== 'function' || api.available()));

  let showClosed = false;
  let sessionsState = readSessionsState(db, showClosed);
  let boardState = readBoardState(db);
  let transcript = null;
  let goalDetail = null;
  let showApprovals = false;
  let approvalsState = {
    approvals: [],
    cursor: 0,
    optionCursor: 0,
    questionIndex: 0,
    replyMode: false,
    replyText: '',
    answers: {},
  };
  let limits = null;
  let prompt = null;
  let statusMessage = '';
  let busy = false;

  const refreshDb = () => {
    sessionsState = readSessionsState(db, showClosed, sessionsState.items, sessionsState.cursor);
    boardState = readBoardState(db, boardState);
    if (goalDetail) {
      const nextGoal = readGoalDetailState(db, goalDetail.goal.id, goalDetail.sessions, goalDetail.cursor);
      goalDetail = nextGoal;
    }
    if (transcript) {
      const updated = getSession(db, transcript.session.id);
      transcript = {
        ...transcript,
        session: updated ?? transcript.session,
        turns: getTurns(db, transcript.session.id),
      };
    }
  };

  const refreshRemote = async () => {
    if (!apiReady()) return;
    const [aprRes, limRes] = await Promise.allSettled([
      typeof api.listApprovals === 'function' ? api.listApprovals() : Promise.resolve([]),
      typeof api.limits === 'function' ? api.limits() : Promise.resolve(null),
    ]);
    if (aprRes.status === 'fulfilled' && Array.isArray(aprRes.value)) {
      const nextApprovals = aprRes.value;
      const nextCursor = keepCursorById(
        approvalsState.approvals,
        approvalsState.cursor,
        nextApprovals,
        (a) => a.id
      );
      approvalsState = {
        ...approvalsState,
        approvals: nextApprovals,
        cursor: Math.max(0, nextCursor),
      };
    }
    if (limRes.status === 'fulfilled') {
      limits = limRes.value ?? null;
    }
  };

  const draw = () => {
    let frame;
    if (showApprovals) {
      frame = render({ approvalsOverlay: approvalsState, statusMessage });
    } else if (goalDetail) {
      frame = render({ goalDetail, height: stdout.rows, statusMessage, prompt });
    } else if (transcript) {
      frame = render({ transcript, height: stdout.rows, width: stdout.columns });
    } else if (tab === 'board') {
      frame = render({
        tab: 'board',
        ...boardState,
        approvals: approvalsState.approvals,
        limits,
        statusMessage,
        prompt,
      });
    } else {
      frame = render({
        tab: 'sessions',
        ...sessionsState,
        showClosed,
        approvals: approvalsState.approvals,
        limits,
        statusMessage,
        prompt,
      });
    }
    stdout.write(`${ANSI.clearScreen}${frame}\n`);
  };

  const resumeSession = async (selected) => {
    if (!resumeCommand(selected, { workspace })) {
      statusMessage = `Cannot resume ${selected.id}: requires claude/agy session with cliId`;
      draw();
      return;
    }

    busy = true;
    setRaw(stdin, false);
    try {
      await runResume(selected, {
        ...(spawn ? { spawn } : {}),
        ...(workspace ? { workspace } : {}),
      });
      statusMessage = '';
    } catch (err) {
      statusMessage = `Resume failed: ${err?.message ?? err}`;
    } finally {
      refreshDb();
      await refreshRemote();
      setRaw(stdin, true);
      busy = false;
      draw();
    }
  };

  await refreshRemote();
  readline.emitKeypressEvents(stdin);
  setRaw(stdin, true);
  if (typeof stdin.resume === 'function') {
    stdin.resume();
  }

  draw();

  return await new Promise((resolve) => {
    const timer =
      refreshMs > 0
        ? setInterval(async () => {
            if (busy) return;
            refreshDb();
            await refreshRemote();
            draw();
          }, refreshMs)
        : null;
    timer?.unref?.();

    const cleanup = () => {
      if (timer) clearInterval(timer);
      stdin.off('keypress', onKeypress);
      setRaw(stdin, false);
      if (stdin === process.stdin && typeof stdin.pause === 'function') {
        stdin.pause();
      }
    };

    const onKeypress = async (str, key = {}) => {
      if (busy) return;

      if (key.ctrl && key.name === 'c') {
        cleanup();
        resolve();
        return;
      }

      if (prompt) {
        const res = handlePromptKey(prompt, str, key);
        if (res.action === 'cancel') {
          prompt = null;
          statusMessage = '';
          draw();
          return;
        }
        if (res.action === 'update') {
          prompt = res.prompt;
          draw();
          return;
        }
        if (res.action === 'submit') {
          const activePrompt = prompt;
          prompt = null;
          busy = true;
          try {
            await activePrompt.onSubmit(res.text);
          } catch (err) {
            statusMessage = err?.message ?? String(err);
          } finally {
            refreshDb();
            await refreshRemote();
            busy = false;
            draw();
          }
        }
        return;
      }

      const isQuit = !showApprovals && !transcript && !goalDetail && (str === 'q' || key.name === 'q');
      if (isQuit) {
        cleanup();
        resolve();
        return;
      }

      const keyInput = key && (key.name || key.sequence) ? key : str;

      if (showApprovals) {
        if (!approvalsState.replyMode && (key.name === 'escape' || str === '\x1b' || str === 'q' || key.name === 'q')) {
          showApprovals = false;
          statusMessage = '';
          draw();
          return;
        }
        const { state: nextApr, intent } = approvalsKey(approvalsState, keyInput);
        approvalsState = nextApr;
        if (intent) {
          if (!apiReady()) {
            statusMessage = 'Relie server is not running (no API connection)';
            draw();
            return;
          }
          busy = true;
          try {
            if (intent.type === 'approve') {
              await api.answerApproval(intent.id, { allow: true });
              statusMessage = `Approved ${intent.id}`;
            } else if (intent.type === 'deny') {
              await api.answerApproval(intent.id, {
                allow: false,
                ...(intent.message ? { message: intent.message } : {}),
              });
              statusMessage = `Denied ${intent.id}`;
            } else if (intent.type === 'answer') {
              await api.answerApproval(intent.id, { allow: true, answers: intent.answers });
              statusMessage = `Answered ${intent.id}`;
            }
            await refreshRemote();
          } catch (err) {
            statusMessage = `Approval failed: ${err?.message ?? err}`;
          } finally {
            busy = false;
          }
        }
        draw();
        return;
      }

      if (transcript) {
        const next = transcriptKey(
          { ...transcript, height: stdout.rows, width: stdout.columns },
          keyInput
        );
        if (next?.back) {
          transcript = null;
          statusMessage = '';
          draw();
          return;
        }
        if (next && next.scroll !== transcript.scroll) {
          transcript = { ...transcript, scroll: next.scroll };
          draw();
        }
        return;
      }

      if (goalDetail) {
        const { state: nextGoal, intent } = goalViewKey(goalDetail, keyInput);
        goalDetail = nextGoal;
        if (!intent) {
          if (nextGoal.cursor !== goalDetail.cursor || true) draw();
          return;
        }
        if (intent.type === 'back') {
          goalDetail = null;
          statusMessage = '';
          refreshDb();
          draw();
          return;
        }
        if (intent.type === 'viewTranscript') {
          transcript = {
            session: intent.session,
            turns: getTurns(db, intent.session.id),
            scroll: 0,
          };
          statusMessage = '';
          draw();
          return;
        }
        if (intent.type === 'resume' || (intent.type === 'openWindow' && intent.resume)) {
          await resumeSession(intent.session);
          return;
        }
        if (intent.type === 'openWindow') {
          statusMessage = `Window launch not available in CLI for ${intent.session.id} (use Enter to resume)`;
          draw();
          return;
        }
        if (intent.type === 'newSession') {
          if (!apiReady()) {
            statusMessage = 'Relie server is not running (no API connection)';
            draw();
            return;
          }
          prompt = {
            label: `New session prompt for Goal #${goalDetail.goal.id}`,
            text: '',
            onSubmit: async (text) => {
              const res = await api.startForGoal(goalDetail.goal.id, { prompt: text.trim() });
              statusMessage = res?.id ? `Started session ${res.id}` : 'Started session';
            },
          };
          draw();
          return;
        }
        if (intent.type === 'setStatus') {
          prompt = {
            label: `Status for Goal #${intent.goal.id} (open/working/waiting/blocked/done/dropped)`,
            text: '',
            onSubmit: async (text) => {
              const nextStatus = text.trim().toLowerCase();
              if (!nextStatus) return;
              if (apiReady()) {
                await api.updateGoal(intent.goal.id, { status: nextStatus });
              } else {
                const ok = setGoalStatus(db, intent.goal.id, nextStatus);
                if (!ok) throw new Error(`Cannot transition goal #${intent.goal.id} to ${nextStatus}`);
              }
              statusMessage = `Goal #${intent.goal.id} -> ${nextStatus}`;
            },
          };
          draw();
          return;
        }
        if (intent.type === 'addNote') {
          prompt = {
            label: `Note for Goal #${intent.goal.id}`,
            text: '',
            onSubmit: async (text) => {
              const trimmed = text.trim();
              if (!trimmed) return;
              addNote(db, intent.goal.id, trimmed);
              statusMessage = `Added note to Goal #${intent.goal.id}`;
            },
          };
          draw();
          return;
        }
        busy = true;
        try {
          if (intent.type === 'closeGoal') {
            if (apiReady()) {
              await api.updateGoal(intent.goal.id, { status: 'done' });
            } else {
              setGoalStatus(db, intent.goal.id, 'done');
            }
            statusMessage = `Closed Goal #${intent.goal.id}`;
          } else if (intent.type === 'reopenGoal') {
            if (apiReady()) {
              await api.reopenGoal(intent.goal.id);
            } else {
              reopenGoal(db, intent.goal.id);
            }
            statusMessage = `Reopened Goal #${intent.goal.id}`;
          } else if (intent.type === 'toggleAutopilot') {
            if (apiReady()) {
              await api.updateGoal(intent.goal.id, { autopilot: intent.autopilot });
            } else {
              updateGoal(db, intent.goal.id, { autopilot: intent.autopilot });
            }
            statusMessage = `Goal #${intent.goal.id} autopilot ${intent.autopilot ? 'on' : 'off'}`;
          } else if (intent.type === 'gateAction') {
            if (!intent.gates || intent.gates.length === 0) {
              statusMessage = `No open gates for Goal #${intent.goal.id}`;
            } else if (!apiReady()) {
              statusMessage = 'Relie server is not running (no API connection)';
            } else {
              await api.gateCommit(intent.gates[0].id);
              statusMessage = `Committed gate #${intent.gates[0].id}`;
            }
          }
          refreshDb();
          await refreshRemote();
        } catch (err) {
          statusMessage = err?.message ?? String(err);
        } finally {
          busy = false;
          draw();
        }
        return;
      }

      if (str === 'A') {
        showApprovals = true;
        statusMessage = '';
        await refreshRemote();
        draw();
        return;
      }

      if (key.name === 'tab') {
        tab = tab === 'sessions' ? 'board' : 'sessions';
        statusMessage = '';
        refreshDb();
        draw();
        return;
      }

      if (str === '1' || key.name === '1') {
        if (tab !== 'sessions') {
          tab = 'sessions';
          statusMessage = '';
          refreshDb();
          draw();
        }
        return;
      }

      if (str === '2' || key.name === '2') {
        if (tab !== 'board') {
          tab = 'board';
          statusMessage = '';
          refreshDb();
          draw();
        }
        return;
      }

      if (tab === 'board') {
        if (str === 'G') {
          const goals = boardState.goals ?? [];
          const proposals = boardState.proposals ?? [];
          const tasks = boardState.tasks ?? [];
          const parked = boardState.parked ?? [];
          const cur = boardState.cursor;
          let targetGoalId = null;
          if (cur >= 0 && cur < proposals.length) {
            targetGoalId = proposals[cur]?.goal ?? null;
          } else if (cur >= proposals.length && cur < proposals.length + tasks.length) {
            const t = tasks[cur - proposals.length];
            targetGoalId = t?.goal ?? t?.goal_id ?? null;
          } else if (cur >= proposals.length + tasks.length) {
            const k = parked[cur - proposals.length - tasks.length];
            targetGoalId = k?.goal ?? null;
          }
          if (targetGoalId == null && goals.length > 0) {
            targetGoalId = goals[0].id;
          }
          if (targetGoalId != null) {
            const detail = readGoalDetailState(db, targetGoalId);
            if (detail) {
              goalDetail = detail;
              statusMessage = '';
              draw();
              return;
            }
          }
          statusMessage = 'No goal selected';
          draw();
          return;
        }

        const { state: nextBoard, intent } = boardKey(boardState, keyInput);
        if (intent?.type === 'decide') {
          decide(db, intent.id, intent.action);
          boardState = readBoardState(db, boardState);
          statusMessage = `Decided #${intent.id} (${intent.action})`;
          draw();
          return;
        }
        if (intent?.type === 'complete') {
          completeTask(db, intent.id);
          boardState = readBoardState(db, boardState);
          statusMessage = `Completed task #${intent.id}`;
          draw();
          return;
        }
        if (intent?.type === 'dismiss') {
          if (apiReady() && typeof api.dismissParked === 'function') {
            busy = true;
            try {
              await api.dismissParked(intent.id);
              statusMessage = `Dismissed parked #${intent.id}`;
            } catch (err) {
              statusMessage = `Dismiss failed: ${err?.message ?? err}`;
            } finally {
              boardState = readBoardState(db, boardState);
              busy = false;
              draw();
            }
            return;
          }
          takeParked(db, intent.id);
          boardState = readBoardState(db, boardState);
          statusMessage = `Dismissed parked #${intent.id}`;
          draw();
          return;
        }
        if (intent?.type === 'promote') {
          if (!apiReady()) {
            statusMessage = 'Relie server is not running (cannot promote proposal)';
            draw();
            return;
          }
          busy = true;
          try {
            await api.promoteProposal(intent.id);
            boardState = readBoardState(db, boardState);
            statusMessage = `Promoted #${intent.id} to goal`;
          } catch (err) {
            statusMessage = `Promote failed: ${err?.message ?? err}`;
          } finally {
            busy = false;
            draw();
          }
          return;
        }
        if (nextBoard.cursor !== boardState.cursor) {
          boardState = { ...boardState, cursor: nextBoard.cursor };
          statusMessage = '';
          draw();
        }
        return;
      }

      const items = sessionsState.items;
      if (key.name === 'up') {
        if (items.length > 0) {
          const cursor = (sessionsState.cursor - 1 + items.length) % items.length;
          sessionsState = { ...sessionsState, cursor };
          statusMessage = '';
          draw();
        }
        return;
      }

      if (key.name === 'down') {
        if (items.length > 0) {
          const cursor = (sessionsState.cursor + 1) % items.length;
          sessionsState = { ...sessionsState, cursor };
          statusMessage = '';
          draw();
        }
        return;
      }

      if (str === 'c' || key.name === 'c') {
        showClosed = !showClosed;
        sessionsState = readSessionsState(db, showClosed, sessionsState.items, sessionsState.cursor);
        statusMessage = '';
        draw();
        return;
      }

      const cursor = sessionsState.cursor;
      const selected = cursor >= 0 && cursor < items.length ? items[cursor].session : null;
      if (!selected) return;

      if (str === 'G') {
        if (selected.goalId == null) {
          statusMessage = `Session ${selected.id} is not linked to a goal`;
          draw();
          return;
        }
        const detail = readGoalDetailState(db, selected.goalId);
        if (!detail) {
          statusMessage = `Goal #${selected.goalId} not found`;
          draw();
          return;
        }
        goalDetail = detail;
        statusMessage = '';
        draw();
        return;
      }

      if (str === 'x') {
        if (!apiReady()) {
          statusMessage = 'Relie server is not running (no API connection)';
          draw();
          return;
        }
        busy = true;
        try {
          await api.stopSession(selected.id);
          statusMessage = `Stopped ${selected.id}`;
          refreshDb();
          await refreshRemote();
        } catch (err) {
          statusMessage = `Stop failed: ${err?.message ?? err}`;
        } finally {
          busy = false;
          draw();
        }
        return;
      }

      if (str === 'X') {
        if (!apiReady()) {
          statusMessage = 'Relie server is not running (no API connection)';
          draw();
          return;
        }
        busy = true;
        try {
          await api.closeSession(selected.id);
          statusMessage = `Closed ${selected.id}`;
          refreshDb();
          await refreshRemote();
        } catch (err) {
          statusMessage = `Close failed: ${err?.message ?? err}`;
        } finally {
          busy = false;
          draw();
        }
        return;
      }

      if (str === 'g') {
        if (!apiReady()) {
          statusMessage = 'Relie server is not running (no API connection)';
          draw();
          return;
        }
        prompt = {
          label: `Link ${selected.id} to goal # (empty to unlink)`,
          text: selected.goalId != null ? String(selected.goalId) : '',
          onSubmit: async (text) => {
            const trimmed = text.trim().replace(/^#/, '');
            if (!trimmed) {
              await api.setSessionGoal(selected.id, null);
              statusMessage = `Unlinked ${selected.id} from goal`;
              return;
            }
            if (!/^\d+$/.test(trimmed)) {
              throw new Error(`Invalid goal id: ${trimmed}`);
            }
            const goalId = Number.parseInt(trimmed, 10);
            await api.setSessionGoal(selected.id, goalId);
            statusMessage = `Linked ${selected.id} to goal #${goalId}`;
          },
        };
        draw();
        return;
      }

      if (str === 'v' || key.name === 'v' || key.name === 'right') {
        transcript = {
          session: selected,
          turns: getTurns(db, selected.id),
          scroll: 0,
        };
        statusMessage = '';
        draw();
        return;
      }

      if (key.name === 'return' || key.name === 'enter') {
        await resumeSession(selected);
      }
    };

    stdin.on('keypress', onKeypress);
  });
}

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  extractExpectedResult,
  extractLayers,
  extractSizeBudget,
  extractWavePlan,
  validateLayers,
} from '../../domain/batch-plan.mjs';
import { applyRunOptions, buildBatchDraft } from '../../domain/batches.mjs';
import { ensureClaudeAcpInstalled } from '../../infra/acp-deps.mjs';
import { selectRouteForTask } from '../../infra/quota-router.mjs';
import { ENGINES } from '../../app/compose.mjs';
import { normalizeEngineId } from '../../domain/engines.mjs';
import { GOAL_STATUSES, isValidStatus } from '../../domain/goals.mjs';
import { buildBrief } from '../../app/brief.mjs';
import { runChat } from '../../app/chat.mjs';
import { runCockpit, snapshotCockpit } from '../../app/cockpit.mjs';
import { defaultSeenPath } from '../../app/seen.mjs';
import { startAutoWorker } from '../../infra/autoworker.mjs';
import { connectApi, createStandaloneApi } from '../../infra/standalone-api.mjs';
import { runResume } from '../../app/resume.mjs';
import { runWorker } from '../../app/worker.mjs';
import { hostWorker } from '../../app/worker-host.mjs';
import { getBatch, listBatches } from '../../infra/db/batches.mjs';
import { decide, listParked, listProposals } from '../../infra/db/board.mjs';
import {
  addGoal,
  addNote,
  getGoal,
  goalEvents,
  listGoals,
  setGoalStatus,
  updateGoal,
} from '../../infra/db/goals.mjs';
import { listGoalFacts } from '../../infra/db/goal-facts.mjs';
import { listGoalPrs, supersedeGoalPr, upsertGoalPr } from '../../infra/db/goal-prs.mjs';
import { listLoopRounds } from '../../infra/db/loop-rounds.mjs';
import {
  ensureLoopsSchema,
  getGoalLoop,
  setGoalLoopStep,
  updateGoalLoopState,
} from '../../infra/db/loops.mjs';
import { projectTree } from '../../infra/db/projects.mjs';
import { getSessionOrigins, getTurnAuthors } from '../../infra/db/provenance.mjs';
import { getSession, getTurns, listGoalSessions, listSessions } from '../../infra/db/sessions.mjs';
import { CliError } from './args.mjs';
import { handleJob } from './job-commands.mjs';
import { handleLoop, handlePlaybook, handlePostmortem, handleRetro } from './loop-commands.mjs';
import { handleBrain, handleHook } from './brain-commands.mjs';
import {
  formatBatch,
  formatBatches,
  formatBoard,
  formatGoal,
  formatGoalFacts,
  formatGoalPrs,
  formatGoalRounds,
  formatGoals,
  formatSession,
  formatSessions,
  formatTree,
  groupGoalPrEntries,
} from './format.mjs';

export { executeCommand, runCli } from './config-commands.mjs';

function parsePositiveInt(raw, label) {
  const cleaned = String(raw ?? '').trim().replace(/^#/, '');
  if (!/^\d+$/.test(cleaned)) {
    throw new CliError(`Invalid ${label}: ${raw}`);
  }
  return Number.parseInt(cleaned, 10);
}

/** Returns whether a parsed command only reads from the database. */
export function isReadOnlyCommand(positionals, values = {}) {
  const [cmd, sub] = positionals;
  if (cmd === 'cockpit') return Boolean(values?.snapshot);
  if (cmd === 'chat') return false;
  if (cmd === 'decide') return false;
  if (cmd === 'step') return false;
  if (cmd === 'batch') return sub === 'list' || sub === 'show';
  if (cmd === 'job') return sub === 'list';
  if (cmd === 'loop') return sub === 'list' || sub === 'show' || sub === 'revisions';
  if (cmd === 'retro') return false;
  if (cmd === 'playbook') return sub === 'list';
  if (cmd === 'postmortem') return sub === 'list';
  if (cmd === 'brain') return sub === 'list' || sub === 'inbox' || sub === 'stats' || (sub === 'distill' && !values?.run) || sub === 'export';
  if (cmd === 'hook') return false;
  if (cmd === 'worker' || cmd === 'delegate' || cmd === 'acp') return false;
  if (
    cmd === 'goal' &&
    (sub === 'add' ||
      sub === 'status' ||
      sub === 'pause' ||
      sub === 'resume' ||
      sub === 'rules' ||
      sub === 'note' ||
      sub === 'step' ||
      sub === 'wait' ||
      sub === 'pr')
  ) {
    return false;
  }
  if (cmd === 'link' || cmd === 'project' || cmd === 'note' || cmd === 'reminder') {
    return sub === 'list';
  }
  return true;
}

function handleLs(db, _positionals, _values, json) {
  const tree = projectTree(db);
  return json ? JSON.stringify(tree, null, 2) + '\n' : formatTree(tree);
}

function handleSessions(db, _positionals, values, json) {
  const open = values.closed ? false : true;
  const limit = values.limit ? parsePositiveInt(values.limit, 'limit') : 50;
  const sessions = listSessions(db, { open, q: values.q ?? '', limit });
  return json ? JSON.stringify(sessions, null, 2) + '\n' : formatSessions(sessions);
}

function handleSession(db, positionals, values, json) {
  const id = positionals[1];
  if (!id) throw new CliError('Usage: relie session <id> [--full]');
  const session = getSession(db, id);
  if (!session) throw new CliError(`Session not found: ${id}`);
  const rawTurns = getTurns(db, id);
  const turnAuthors = getTurnAuthors(db, rawTurns.map((t) => t.id));
  const turns = rawTurns.map((t) => ({
    ...t,
    author: turnAuthors.get(Number(t.id)) ?? null,
  }));
  return json
    ? JSON.stringify({ ...session, turns }, null, 2) + '\n'
    : formatSession(session, turns, { full: Boolean(values.full) });
}

async function handleGoal(db, positionals, values, json, ctx = {}) {
  const sub = positionals[1];
  if (!sub) {
    throw new CliError('Usage: relie goal list|show <id>|add <title>|status <id> <to>|pause <id>|resume <id>|note <id> <text>');
  }

  if (sub === 'list') {
    const goals = listGoals(db);
    return json ? JSON.stringify(goals, null, 2) + '\n' : formatGoals(goals);
  }

  if (sub === 'show') {
    if (!positionals[2]) throw new CliError('Usage: relie goal show <id>');
    const id = parsePositiveInt(positionals[2], 'goal id');
    const goal = getGoal(db, id);
    if (!goal) throw new CliError(`Goal #${id} not found`);
    const events = goalEvents(db, id, { limit: 20 });
    const rawSessions = listGoalSessions(db, id, { includeClosed: true });
    const origins = getSessionOrigins(db, rawSessions.map((s) => s.id));
    const sessions = rawSessions.map((s) => ({
      ...s,
      origin: origins.get(s.id)?.origin ?? 'unknown',
    }));
    return json
      ? JSON.stringify({ ...goal, events, sessions }, null, 2) + '\n'
      : formatGoal(goal, events, sessions);
  }

  if (sub === 'add') {
    const title = positionals.slice(2).join(' ').trim();
    if (!title) throw new CliError('Usage: relie goal add <title> [--project <name>]');
    const id = addGoal(db, {
      project: values.project ?? null,
      title,
      doneWhen: values['done-when'] ?? '',
      nonGoals: values['non-goals'] ?? '',
      rules: values.rules ?? '',
    });
    startAutoWorker(db, { workspace: ctx.workspace, goalId: id });
    const goal = getGoal(db, id);
    if (json) return JSON.stringify(goal, null, 2) + '\n';
    const proj = goal.project ? ` (${goal.project})` : '';
    return `Added goal #${id}${proj}: ${goal.title}\n`;
  }

  if (sub === 'status') {
    const rawId = positionals[2];
    const to = positionals[3];
    if (!rawId || !to) throw new CliError('Usage: relie goal status <id> <to> [--reason <text>]');
    if (!isValidStatus(to)) {
      throw new CliError(`Invalid status "${to}". Valid: ${GOAL_STATUSES.join(', ')}`);
    }
    const id = parsePositiveInt(rawId, 'goal id');
    const goal = getGoal(db, id);
    if (!goal) throw new CliError(`Goal #${id} not found`);
    const changed = setGoalStatus(db, id, to, { reason: values.reason ?? '' });
    if (!changed) {
      throw new CliError(`Cannot transition goal #${id} (${goal.kind}) from ${goal.status} to ${to}`);
    }
    return json
      ? JSON.stringify({ id, from: goal.status, status: to, changed }, null, 2) + '\n'
      : `Goal #${id}: ${goal.status} -> ${to}\n`;
  }

  if (sub === 'pause') {
    const rawId = positionals[2];
    if (!rawId) throw new CliError('Usage: relie goal pause <id> [--reason <text>]');
    const id = parsePositiveInt(rawId, 'goal id');
    const api = createStandaloneApi({ db, workspace: ctx.workspace ?? null, runner: {} });
    const res = await api.pauseGoal(id, { reason: values.reason || 'paused by user' });
    return json
      ? JSON.stringify(res, null, 2) + '\n'
      : `Paused goal #${id}\n`;
  }

  if (sub === 'resume') {
    const rawId = positionals[2];
    if (!rawId) throw new CliError('Usage: relie goal resume <id>');
    const id = parsePositiveInt(rawId, 'goal id');
    const api = createStandaloneApi({ db, workspace: ctx.workspace ?? null, runner: {} });
    const res = await api.resumeGoal(id);
    return json
      ? JSON.stringify(res, null, 2) + '\n'
      : `Resumed goal #${id}${res?.batch?.message ? ` — ${res.batch.message}` : ''}\n`;
  }

  if (sub === 'rules') {
    const rawId = positionals[2];
    const text = positionals.slice(3).join(' ').trim();
    if (!rawId) throw new CliError('Usage: relie goal rules <id> <text>');
    const id = parsePositiveInt(rawId, 'goal id');
    const goal = getGoal(db, id);
    if (!goal) throw new CliError(`Goal #${id} not found`);
    updateGoal(db, id, { rules: text });
    const updated = getGoal(db, id);
    return json
      ? JSON.stringify(updated, null, 2) + '\n'
      : text
        ? `Updated rules for goal #${id}\n`
        : `Cleared rules for goal #${id}\n`;
  }

  if (sub === 'note') {
    const rawId = positionals[2];
    const text = positionals.slice(3).join(' ').trim();
    if (!rawId || !text) throw new CliError('Usage: relie goal note <id> <text>');
    const id = parsePositiveInt(rawId, 'goal id');
    const goal = getGoal(db, id);
    if (!goal) throw new CliError(`Goal #${id} not found`);
    addNote(db, id, text);
    return json
      ? JSON.stringify({ goal: id, note: text }, null, 2) + '\n'
      : `Added note to goal #${id}\n`;
  }

  if (sub === 'step') {
    const rawId = positionals[2];
    const stepId = positionals[3];
    if (!rawId || !stepId) {
      throw new CliError('Usage: relie goal step <goalId> <stepId>');
    }
    const id = parsePositiveInt(rawId, 'goal id');
    const goal = getGoal(db, id);
    if (!goal) throw new CliError(`Goal #${id} not found`);
    ensureLoopsSchema(db);
    let updated;
    try {
      updated = setGoalLoopStep(db, id, stepId);
    } catch (err) {
      throw new CliError(err.message);
    }
    if (!updated) throw new CliError(`Goal #${id} has no loop attached`);
    return json
      ? JSON.stringify(updated, null, 2) + '\n'
      : `Goal #${id} loop stepped to "${updated.state?.stepKey ?? stepId}" (index ${updated.currentStep})\n`;
  }

  if (sub === 'facts') {
    if (!positionals[2]) throw new CliError('Usage: relie goal facts <id>');
    const id = parsePositiveInt(positionals[2], 'goal id');
    const goal = getGoal(db, id);
    if (!goal) throw new CliError(`Goal #${id} not found`);
    const facts = listGoalFacts(db, id);
    return json ? JSON.stringify(facts, null, 2) + '\n' : formatGoalFacts(facts, id);
  }

  if (sub === 'wait') {
    const rawId = positionals[2];
    const label = String(values.for ?? positionals[3] ?? '').trim();
    if (!rawId || !label) {
      throw new CliError('Usage: relie goal wait <id> --for <label> [--reason <text>]');
    }
    const id = parsePositiveInt(rawId, 'goal id');
    const goal = getGoal(db, id);
    if (!goal) throw new CliError(`Goal #${id} not found`);
    ensureLoopsSchema(db);
    const loop = getGoalLoop(db, id);
    if (!loop) throw new CliError(`Goal #${id} has no loop attached`);
    const reason = values.reason ? String(values.reason) : `waiting for ${label}`;
    const now = new Date().toISOString();
    const updated = updateGoalLoopState(db, id, {
      state: {
        ...(loop.state ?? {}),
        paused: true,
        pauseReason: reason,
        waitFor: [label],
        pause: {
          kind: 'wait',
          reason,
          waitFor: [label],
          sessionId: loop.coordinatorSessionId ?? null,
          batchId: null,
          at: now,
        },
      },
    });
    return json
      ? JSON.stringify(updated, null, 2) + '\n'
      : `Goal #${id} waiting for "${label}"\n`;
  }

  if (sub === 'rounds') {
    if (!positionals[2]) throw new CliError('Usage: relie goal rounds <id>');
    const id = parsePositiveInt(positionals[2], 'goal id');
    const goal = getGoal(db, id);
    if (!goal) throw new CliError(`Goal #${id} not found`);
    const rounds = listLoopRounds(db, id);
    return json ? JSON.stringify(rounds, null, 2) + '\n' : formatGoalRounds(rounds, id);
  }

  if (sub === 'prs') {
    if (!positionals[2]) throw new CliError('Usage: relie goal prs <id>');
    const id = parsePositiveInt(positionals[2], 'goal id');
    const goal = getGoal(db, id);
    if (!goal) throw new CliError(`Goal #${id} not found`);
    const prs = listGoalPrs(db, id);
    const entries = groupGoalPrEntries(prs);
    return json ? JSON.stringify(entries, null, 2) + '\n' : formatGoalPrs(prs, id);
  }

  if (sub === 'pr') {
    const action = String(positionals[2] ?? '').trim().toLowerCase();
    const rawId = positionals[3];
    if (!action || !rawId || (action !== 'add' && action !== 'supersede')) {
      throw new CliError(
        'Usage: relie goal pr add <goalId> --branch <branch> [--repo <repo>] [--url <url>] [--number <n>] [--stack-key <k>] | supersede <goalId> --branch <branch> [--repo <repo>] [--by <ref>]',
      );
    }
    const id = parsePositiveInt(rawId, 'goal id');
    const goal = getGoal(db, id);
    if (!goal) throw new CliError(`Goal #${id} not found`);

    if (action === 'add') {
      const branch = String(values.branch ?? '').trim();
      const url = String(values.url ?? '').trim();
      if (!branch && !url) {
        throw new CliError('Usage: relie goal pr add <goalId> --branch <branch> [--repo <repo>] [--url <url>]');
      }
      const pr = upsertGoalPr(db, id, {
        repo: values.repo ?? '',
        branch,
        url,
        number: values.number != null ? Number(values.number) : null,
        ticket: values.ticket ?? '',
        base: values.base ?? '',
        stackKey: values['stack-key'] ?? '',
        state: values.state ?? 'open',
      });
      return json
        ? JSON.stringify(pr, null, 2) + '\n'
        : `Tracked PR for goal #${id}: ${pr.branch || pr.url} [${pr.state}]\n`;
    }

    const branch = String(values.branch ?? positionals[4] ?? '').trim();
    if (!branch) {
      throw new CliError('Usage: relie goal pr supersede <goalId> --branch <branch> [--repo <repo>] [--by <ref>]');
    }
    const superseded = supersedeGoalPr(
      db,
      id,
      { repo: values.repo ?? '', branch },
      values.by ?? '',
    );
    if (!superseded) {
      throw new CliError(`PR on branch "${branch}" not found for goal #${id}`);
    }
    return json
      ? JSON.stringify(superseded, null, 2) + '\n'
      : `Superseded PR on branch "${superseded.branch}" for goal #${id}\n`;
  }

  throw new CliError(`Unknown goal subcommand: ${sub}`);
}

function handleBoard(db, _positionals, _values, json) {
  const proposals = listProposals(db);
  const parked = listParked(db);
  return json
    ? JSON.stringify({ proposals, parked }, null, 2) + '\n'
    : formatBoard({ proposals, parked });
}

function handleDecide(db, positionals, _values, json) {
  const rawId = positionals[1];
  const action = positionals[2];
  if (!rawId || !action) {
    throw new CliError('Usage: relie decide <id> accept|decline|park');
  }
  if (action !== 'accept' && action !== 'decline' && action !== 'park') {
    throw new CliError(`Invalid decision "${action}". Expected accept, decline, or park.`);
  }
  const id = parsePositiveInt(rawId, 'proposal id');
  const proposal = decide(db, id, action);
  if (!proposal) throw new CliError(`Proposal #${id} not found`);
  return json
    ? JSON.stringify({ id, action, proposal }, null, 2) + '\n'
    : `Decided #${id} (${action}): ${proposal.text}\n`;
}

function handleBrief(db, _positionals, values, json) {
  const opts = {
    project: values.project ?? null,
    goal: values.goal ?? null,
    only: values.only ?? null,
    since: values.since ?? 7,
    all: Boolean(values.all),
    tldr: Boolean(values.tldr),
  };
  const text = buildBrief(db, opts);
  if (json) {
    return (
      JSON.stringify(
        {
          project: opts.project,
          goal: opts.goal != null ? parsePositiveInt(opts.goal, 'goal') : null,
          text,
        },
        null,
        2,
      ) + '\n'
    );
  }
  return text ? `${text}\n` : '';
}

async function handleCockpit(db, _positionals, values, _json, ctx = {}) {
  const tab = values.tab ?? 'goals';
  if (!['sessions', 'goals', 'board', 'config', 'files'].includes(tab)) {
    throw new CliError(`Invalid tab "${tab}". Expected goals, sessions, config, or files.`);
  }
  if (values.snapshot) {
    return `${snapshotCockpit({ db, tab, workspace: ctx.workspace })}\n`;
  }
  const stopWorker = hostWorker({ db, workspace: ctx.workspace });
  try {
    await runCockpit({
      db,
      workspace: ctx.workspace,
      stdin: ctx.stdin,
      stdout: ctx.stdout,
      spawn: ctx.spawn,
      tab,
      seenFile: ctx.seenFile === undefined ? defaultSeenPath() : ctx.seenFile,
    });
  } finally {
    await stopWorker();
  }
  return '';
}

async function handleChat(db, positionals, _values, _json, ctx = {}) {
  const id = positionals[1];
  if (!id) throw new CliError('Usage: relie chat <id>');
  if (!getSession(db, id)) throw new CliError(`Session not found: ${id}`);
  let api = ctx.api;
  if (!api) {
    api = await connectApi({ db, workspace: ctx.workspace });
  }
  await runChat({
    db,
    id,
    api,
    workspace: ctx.workspace,
    stdin: ctx.stdin,
    stdout: ctx.stdout,
  });
  return '';
}

async function handleResume(db, positionals, _values, _json, ctx = {}) {
  const id = positionals[1];
  if (!id) throw new CliError('Usage: relie resume <id>');
  const session = getSession(db, id);
  if (!session) throw new CliError(`Session not found: ${id}`);
  const result = await runResume(session, {
    workspace: ctx.workspace,
    spawn: ctx.spawn,
  });
  if (!result) {
    throw new CliError(`Cannot resume session ${id}: requires claude session with cliId`);
  }
  return '';
}

/**
 * The API for mutating commands: Relie Desktop's HTTP API when it is actually listening, otherwise
 * the built-in standalone engine. relie-core never requires Relie Desktop.
 */
async function resolveApi(db, ctx = {}) {
  return ctx.api ?? connectApi({ db, workspace: ctx.workspace });
}

/**
 * Standalone work (agent turns, batch waves, merges) runs inside this process, so a short-lived CLI
 * must stay alive, with relie.db open, until it settles. Desktop runs it elsewhere: return at once.
 */
async function finishLocalWork(api, ctx, json, out) {
  if (!api?.isStandalone || typeof api.whenIdle !== 'function') return out;
  if (!json) {
    ctx.stdout?.write?.(`${out}Running in this terminal (standalone): keep it open until it finishes, Ctrl+C stops it.\n`);
  }
  await api.whenIdle();
  return json ? out : 'Finished.\n';
}

/** `--engine` / `--model` flags as `{ engine, model }`, leaving out the ones not given. */
function routeFlags(values) {
  const engine = typeof values?.engine === 'string' ? normalizeEngineId(values.engine) : '';
  const model = typeof values?.model === 'string' ? values.model.trim() : '';
  return { ...(engine ? { engine } : {}), ...(model ? { model } : {}) };
}

function routeNote(route) {
  if (!route?.engine && !route?.model) return '';
  return ` on ${[route.engine, route.model].filter(Boolean).join(' / ')}`;
}

const BATCH_ACTIONS = {
  merge: { fn: 'mergeBatch', past: 'Merged' },
  pr: { fn: 'openBatchPr', past: 'Opened a pull request for' },
  cancel: { fn: 'cancelBatch', past: 'Cancelled' },
  resolve: { fn: 'resolveBatch', past: 'Launched resolver for' },
  restack: { fn: 'restackBatch', past: 'Restacked' },
};

async function handleBatch(db, positionals, values, json, ctx = {}) {
  const sub = positionals[1];
  if (!sub) {
    throw new CliError(
      'Usage: relie batch list [--goal <id>]|show <id>|start --goal <id> [--concurrency 3] [--auto] [--pr]|auto <id> on|off|finish <id> merge|pr|stack|restack <id>|merge|pr|cancel <id>|resolve <id> [--engine <e>] [--model <id>]|retry <id> [--engine <e>] [--model <id>] [--tasks <id,id>]|review <id> [--profile <name>]|fix <id> [--review <id>] [--engine <e>] [--model <id>]',
    );
  }

  if (sub === 'list') {
    const goalId = values.goal != null ? parsePositiveInt(values.goal, 'goal id') : null;
    const batches = listBatches(db, goalId);
    return json ? JSON.stringify(batches, null, 2) + '\n' : formatBatches(batches);
  }

  if (sub === 'show') {
    if (!positionals[2]) throw new CliError('Usage: relie batch show <id>');
    const id = parsePositiveInt(positionals[2], 'batch id');
    const batch = getBatch(db, id);
    if (!batch) throw new CliError(`Batch #${id} not found`);
    return json ? JSON.stringify(batch, null, 2) + '\n' : formatBatch(batch);
  }

  if (sub === 'start') {
    if (values.goal == null) {
      throw new CliError('Usage: relie batch start --goal <id> [--concurrency 3] [--engine claude|agy|codex|deepseek] [--model <id>] [--auto] [--pr]');
    }
    const goalId = parsePositiveInt(values.goal, 'goal id');
    const maxConcurrency =
      values.concurrency != null ? parsePositiveInt(values.concurrency, 'concurrency') : 3;
    if (maxConcurrency < 1) {
      throw new CliError('Invalid concurrency: must be >= 1');
    }
    const goal = getGoal(db, goalId);
    if (!goal) throw new CliError(`Goal #${goalId} not found`);
    const engine = values.engine != null ? normalizeEngineId(String(values.engine)) : '';
    if (engine && !ENGINES.includes(engine)) {
      throw new CliError(`Invalid engine: ${values.engine} (use ${ENGINES.join(' or ')})`);
    }
    const model = values.model != null ? String(values.model).trim() : '';
    const branch = values.branch != null ? String(values.branch).trim() : '';

    let base;
    if (values.plan) {
      const planPath = resolve(ctx.cwd || process.cwd(), String(values.plan));
      if (!existsSync(planPath)) {
        throw new CliError(`Plan file not found: ${planPath}`);
      }
      const planText = readFileSync(planPath, 'utf8');
      const rows = extractWavePlan(planText);
      if (rows.length === 0) {
        throw new CliError(`No <wave-plan> JSON or wave table found in ${planPath}`);
      }
      const expectedResult = extractExpectedResult(planText) || null;
      const layers = extractLayers(planText, rows);
      const { errors: layerErrors } = validateLayers(layers, rows);
      const budget = extractSizeBudget(planText);
      if (layerErrors.length > 0) {
        for (const err of layerErrors) {
          ctx.stderr?.write?.(`Warning: ${err}\n`);
        }
      }
      base = {
        title: goal.title || `Goal #${goalId} batch`,
        goalId,
        planText,
        sourceSessionId: null,
        maxConcurrency,
        ...(expectedResult ? { expectedResult } : {}),
        ...(layers.length > 0 ? { layers } : {}),
        ...(budget ? { budget } : {}),
        tasks: rows.map((row) => ({
          title: row.task,
          prompt: row.verification
            ? `${row.task}\n\nExpected outcome: ${row.expectedOutcome || '(see plan)'}\nVerification: ${row.verification}`
            : row.task,
          wave: row.wave ?? 1,
          ...(row.engine ? { engine: row.engine } : {}),
          ...(row.model ? { model: row.model } : {}),
          ...(row.role ? { role: row.role } : {}),
          ownedFiles: row.ownedFiles ?? [],
          verification: row.verification,
          expectedOutcome: row.expectedOutcome ?? '',
        })),
      };
    } else {
      const steps = listProposals(db).filter((p) => p.goal === goalId && p.kind === 'step');
      if (steps.length === 0) {
        throw new CliError(`Goal #${goalId} has no open step proposals`);
      }
      base = buildBatchDraft(goal, steps);
    }
    const draft = {
      ...base,
      maxConcurrency,
      autonomy: values.auto ? 'auto' : 'manual',
      finish: values.pr ? 'pr' : 'merge',
      ...(branch ? { branch } : {}),
      tasks: applyRunOptions(base.tasks, { engine, model }),
    };
    const api = await resolveApi(db, ctx);
    const result = await api.startBatch(draft);
    const batch = result?.batch ?? result;
    const label = batch?.id != null ? `batch #${batch.id}` : 'batch';
    const out = json
      ? JSON.stringify(batch, null, 2) + '\n'
      : `Started ${label} for goal #${goalId} (${draft.tasks.length} task(s), concurrency ${maxConcurrency}, ${draft.autonomy}, finish: ${draft.finish})\n`;
    return finishLocalWork(api, ctx, json, out);
  }

  if (sub === 'auto') {
    const mode = String(positionals[3] ?? '').trim().toLowerCase();
    if (!positionals[2] || !['on', 'off'].includes(mode)) throw new CliError('Usage: relie batch auto <id> on|off');
    const id = parsePositiveInt(positionals[2], 'batch id');
    const autonomy = mode === 'on' ? 'auto' : 'manual';
    const api = await resolveApi(db, ctx);
    const res = await api.setBatchAutonomy(id, autonomy);
    const out = json
      ? JSON.stringify(res ?? { id, autonomy, ok: true }, null, 2) + '\n'
      : autonomy === 'auto'
        ? `Batch #${id} is now auto: it resolves conflicts and merges on its own\n`
        : `Batch #${id} is now manual: it stops for you before merge\n`;
    // Turning auto on for a finished or blocked batch starts its resolver or merge right away.
    return autonomy === 'auto' ? finishLocalWork(api, ctx, json, out) : out;
  }

  if (sub === 'finish') {
    const rawMode = String(positionals[3] ?? '').trim().toLowerCase();
    const mode = rawMode === 'stacked' ? 'stack' : rawMode;
    if (!positionals[2] || !['merge', 'pr', 'stack'].includes(mode)) {
      throw new CliError('Usage: relie batch finish <id> merge|pr|stack');
    }
    const id = parsePositiveInt(positionals[2], 'batch id');
    const api = await resolveApi(db, ctx);
    const res = await api.setBatchFinish(id, mode);
    const out = json
      ? JSON.stringify(res ?? { id, finish: mode, ok: true }, null, 2) + '\n'
      : mode === 'stack'
        ? `Batch #${id} now finishes by pushing wave branches and opening stacked pull requests\n`
        : mode === 'pr'
          ? `Batch #${id} now finishes by pushing its branch and opening a pull request\n`
          : `Batch #${id} now finishes by merging into its base branch\n`;
    // An auto batch that is already complete lands right away.
    return finishLocalWork(api, ctx, json, out);
  }

  if (BATCH_ACTIONS[sub]) {
    if (!positionals[2]) throw new CliError(`Usage: relie batch ${sub} <id>`);
    const id = parsePositiveInt(positionals[2], 'batch id');
    const api = await resolveApi(db, ctx);
    const fnName = BATCH_ACTIONS[sub].fn;
    if (typeof api?.[fnName] !== 'function') {
      throw new CliError(`Batch ${sub} is not supported by this API`);
    }
    const route = sub === 'resolve' ? routeFlags(values) : {};
    const res = Object.keys(route).length > 0 ? await api[fnName](id, route) : await api[fnName](id);
    const layers = res?.layers ?? res?.batch?.layers;
    const layerNote =
      sub === 'restack' && Array.isArray(layers) && layers.length > 0 ? ` (${layers.length} layer(s))` : '';
    const out = json
      ? JSON.stringify(res ?? { id, action: sub, ok: true }, null, 2) + '\n'
      : `${BATCH_ACTIONS[sub].past} batch #${id}${routeNote(route)}${layerNote}${res?.prUrl ? `: ${res.prUrl}` : ''}\n`;
    // Resolve launches an agent; merge, pr, cancel, and restack are done when they return.
    return sub === 'resolve' ? finishLocalWork(api, ctx, json, out) : out;
  }

  if (sub === 'retry') {
    if (!positionals[2]) throw new CliError('Usage: relie batch retry <id> [--engine <e>] [--model <id>] [--tasks <id,id>]');
    const id = parsePositiveInt(positionals[2], 'batch id');
    const taskIds =
      values.tasks != null
        ? String(values.tasks)
            .split(',')
            .map((t) => t.trim().replace(/^#/, ''))
            .filter(Boolean)
            .map((t) => parsePositiveInt(t, 'task id'))
        : null;
    const api = await resolveApi(db, ctx);
    if (typeof api?.retryBatchTasks !== 'function') throw new CliError('Batch retry is not supported by this API');
    const route = routeFlags(values);
    const res = await api.retryBatchTasks(id, { ...route, ...(taskIds ? { taskIds } : {}) });
    const retried = Array.isArray(res?.retried) ? res.retried : [];
    const out = json
      ? JSON.stringify(res ?? { batchId: id, ok: true }, null, 2) + '\n'
      : `Relaunched ${retried.length} failed task(s) in batch #${id}${routeNote(route)}` +
        `${retried.length > 0 ? ` (${retried.map((t) => `#${t}`).join(', ')})` : ''}\n`;
    return finishLocalWork(api, ctx, json, out);
  }

  if (sub === 'review') {
    if (!positionals[2]) throw new CliError('Usage: relie batch review <id> [--profile <name>]');
    const id = parsePositiveInt(positionals[2], 'batch id');
    const profile = values.profile ?? null;
    const api = await resolveApi(db, ctx);
    const res = await api.startReview(id, profile != null ? { profile } : {});
    const prof = profile ? ` (profile: ${profile})` : '';
    const out = json
      ? JSON.stringify(res ?? { batchId: id, profile, ok: true }, null, 2) + '\n'
      : `Started review for batch #${id}${prof}\n`;
    return finishLocalWork(api, ctx, json, out);
  }

  if (sub === 'fix') {
    if (!positionals[2]) throw new CliError('Usage: relie batch fix <id> [--review <id>] [--engine <e>] [--model <id>]');
    const id = parsePositiveInt(positionals[2], 'batch id');
    const reviewId = values.review != null ? parsePositiveInt(values.review, 'review id') : null;
    const api = await resolveApi(db, ctx);
    const route = routeFlags(values);
    const res =
      Object.keys(route).length > 0 ? await api.fixWave(id, { reviewId, ...route }) : await api.fixWave(id, reviewId);
    const rev = reviewId != null ? ` (review #${reviewId})` : '';
    const out = json
      ? JSON.stringify(res ?? { batchId: id, reviewId, ok: true }, null, 2) + '\n'
      : `Started fix wave for batch #${id}${rev}${routeNote(route)}\n`;
    return finishLocalWork(api, ctx, json, out);
  }

  throw new CliError(`Unknown batch subcommand: ${sub}`);
}

async function handleStep(db, positionals, _values, json, ctx = {}) {
  const sub = positionals[1];
  if (sub !== 'approve' && sub !== 'dismiss') {
    throw new CliError('Usage: relie step approve|dismiss <id>');
  }
  if (!positionals[2]) throw new CliError(`Usage: relie step ${sub} <id>`);
  const id = parsePositiveInt(positionals[2], 'step proposal id');
  const api = await resolveApi(db, ctx);
  if (sub === 'approve') {
    const res = await api.approveProposal(id);
    const sess = res?.session ? ` (session ${res.session})` : '';
    const out = json
      ? JSON.stringify(res ?? { id, action: 'approve', ok: true }, null, 2) + '\n'
      : `Approved step #${id}${sess}\n`;
    // Approving starts the step's session: let its turn finish before closing relie.db.
    return finishLocalWork(api, ctx, json, out);
  }
  const res = await api.dismissProposal(id);
  return json
    ? JSON.stringify(res ?? { id, action: 'dismiss', ok: true }, null, 2) + '\n'
    : `Dismissed step #${id}\n`;
}

async function handleWorker(db, _positionals, values, json, ctx = {}) {
  const ctrl = new AbortController();
  const onExternalAbort = () => ctrl.abort();
  if (ctx.signal) {
    if (ctx.signal.aborted) {
      ctrl.abort();
    } else {
      ctx.signal.addEventListener?.('abort', onExternalAbort, { once: true });
    }
  }
  const onSigint = () => ctrl.abort();
  const proc = ctx.process ?? process;
  proc.on?.('SIGINT', onSigint);
  proc.on?.('SIGTERM', onSigint);

  const workerFn = ctx.runWorker ?? runWorker;
  try {
    const res = await workerFn({
      db,
      workspace: ctx.workspace,
      once: Boolean(values.once),
      signal: ctrl.signal,
      stdout: json ? null : ctx.stdout,
      ...(ctx.workerOpts ?? {}),
    });
    if (json) {
      return (
        JSON.stringify(
          {
            acquired: res.acquired,
            stepsByGoal: Object.fromEntries(res.stepsByGoal ?? []),
            jobsRun: res.jobsRun ?? 0,
          },
          null,
          2,
        ) + '\n'
      );
    }
    return '';
  } finally {
    proc.off?.('SIGINT', onSigint);
    proc.off?.('SIGTERM', onSigint);
    ctx.signal?.removeEventListener?.('abort', onExternalAbort);
  }
}

async function handleAcp(_db, positionals, _values, json, ctx) {
  const sub = positionals[1];
  if (sub === 'install') {
    const installed = ensureClaudeAcpInstalled({ env: ctx.env ?? process.env });
    if (!installed) {
      throw new CliError('Failed to install @agentclientprotocol/claude-agent-acp in acp/');
    }
    return json
      ? JSON.stringify({ ok: true, entry: installed }, null, 2) + '\n'
      : `Installed Claude ACP adapter at ${installed}\n`;
  }
  throw new CliError('Usage: relie acp install');
}

async function handleDelegate(db, positionals, values, json, ctx) {
  const depth = Number(ctx.env?.RELIE_DELEGATE_DEPTH ?? process.env.RELIE_DELEGATE_DEPTH ?? 0);
  if (depth >= 1) {
    throw new CliError('Delegation depth limit (1) reached; answer directly without spawning another delegate.');
  }
  const question = positionals.slice(1).join(' ').trim();
  if (!question) {
    throw new CliError('Usage: relie delegate [--role <search|plan|execute>] [--goal <id>] "<question>"');
  }
  const role = values.role ? String(values.role).trim().toLowerCase() : 'search';
  const route = selectRouteForTask({
    db,
    task: { role, engine: normalizeEngineId(values.engine || ''), model: values.model || '' },
  });
  const goalId = values.goal != null ? parsePositiveInt(values.goal, 'goal id') : null;
  const parentId = (ctx.env?.RELIE_SESSION_ID ?? process.env.RELIE_SESSION_ID ?? '').trim() || null;
  const api = await resolveApi(db, ctx);
  const created = await api.createSession({
    prompt: question,
    engine: route.engine,
    ...(route.model ? { model: route.model } : {}),
    ...(goalId != null ? { goalId } : {}),
    ...(parentId ? { parentId } : {}),
    origin: 'agent',
    author: 'agent',
    permissionMode: 'plan',
  });
  const out = json
    ? JSON.stringify({ ...created, route }, null, 2) + '\n'
    : `Delegated (${role} -> ${route.engine}${route.model ? `/${route.model}` : ''}): session ${created?.id ?? '(created)'}\n`;
  return finishLocalWork(api, ctx, json, out);
}

const HANDLERS = {
  ls: handleLs,
  sessions: handleSessions,
  session: handleSession,
  cockpit: handleCockpit,
  chat: handleChat,
  resume: handleResume,
  goal: handleGoal,
  board: handleBoard,
  decide: handleDecide,
  batch: handleBatch,
  step: handleStep,
  job: handleJob,
  loop: handleLoop,
  retro: handleRetro,
  playbook: handlePlaybook,
  postmortem: handlePostmortem,
  brain: handleBrain,
  hook: handleHook,
  worker: handleWorker,
  brief: handleBrief,
  acp: handleAcp,
  delegate: handleDelegate,
};

export async function dispatchCommand(db, { positionals, values }, ctx = {}) {
  const cmd = positionals[0];
  if (!cmd) {
    throw new CliError('No command specified. Run with --help for usage.');
  }
  const handler = HANDLERS[cmd];
  if (!handler) {
    throw new CliError(`Unknown command: ${cmd}. Run with --help for usage.`);
  }
  return await handler(db, positionals, values, Boolean(values.json), ctx);
}

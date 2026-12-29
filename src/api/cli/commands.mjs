import { cleanupWriter, reviewTarget } from '../../infra/delegate-review.mjs';
import { queueWriter } from '../../infra/delegate-writers.mjs';
import { inheritedPermissionMode, isReadOnlyPermissionMode } from '../../domain/delegation-permissions.mjs';
import { awaitChild, requestTurn } from '../../app/delegate-results.mjs';
import { markReviewDelegated } from '../../app/turn-review.mjs';
import { readWebAccess } from '../../../web/server/access.mjs';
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
import {
  DEFAULT_RESERVE_THRESHOLD,
  STALE_QUOTA_MS,
  readQuotaSnapshot,
  selectRouteForTask,
} from '../../infra/quota-router.mjs';
import { listPersistedCooldowns } from '../../infra/db/usage.mjs';
import { refreshProviderUsage } from '../../infra/provider-usage.mjs';
import { allowedEffortsForEngine } from '../../domain/execution-policy.mjs';
import { DEFAULT_CANDIDATE_ROUTES } from '../../domain/brain/adaptive.mjs';
import { chooseRoute, explainDecision, getAdaptivePolicy } from '../../app/adaptive-brain.mjs';
import { readBudgetSettings, readDelegationSettings, readWorkspacePermissionMode } from '../../infra/settings.mjs';
import { DEFAULT_ENGINES as ENGINES } from '../../domain/engines.mjs';
import { normalizeEngineId } from '../../domain/engines.mjs';
import { GOAL_STATUSES, isValidStatus } from '../../domain/goals.mjs';
import { buildBrief } from '../../app/brief.mjs';
import { startAutoWorker } from '../../infra/autoworker.mjs';
import { connectApi, createStandaloneApi } from '../../infra/standalone-api.mjs';
import { runResume } from '../../app/resume.mjs';
import { runWorker } from '../../app/worker.mjs';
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
  if (cmd === 'decide') return false;
  if (cmd === 'step') return false;
  if (cmd === 'batch') return sub === 'list' || sub === 'show';
  if (cmd === 'job') return sub === 'list';
  if (cmd === 'loop') return sub === 'list' || sub === 'show' || sub === 'revisions';
  if (cmd === 'retro') return false;
  if (cmd === 'playbook') return sub === 'list';
  if (cmd === 'postmortem') return sub === 'list';
  if (cmd === 'brain') {
    if (sub === 'list' || sub === 'inbox' || sub === 'stats' || sub === 'adaptive-stats' || sub === 'explain' || sub === 'export') {
      return true;
    }
    if (sub === 'distill' && !values?.run) return true;
    if (sub === 'policy' || sub === 'budget') return positionals[2] !== 'set';
    if (sub === 'learning') {
      const act = String(positionals[2] ?? 'status').toLowerCase();
      return act !== 'on' && act !== 'off' && act !== 'enable' && act !== 'disable';
    }
    return false;
  }
  if (cmd === 'usage') return !values?.refresh;
  if (cmd === 'route') return true;
  if (cmd === 'reassign') return false;
  if (cmd === 'session' && (sub === 'effort' || sub === 'set' || sub === 'reassign')) return false;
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

function ensureSessionEffortColumn(db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'effort'").get()) {
    db.exec('ALTER TABLE sessions ADD COLUMN effort TEXT');
  }
}

function parseOptionalNonNegNumber(raw, label) {
  if (raw == null || raw === '') return null;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) {
    throw new CliError(`Invalid ${label}: ${raw}`);
  }
  return n;
}

function validateEffortForEngine(effort, engine) {
  const clean = String(effort ?? '').trim().toLowerCase();
  if (!clean) return { ok: true, effort: null, allowed: allowedEffortsForEngine(engine) };
  const allowed = allowedEffortsForEngine(engine);
  if (!allowed.includes(clean)) {
    return { ok: false, effort: clean, allowed };
  }
  return { ok: true, effort: clean, allowed };
}

function quotaEvidence(snapshot, route) {
  const pools = snapshot[route.engine]?.accounts?.[route.accountId || 'default']?.pools;
  const readings = (route.pool ? [pools?.[route.pool]] : Object.values(pools ?? {}))
    .flatMap(pool => pool?.windows ?? []).filter(w => !w.stale && !w.resetPassed);
  return readings.length && readings.every(w => w.remaining != null) ? 'measured' : 'unknown';
}

function selectPolicyRoute({ db, task, minRemainingThreshold, staleMs }) {
  const allowFallback = task.allowFallback !== false;
  const enginePin = Boolean(task.enginePin);
  if (!allowFallback || enginePin) {
    return selectRouteForTask({
      db,
      task,
      fallbackChain: [],
      tierMap: {},
      minRemainingThreshold,
      staleMs,
    });
  }
  return selectRouteForTask({
    db,
    task,
    minRemainingThreshold,
    staleMs,
  });
}

function blockedResult(json, payload, message) {
  if (json) {
    return JSON.stringify({ ok: false, blocked: true, ...payload }, null, 2) + '\n';
  }
  throw new CliError(message);
}

function handleSession(db, positionals, values, json, ctx = {}) {
  const sub = positionals[1];
  if (!sub) throw new CliError('Usage: relie session <id> [--full] | effort <id> <level> | set <id> [--effort <l>] [--engine <e>] [--model <m>]');

  if (sub === 'effort') {
    const id = positionals[2];
    const level = positionals[3] ?? values.effort;
    if (!id || !level) {
      throw new CliError('Usage: relie session effort <id> <level> [--next-turn]');
    }
    const session = getSession(db, id);
    if (!session) throw new CliError(`Session not found: ${id}`);
    const check = validateEffortForEngine(level, session.engine);
    if (!check.ok) {
      return blockedResult(
        json,
        {
          blockReason: 'unsupported_effort',
          id,
          engine: session.engine,
          requestedEffort: check.effort,
          allowedEfforts: [...check.allowed],
          effective: { engine: session.engine, model: session.model ?? null, effort: session.effort ?? null },
        },
        `Effort "${check.effort}" is not supported for engine "${session.engine}" (allowed: ${check.allowed.join(', ')})`,
      );
    }
    ensureSessionEffortColumn(db);
    const now = new Date().toISOString();
    db.prepare('UPDATE sessions SET effort = ?1, updated_at = ?2 WHERE id = ?3').run(check.effort, now, id);
    const updated = getSession(db, id);
    const receipt = {
      ok: true,
      blocked: false,
      id,
      nextTurn: true,
      appliedTo: 'next_turn',
      requested: { effort: check.effort },
      effective: { engine: updated.engine, model: updated.model ?? null, effort: updated.effort ?? check.effort },
    };
    return json
      ? JSON.stringify(receipt, null, 2) + '\n'
      : `Set next-turn effort for session ${id} (${updated.engine}) to ${check.effort}\n`;
  }

  if (sub === 'set') {
    const id = positionals[2];
    if (!id) {
      throw new CliError('Usage: relie session set <id> [--effort <level>] [--engine <e>] [--model <m>] [--next-turn]');
    }
    const session = getSession(db, id);
    if (!session) throw new CliError(`Session not found: ${id}`);
    const targetEngine = values.engine ? normalizeEngineId(String(values.engine)) : session.engine;
    if (values.engine && !ENGINES.includes(targetEngine)) {
      throw new CliError(`Invalid engine: ${values.engine} (use ${ENGINES.join(' or ')})`);
    }
    const targetModel = values.model !== undefined ? String(values.model).trim() || null : (session.model ?? null);
    const requestedEffort = values.effort !== undefined ? String(values.effort).trim().toLowerCase() : (session.effort ?? null);
    const check = validateEffortForEngine(requestedEffort, targetEngine);
    if (!check.ok) {
      return blockedResult(
        json,
        {
          blockReason: 'unsupported_effort',
          id,
          engine: targetEngine,
          requestedEffort: check.effort,
          allowedEfforts: [...check.allowed],
          effective: { engine: session.engine, model: session.model ?? null, effort: session.effort ?? null },
        },
        `Effort "${check.effort}" is not supported for engine "${targetEngine}" (allowed: ${check.allowed.join(', ')})`,
      );
    }
    ensureSessionEffortColumn(db);
    const now = new Date().toISOString();
    db.prepare('UPDATE sessions SET engine = ?1, model = ?2, effort = ?3, updated_at = ?4 WHERE id = ?5').run(
      targetEngine,
      targetModel,
      check.effort,
      now,
      id,
    );
    const updated = getSession(db, id);
    const receipt = {
      ok: true,
      blocked: false,
      id,
      nextTurn: true,
      appliedTo: 'next_turn',
      requested: {
        engine: values.engine ? targetEngine : undefined,
        model: values.model !== undefined ? targetModel : undefined,
        effort: values.effort !== undefined ? check.effort : undefined,
      },
      effective: { engine: updated.engine, model: updated.model ?? null, effort: updated.effort ?? null },
    };
    return json
      ? JSON.stringify(receipt, null, 2) + '\n'
      : `Updated session ${id} next-turn settings: engine=${updated.engine}, model=${updated.model ?? 'default'}, effort=${updated.effort ?? 'default'}\n`;
  }

  if (sub === 'reassign') {
    return handleReassign(db, ['reassign', ...positionals.slice(2)], values, json, ctx);
  }

  const id = sub;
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
/**
 * Creates a session on the running Relie Web host (`.relie-core/web.json`), or returns null when it
 * is not running, so the caller falls back to Desktop or this process. Errors the host returns
 * (e.g. an invalid engine) are thrown, not silently retried elsewhere.
 */
export async function createOnWebHost(workspace, body, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const { port, token } = readWebAccess(workspace);
  if (!port || !token || typeof fetchImpl !== 'function') return null;
  let res;
  try {
    res = await fetchImpl(`http://127.0.0.1:${port}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relie-token': token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // A timeout may land after the host accepted the request; falling back would start a duplicate.
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new CliError('Relie Web did not answer in time; check `relie sessions` for the child before retrying');
    }
    return null;
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new CliError(`Relie Web refused the delegate: ${data?.error ?? res.status}`);
  if (!data?.id) throw new CliError('Relie Web returned no child session ID');
  return data;
}

// Read-only roles run in the coordinator's mode, so the boundary is stated rather than sandboxed.
const READ_ONLY_NOTE = '\n\nRead-only assignment: inspect and run checks, but do not create, edit, move or delete files, and do not commit.';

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
      'Usage: relie batch list [--goal <id>]|show <id>|start --goal <id> [--concurrency 3] [--auto] [--pr]|auto <id> on|off|finish <id> merge|pr|stack|restack <id>|merge|pr <id>|cancel <id>|resolve <id> [--engine <e>] [--model <id>]|retry <id> [--engine <e>] [--model <id>] [--tasks <id,id>]|review <id> [--profile <name>]|fix <id> [--review <id>] [--engine <e>] [--model <id>]',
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
    // Legacy clients may send override. The runner always enforces planned acceptance.
    const landOpts = (sub === 'merge' || sub === 'pr') && values.override ? { override: true } : null;
    const res = landOpts
      ? await api[fnName](id, landOpts)
      : Object.keys(route).length > 0 ? await api[fnName](id, route) : await api[fnName](id);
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

async function handleUsage(db, _positionals, values, json, ctx = {}) {
  const budgetSettings = readBudgetSettings(ctx.workspace);
  const reserveThreshold =
    values.reserve !== undefined
      ? Math.min(1, parseOptionalNonNegNumber(values.reserve, 'reserve') ?? DEFAULT_RESERVE_THRESHOLD)
      : budgetSettings.reserveThreshold;
  const staleMs =
    values['stale-ms'] !== undefined
      ? parsePositiveInt(values['stale-ms'], 'stale-ms')
      : budgetSettings.staleQuotaMs;
  const nowSec = Math.floor(Date.now() / 1000);
  const accountId = values.account ? String(values.account).trim() : null;
  const engineFilter = values.engine ? normalizeEngineId(String(values.engine)) : null;
  const poolFilter = values.pool ? String(values.pool).trim().toLowerCase() : null;
  const scopeFilter = values.scope ? String(values.scope).trim().toLowerCase() : null;

  let refreshed = null;
  if (values.refresh) {
    refreshed = await refreshProviderUsage(db, ctx.workspace, ctx.env ?? process.env, {
      cwd: ctx.cwd ?? process.cwd(),
      checkReadiness: Boolean(values['check-readiness']),
      reserveThreshold,
      nowSec,
    });
  }

  const snapshot = readQuotaSnapshot(db, nowSec, {
    staleMs,
    reserveThreshold,
    ...(accountId ? { accountId } : {}),
  });

  const engines = {};
  const blocked = [];
  for (const [eng, info] of Object.entries(snapshot)) {
    if (engineFilter && eng !== engineFilter) continue;
    const filteredPools = {};
    for (const [poolName, poolObj] of Object.entries(info.pools || {})) {
      if (poolFilter && poolName !== poolFilter) continue;
      const winList = scopeFilter === 'context'
        ? (poolObj.contextWindows || [])
        : scopeFilter === 'subscription'
          ? (poolObj.windows || [])
          : [...(poolObj.windows || []), ...(poolObj.contextWindows || [])];
      filteredPools[poolName] = {
        ...poolObj,
        windows: scopeFilter === 'context' ? [] : (poolObj.windows || []),
        contextWindows: scopeFilter === 'subscription' ? [] : (poolObj.contextWindows || []),
        filteredWindowCount: winList.length,
      };
      if (poolObj.exhausted || poolObj.available === false) {
        blocked.push({
          engine: eng,
          pool: poolName,
          reason: poolObj.exhausted ? 'exhausted' : 'reserve',
          minRemaining: poolObj.minRemaining,
          nextResetAt: poolObj.nextResetAt ?? null,
        });
      }
    }
    engines[eng] = {
      ...info,
      pools: filteredPools,
    };
  }

  let cooldowns = [];
  try {
    cooldowns = listPersistedCooldowns(db, { nowMs: nowSec * 1000, engine: engineFilter || undefined });
  } catch {
    cooldowns = [];
  }

  const payload = {
    ok: true,
    nowSec,
    reserveThreshold,
    staleMs,
    refreshed: refreshed
      ? {
          collectedAt: refreshed.collectedAt,
          windows: refreshed.windows.length,
          sources: refreshed.sources,
          errors: refreshed.errors,
        }
      : null,
    engines,
    blocked,
    cooldowns,
    effectiveSettings: {
      reserveThreshold,
      staleQuotaMs: staleMs,
      accountId: accountId || 'all',
    },
  };

  if (json) return JSON.stringify(payload, null, 2) + '\n';

  const lines = [
    `Usage snapshot (reserve=${Math.round(reserveThreshold * 100)}%, staleMs=${staleMs}):`,
  ];
  const entries = Object.entries(engines);
  if (entries.length === 0) {
    lines.push('  (no usage windows recorded)');
  } else {
    for (const [eng, info] of entries) {
      const state = info.exhausted ? 'exhausted' : info.available ? 'available' : 'low';
      const rem = typeof info.minRemaining === 'number' ? `${Math.round(info.minRemaining * 100)}%` : 'unknown';
      lines.push(`  ${eng}: ${state} (min remaining: ${rem})`);
      for (const [poolName, p] of Object.entries(info.pools || {})) {
        const pRem = typeof p.minRemaining === 'number' ? `${Math.round(p.minRemaining * 100)}%` : 'unknown';
        const pState = p.exhausted ? 'exhausted' : p.available ? 'ok' : 'reserve';
        lines.push(`    pool ${poolName}: ${pState} (${pRem})${p.nextResetAt ? ` reset=${p.nextResetAt}` : ''}`);
      }
    }
  }
  if (blocked.length > 0) {
    lines.push(`Blocked routes: ${blocked.map((b) => `${b.engine}:${b.pool}(${b.reason})`).join(', ')}`);
  }
  return lines.join('\n') + '\n';
}

function handleRoute(db, _positionals, values, json, ctx = {}) {
  const budgetSettings = readBudgetSettings(ctx.workspace);
  const role = values.role ? String(values.role).trim().toLowerCase() : 'execute';
  const difficulty = values.difficulty ? String(values.difficulty).trim().toLowerCase() : undefined;
  const engine = values.engine ? normalizeEngineId(String(values.engine)) : '';
  const model = values.model ? String(values.model).trim() : '';
  const effort = values.effort ? String(values.effort).trim().toLowerCase() : '';
  const pool = values.pool ? String(values.pool).trim() : undefined;
  const accountId = values.account ? String(values.account).trim() : undefined;
  const allowFallback = values['no-fallback'] ? false : true;
  const enginePin = Boolean(values['pin-engine']);
  const modelPin = Boolean(values['pin-model']);

  const quotaRoute = selectPolicyRoute({
    db,
    task: {
      role,
      ...(engine ? { engine } : {}),
      ...(model ? { model } : {}),
      ...(pool ? { pool } : {}),
      ...(accountId ? { accountId } : {}),
      allowFallback,
      enginePin,
      modelPin,
    },
    minRemainingThreshold: budgetSettings.reserveThreshold,
    staleMs: budgetSettings.staleQuotaMs,
  });

  quotaRoute.quotaEvidence = quotaEvidence(readQuotaSnapshot(db, Math.floor(Date.now() / 1000), {
    staleMs: budgetSettings.staleQuotaMs,
  }), quotaRoute);
  const decision = chooseRoute(db, {
    task: {
      role,
      ...(difficulty ? { difficulty } : {}),
      ...(engine ? { engine } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(values.task ? { taskId: values.task } : {}),
    },
    override:
      values.override || (engine && model)
        ? {
            ...(engine ? { engine } : {}),
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
          }
        : null,
    persist: false,
  });
  const explanation = explainDecision(db, decision);
  const blocked = Boolean(quotaRoute.waiting || !quotaRoute.engine);
  const payload = {
    ok: !blocked,
    blocked,
    ...(blocked ? { blockReason: quotaRoute.reason || 'quota_exhausted' } : {}),
    requested: { role, difficulty: difficulty ?? null, engine: engine || null, model: model || null, effort: effort || null, allowFallback, enginePin, modelPin },
    effective: blocked
      ? null
      : {
          engine: quotaRoute.engine,
          model: quotaRoute.model || null,
          pool: quotaRoute.pool || null,
          accountId: quotaRoute.accountId || 'default',
          effort: effort || decision.selected?.effort || null,
          fallbackUsed: Boolean(quotaRoute.fallbackUsed),
        },
    route: quotaRoute,
    explanation,
    effectivePolicy: getAdaptivePolicy(db),
    effectiveSettings: {
      budget: budgetSettings,
      delegation: readDelegationSettings(ctx.workspace),
    },
  };
  if (json) return JSON.stringify(payload, null, 2) + '\n';
  if (blocked) {
    return `Route blocked (${payload.blockReason}): ${explanation?.summary || quotaRoute.reason || 'no eligible route'}\n`;
  }
  return `Effective route: ${quotaRoute.engine}${quotaRoute.model ? `/${quotaRoute.model}` : ''}${payload.effective.effort ? ` (effort=${payload.effective.effort})` : ''}\n${explanation?.text || ''}\n`;
}

function handleReassign(db, positionals, values, json, ctx = {}) {
  const targetId = positionals[1] || values.task || values.session;
  if (!targetId) {
    throw new CliError('Usage: relie reassign <sessionId|taskId> [--engine <e>] [--model <m>] [--effort <l>] [--reason <txt>] [--override] [--no-fallback]');
  }
  const budgetSettings = readBudgetSettings(ctx.workspace);
  const requestedEngine = values.engine ? normalizeEngineId(String(values.engine)) : '';
  if (requestedEngine && !ENGINES.includes(requestedEngine)) {
    throw new CliError(`Invalid engine: ${values.engine} (use ${ENGINES.join(' or ')})`);
  }
  const requestedModel = values.model !== undefined ? String(values.model).trim() : undefined;
  const requestedEffort = values.effort !== undefined ? String(values.effort).trim().toLowerCase() : undefined;
  const allowFallback = values['no-fallback'] ? false : true;
  const reason = values.reason ? String(values.reason) : 'manual reassignment';
  const isOverride = Boolean(values.override);

  const isTaskLookup = Boolean(values.task) || (/^\d+$/.test(String(targetId).replace(/^#/, '')) && !getSession(db, targetId));

  if (isTaskLookup) {
    const taskId = parsePositiveInt(targetId, 'task id');
    const row = db.prepare('SELECT * FROM batch_tasks WHERE id = ?1').get(taskId);
    if (!row) throw new CliError(`Batch task #${taskId} not found`);
    const targetEngine = requestedEngine || row.engine || '';
    const check = validateEffortForEngine(requestedEffort, targetEngine);
    if (!check.ok) {
      return blockedResult(
        json,
        {
          blockReason: 'unsupported_effort',
          target: 'task',
          targetId: taskId,
          requested: { engine: requestedEngine || null, model: requestedModel ?? null, effort: check.effort },
          allowedEfforts: [...check.allowed],
          effective: { engine: row.engine ?? null, model: row.model ?? null },
        },
        `Effort "${check.effort}" is not supported for engine "${targetEngine}" (allowed: ${check.allowed.join(', ')})`,
      );
    }
    const route = selectPolicyRoute({
      db,
      task: {
        engine: targetEngine,
        model: requestedModel !== undefined ? requestedModel : (row.model || ''),
        allowFallback,
        enginePin: Boolean(requestedEngine && !allowFallback),
      },
      minRemainingThreshold: budgetSettings.reserveThreshold,
      staleMs: budgetSettings.staleQuotaMs,
    });
    if ((route.waiting || !route.engine) && !isOverride) {
      return blockedResult(
        json,
        {
          blockReason: route.reason || 'quota_exhausted',
          target: 'task',
          targetId: taskId,
          requested: { engine: targetEngine || null, model: requestedModel ?? null, effort: check.effort },
          effective: { engine: row.engine ?? null, model: row.model ?? null },
          route,
        },
        `Reassignment blocked for task #${taskId}: ${route.reason || 'quota exhausted'}`,
      );
    }
    const finalEngine = isOverride && targetEngine ? targetEngine : (route.engine || targetEngine);
    const finalModel = isOverride && requestedModel !== undefined ? (requestedModel || null) : (route.model || (requestedModel !== undefined ? requestedModel || null : row.model ?? null));
    const now = new Date().toISOString();
    const hasEffortCol = Boolean(db.prepare("SELECT 1 FROM pragma_table_info('batch_tasks') WHERE name = 'effort'").get());
    if (hasEffortCol && requestedEffort !== undefined) {
      db.prepare('UPDATE batch_tasks SET engine = ?1, model = ?2, effort = ?3, updated_at = ?4 WHERE id = ?5').run(
        finalEngine,
        finalModel,
        check.effort,
        now,
        taskId,
      );
    } else {
      db.prepare('UPDATE batch_tasks SET engine = ?1, model = ?2, updated_at = ?3 WHERE id = ?4').run(
        finalEngine,
        finalModel,
        now,
        taskId,
      );
    }
    const payload = {
      ok: true,
      blocked: false,
      target: 'task',
      targetId: taskId,
      reason,
      override: isOverride,
      quotaWarning: Boolean(route.waiting) && isOverride,
      requested: { engine: requestedEngine || null, model: requestedModel ?? null, effort: check.effort },
      effective: { engine: finalEngine, model: finalModel, effort: check.effort ?? (row.effort ?? null) },
      route,
    };
    return json
      ? JSON.stringify(payload, null, 2) + '\n'
      : `Reassigned task #${taskId} to ${finalEngine}${finalModel ? `/${finalModel}` : ''}${payload.effective.effort ? ` (effort=${payload.effective.effort})` : ''}\n`;
  }

  const session = getSession(db, targetId);
  if (!session) throw new CliError(`Session not found: ${targetId}`);
  const targetEngine = requestedEngine || session.engine;
  const check = validateEffortForEngine(requestedEffort !== undefined ? requestedEffort : session.effort, targetEngine);
  if (!check.ok) {
    return blockedResult(
      json,
      {
        blockReason: 'unsupported_effort',
        target: 'session',
        targetId: session.id,
        requested: { engine: requestedEngine || null, model: requestedModel ?? null, effort: check.effort },
        allowedEfforts: [...check.allowed],
        effective: { engine: session.engine, model: session.model ?? null, effort: session.effort ?? null },
      },
      `Effort "${check.effort}" is not supported for engine "${targetEngine}" (allowed: ${check.allowed.join(', ')})`,
    );
  }
  const route = selectPolicyRoute({
    db,
    task: {
      engine: targetEngine,
      model: requestedModel !== undefined ? requestedModel : (session.model || ''),
      allowFallback,
      enginePin: Boolean(requestedEngine && !allowFallback),
    },
    minRemainingThreshold: budgetSettings.reserveThreshold,
    staleMs: budgetSettings.staleQuotaMs,
  });
  if ((route.waiting || !route.engine) && !isOverride) {
    return blockedResult(
      json,
      {
        blockReason: route.reason || 'quota_exhausted',
        target: 'session',
        targetId: session.id,
        requested: { engine: targetEngine, model: requestedModel ?? null, effort: check.effort },
        effective: { engine: session.engine, model: session.model ?? null, effort: session.effort ?? null },
        route,
      },
      `Reassignment blocked for session ${session.id}: ${route.reason || 'quota exhausted'}`,
    );
  }
  const finalEngine = isOverride && targetEngine ? targetEngine : (route.engine || targetEngine);
  const finalModel = isOverride && requestedModel !== undefined ? (requestedModel || null) : (route.model || (requestedModel !== undefined ? requestedModel || null : session.model ?? null));
  ensureSessionEffortColumn(db);
  const now = new Date().toISOString();
  db.prepare('UPDATE sessions SET engine = ?1, model = ?2, effort = ?3, updated_at = ?4 WHERE id = ?5').run(
    finalEngine,
    finalModel,
    check.effort,
    now,
    session.id,
  );
  const payload = {
    ok: true,
    blocked: false,
    target: 'session',
    targetId: session.id,
    reason,
    override: isOverride,
    quotaWarning: Boolean(route.waiting) && isOverride,
    requested: { engine: requestedEngine || null, model: requestedModel ?? null, effort: check.effort },
    effective: { engine: finalEngine, model: finalModel, effort: check.effort },
    route,
  };
  return json
    ? JSON.stringify(payload, null, 2) + '\n'
    : `Reassigned session ${session.id} to ${finalEngine}${finalModel ? `/${finalModel}` : ''}${check.effort ? ` (effort=${check.effort})` : ''}\n`;
}

async function handleDelegate(db, positionals, values, json, ctx) {
  const delegationPolicy = readDelegationSettings(ctx.workspace);
  const budgetSettings = readBudgetSettings(ctx.workspace);
  const maxDepth =
    values['max-depth'] !== undefined
      ? parsePositiveInt(values['max-depth'], 'max-depth')
      : delegationPolicy.maxDepth;
  const maxConcurrency =
    values['max-concurrency'] !== undefined
      ? parsePositiveInt(values['max-concurrency'], 'max-concurrency')
      : delegationPolicy.maxConcurrentChildren;
  const effectivePolicy = {
    ...delegationPolicy,
    maxDepth,
    maxConcurrentChildren: maxConcurrency,
  };

  const caller = (ctx.env ?? process.env).RELIE_SESSION_ID;
  const parentId = (caller || values.parent || '').trim() || null;
  const parent = parentId ? getSession(db, parentId) : null;
  if (values['cleanup-writer']) {
    if (!caller || parent?.status !== 'running') throw new CliError('Cleanup requires a running coordinator');
    const result = await cleanupWriter(db,caller,values['cleanup-writer']);
    return (json ? JSON.stringify(result) : 'Removed ' + result.removed) + '\n';
  }
  const returning = Boolean(values['return-result']);
  const request = returning && parent ? requestTurn(db, parentId) : null;
  if (returning && (!request || caller !== parentId || parent.status !== 'running')) {
    throw new CliError('--return-result requires an active Relie parent turn');
  }
  let ancestor = parent;
  const seen = new Set();
  while (ancestor?.parentId) {
    if (seen.has(ancestor.id)) throw new CliError('Cyclic session ancestry');
    seen.add(ancestor.id);
    ancestor = getSession(db, ancestor.parentId);
  }
  const depth = Math.max(seen.size, Number((ctx.env ?? process.env).RELIE_DELEGATE_DEPTH) || 0);
  if (depth >= maxDepth) {
    return blockedResult(
      json,
      {
        blockReason: 'depth_limit',
        depth,
        maxDepth,
        effectivePolicy,
      },
      `Delegation depth limit (${maxDepth}) reached; answer directly without spawning another delegate.`,
    );
  }
  const question = positionals.slice(1).join(' ').trim();
  if (!question) {
    throw new CliError('Usage: relie delegate [--role <search|plan|execute|review>] [--goal <id>] [--engine <e>] [--model <m>] [--effort <l>] [--dedupe-key <k>] "<question>"');
  }
  const role = values.role ? String(values.role).trim().toLowerCase() : 'search';
  if (!effectivePolicy.allowedRoles.includes(role)) {
    return blockedResult(
      json,
      {
        blockReason: 'role_not_allowed',
        role,
        allowedRoles: [...effectivePolicy.allowedRoles],
        effectivePolicy,
      },
      `Delegation role "${role}" is not allowed (allowed: ${effectivePolicy.allowedRoles.join(', ')})`,
    );
  }


  if (parentId) {
    const activeChildren = db
      .prepare("SELECT COUNT(*) AS cnt FROM sessions WHERE parent_id = ?1 AND status IN ('running', 'queued', 'pending')")
      .get(parentId)?.cnt ?? 0;
    if (Number(activeChildren) >= maxConcurrency) {
      return blockedResult(
        json,
        {
          blockReason: 'concurrency_limit',
          parentId,
          activeChildren: Number(activeChildren),
          maxConcurrentChildren: maxConcurrency,
          effectivePolicy,
        },
        `Delegation concurrency limit (${maxConcurrency}) reached for parent ${parentId}`,
      );
    }
  }

  const dedupeKey = values['dedupe-key'] ? String(values['dedupe-key']).trim() : null;
  if (dedupeKey) {
    const existing = db
      .prepare(
        "SELECT id, status, engine, model FROM sessions WHERE title LIKE ?1 AND status IN ('running', 'queued', 'pending', 'idle') LIMIT 1",
      )
      .get(`%[dedupe:${dedupeKey}]%`);
    if (existing) {
      return blockedResult(
        json,
        {
          blockReason: 'duplicate_launch',
          dedupeKey,
          existingSessionId: existing.id,
          existingStatus: existing.status,
          effectivePolicy,
        },
        `Duplicate delegate launch blocked for key "${dedupeKey}" (existing session ${existing.id})`,
      );
    }
  }

  const requestedEngine = values.engine ? normalizeEngineId(String(values.engine)) : '';
  const requestedModel = values.model ? String(values.model).trim() : '';
  const requestedEffort = values.effort ? String(values.effort).trim().toLowerCase() : null;
  const allowFallback = values['no-fallback'] ? false : true;
  const enginePin = Boolean(values['pin-engine']);
  const modelPin = Boolean(values['pin-model']);

  let route = selectPolicyRoute({
    db,
    task: {
      role,
      engine: requestedEngine,
      model: requestedModel,
      ...(values.pool ? { pool: String(values.pool).trim() } : {}),
      ...(values.account ? { accountId: String(values.account).trim() } : {}),
      allowFallback,
      enginePin,
      modelPin,
    },
    minRemainingThreshold: budgetSettings.reserveThreshold,
    staleMs: budgetSettings.staleQuotaMs,
  });

  // Adaptive selection only among quota-eligible routes, and only when nothing is pinned.
  // Blocked decisions, explicit pins and a disabled policy keep the quota route untouched.
  let adaptiveEffort = null;
  const unpinned = allowFallback && !requestedEngine && !requestedModel && !enginePin && !modelPin && !values.pool && !values.account;
  if (!route.waiting && route.engine && unpinned && getAdaptivePolicy(db).enabled) {
    const snapshot = readQuotaSnapshot(db, Math.floor(Date.now() / 1000), { staleMs: budgetSettings.staleQuotaMs });
    const eligible = [];
    for (const cand of DEFAULT_CANDIDATE_ROUTES) {
      if (!validateEffortForEngine(requestedEffort, cand.engine).ok) continue;
      const q = selectPolicyRoute({
        db,
        task: { role, engine: cand.engine, model: cand.model, ...(cand.pool ? { pool: cand.pool } : {}), allowFallback: false, enginePin: true },
        minRemainingThreshold: budgetSettings.reserveThreshold,
        staleMs: budgetSettings.staleQuotaMs,
      });
      if (!q.waiting && q.engine === cand.engine && q.model === cand.model &&
          quotaEvidence(snapshot, q) === 'measured') {
        eligible.push({ cand: requestedEffort ? { ...cand, effort: requestedEffort } : cand, quota: q });
      }
    }
    if (eligible.length) {
      // Standalone launch persists the actual decision itself, so this lookup must not.
      const decision = chooseRoute(db, {
        task: { role },
        candidates: eligible.map((e) => e.cand),
        persist: false,
      });
      const pick = eligible.find((e) => e.cand.engine === decision.selected?.engine && e.cand.model === decision.selected?.model);
      if (pick) {
        route = { ...pick.quota, model: pick.cand.model, reason: `adaptive:${role}` };
        adaptiveEffort = pick.cand.effort ?? null;
      }
    }
  }

  if (route.waiting || !route.engine) {
    return blockedResult(
      json,
      {
        blockReason: route.reason || 'quota_exhausted',
        role,
        requested: {
          engine: requestedEngine || null,
          model: requestedModel || null,
          effort: requestedEffort,
          allowFallback,
          enginePin,
          modelPin,
        },
        route,
        effectivePolicy,
      },
      `Delegation blocked: ${route.reason || 'all eligible routes exhausted'}`,
    );
  }

  const effortCheck = validateEffortForEngine(requestedEffort ?? adaptiveEffort, route.engine);
  if (!effortCheck.ok) {
    return blockedResult(
      json,
      {
        blockReason: 'unsupported_effort',
        engine: route.engine,
        requestedEffort: effortCheck.effort,
        allowedEfforts: [...effortCheck.allowed],
        route,
        effectivePolicy,
      },
      `Effort "${effortCheck.effort}" is not supported for engine "${route.engine}" (allowed: ${effortCheck.allowed.join(', ')})`,
    );
  }

  const goalId = values.goal != null ? parsePositiveInt(values.goal, 'goal id') : parent?.goalId ?? null;
  const writing = returning && role === 'execute';
  if ((values.own || values.repo) && !writing) throw new CliError('Worktree assignments require --role execute --return-result');
  if (returning && ((!writing && !['review','search','plan'].includes(role)) || goalId !== parent.goalId || values['permission-mode'])) {
    throw new CliError('Returned assignments inherit goal and permissions');
  }
  // Children inherit the coordinator's mode instead of a stricter fixed one that prompts on every read.
  // An explicit --permission-mode (detached delegates only) can never lift a read-only coordinator.
  const inherited = inheritedPermissionMode(parent, { parentDefault: parent ? readWorkspacePermissionMode(ctx.workspace, parent.engine) : null });
  const permissionMode = inherited !== 'plan' && values['permission-mode'] ? String(values['permission-mode']).trim() : inherited;
  const prompt = dedupeKey ? `[dedupe:${dedupeKey}] ${question}` : question;
  const api = await resolveApi(db, ctx);
  if (writing && [parent.permissionMode || readWorkspacePermissionMode(ctx.workspace,parent.engine),
    readWorkspacePermissionMode(ctx.workspace,route.engine)].some(isReadOnlyPermissionMode)) {
    throw new CliError('Cannot delegate edits in read-only mode');
  }
  if (writing && !api.isStandalone) throw new CliError('Use standalone Relie Web for isolated writers');
  if (values['review-of'] && (!returning || role !== 'review' || !api.isStandalone))
    throw new CliError('--review-of needs --role review --return-result in standalone Relie Web');
  const review = values['review-of'] ? await reviewTarget(db,parentId,values['review-of']) : null;
  const sessionBody = (withReturn) => ({
    prompt: review ? prompt + '\nReview the integrated diff ' + review.base + '..' + review.head +
      ' in the current directory. Report findings with file references and checks. Do not edit or merge. End with RESULT: APPROVE or RESULT: NEEDS_FIX.'
      : role === 'execute' ? prompt : prompt + READ_ONLY_NOTE,
    ...(parent ? { project: parent.project, dirs: review ? [review.integration] : parent.dirs } : {}),
    ...(review ? { review } : {}),
    ...(returning && withReturn ? { returnRequest: request } : {}),
    engine: route.engine,
    routingRole: role,
    ...(route.model ? { model: route.model } : {}),
    ...(effortCheck.effort ? { effort: effortCheck.effort } : {}),
    ...(goalId != null ? { goalId } : {}),
    ...(parentId ? { parentId } : {}),
    origin: 'agent',
    author: 'agent',
    permissionMode,
  });
  // A returned assignment belongs to the long-lived Relie Web host: it runs the child and resumes the
  // parent. Running it in this CLI would block the parent turn and die with the CLI process.
  const hosted = returning && !writing && !ctx.api ? await createOnWebHost(ctx.workspace, sessionBody(true)) : null;
  const created = writing ? await queueWriter(db, {
    parent, request, repo: values.repo, own: values.own, prompt, engine: route.engine,
    model: route.model, effort: effortCheck.effort ?? null, limit: maxConcurrency,
  }) : hosted ?? await api.createSession(sessionBody(api.isStandalone));
  if (returning) {
    if (!created?.id) throw new CliError('Missing child session ID');
    awaitChild(db, parentId, request, created.id);
  }
  // A review delegated from a turn satisfies the autopilot review requirement for that turn.
  if (role === 'review' && parentId && created?.id) markReviewDelegated(db, parentId);
  const receipt = {
    ok: true,
    blocked: false,
    ...created,
    ...(returning ? { returnTo: parentId, request } : {}),
    requested: {
      role,
      engine: requestedEngine || null,
      model: requestedModel || null,
      effort: requestedEffort,
      allowFallback,
      enginePin,
      modelPin,
      dedupeKey,
    },
    effective: {
      role,
      engine: route.engine,
      model: route.model || null,
      effort: effortCheck.effort,
      permissionMode,
      depth: depth + 1,
      parentId,
    },
    delegationPolicy: effectivePolicy,
    route,
  };
  const out = json
    ? JSON.stringify(receipt, null, 2) + '\n'
    : `Delegated (${role} -> ${route.engine}${route.model ? `/${route.model}` : ''}${effortCheck.effort ? `, effort=${effortCheck.effort}` : ''}): session ${created?.id ?? '(created)'}\n`;
  if (writing) return out;
  const receiptText = hosted ? out : await finishLocalWork(api, ctx, json, out);
  // Only the CLI-owned runner is disposable. Its idle ACP pool keeps Node alive.
  if (!ctx.api && api.isStandalone) api.shutdown?.();
  return receiptText;
}

const HANDLERS = {
  ls: handleLs,
  sessions: handleSessions,
  session: handleSession,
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
  usage: handleUsage,
  route: handleRoute,
  reassign: handleReassign,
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

import {
  applyRetro,
  collectPendingRetros,
  collectRetro,
  repairRetro,
  startRetro,
} from '../../app/retro.mjs';
import { validateCycles } from '../../domain/loop-cycles.mjs';
import { connectApi, createStandaloneApi } from '../../infra/standalone-api.mjs';
import { getGoal } from '../../infra/db/goals.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  deleteLoopTemplate,
  ensureLoopsSchema,
  getLoopTemplate,
  listLoopRevisions,
  listLoopTemplates,
  restoreLoopRevision,
  updateLoopTemplate,
} from '../../infra/db/loops.mjs';
import {
  addEntry,
  ensurePlaybookSchema,
  getEntry,
  listEntries,
  migratePostmortemsToPlaybook,
  retireEntry,
  updateEntry,
} from '../../infra/db/playbook.mjs';
import { listRetroAutoApplies } from '../../infra/db/retro-auto-applies.mjs';
import { listRetroDigests } from '../../infra/db/retro-evidence.mjs';
import { listRetroIssues } from '../../infra/db/retro-issues.mjs';
import { getRetro, listRetros } from '../../infra/db/retros.mjs';
import { getSession } from '../../infra/db/sessions.mjs';
import { CliError } from './args.mjs';
import {
  formatRetro,
  formatRetroAutoApplies,
  formatRetroEvidence,
  formatRetroIssues,
  formatRetros,
} from './format.mjs';

const LOOP_USAGE =
  'Usage: relie loop list|show <id|name>|add <name>|edit <id|name>|rm <id|name>|attach <goalId> <loop>|retro <loop> [--goals N] [--sessions N] [--limit N]|retro-apply <retroId> [--all]|revisions <loop>|restore <loop> <rev>';
const RETRO_USAGE =
  'Usage: relie retro list|show <id>|evidence <id>|goal <goalId>|run [--goal <id>|--loop <loop>|--project <name>] [--goals N] [--sessions N]|collect [<id>]|apply <id> [--all]|issues|auto-applies';
const PLAYBOOK_USAGE =
  'Usage: relie playbook list|add <title>|edit <id>|retire <id>';
const POSTMORTEM_USAGE =
  'Usage: relie postmortem list|add <title>|edit <id>|evaluate <id>|rm <id>';

const LEGACY_KIND_MAP = new Map([
  ['rule', 'rule'],
  ['lesson', 'rule'],
  ['pitfall', 'pitfall'],
  ['gotcha', 'pitfall'],
  ['postmortem', 'pitfall'],
  ['decision', 'decision'],
  ['standing_decision', 'decision'],
  ['reference', 'reference'],
  ['ref', 'reference'],
]);

const LEGACY_STATUS_MAP = new Map([
  ['active', 'active'],
  ['evaluated', 'active'],
  ['retired', 'retired'],
  ['archived', 'retired'],
]);

function hasTable(db, name) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1").get(name),
  );
}

function parsePositiveInt(raw, label) {
  const cleaned = String(raw ?? '').trim().replace(/^#/, '');
  if (!/^\d+$/.test(cleaned)) {
    throw new CliError(`Invalid ${label}: ${raw}`);
  }
  const n = Number.parseInt(cleaned, 10);
  if (n < 1) {
    throw new CliError(`Invalid ${label}: must be >= 1`);
  }
  return n;
}

function parseListValue(raw, label) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CliError(`Invalid ${label} JSON array`);
    }
    if (!Array.isArray(parsed)) {
      throw new CliError(`Invalid ${label}: expected JSON array`);
    }
    return parsed;
  }
  return text
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function resolveLoopKey(raw) {
  const cleaned = String(raw ?? '').trim();
  if (/^#\d+$/.test(cleaned)) {
    return cleaned.slice(1);
  }
  return cleaned;
}

function requireLoop(db, rawKey, usage) {
  const key = resolveLoopKey(rawKey);
  if (!key) throw new CliError(usage);
  const loop = hasTable(db, 'loop_templates') ? getLoopTemplate(db, key) : null;
  if (!loop) throw new CliError(`Loop not found: ${rawKey}`);
  return loop;
}

function requirePlaybookEntry(db, rawId, usage, label = 'Playbook entry') {
  if (!rawId) throw new CliError(usage);
  const id = parsePositiveInt(rawId, `${label.toLowerCase()} id`);
  const entry = hasTable(db, 'playbook_entries') ? getEntry(db, id) : null;
  if (!entry) throw new CliError(`${label} #${id} not found`);
  return entry;
}

function resolveOptionalLoopId(db, rawLoop) {
  if (rawLoop === undefined || rawLoop === null || rawLoop === '') return undefined;
  const key = resolveLoopKey(rawLoop);
  if (/^\d+$/.test(key)) {
    return Number.parseInt(key, 10);
  }
  if (!hasTable(db, 'loop_templates')) {
    return null;
  }
  const tpl = getLoopTemplate(db, key);
  return tpl ? tpl.id : null;
}

function resolveRequiredLoopId(db, rawLoop) {
  const loopId = resolveOptionalLoopId(db, rawLoop);
  if (loopId === null) {
    throw new CliError(`Loop not found: ${rawLoop}`);
  }
  return loopId;
}

function mapLegacyKind(raw, fallback = null) {
  if (raw === undefined || raw === null) return fallback;
  const key = String(raw).trim().toLowerCase();
  const mapped = LEGACY_KIND_MAP.get(key);
  if (!mapped) {
    throw new CliError(
      `Invalid kind "${raw}": expected one of rule, pitfall, postmortem, gotcha, lesson`,
    );
  }
  return mapped;
}

function mapLegacyStatus(raw, fallback = null) {
  if (raw === undefined || raw === null) return fallback;
  const key = String(raw).trim().toLowerCase();
  const mapped = LEGACY_STATUS_MAP.get(key);
  if (!mapped) {
    throw new CliError(
      `Invalid status "${raw}": expected one of active, retired, evaluated, archived`,
    );
  }
  return mapped;
}

function combinePostmortemBody(summary, lesson) {
  const s = summary == null ? '' : String(summary).trim();
  const l = lesson == null ? '' : String(lesson).trim();
  if (s && l && l !== s) return `${s}\n\nLesson: ${l}`;
  return l || s || '';
}

function formatStepSummary(step) {
  if (typeof step === 'string') return step;
  if (step && typeof step === 'object') {
    if (step.id && step.prompt) return `${step.id}: ${step.prompt}`;
    if (step.id) return String(step.id);
    if (step.prompt) return String(step.prompt);
    return JSON.stringify(step);
  }
  return String(step);
}

function formatLoops(loops) {
  if (loops.length === 0) return '(no loops)\n';
  const lines = loops.map((l) => {
    const desc = l.description ? `  ${l.description}` : '';
    return `#${l.id} ${l.name} (${l.steps.length} steps)${desc}`;
  });
  return `${lines.join('\n')}\n`;
}

function formatLoop(loop) {
  const lines = [`#${loop.id} ${loop.name}`];
  lines.push(`revision: r${loop.revision ?? 1}`);
  if (loop.reviewedUntil) lines.push(`reviewed_until: ${loop.reviewedUntil}`);
  if (loop.description) lines.push(`description: ${loop.description}`);
  if (loop.doneWhen) lines.push(`done_when: ${loop.doneWhen}`);
  lines.push(
    `steps (${loop.steps.length}): ${
      loop.steps.length > 0 ? loop.steps.map(formatStepSummary).join(' -> ') : '(none)'
    }`,
  );
  if (loop.hardStops.length > 0) {
    lines.push(`hard_stops: ${loop.hardStops.join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatRevisions(revisions) {
  if (revisions.length === 0) return '(no revisions)\n';
  const lines = revisions.map((r) => {
    const retro = r.retroId != null ? ` retro:#${r.retroId}` : '';
    const summary = r.summary ? ` — ${r.summary}` : '';
    return `r${r.revision} [${r.origin}] ${r.createdAt} (${r.steps.length} steps)${retro}${summary}`;
  });
  return `${lines.join('\n')}\n`;
}

function formatEntryScope(entry) {
  const parts = [];
  if (entry.loopId != null) parts.push(`loop:#${entry.loopId}`);
  if (entry.project) parts.push(`project:${entry.project}`);
  if (entry.goalId != null) parts.push(`goal:#${entry.goalId}`);
  if (entry.repo) parts.push(`repo:${entry.repo}`);
  if (entry.stepKey) parts.push(`step:${entry.stepKey}`);
  return parts.join(', ');
}

function formatPlaybookEntries(rows, emptyText = '(no playbook entries)\n') {
  if (rows.length === 0) return emptyText;
  const lines = rows.map((entry) => {
    const scope = formatEntryScope(entry);
    const scopePart = scope ? ` (${scope})` : '';
    const detail = entry.body ? entry.body.replace(/\s+/g, ' ').trim() : '';
    const detailPart = detail ? ` — ${detail}` : '';
    return `#${entry.id} [${entry.kind}/${entry.status}] ${entry.title}${scopePart}${detailPart}`;
  });
  return `${lines.join('\n')}\n`;
}

async function resolveRetroApi(db, values, ctx = {}, { requiredMethod = 'createSession' } = {}) {
  let api = ctx.api;
  if (api === undefined && ctx.runner) {
    api = createStandaloneApi({ db, workspace: ctx.workspace ?? null, runner: ctx.runner });
  }
  if (api === undefined && ctx.workspace) {
    api = await connectApi({ db, workspace: ctx.workspace });
  }
  if (!api || typeof api[requiredMethod] !== 'function') {
    throw new CliError('No API or runner available to start retro');
  }

  const engine = values.engine ? String(values.engine).trim() : '';
  const model = values.model ? String(values.model).trim() : '';
  if (!engine && !model) return api;

  return {
    ...api,
    createSession: (opts) =>
      api.createSession({
        ...opts,
        ...(engine ? { engine } : {}),
        ...(model ? { model } : {}),
      }),
  };
}

function formatRetroResult({ retro, loop }) {
  const window = retro.metrics?.window ?? { goalIds: [], sessionIds: [] };
  const proposal = retro.metrics?.proposal ?? null;
  const scopeLabel = loop ? `for loop #${loop.id} "${loop.name}"` : '';
  const lines = [
    `Retro #${retro.id} ${scopeLabel ? `${scopeLabel} ` : ''}[${retro.status}]`,
    `window: ${(window.goalIds ?? []).length} goal(s), ${(window.sessionIds ?? []).length} session(s)`,
  ];
  if (retro.sessionId) lines.push(`session: ${retro.sessionId}`);
  if (retro.summary) lines.push(`summary: ${retro.summary}`);
  if (proposal) {
    const adds = proposal.entries?.add?.length ?? 0;
    const edits = proposal.entries?.edit?.length ?? 0;
    const retires = proposal.entries?.retire?.length ?? 0;
    lines.push(`playbook_diff: +${adds} add, ${edits} edit, ${retires} retire`);
    lines.push(`next: relie loop retro-apply ${retro.id}${proposal.hardStops ? ' [--all]' : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatRetroApplyResult({ retro, loop, applied, hardStopsSkipped }) {
  const addedCount = applied?.addedIds?.length ?? 0;
  const editedCount = applied?.editedIds?.length ?? 0;
  const retiredCount = applied?.retiredIds?.length ?? 0;
  const lines = [
    loop
      ? `Applied retro #${retro.id} to loop #${loop.id} "${loop.name}" (now r${loop.revision})`
      : `Applied retro #${retro.id}`,
  ];
  const changes = [];
  if (applied?.steps) changes.push('steps');
  if (applied?.doneWhen) changes.push('doneWhen');
  if (applied?.hardStops) changes.push('hardStops');
  if (addedCount) changes.push(`+${addedCount} playbook add`);
  if (editedCount) changes.push(`${editedCount} playbook edit`);
  if (retiredCount) changes.push(`${retiredCount} playbook retire`);
  lines.push(`changes: ${changes.length > 0 ? changes.join(', ') : '(metadata/reviewed_until only)'}`);
  if (hardStopsSkipped) {
    lines.push('note: hard_stops changes skipped (pass --all to apply)');
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Handles `relie loop <subcommand>` CLI commands.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} positionals
 * @param {Record<string, unknown>} values
 * @param {boolean} json
 * @param {Record<string, unknown>} ctx
 */
export async function handleLoop(db, positionals, values = {}, json = false, ctx = {}) {
  const sub = positionals[1];
  if (!sub) {
    throw new CliError(LOOP_USAGE);
  }

  if (sub === 'list') {
    const loops = hasTable(db, 'loop_templates') ? listLoopTemplates(db) : [];
    return json ? JSON.stringify(loops, null, 2) + '\n' : formatLoops(loops);
  }

  if (sub === 'show') {
    const loop = requireLoop(db, positionals[2], 'Usage: relie loop show <id|name>');
    return json ? JSON.stringify(loop, null, 2) + '\n' : formatLoop(loop);
  }

  if (sub === 'add') {
    const name = String(positionals[2] ?? '').trim();
    if (!name) {
      throw new CliError(
        'Usage: relie loop add <name> [--description <text>] [--steps <json|csv>] [--done-when <text>] [--hard-stops <json|csv>]',
      );
    }
    ensureLoopsSchema(db);
    if (getLoopTemplate(db, name)) {
      throw new CliError(`Loop "${name}" already exists`);
    }
    const loop = createLoopTemplate(db, {
      name,
      description: values.description ?? '',
      steps: values.steps !== undefined ? parseListValue(values.steps, 'steps') : [],
      doneWhen: values['done-when'] ?? '',
      hardStops:
        values['hard-stops'] !== undefined ? parseListValue(values['hard-stops'], 'hard-stops') : [],
    });
    return json
      ? JSON.stringify(loop, null, 2) + '\n'
      : `Added loop #${loop.id} "${loop.name}"\n`;
  }

  if (sub === 'edit') {
    const existing = requireLoop(
      db,
      positionals[2],
      'Usage: relie loop edit <id|name> [--name <name>] [--description <text>] [--steps <json|csv>] [--done-when <text>] [--hard-stops <json|csv>]',
    );
    const patch = {};
    if (values.name !== undefined) {
      const nextName = String(values.name).trim();
      if (!nextName) throw new CliError('Loop template name is required');
      patch.name = nextName;
    }
    if (values.description !== undefined) patch.description = String(values.description);
    if (values.steps !== undefined) patch.steps = parseListValue(values.steps, 'steps');
    if (values['done-when'] !== undefined) patch.doneWhen = String(values['done-when']);
    if (values['hard-stops'] !== undefined) {
      patch.hardStops = parseListValue(values['hard-stops'], 'hard-stops');
    }
    if (values.cycles !== undefined) {
      let parsedCycles;
      try {
        parsedCycles = JSON.parse(String(values.cycles));
      } catch {
        throw new CliError('Invalid cycles JSON');
      }
      const effectiveSteps = patch.steps !== undefined ? patch.steps : existing.steps;
      try {
        patch.cycles = validateCycles(parsedCycles, effectiveSteps);
      } catch (err) {
        throw new CliError(err.message);
      }
    }
    if (values.summary !== undefined) patch.summary = String(values.summary);
    if (Object.keys(patch).length === 0) {
      throw new CliError(
        'Nothing to update. Pass --name, --description, --steps, --done-when, --hard-stops, or --cycles.',
      );
    }
    ensureLoopsSchema(db);
    let updated;
    try {
      updated = updateLoopTemplate(db, existing.id, patch);
    } catch (err) {
      throw new CliError(err.message);
    }
    return json
      ? JSON.stringify(updated, null, 2) + '\n'
      : `Updated loop #${updated.id} "${updated.name}"\n`;
  }

  if (sub === 'rm') {
    const existing = requireLoop(db, positionals[2], 'Usage: relie loop rm <id|name>');
    try {
      deleteLoopTemplate(db, existing.id);
    } catch (err) {
      if (/FOREIGN KEY constraint failed/i.test(err.message)) {
        throw new CliError(
          `Cannot remove loop #${existing.id} "${existing.name}": still attached to one or more goals`,
        );
      }
      throw new CliError(err.message);
    }
    return json
      ? JSON.stringify({ id: existing.id, name: existing.name, deleted: true }, null, 2) + '\n'
      : `Removed loop #${existing.id} "${existing.name}"\n`;
  }

  if (sub === 'attach') {
    const rawGoalId = positionals[2];
    const rawLoop = positionals[3];
    if (!rawGoalId || !rawLoop) {
      throw new CliError('Usage: relie loop attach <goalId> <loop>');
    }
    const goalId = parsePositiveInt(rawGoalId, 'goal id');
    const goal = getGoal(db, goalId);
    if (!goal) {
      throw new CliError(`Goal #${goalId} not found`);
    }
    const tpl = requireLoop(db, rawLoop, 'Usage: relie loop attach <goalId> <loop>');
    ensureLoopsSchema(db);
    const attached = attachGoalLoop(db, {
      goalId,
      templateId: tpl.id,
    });
    return json
      ? JSON.stringify(attached, null, 2) + '\n'
      : `Attached loop #${tpl.id} "${tpl.name}" to goal #${goalId}\n`;
  }

  if (sub === 'revisions') {
    const loop = requireLoop(db, positionals[2], 'Usage: relie loop revisions <loop> [--limit N]');
    const limit = values.limit !== undefined ? parsePositiveInt(values.limit, 'limit') : undefined;
    const revisions = hasTable(db, 'loop_revisions')
      ? listLoopRevisions(db, loop.id, limit !== undefined ? { limit } : {})
      : [];
    return json ? JSON.stringify(revisions, null, 2) + '\n' : formatRevisions(revisions);
  }

  if (sub === 'restore') {
    const rawLoop = positionals[2];
    const rawRev = positionals[3];
    if (!rawLoop || !rawRev) {
      throw new CliError('Usage: relie loop restore <loop> <rev>');
    }
    const loop = requireLoop(db, rawLoop, 'Usage: relie loop restore <loop> <rev>');
    const rev = parsePositiveInt(String(rawRev).replace(/^r/i, ''), 'revision');
    ensureLoopsSchema(db);
    const opts = {};
    if (values.summary !== undefined) opts.summary = String(values.summary);
    else if (values.reason !== undefined) opts.summary = String(values.reason);
    const restored = restoreLoopRevision(db, loop.id, rev, opts);
    if (!restored) {
      throw new CliError(`Revision ${rev} not found for loop "${loop.name}"`);
    }
    return json
      ? JSON.stringify(restored, null, 2) + '\n'
      : `Restored loop #${restored.id} "${restored.name}" to revision ${rev} (now r${restored.revision})\n`;
  }

  if (sub === 'retro') {
    const loop = requireLoop(
      db,
      positionals[2],
      'Usage: relie loop retro <loop> [--goals N] [--sessions N] [--limit N]',
    );
    const limit =
      values.goals !== undefined
        ? parsePositiveInt(values.goals, 'goals')
        : values.limit !== undefined
          ? parsePositiveInt(values.limit, 'limit')
          : undefined;
    const maxSessions =
      values.sessions !== undefined ? parsePositiveInt(values.sessions, 'sessions') : undefined;

    const api = await resolveRetroApi(db, values, ctx);
    let retro;
    try {
      retro = await startRetro({
        db,
        api,
        target: {
          loopId: loop.id,
          ...(values.project !== undefined ? { project: String(values.project) } : {}),
        },
        limit,
        maxSessions,
        workspace: ctx.workspace,
      });
    } catch (err) {
      throw new CliError(err.message);
    }

    if (api.isStandalone && typeof api.whenIdle === 'function') {
      await api.whenIdle();
    }

    if (retro.sessionId) {
      const session = getSession(db, retro.sessionId);
      if (!session || session.status !== 'running') {
        retro = collectRetro(db, retro.id) ?? retro;
      }
    }

    const payload = {
      retro,
      proposal: retro.metrics?.proposal ?? null,
      window: retro.metrics?.window ?? null,
    };
    return json
      ? JSON.stringify(payload, null, 2) + '\n'
      : formatRetroResult({ retro, loop });
  }

  if (sub === 'retro-apply') {
    const rawRetroId = positionals[2];
    if (!rawRetroId) {
      throw new CliError('Usage: relie loop retro-apply <retroId> [--all]');
    }
    const retroId = parsePositiveInt(rawRetroId, 'retro id');
    collectPendingRetros(db);

    const existing = hasTable(db, 'retros') ? getRetro(db, retroId) : null;
    if (!existing) {
      throw new CliError(`Retro #${retroId} not found`);
    }

    const accept = values.all
      ? true
      : {
          steps: true,
          doneWhen: true,
          hardStops: false,
          entries: true,
        };

    let updatedRetro;
    try {
      updatedRetro = applyRetro(db, retroId, accept);
    } catch (err) {
      throw new CliError(err.message);
    }
    if (!updatedRetro) {
      throw new CliError(`Retro #${retroId} not found`);
    }

    const loop = updatedRetro.loopId != null ? getLoopTemplate(db, updatedRetro.loopId) : null;
    const applied = updatedRetro.metrics?.applied ?? {};
    const proposal = updatedRetro.metrics?.proposal ?? null;
    const hardStopsSkipped = Boolean(
      !values.all &&
        proposal?.hardStops != null &&
        !applied.hardStops &&
        (!loop || JSON.stringify(proposal.hardStops) !== JSON.stringify(loop.hardStops)),
    );

    const result = {
      retro: updatedRetro,
      loop,
      applied: {
        ...applied,
        hardStopsSkipped,
      },
    };
    return json
      ? JSON.stringify(result, null, 2) + '\n'
      : formatRetroApplyResult({ retro: updatedRetro, loop, applied, hardStopsSkipped });
  }

  throw new CliError(`Unknown loop subcommand: ${sub}`);
}

/**
 * Handles `relie retro <subcommand>` CLI commands.
 * Always calls `collectPendingRetros(db)` first.
 */
export async function handleRetro(db, positionals, values = {}, json = false, ctx = {}) {
  const sub = positionals[1];
  if (!sub) {
    throw new CliError(RETRO_USAGE);
  }

  collectPendingRetros(db);

  if (sub === 'list') {
    const filters = {};
    if (values.goal !== undefined) filters.goalId = parsePositiveInt(values.goal, 'goal id');
    if (values.loop !== undefined) {
      const loopId = resolveOptionalLoopId(db, values.loop);
      if (loopId === null) return json ? '[]\n' : '(no retros)\n';
      filters.loopId = loopId;
    }
    if (values.project !== undefined) filters.project = String(values.project);
    if (values.status !== undefined) filters.status = String(values.status);
    if (values.limit !== undefined) filters.limit = parsePositiveInt(values.limit, 'limit');

    const retros = listRetros(db, filters);
    return json ? JSON.stringify(retros, null, 2) + '\n' : formatRetros(retros);
  }

  if (sub === 'show') {
    if (!positionals[2]) throw new CliError('Usage: relie retro show <id>');
    const id = parsePositiveInt(positionals[2], 'retro id');
    const retro = getRetro(db, id);
    if (!retro) throw new CliError(`Retro #${id} not found`);
    return json ? JSON.stringify(retro, null, 2) + '\n' : formatRetro(retro);
  }

  if (sub === 'evidence') {
    if (!positionals[2]) throw new CliError('Usage: relie retro evidence <id>');
    const id = parsePositiveInt(positionals[2], 'retro id');
    const retro = getRetro(db, id);
    if (!retro) throw new CliError(`Retro #${id} not found`);
    const digests = listRetroDigests(db, retro.id);
    return json
      ? JSON.stringify(digests, null, 2) + '\n'
      : formatRetroEvidence(digests, retro.id);
  }

  if (sub === 'run') {
    const limit =
      values.goals !== undefined
        ? parsePositiveInt(values.goals, 'goals')
        : values.limit !== undefined
          ? parsePositiveInt(values.limit, 'limit')
          : undefined;
    const maxSessions =
      values.sessions !== undefined ? parsePositiveInt(values.sessions, 'sessions') : undefined;

    const target = {};
    if (values.goal !== undefined) target.goalId = parsePositiveInt(values.goal, 'goal id');
    if (values.loop !== undefined) {
      const loop = requireLoop(db, values.loop, 'Usage: relie retro run --loop <loop>');
      target.loopId = loop.id;
    }
    if (values.project !== undefined) target.project = String(values.project);
    if (target.goalId !== undefined && target.loopId === undefined) {
      const goal = getGoal(db, target.goalId);
      if (!goal) throw new CliError(`Goal #${target.goalId} not found`);
      if (target.project === undefined && goal.project) target.project = goal.project;
    }

    const api = await resolveRetroApi(db, values, ctx);
    let retro;
    try {
      retro = await startRetro({ db, api, target, limit, maxSessions, workspace: ctx.workspace });
    } catch (err) {
      throw new CliError(err.message);
    }
    if (api.isStandalone && typeof api.whenIdle === 'function') {
      await api.whenIdle();
    }
    if (retro.sessionId) {
      const session = getSession(db, retro.sessionId);
      if (!session || session.status !== 'running') {
        retro = collectRetro(db, retro.id) ?? retro;
      }
    }
    const loop = retro.loopId != null ? getLoopTemplate(db, retro.loopId) : null;
    const payload = { retro, proposal: retro.metrics?.proposal ?? null, analysis: retro.metrics?.analysis ?? null };
    return json
      ? JSON.stringify(payload, null, 2) + '\n'
      : formatRetroResult({ retro, loop }).replace(/relie loop retro-apply/, 'relie retro apply');
  }

  if (sub === 'collect') {
    if (positionals[2]) {
      const id = parsePositiveInt(positionals[2], 'retro id');
      let retro = getRetro(db, id);
      if (!retro) throw new CliError(`Retro #${id} not found`);
      if (retro.status === 'running') {
        retro = collectRetro(db, id) ?? retro;
      }
      if (retro.status === 'needs_repair') {
        const api = await resolveRetroApi(db, values, ctx, { requiredMethod: 'sendMessage' });
        retro = (await repairRetro(db, api, retro.id)) ?? retro;
      }
      return json ? JSON.stringify(retro, null, 2) + '\n' : formatRetro(retro);
    }

    const collected = collectPendingRetros(db);
    const needsRepair = hasTable(db, 'retros') ? listRetros(db, { status: 'needs_repair' }) : [];
    const resultsById = new Map(collected.map((r) => [r.id, r]));
    if (needsRepair.length > 0 && (ctx.api || ctx.runner || ctx.workspace)) {
      const api = await resolveRetroApi(db, values, ctx, { requiredMethod: 'sendMessage' });
      if (typeof api.sendMessage === 'function') {
        for (const r of needsRepair) {
          const repaired = await repairRetro(db, api, r.id);
          if (repaired) resultsById.set(repaired.id, repaired);
        }
      }
    }
    const items = Array.from(resultsById.values());
    return json ? JSON.stringify(items, null, 2) + '\n' : formatRetros(items, '(no retros collected)\n');
  }

  if (sub === 'issues') {
    const filters = {};
    if (values.goal !== undefined) filters.goalId = parsePositiveInt(values.goal, 'goal id');
    if (values.loop !== undefined) {
      const loopId = resolveOptionalLoopId(db, values.loop);
      if (loopId === null) return json ? '[]\n' : '(no retro issues)\n';
      filters.loopId = loopId;
    }
    if (values.project !== undefined) filters.project = String(values.project);
    if (values.status !== undefined) filters.status = String(values.status);
    if (values.limit !== undefined) filters.limit = parsePositiveInt(values.limit, 'limit');
    const issues = listRetroIssues(db, filters);
    return json ? JSON.stringify(issues, null, 2) + '\n' : formatRetroIssues(issues);
  }

  if (sub === 'auto-applies') {
    const filters = {};
    if (values.loop !== undefined) {
      const loopId = resolveOptionalLoopId(db, values.loop);
      if (loopId === null) return json ? '[]\n' : '(no retro auto-applies)\n';
      filters.loopId = loopId;
    }
    if (values.status !== undefined) filters.status = String(values.status);
    if (values.limit !== undefined) filters.limit = parsePositiveInt(values.limit, 'limit');
    const autoApplies = listRetroAutoApplies(db, filters);
    return json ? JSON.stringify(autoApplies, null, 2) + '\n' : formatRetroAutoApplies(autoApplies);
  }

  if (sub === 'apply') {
    if (!positionals[2]) throw new CliError('Usage: relie retro apply <id> [--all]');
    const id = parsePositiveInt(positionals[2], 'retro id');
    if (!getRetro(db, id)) throw new CliError(`Retro #${id} not found`);
    let applied;
    try {
      applied = applyRetro(db, id, values.all ? true : { steps: true, doneWhen: true, hardStops: false, entries: true });
    } catch (err) {
      throw new CliError(err.message);
    }
    const a = applied?.metrics?.applied ?? {};
    return json
      ? JSON.stringify(applied, null, 2) + '\n'
      : `Applied retro #${id}: +${a.addedIds?.length ?? 0} add, ${a.editedIds?.length ?? 0} edit, ${a.retiredIds?.length ?? 0} retire\n`;
  }

  if (sub === 'goal') {
    if (!positionals[2]) throw new CliError('Usage: relie retro goal <goalId>');
    const goalId = parsePositiveInt(positionals[2], 'goal id');
    const goal = getGoal(db, goalId);
    if (!goal) throw new CliError(`Goal #${goalId} not found`);
    const retros = listRetros(db, { goalId });
    return json
      ? JSON.stringify(retros, null, 2) + '\n'
      : formatRetros(retros, `(no retros for goal #${goalId})\n`);
  }

  throw new CliError(`Unknown retro subcommand: ${sub}`);
}

function buildPlaybookListFilters(db, values, { legacy = false } = {}) {
  const filters = {};
  if (values.goal !== undefined) filters.goalId = parsePositiveInt(values.goal, 'goal id');
  if (values.loop !== undefined) {
    const loopId = resolveOptionalLoopId(db, values.loop);
    if (loopId === null) return { empty: true, filters: null };
    filters.loopId = loopId;
  }
  if (values.project !== undefined) filters.project = String(values.project);
  if (values.repo !== undefined) filters.repo = String(values.repo);
  if (values.step !== undefined) filters.stepKey = String(values.step);
  if (values.kind !== undefined) {
    filters.kind = legacy ? mapLegacyKind(values.kind) : String(values.kind);
  }
  if (values.status !== undefined) {
    filters.status = legacy ? mapLegacyStatus(values.status) : String(values.status);
  }
  if (values.limit !== undefined) filters.limit = parsePositiveInt(values.limit, 'limit');
  return { empty: false, filters };
}

function resolvePlaybookBodyInput(values, { legacy = false } = {}) {
  if (values.body !== undefined || values.content !== undefined || values.text !== undefined) {
    return String(values.body ?? values.content ?? values.text);
  }
  if (legacy) {
    if (values.summary !== undefined || values.lesson !== undefined) {
      return combinePostmortemBody(values.summary, values.lesson);
    }
    return undefined;
  }
  return values.lesson ?? values.summary ?? undefined;
}

function buildPlaybookPatch(db, values, { legacy = false } = {}) {
  const patch = {};
  if (values.title !== undefined) patch.title = String(values.title);
  const nextBody = resolvePlaybookBodyInput(values, { legacy });
  if (nextBody !== undefined) patch.body = nextBody;
  if (values.kind !== undefined) {
    patch.kind = legacy ? mapLegacyKind(values.kind) : String(values.kind);
  }
  if (values.status !== undefined) {
    patch.status = legacy ? mapLegacyStatus(values.status) : String(values.status);
  }
  if (values.project !== undefined) patch.project = String(values.project);
  if (values.repo !== undefined) patch.repo = String(values.repo);
  if (values.step !== undefined) patch.stepKey = String(values.step);
  if (values.reason !== undefined) patch.retiredReason = String(values.reason);
  if (values.goal !== undefined) {
    patch.goalId =
      !legacy && (values.goal === '' || values.goal === 'none')
        ? null
        : parsePositiveInt(values.goal, 'goal id');
  }
  if (values.loop !== undefined) {
    patch.loopId =
      !legacy && (values.loop === '' || values.loop === 'none')
        ? null
        : resolveRequiredLoopId(db, values.loop);
  }
  return patch;
}

function runPlaybookList(db, values, json, { legacy = false, emptyText = '(no playbook entries)\n' } = {}) {
  const { empty, filters } = buildPlaybookListFilters(db, values, { legacy });
  if (empty) {
    return json ? '[]\n' : emptyText;
  }
  let rows = [];
  try {
    rows = listEntries(db, filters);
  } catch (err) {
    throw new CliError(err.message);
  }
  return json ? JSON.stringify(rows, null, 2) + '\n' : formatPlaybookEntries(rows, emptyText);
}

function runPlaybookAdd(db, positionals, values, json, { legacy = false, usage } = {}) {
  const title =
    values.title !== undefined
      ? String(values.title).trim()
      : positionals.slice(2).join(' ').trim();
  if (!title) {
    throw new CliError(usage);
  }
  ensurePlaybookSchema(db);
  migratePostmortemsToPlaybook(db);

  const loopId = values.loop !== undefined ? resolveRequiredLoopId(db, values.loop) : null;
  const goalId = values.goal !== undefined ? parsePositiveInt(values.goal, 'goal id') : null;
  const kind = legacy ? mapLegacyKind(values.kind, 'pitfall') : (values.kind ?? 'rule');
  const status = legacy ? mapLegacyStatus(values.status, 'active') : (values.status ?? 'active');
  const body = resolvePlaybookBodyInput(values, { legacy }) ?? '';

  let created;
  try {
    created = addEntry(db, {
      title,
      body,
      goalId,
      loopId,
      project: values.project ?? null,
      repo: values.repo ?? null,
      stepKey: values.step ?? null,
      kind,
      status,
      retiredReason: values.reason ?? null,
    });
  } catch (err) {
    throw new CliError(err.message);
  }
  return json
    ? JSON.stringify(created, null, 2) + '\n'
    : `Added ${created.kind} #${created.id}: ${created.title}\n`;
}

function runPlaybookEdit(db, positionals, values, json, { legacy = false, usage, label = 'Playbook entry' } = {}) {
  ensurePlaybookSchema(db);
  migratePostmortemsToPlaybook(db);
  const existing = requirePlaybookEntry(db, positionals[2], usage, label);
  const patch = buildPlaybookPatch(db, values, { legacy });
  if (Object.keys(patch).length === 0) {
    throw new CliError('Nothing to update.');
  }
  let updated;
  try {
    updated = updateEntry(db, existing.id, patch);
  } catch (err) {
    throw new CliError(err.message);
  }
  return json
    ? JSON.stringify(updated, null, 2) + '\n'
    : `Updated ${updated.kind} #${updated.id}: ${updated.title}\n`;
}

function runPlaybookRetire(
  db,
  positionals,
  values,
  json,
  { usage, label = 'Playbook entry', defaultReason = undefined, includeRetiredFlag = false } = {},
) {
  ensurePlaybookSchema(db);
  migratePostmortemsToPlaybook(db);
  const existing = requirePlaybookEntry(db, positionals[2], usage, label);
  const trailing = positionals.slice(3).join(' ').trim();
  const reason =
    values.reason !== undefined
      ? String(values.reason)
      : trailing || defaultReason;
  let retired;
  try {
    retired = retireEntry(db, existing.id, reason !== undefined ? { reason } : undefined);
  } catch (err) {
    throw new CliError(err.message);
  }
  const outObj = includeRetiredFlag ? { ...retired, retired: true } : retired;
  return json
    ? JSON.stringify(outObj, null, 2) + '\n'
    : `Retired ${retired.kind} #${retired.id}: ${retired.title}\n`;
}

/**
 * Handles `relie playbook <subcommand>` CLI commands.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} positionals
 * @param {Record<string, unknown>} values
 * @param {boolean} json
 */
export function handlePlaybook(db, positionals, values = {}, json = false) {
  const sub = positionals[1];
  if (!sub) {
    throw new CliError(PLAYBOOK_USAGE);
  }

  if (sub === 'list') {
    return runPlaybookList(db, values, json);
  }
  if (sub === 'add') {
    return runPlaybookAdd(db, positionals, values, json, {
      usage:
        'Usage: relie playbook add <title> [--kind <rule|pitfall>] [--body <text>] [--loop <id|name>] [--project <name>] [--goal <id>] [--repo <name>] [--step <key>]',
    });
  }
  if (sub === 'edit') {
    return runPlaybookEdit(db, positionals, values, json, {
      usage:
        'Usage: relie playbook edit <id> [--title <text>] [--body <text>] [--kind <rule|pitfall>] [--status <active|retired>] [--loop <id|name>] [--project <name>] [--goal <id>] [--repo <name>] [--step <key>]',
    });
  }
  if (sub === 'retire') {
    return runPlaybookRetire(db, positionals, values, json, {
      usage: 'Usage: relie playbook retire <id> [--reason <text>]',
    });
  }

  throw new CliError(`Unknown playbook subcommand: ${sub}`);
}

/**
 * Handles `relie postmortem <subcommand>` CLI commands as an alias that writes to Playbook.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} positionals
 * @param {Record<string, unknown>} values
 * @param {boolean} json
 */
export function handlePostmortem(db, positionals, values = {}, json = false) {
  const sub = positionals[1];
  if (!sub) {
    throw new CliError(POSTMORTEM_USAGE);
  }

  if (sub === 'list') {
    return runPlaybookList(db, values, json, { legacy: true, emptyText: '(no postmortems)\n' });
  }
  if (sub === 'add') {
    return runPlaybookAdd(db, positionals, values, json, {
      legacy: true,
      usage:
        'Usage: relie postmortem add <title> [--kind <postmortem|gotcha|lesson>] [--summary <text>] [--lesson <text>] [--project <name>] [--repo <name>] [--goal <id>] [--loop <id|name>]',
    });
  }
  if (sub === 'edit') {
    return runPlaybookEdit(db, positionals, values, json, {
      legacy: true,
      label: 'Postmortem',
      usage:
        'Usage: relie postmortem edit <id> [--title <text>] [--summary <text>] [--lesson <text>] [--kind <postmortem|gotcha|lesson>] [--status <active|evaluated|archived>] [--project <name>] [--repo <name>] [--goal <id>] [--loop <id|name>]',
    });
  }

  if (sub === 'evaluate') {
    ensurePlaybookSchema(db);
    migratePostmortemsToPlaybook(db);
    const existing = requirePlaybookEntry(
      db,
      positionals[2],
      'Usage: relie postmortem evaluate <id> [--lesson <text>] [--summary <text>]',
      'Postmortem',
    );
    const patch = { status: 'active' };
    const nextBody = resolvePlaybookBodyInput(values, { legacy: true });
    if (nextBody !== undefined) patch.body = nextBody;
    let updated;
    try {
      updated = updateEntry(db, existing.id, patch);
    } catch (err) {
      throw new CliError(err.message);
    }
    return json
      ? JSON.stringify(updated, null, 2) + '\n'
      : `Evaluated ${updated.kind} #${updated.id}: ${updated.title}\n`;
  }

  if (sub === 'rm') {
    return runPlaybookRetire(db, positionals, values, json, {
      label: 'Postmortem',
      defaultReason: 'retired via postmortem rm',
      includeRetiredFlag: true,
      usage: 'Usage: relie postmortem rm <id>',
    });
  }

  throw new CliError(`Unknown postmortem subcommand: ${sub}`);
}

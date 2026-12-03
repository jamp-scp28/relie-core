import { getGoal } from '../../infra/db/goals.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  deleteLoopTemplate,
  ensureLoopsSchema,
  getLoopTemplate,
  listLoopTemplates,
  updateLoopTemplate,
} from '../../infra/db/loops.mjs';
import {
  createPostmortem,
  deletePostmortem,
  ensurePostmortemsSchema,
  getPostmortem,
  listPostmortems,
  updatePostmortem,
} from '../../infra/db/postmortems.mjs';
import { CliError } from './args.mjs';

const LOOP_USAGE =
  'Usage: relie loop list|show <id|name>|add <name>|edit <id|name>|rm <id|name>|attach <goalId> <loop>';
const POSTMORTEM_USAGE =
  'Usage: relie postmortem list|add <title>|edit <id>|evaluate <id>|rm <id>';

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

function requirePostmortem(db, rawId, usage) {
  if (!rawId) throw new CliError(usage);
  const id = parsePositiveInt(rawId, 'postmortem id');
  const pm = hasTable(db, 'postmortems') ? getPostmortem(db, id) : null;
  if (!pm) throw new CliError(`Postmortem #${id} not found`);
  return pm;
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

function formatPostmortemScope(pm) {
  if (pm.repo) return `repo:${pm.repo}`;
  if (pm.project) return `project:${pm.project}`;
  if (pm.goalId != null) return `goal:#${pm.goalId}`;
  if (pm.loopId != null) return `loop:#${pm.loopId}`;
  return '';
}

function formatPostmortems(rows) {
  if (rows.length === 0) return '(no postmortems)\n';
  const lines = rows.map((pm) => {
    const scope = formatPostmortemScope(pm);
    const scopePart = scope ? ` (${scope})` : '';
    const detail = pm.lesson || pm.summary;
    const detailPart = detail ? ` — ${detail}` : '';
    return `#${pm.id} [${pm.kind}/${pm.status}] ${pm.title}${scopePart}${detailPart}`;
  });
  return `${lines.join('\n')}\n`;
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

/**
 * Handles `relie loop <subcommand>` CLI commands.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} positionals
 * @param {Record<string, unknown>} values
 * @param {boolean} json
 */
export function handleLoop(db, positionals, values = {}, json = false) {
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
    if (Object.keys(patch).length === 0) {
      throw new CliError(
        'Nothing to update. Pass --name, --description, --steps, --done-when, or --hard-stops.',
      );
    }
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

  throw new CliError(`Unknown loop subcommand: ${sub}`);
}

/**
 * Handles `relie postmortem <subcommand>` CLI commands.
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
    const filters = {};
    if (values.goal !== undefined) filters.goalId = parsePositiveInt(values.goal, 'goal id');
    if (values.loop !== undefined) {
      const loopId = resolveOptionalLoopId(db, values.loop);
      if (loopId === null) {
        return json ? '[]\n' : '(no postmortems)\n';
      }
      filters.loopId = loopId;
    }
    if (values.project !== undefined) filters.project = String(values.project);
    if (values.repo !== undefined) filters.repo = String(values.repo);
    if (values.kind !== undefined) filters.kind = String(values.kind);
    if (values.status !== undefined) filters.status = String(values.status);
    if (values.limit !== undefined) filters.limit = parsePositiveInt(values.limit, 'limit');

    let rows = [];
    if (hasTable(db, 'postmortems')) {
      try {
        rows = listPostmortems(db, filters);
      } catch (err) {
        throw new CliError(err.message);
      }
    }
    return json ? JSON.stringify(rows, null, 2) + '\n' : formatPostmortems(rows);
  }

  if (sub === 'add') {
    const title = positionals.slice(2).join(' ').trim();
    if (!title) {
      throw new CliError(
        'Usage: relie postmortem add <title> [--kind <postmortem|gotcha|lesson>] [--summary <text>] [--lesson <text>] [--project <name>] [--repo <name>] [--goal <id>] [--loop <id|name>]',
      );
    }
    ensurePostmortemsSchema(db);
    let loopId = null;
    if (values.loop !== undefined) {
      loopId = resolveOptionalLoopId(db, values.loop);
      if (loopId === null) {
        throw new CliError(`Loop not found: ${values.loop}`);
      }
    }
    let created;
    try {
      created = createPostmortem(db, {
        title,
        goalId: values.goal !== undefined ? parsePositiveInt(values.goal, 'goal id') : null,
        loopId,
        project: values.project ?? null,
        repo: values.repo ?? null,
        kind: values.kind ?? 'postmortem',
        summary: values.summary ?? '',
        lesson: values.lesson ?? '',
        status: values.status ?? 'active',
      });
    } catch (err) {
      throw new CliError(err.message);
    }
    return json
      ? JSON.stringify(created, null, 2) + '\n'
      : `Added ${created.kind} #${created.id}: ${created.title}\n`;
  }

  if (sub === 'edit') {
    const existing = requirePostmortem(
      db,
      positionals[2],
      'Usage: relie postmortem edit <id> [--title <text>] [--summary <text>] [--lesson <text>] [--kind <postmortem|gotcha|lesson>] [--status <active|evaluated|archived>] [--project <name>] [--repo <name>] [--goal <id>] [--loop <id|name>]',
    );
    const patch = {};
    if (values.title !== undefined) patch.title = String(values.title);
    if (values.summary !== undefined) patch.summary = String(values.summary);
    if (values.lesson !== undefined) patch.lesson = String(values.lesson);
    if (values.kind !== undefined) patch.kind = String(values.kind);
    if (values.status !== undefined) patch.status = String(values.status);
    if (values.project !== undefined) patch.project = String(values.project);
    if (values.repo !== undefined) patch.repo = String(values.repo);
    if (values.goal !== undefined) patch.goalId = parsePositiveInt(values.goal, 'goal id');
    if (values.loop !== undefined) {
      const loopId = resolveOptionalLoopId(db, values.loop);
      if (loopId === null) throw new CliError(`Loop not found: ${values.loop}`);
      patch.loopId = loopId;
    }
    if (Object.keys(patch).length === 0) {
      throw new CliError('Nothing to update.');
    }
    let updated;
    try {
      updated = updatePostmortem(db, existing.id, patch);
    } catch (err) {
      throw new CliError(err.message);
    }
    return json
      ? JSON.stringify(updated, null, 2) + '\n'
      : `Updated ${updated.kind} #${updated.id}: ${updated.title}\n`;
  }

  if (sub === 'evaluate') {
    const existing = requirePostmortem(
      db,
      positionals[2],
      'Usage: relie postmortem evaluate <id> [--lesson <text>] [--summary <text>]',
    );
    const patch = { status: 'evaluated' };
    if (values.lesson !== undefined) patch.lesson = String(values.lesson);
    if (values.summary !== undefined) patch.summary = String(values.summary);
    let updated;
    try {
      updated = updatePostmortem(db, existing.id, patch);
    } catch (err) {
      throw new CliError(err.message);
    }
    return json
      ? JSON.stringify(updated, null, 2) + '\n'
      : `Evaluated ${updated.kind} #${updated.id}: ${updated.title}\n`;
  }

  if (sub === 'rm') {
    const existing = requirePostmortem(db, positionals[2], 'Usage: relie postmortem rm <id>');
    deletePostmortem(db, existing.id);
    return json
      ? JSON.stringify({ id: existing.id, deleted: true }, null, 2) + '\n'
      : `Removed ${existing.kind} #${existing.id}: ${existing.title}\n`;
  }

  throw new CliError(`Unknown postmortem subcommand: ${sub}`);
}

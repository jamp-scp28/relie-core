import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skillBody } from '../../app/turn-note.mjs';
import { buildRetroPrompt, parseRetroProposal, validateProposal } from '../../domain/retro.mjs';
import { createApi } from '../../infra/api.mjs';
import { createStandaloneApi } from '../../infra/standalone-api.mjs';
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
import {
  createRetro,
  ensureRetrosSchema,
  getRetro,
  updateRetro,
} from '../../infra/db/retros.mjs';
import { getTurns } from '../../infra/db/sessions.mjs';
import { CliError } from './args.mjs';

const LOOP_USAGE =
  'Usage: relie loop list|show <id|name>|add <name>|edit <id|name>|rm <id|name>|attach <goalId> <loop>|retro <loop> [--limit N]|retro-apply <retroId> [--all]|revisions <loop>|restore <loop> <rev>';
const PLAYBOOK_USAGE =
  'Usage: relie playbook list|add <title>|edit <id>|retire <id>';
const POSTMORTEM_USAGE =
  'Usage: relie postmortem list|add <title>|edit <id>|evaluate <id>|rm <id>';

const DEFAULT_RETRO_LIMIT = 10;
const REPO_SKILL_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'skills',
  'loop-retro',
  'SKILL.md',
);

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

function withSavepoint(db, name, fn) {
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`);
    } catch {
      // Ignore rollback errors if savepoint is no longer active.
    }
    throw err;
  }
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

function loadRetroSkillText(workspace) {
  const candidates = [];
  if (workspace) {
    candidates.push(join(workspace, 'skills', 'loop-retro', 'SKILL.md'));
  }
  candidates.push(REPO_SKILL_PATH);
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      return skillBody(readFileSync(file, 'utf8')).trim();
    } catch {
      // Try next candidate.
    }
  }
  return '';
}

function collectLoopWindow(db, loop, { limit, includeAll = false } = {}) {
  const rows = db
    .prepare(
      `SELECT gl.goal_id,
              COALESCE(
                NULLIF(MAX(s.updated_at), ''),
                NULLIF(g.closed_at, ''),
                gl.updated_at,
                g.created_at
              ) AS last_activity_at
       FROM goal_loops gl
       JOIN goals g ON g.id = gl.goal_id
       LEFT JOIN sessions s ON s.goal_id = g.id
       WHERE gl.template_id = ?1
       GROUP BY gl.goal_id
       ORDER BY last_activity_at DESC, gl.goal_id DESC`,
    )
    .all(loop.id);

  const filtered =
    loop.reviewedUntil && !includeAll
      ? rows.filter((r) => (r.last_activity_at || '') > loop.reviewedUntil)
      : rows;

  const goalIds = filtered.slice(0, limit).map((r) => Number(r.goal_id));
  let sessionIds = [];
  if (goalIds.length > 0) {
    const placeholders = goalIds.map((_, idx) => `?${idx + 1}`).join(', ');
    sessionIds = db
      .prepare(
        `SELECT id FROM sessions
         WHERE goal_id IN (${placeholders})
         ORDER BY updated_at DESC, id DESC`,
      )
      .all(...goalIds)
      .map((r) => r.id);
  }

  return {
    goalIds,
    sessionIds,
    limit,
    ...(loop.reviewedUntil && !includeAll ? { since: loop.reviewedUntil } : {}),
  };
}

function extractAssistantText(db, result) {
  const direct = result?.output ?? result?.raw?.output ?? result?.text;
  if (typeof direct === 'string' && direct.trim()) return direct;
  const sessionId = result?.id ?? result?.sessionId ?? null;
  if (sessionId && hasTable(db, 'turns')) {
    const assistantTurns = getTurns(db, sessionId)
      .filter((t) => t.role !== 'user' && typeof t.text === 'string' && t.text.trim())
      .map((t) => t.text);
    if (assistantTurns.length > 0) {
      return assistantTurns[assistantTurns.length - 1];
    }
  }
  return '';
}

function normalizeProposalObject(raw) {
  if (typeof raw === 'string') {
    return parseRetroProposal(raw);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const rawEntries =
    raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries)
      ? raw.entries
      : raw.playbook && typeof raw.playbook === 'object' && !Array.isArray(raw.playbook)
        ? raw.playbook
        : null;
  const add = Array.isArray(rawEntries?.add)
    ? rawEntries.add
    : Array.isArray(raw.add)
      ? raw.add
      : [];
  const edit = Array.isArray(rawEntries?.edit)
    ? rawEntries.edit
    : Array.isArray(raw.edit)
      ? raw.edit
      : [];
  const retire = Array.isArray(rawEntries?.retire)
    ? rawEntries.retire
    : Array.isArray(raw.retire)
      ? raw.retire
      : [];

  return {
    ok: raw.ok !== false,
    summary: typeof raw.summary === 'string' ? raw.summary.trim() : '',
    steps: raw.steps !== undefined ? raw.steps : null,
    doneWhen:
      raw.doneWhen !== undefined
        ? raw.doneWhen
        : raw.done_when !== undefined
          ? raw.done_when
          : null,
    hardStops:
      raw.hardStops !== undefined
        ? raw.hardStops
        : raw.hard_stops !== undefined
          ? raw.hard_stops
          : null,
    entries: { add, edit, retire },
    changes: Array.isArray(raw.changes) ? raw.changes : [],
    error: raw.error ?? null,
    data: raw.data ?? raw,
  };
}

function extractProposalFromRetro(db, retro) {
  if (retro.metrics?.proposal) {
    return normalizeProposalObject(retro.metrics.proposal);
  }
  if (typeof retro.metrics?.raw === 'string') {
    return parseRetroProposal(retro.metrics.raw);
  }
  if (typeof retro.summary === 'string' && /<loop-revision\b/i.test(retro.summary)) {
    return parseRetroProposal(retro.summary);
  }
  if (
    retro.metrics &&
    (retro.metrics.steps !== undefined ||
      retro.metrics.doneWhen !== undefined ||
      retro.metrics.done_when !== undefined ||
      retro.metrics.hardStops !== undefined ||
      retro.metrics.hard_stops !== undefined ||
      retro.metrics.entries !== undefined ||
      retro.metrics.playbook !== undefined ||
      retro.metrics.add !== undefined ||
      retro.metrics.edit !== undefined ||
      retro.metrics.retire !== undefined)
  ) {
    return normalizeProposalObject(retro.metrics);
  }
  if (retro.sessionId && hasTable(db, 'turns')) {
    const turns = getTurns(db, retro.sessionId).filter((t) => t.role !== 'user');
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (/<loop-revision\b/i.test(turns[i].text)) {
        return parseRetroProposal(turns[i].text);
      }
    }
  }
  return null;
}

function mapRetroEntryKind(raw) {
  if (raw === undefined || raw === null || raw === '') return 'rule';
  const key = String(raw).trim().toLowerCase();
  if (key === 'pitfall' || key === 'gotcha' || key === 'postmortem') return 'pitfall';
  if (key === 'decision' || key === 'standing_decision' || key === 'standing decision') return 'decision';
  if (key === 'reference' || key === 'ref') return 'reference';
  return 'rule';
}

function deriveEntryTitle(item) {
  if (typeof item === 'string') {
    const line = item.trim().split(/\r?\n/)[0] ?? '';
    return line.length > 80 ? `${line.slice(0, 77)}...` : line;
  }
  const explicit = item.title ?? item.key ?? item.name;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const body = item.content ?? item.body ?? item.text ?? item.lesson ?? item.summary ?? '';
  const firstLine = String(body).trim().split(/\r?\n/)[0] ?? '';
  if (!firstLine) return 'Retro rule';
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

function parseEntryIdToken(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/^#/, '');
    if (/^\d+$/.test(cleaned)) return Number.parseInt(cleaned, 10);
  }
  return null;
}

async function runRetroSession({ db, loop, prompt, entries, window, limit, values, ctx }) {
  if (typeof ctx.runRetro === 'function') {
    return await ctx.runRetro({
      db,
      loop,
      prompt,
      entries,
      window,
      limit,
      engine: values.engine ?? null,
      model: values.model ?? null,
    });
  }

  let api = ctx.api ?? null;
  if (!api && ctx.runner) {
    api = createStandaloneApi({ db, workspace: ctx.workspace ?? null, runner: ctx.runner });
  }
  if (!api && ctx.workspace) {
    const httpApi = createApi({ workspace: ctx.workspace });
    if (await httpApi.reachable()) {
      api = httpApi;
    }
  }
  if (!api) {
    return null;
  }

  if (typeof api.runLoopRetro === 'function') {
    return await api.runLoopRetro({
      loopId: loop.id,
      loop: loop.name,
      limit,
      prompt,
      window,
    });
  }

  if (typeof api.createSession === 'function') {
    const created = await api.createSession({
      prompt,
      ...(values.engine ? { engine: String(values.engine) } : {}),
      ...(values.model ? { model: String(values.model) } : {}),
    });
    if (api.isStandalone && typeof api.whenIdle === 'function') {
      await api.whenIdle();
    }
    const output = extractAssistantText(db, created);
    return {
      sessionId: created?.id ?? null,
      output,
    };
  }

  return null;
}

function applyRetroToDb(db, { retro, loop, proposal, applyAll, now = new Date().toISOString() }) {
  if (!proposal) {
    throw new CliError(`Retro #${retro.id} has no revision proposal to apply`);
  }
  if (proposal.ok === false) {
    throw new CliError(proposal.error || `Retro #${retro.id} has an invalid proposal`);
  }

  const currentEntries = hasTable(db, 'playbook_entries')
    ? listEntries(db, { loopId: loop.id, status: 'active' })
    : [];

  const validation = validateProposal({ template: loop, entries: currentEntries }, proposal);
  if (!validation.ok) {
    throw new CliError(validation.reason || 'Retro proposal failed validation');
  }

  const rawEntries = proposal.entries ?? { add: [], edit: [], retire: [] };
  const addItems = (rawEntries.add ?? []).filter((item) => applyAll || item?.checked !== false);
  const editItems = (rawEntries.edit ?? []).filter((item) => applyAll || item?.checked !== false);
  const retireItems = (rawEntries.retire ?? []).filter((item) => applyAll || item?.checked !== false);

  const stepsChanged =
    Array.isArray(proposal.steps) &&
    JSON.stringify(proposal.steps) !== JSON.stringify(loop.steps);
  const doneWhenChanged =
    proposal.doneWhen !== null &&
    proposal.doneWhen !== undefined &&
    String(proposal.doneWhen) !== String(loop.doneWhen ?? '');
  const hardStopsChanged =
    Array.isArray(proposal.hardStops) &&
    JSON.stringify(proposal.hardStops) !== JSON.stringify(loop.hardStops);

  const hardStopsApplied = hardStopsChanged && applyAll;
  const hardStopsSkipped = hardStopsChanged && !applyAll;

  return withSavepoint(db, 'cli_retro_apply', () => {
    ensureLoopsSchema(db);
    ensurePlaybookSchema(db);
    ensureRetrosSchema(db);

    const added = [];
    const edited = [];
    const retired = [];
    const skipped = [];

    for (const item of addItems) {
      const obj = typeof item === 'string' ? { content: item } : item;
      const title = deriveEntryTitle(obj);
      const body = String(
        obj.body ?? obj.content ?? obj.text ?? obj.lesson ?? obj.summary ?? '',
      ).trim();
      const entry = addEntry(db, {
        goalId: obj.goalId ?? retro.goalId ?? null,
        loopId: obj.loopId ?? loop.id,
        project: obj.project ?? retro.project ?? null,
        repo: obj.repo ?? retro.repo ?? null,
        stepKey: obj.stepKey ?? obj.step ?? null,
        kind: mapRetroEntryKind(obj.kind ?? obj.type),
        title,
        body,
        sourceRetroId: retro.id,
        now,
      });
      added.push(entry);
    }

    for (const item of editItems) {
      const id = parseEntryIdToken(item.id ?? item.entryId ?? item.entry_id);
      if (id === null) {
        skipped.push({ op: 'edit', id: item.id ?? null, reason: 'invalid id' });
        continue;
      }
      const patch = {};
      if (item.title !== undefined) patch.title = String(item.title);
      const nextBody = item.after ?? item.body ?? item.content ?? item.text;
      if (nextBody !== undefined) patch.body = String(nextBody);
      if (item.kind !== undefined) patch.kind = mapRetroEntryKind(item.kind);
      if (item.stepKey !== undefined || item.step !== undefined) {
        patch.stepKey = item.stepKey ?? item.step;
      }
      const updated = Object.keys(patch).length > 0 ? updateEntry(db, id, patch, now) : getEntry(db, id);
      if (!updated) {
        skipped.push({ op: 'edit', id, reason: 'not found' });
      } else {
        edited.push(updated);
      }
    }

    for (const item of retireItems) {
      const rawId = item && typeof item === 'object' ? (item.id ?? item.entryId ?? item.entry_id) : item;
      const id = parseEntryIdToken(rawId);
      if (id === null) {
        skipped.push({ op: 'retire', id: rawId ?? null, reason: 'invalid id' });
        continue;
      }
      const reason =
        (item && typeof item === 'object' ? item.reason : null) ||
        proposal.summary ||
        retro.summary ||
        `Retired by retro #${retro.id}`;
      const res = retireEntry(db, id, { reason, now });
      if (!res) {
        skipped.push({ op: 'retire', id, reason: 'not found' });
      } else {
        retired.push(res);
      }
    }

    const revEntries = [
      ...added.map((e) => ({ op: 'add', id: e.id, kind: e.kind, title: e.title })),
      ...edited.map((e) => ({ op: 'edit', id: e.id, kind: e.kind, title: e.title })),
      ...retired.map((e) => ({ op: 'retire', id: e.id, kind: e.kind, title: e.title })),
    ];

    const updatedLoop = updateLoopTemplate(
      db,
      loop.id,
      {
        ...(stepsChanged ? { steps: proposal.steps } : {}),
        ...(doneWhenChanged ? { doneWhen: String(proposal.doneWhen) } : {}),
        ...(hardStopsApplied ? { hardStops: proposal.hardStops } : {}),
        reviewedUntil: now,
        summary: proposal.summary || retro.summary || `Applied retro #${retro.id}`,
        origin: 'retro',
        retroId: retro.id,
        entries: revEntries,
      },
      now,
    );

    const updatedRetro = updateRetro(
      db,
      retro.id,
      {
        status: 'applied',
        metrics: {
          ...(retro.metrics ?? {}),
          appliedAt: now,
          appliedRevision: updatedLoop.revision,
          hardStopsSkipped,
        },
      },
      now,
    );

    return {
      retro: updatedRetro,
      loop: updatedLoop,
      applied: {
        steps: stepsChanged,
        doneWhen: doneWhenChanged,
        hardStops: hardStopsApplied,
        hardStopsSkipped,
        entries: {
          added,
          edited,
          retired,
          skipped,
        },
      },
    };
  });
}

function formatRetroResult({ retro, proposal, window, hasRunner }) {
  const lines = [
    `Retro #${retro.id} for loop #${retro.loopId} [${retro.status}]`,
    `window: ${window.goalIds.length} goal(s), ${window.sessionIds.length} session(s) (limit ${window.limit})`,
  ];
  if (retro.sessionId) lines.push(`session: ${retro.sessionId}`);
  if (retro.summary) lines.push(`summary: ${retro.summary}`);
  if (proposal) {
    const adds = proposal.entries?.add?.length ?? 0;
    const edits = proposal.entries?.edit?.length ?? 0;
    const retires = proposal.entries?.retire?.length ?? 0;
    lines.push(`playbook_diff: +${adds} add, ${edits} edit, ${retires} retire`);
    lines.push(`next: relie loop retro-apply ${retro.id}${proposal.hardStops ? ' [--all]' : ''}`);
  } else if (!hasRunner) {
    lines.push('status_note: recorded observation window (no agent runner configured)');
  }
  return `${lines.join('\n')}\n`;
}

function formatRetroApplyResult({ retro, loop, applied }) {
  const { added, edited, retired } = applied.entries;
  const lines = [
    `Applied retro #${retro.id} to loop #${loop.id} "${loop.name}" (now r${loop.revision})`,
  ];
  const changes = [];
  if (applied.steps) changes.push('steps');
  if (applied.doneWhen) changes.push('doneWhen');
  if (applied.hardStops) changes.push('hardStops');
  if (added.length) changes.push(`+${added.length} playbook add`);
  if (edited.length) changes.push(`${edited.length} playbook edit`);
  if (retired.length) changes.push(`${retired.length} playbook retire`);
  lines.push(`changes: ${changes.length > 0 ? changes.join(', ') : '(metadata/reviewed_until only)'}`);
  if (applied.hardStopsSkipped) {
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
    if (values.summary !== undefined) patch.summary = String(values.summary);
    if (Object.keys(patch).length === 0) {
      throw new CliError(
        'Nothing to update. Pass --name, --description, --steps, --done-when, or --hard-stops.',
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
    const loop = requireLoop(db, positionals[2], 'Usage: relie loop retro <loop> [--limit N]');
    const limit =
      values.limit !== undefined
        ? parsePositiveInt(values.limit, 'limit')
        : DEFAULT_RETRO_LIMIT;

    ensureLoopsSchema(db);
    ensurePlaybookSchema(db);
    ensureRetrosSchema(db);

    const window = collectLoopWindow(db, loop, { limit, includeAll: Boolean(values.all) });
    const entries = listEntries(db, { loopId: loop.id, status: 'active' });
    const skillText = loadRetroSkillText(ctx.workspace);
    const prompt = buildRetroPrompt({
      target: { type: 'loop', id: loop.id, name: loop.name },
      template: loop,
      entries,
      window,
      skillText,
    });

    const runnerResult = await runRetroSession({
      db,
      loop,
      prompt,
      entries,
      window,
      limit,
      values,
      ctx,
    });

    if (runnerResult && typeof runnerResult === 'object' && runnerResult.retro?.id) {
      const result = {
        retro: runnerResult.retro,
        proposal: runnerResult.proposal ?? runnerResult.retro.metrics?.proposal ?? null,
        window,
        prompt,
      };
      return json
        ? JSON.stringify(result, null, 2) + '\n'
        : formatRetroResult({ ...result, hasRunner: true });
    }

    let proposal = null;
    let validation = null;
    let sessionId = null;

    if (typeof runnerResult === 'string') {
      proposal = parseRetroProposal(runnerResult);
    } else if (runnerResult && typeof runnerResult === 'object') {
      sessionId = runnerResult.sessionId ?? runnerResult.id ?? null;
      if (runnerResult.proposal) {
        proposal = normalizeProposalObject(runnerResult.proposal);
      } else if (typeof (runnerResult.output ?? runnerResult.text) === 'string') {
        const text = String(runnerResult.output ?? runnerResult.text);
        if (text.trim()) {
          proposal = parseRetroProposal(text);
        }
      }
    }

    if (proposal) {
      if (proposal.ok === false) {
        throw new CliError(proposal.error || 'Failed to parse <loop-revision> proposal');
      }
      validation = validateProposal({ template: loop, entries }, proposal);
      if (!validation.ok) {
        throw new CliError(validation.reason || 'Retro proposal failed validation');
      }
    }

    const retro = createRetro(db, {
      goalId: window.goalIds[0] ?? null,
      loopId: loop.id,
      sessionId,
      title: `Retro: ${loop.name}`,
      outcome: proposal ? 'proposed' : 'open',
      summary:
        proposal?.summary ||
        `Collected ${window.goalIds.length} goal(s) and ${window.sessionIds.length} session(s) for ${loop.name}`,
      actionItems: proposal?.changes ?? [],
      metrics: {
        window,
        prompt,
        ...(proposal ? { proposal } : {}),
        ...(validation ? { validation } : {}),
      },
      status: 'open',
    });

    const payload = { retro, proposal, validation, window, prompt };
    return json
      ? JSON.stringify(payload, null, 2) + '\n'
      : formatRetroResult({ ...payload, hasRunner: Boolean(runnerResult) });
  }

  if (sub === 'retro-apply') {
    const rawRetroId = positionals[2];
    if (!rawRetroId) {
      throw new CliError('Usage: relie loop retro-apply <retroId> [--all]');
    }
    const retroId = parsePositiveInt(rawRetroId, 'retro id');
    const retro = hasTable(db, 'retros') ? getRetro(db, retroId) : null;
    if (!retro) {
      throw new CliError(`Retro #${retroId} not found`);
    }
    const loopKey = retro.loopId ?? (values.loop !== undefined ? resolveRequiredLoopId(db, values.loop) : null);
    if (loopKey === null || loopKey === undefined) {
      throw new CliError(`Retro #${retro.id} is not associated with a loop`);
    }
    const loop = requireLoop(db, String(loopKey), 'Usage: relie loop retro-apply <retroId> [--all]');
    const proposal = extractProposalFromRetro(db, retro);
    const result = applyRetroToDb(db, {
      retro,
      loop,
      proposal,
      applyAll: Boolean(values.all),
    });

    return json
      ? JSON.stringify(result, null, 2) + '\n'
      : formatRetroApplyResult(result);
  }

  throw new CliError(`Unknown loop subcommand: ${sub}`);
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

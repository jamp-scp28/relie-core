/**
 * Loop retrospective application service:
 * - `retroWindow`: finds goals updated after `reviewed_until`, with their session IDs
 * - `startRetro`: reads the retro instructions (`LOOP_RETRO_INSTRUCTIONS` or a workspace override), launches a retro session, and saves it as `running`
 * - `collectRetro`: parses the session's last assistant turn, validates the proposal, and marks `ready` or `failed`
 * - `applyRetro`: applies only accepted template/playbook parts, sets `reviewed_until`, and snapshots with origin `'retro'`
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOOP_RETRO_INSTRUCTIONS,
  RETRO_CAPS,
  buildRetroPrompt,
  parseRetroAnalysis,
  parseRetroProposal,
  trimSummary,
  validateProposal,
} from '../domain/retro.mjs';
import { buildGoalDigest, formatDigest } from '../domain/retro-digest.mjs';
import { readRetroSettings } from '../infra/settings.mjs';
import {
  ensureLoopsSchema,
  getLoopTemplate,
  restoreLoopRevision,
  updateLoopTemplate,
} from '../infra/db/loops.mjs';
import {
  addEntry,
  ensurePlaybookSchema,
  getEntry,
  listEntries,
  retireEntry,
  updateEntry,
} from '../infra/db/playbook.mjs';
import { recordSessionOrigin } from '../infra/db/provenance.mjs';
import {
  ensureRetroAutoAppliesSchema,
  getLatestRetroAutoApply,
  markRetroAutoApplyReverted,
  recordRetroAutoApply,
} from '../infra/db/retro-auto-applies.mjs';
import {
  ensureRetroEvidenceSchema,
  loadGoalEvidence,
  saveRetroDigests,
} from '../infra/db/retro-evidence.mjs';
import {
  ensureRetroIssuesSchema,
  saveRetroIssues,
} from '../infra/db/retro-issues.mjs';
import {
  createRetro,
  ensureRetrosSchema,
  getRetro,
  listRetros,
  updateRetro,
} from '../infra/db/retros.mjs';
import { getSession, getTurns } from '../infra/db/sessions.mjs';
import { skillBody } from './turn-note.mjs';

/** Command the retro agent runs to read goals/sessions. `relie` is usually not on PATH, so use this install's entry point. */
export const DEFAULT_RETRO_CLI = `node "${fileURLToPath(new URL('../../bin/relie.mjs', import.meta.url))}"`;

/** Optional workspace override for the built-in retro instructions. */
const WORKSPACE_RETRO_SKILL_REL = join('plugins', 'loops', 'skills', 'loop-retro', 'SKILL.md');

const RULE_KIND_ALIASES = new Set(['rule', 'rules', 'lesson', 'lessons']);

const DECISION_KIND_ALIASES = new Set([
  'decision',
  'decisions',
  'standing_decision',
  'standing_decisions',
]);

const REFERENCE_KIND_ALIASES = new Set(['reference', 'references', 'ref', 'refs']);

const PITFALL_KIND_ALIASES = new Set([
  'pitfall',
  'pitfalls',
  'gotcha',
  'gotchas',
  'postmortem',
  'postmortems',
  'warning',
  'warnings',
]);

function cleanOptional(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeLimit(limit) {
  if (limit === undefined || limit === null) return 5;
  const num = Number(limit);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error('Retro window limit must be a non-negative integer');
  }
  return num;
}

function isTimestampAfter(candidate, baseline) {
  if (!candidate) return false;
  if (!baseline) return true;
  const cMs = Date.parse(candidate);
  const bMs = Date.parse(baseline);
  if (Number.isFinite(cMs) && Number.isFinite(bMs)) return cMs > bMs;
  return String(candidate) > String(baseline);
}

function compareTimestampsDesc(a, b) {
  const aMs = Date.parse(a ?? '');
  const bMs = Date.parse(b ?? '');
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) {
    return bMs - aMs;
  }
  return String(b ?? '').localeCompare(String(a ?? ''));
}

function ensureAllSchemas(db) {
  ensureLoopsSchema(db);
  ensurePlaybookSchema(db);
  ensureRetrosSchema(db);
  ensureRetroEvidenceSchema(db);
  ensureRetroIssuesSchema(db);
  ensureRetroAutoAppliesSchema(db);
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

function readLatestAppliedReviewedUntil(db, { project = null } = {}) {
  try {
    const cleanProject = cleanOptional(project);
    const row = cleanProject
      ? db
          .prepare(
            `SELECT metrics_json, updated_at
             FROM retros
             WHERE loop_id IS NULL AND project = ?1 COLLATE NOCASE AND status = 'applied'
             ORDER BY updated_at DESC, id DESC
             LIMIT 1`,
          )
          .get(cleanProject)
      : db
          .prepare(
            `SELECT metrics_json, updated_at
             FROM retros
             WHERE loop_id IS NULL AND (project IS NULL OR project = '') AND status = 'applied'
             ORDER BY updated_at DESC, id DESC
             LIMIT 1`,
          )
          .get();
    if (!row) return null;
    try {
      const metrics = JSON.parse(row.metrics_json || '{}');
      if (typeof metrics?.reviewedUntil === 'string' && metrics.reviewedUntil.trim()) {
        return metrics.reviewedUntil.trim();
      }
    } catch {
      // Fall back to updated_at below.
    }
    return row.updated_at ?? null;
  } catch {
    return null;
  }
}

function loadGoalSessionIds(db, goalId, coordinatorSessionId = null) {
  const rows = db
    .prepare(
      `SELECT id
       FROM sessions
       WHERE goal_id = ?1
       ORDER BY updated_at DESC, created_at DESC, id DESC`,
    )
    .all(goalId);
  const seen = new Set();
  const sessionIds = [];
  for (const row of rows) {
    if (row?.id && !seen.has(row.id)) {
      seen.add(row.id);
      sessionIds.push(row.id);
    }
  }
  const coordId = cleanOptional(coordinatorSessionId);
  if (coordId && !seen.has(coordId)) {
    sessionIds.push(coordId);
  }
  return sessionIds;
}

/**
 * Finds goals updated after `reviewed_until` (newest first, capped at `limit`),
 * returning only goal metadata and their session IDs (never transcripts).
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   loopId?: number | string | null,
 *   project?: string | null,
 *   limit?: number,
 *   reviewedUntil?: string | null,
 * }} [options]
 */
export function retroWindow(
  db,
  { loopId = null, project = null, goalId = null, limit = 5, reviewedUntil, includeReviewed = false } = {},
) {
  if (!db) throw new Error('retroWindow requires a database handle');
  const maxGoals = normalizeLimit(limit);
  const cleanProject = cleanOptional(project);

  try {
    ensureLoopsSchema(db);
  } catch {
    // Allow read-only handles when schema already exists.
  }

  let resolvedLoopId = null;
  let baselineReviewedUntil = reviewedUntil !== undefined ? cleanOptional(reviewedUntil) : null;

  if (loopId !== null && loopId !== undefined && String(loopId).trim() !== '') {
    const template = getLoopTemplate(db, loopId);
    if (!template) {
      return {
        loopId: null,
        project: cleanProject,
        reviewedUntil: baselineReviewedUntil,
        since: baselineReviewedUntil,
        until: null,
        limit: maxGoals,
        goals: [],
        goalIds: [],
        sessionIds: [],
      };
    }
    resolvedLoopId = template.id;
    if (reviewedUntil === undefined) {
      baselineReviewedUntil = cleanOptional(template.reviewedUntil);
    }
  } else if (reviewedUntil === undefined) {
    baselineReviewedUntil = readLatestAppliedReviewedUntil(db, { project: cleanProject });
  }

  const hasSuggestionOutcomes = Boolean(
    db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'brain_suggestion_outcomes'")
      .get()?.ok,
  );
  const suggestionUpdatedExpr = hasSuggestionOutcomes
    ? ",\n                  COALESCE((SELECT MAX(o.created_at) FROM brain_suggestion_outcomes o WHERE o.goal_id = g.id AND COALESCE(o.relabel, o.outcome) = 'redirect'), '')"
    : '';

  let candidateRows = [];
  if (goalId !== null && goalId !== undefined && String(goalId).trim() !== '') {
    const numGoalId = Number(goalId);
    if (!Number.isInteger(numGoalId)) {
      throw new Error(`Invalid goalId: ${goalId}`);
    }
    candidateRows = db
      .prepare(
        `SELECT g.id, g.project, g.status,
                (SELECT gl.coordinator_session_id FROM goal_loops gl WHERE gl.goal_id = g.id) AS coordinator_session_id,
                MAX(
                  COALESCE(g.closed_at, ''),
                  COALESCE(g.created_at, ''),
                  COALESCE((SELECT gl.updated_at FROM goal_loops gl WHERE gl.goal_id = g.id), ''),
                  COALESCE((SELECT MAX(e.at) FROM goal_events e WHERE e.goal_id = g.id), ''),
                  COALESCE((SELECT MAX(s.updated_at) FROM sessions s WHERE s.goal_id = g.id), '')${suggestionUpdatedExpr}
                ) AS updated_at
         FROM goals g
         WHERE g.id = ?1`,
      )
      .all(numGoalId);
  } else if (resolvedLoopId !== null) {
    const clauses = ['gl.template_id = ?1', "g.kind = 'goal'"];
    const params = [resolvedLoopId];
    if (cleanProject !== null) {
      params.push(cleanProject);
      clauses.push(`g.project = ?${params.length} COLLATE NOCASE`);
    }
    candidateRows = db
      .prepare(
        `SELECT g.id, g.project, g.status, gl.coordinator_session_id,
                MAX(
                  COALESCE(g.closed_at, ''),
                  COALESCE(g.created_at, ''),
                  COALESCE(gl.updated_at, ''),
                  COALESCE((SELECT MAX(e.at) FROM goal_events e WHERE e.goal_id = g.id), ''),
                  COALESCE((SELECT MAX(s.updated_at) FROM sessions s WHERE s.goal_id = g.id), '')${suggestionUpdatedExpr}
                ) AS updated_at
         FROM goals g
         JOIN goal_loops gl ON gl.goal_id = g.id
         WHERE ${clauses.join(' AND ')}
         ORDER BY updated_at DESC, g.id DESC`,
      )
      .all(...params);
  } else {
    const clauses = ["g.kind = 'goal'"];
    const params = [];
    if (cleanProject !== null) {
      params.push(cleanProject);
      clauses.push(`g.project = ?${params.length} COLLATE NOCASE`);
    }
    candidateRows = db
      .prepare(
        `SELECT g.id, g.project, g.status,
                (SELECT gl.coordinator_session_id FROM goal_loops gl WHERE gl.goal_id = g.id) AS coordinator_session_id,
                MAX(
                  COALESCE(g.closed_at, ''),
                  COALESCE(g.created_at, ''),
                  COALESCE((SELECT gl.updated_at FROM goal_loops gl WHERE gl.goal_id = g.id), ''),
                  COALESCE((SELECT MAX(e.at) FROM goal_events e WHERE e.goal_id = g.id), ''),
                  COALESCE((SELECT MAX(s.updated_at) FROM sessions s WHERE s.goal_id = g.id), '')${suggestionUpdatedExpr}
                ) AS updated_at
         FROM goals g
         WHERE ${clauses.join(' AND ')}
         ORDER BY updated_at DESC, g.id DESC`,
      )
      .all(...params);
  }

  const filtered = candidateRows
    .filter((row) => includeReviewed || isTimestampAfter(row.updated_at, baselineReviewedUntil))
    .sort((a, b) => {
      const cmp = compareTimestampsDesc(a.updated_at, b.updated_at);
      return cmp !== 0 ? cmp : Number(b.id) - Number(a.id);
    })
    .slice(0, maxGoals);

  const seenSessions = new Set();
  const allSessionIds = [];
  const goals = filtered.map((row) => {
    const id = Number(row.id);
    const sessionIds = loadGoalSessionIds(db, id, row.coordinator_session_id ?? null);
    for (const sid of sessionIds) {
      if (!seenSessions.has(sid)) {
        seenSessions.add(sid);
        allSessionIds.push(sid);
      }
    }
    const alreadyReviewed = baselineReviewedUntil
      ? !isTimestampAfter(row.updated_at, baselineReviewedUntil)
      : false;
    return {
      id,
      goalId: id,
      project: row.project ?? null,
      status: row.status,
      updatedAt: row.updated_at || null,
      alreadyReviewed,
      coordinatorSessionId: cleanOptional(row.coordinator_session_id),
      sessionIds,
    };
  });

  const until = goals.length > 0 ? goals[0].updatedAt : null;

  return {
    loopId: resolvedLoopId,
    project: cleanProject,
    reviewedUntil: baselineReviewedUntil,
    since: baselineReviewedUntil,
    until,
    limit: maxGoals,
    goals,
    goalIds: goals.map((g) => g.id),
    sessionIds: allSessionIds,
  };
}

/**
 * Returns the retro instructions: an explicit `skillPath`, then a workspace override at
 * `<workspace>/plugins/loops/skills/loop-retro/SKILL.md`, then the built-in `LOOP_RETRO_INSTRUCTIONS`.
 */
export function readRetroSkillText({ skillPath, workspace } = {}) {
  const candidates = [skillPath, workspace ? join(workspace, WORKSPACE_RETRO_SKILL_REL) : null];
  for (const file of candidates) {
    if (!file || !existsSync(file)) continue;
    try {
      const text = skillBody(readFileSync(file, 'utf8')).trim();
      if (text) return text;
    } catch {
      // Unreadable override: fall through to the built-in instructions.
    }
  }
  return LOOP_RETRO_INSTRUCTIONS;
}

function parseTarget(db, target) {
  if (typeof target === 'string') {
    const trimmed = target.trim();
    if (!trimmed) return { loopId: null, project: null, repo: null, goalId: null, batchId: null, targetObj: {} };
    const tpl = getLoopTemplate(db, trimmed);
    if (tpl) {
      return {
        loopId: tpl.id,
        project: null,
        repo: null,
        goalId: null,
        batchId: null,
        targetObj: { type: 'loop', loopId: tpl.id, name: tpl.name },
      };
    }
    return {
      loopId: null,
      project: trimmed,
      repo: null,
      goalId: null,
      batchId: null,
      targetObj: { type: 'project', project: trimmed },
    };
  }

  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    return { loopId: null, project: null, repo: null, goalId: null, batchId: null, targetObj: {} };
  }

  const explicitLoopId =
    target.loopId ??
    target.loop_id ??
    target.templateId ??
    target.template_id ??
    (target.type === 'loop' ||
    target.kind === 'loop' ||
    (!target.type && !target.kind && !target.project && !target.goalId && !target.goal_id)
      ? (target.id ?? target.name ?? null)
      : null);

  const project = cleanOptional(target.project);
  const repo = cleanOptional(target.repo);
  const goalId =
    target.goalId ??
    target.goal_id ??
    (target.type === 'goal' || target.kind === 'goal' ? target.id : null);
  const batchId = target.batchId ?? target.batch_id ?? null;

  return {
    loopId: explicitLoopId,
    project,
    repo,
    goalId,
    batchId,
    targetObj: { ...target },
  };
}

function loadScopedActiveEntries(db, { loopId = null, project = null, repo = null, goalId = null } = {}) {
  const byId = new Map();
  const addAll = (rows) => {
    for (const row of rows) {
      if (!byId.has(row.id)) byId.set(row.id, row);
    }
  };

  if (loopId !== null && loopId !== undefined) {
    addAll(listEntries(db, { loopId, status: 'active' }));
    if (project) {
      addAll(
        listEntries(db, { project, status: 'active' }).filter(
          (e) => e.loopId == null || e.loopId === Number(loopId),
        ),
      );
    }
  } else if (project) {
    addAll(listEntries(db, { project, status: 'active' }));
  } else if (repo) {
    addAll(listEntries(db, { repo, status: 'active' }));
  } else if (goalId !== null && goalId !== undefined) {
    addAll(listEntries(db, { goalId, status: 'active' }));
  } else {
    addAll(listEntries(db, { status: 'active' }));
  }

  return Array.from(byId.values());
}

/**
 * Starts a loop retrospective session: reads the `/loop-retro` skill, builds the ID-only prompt,
 * launches the session via `api.createSession({ prompt, project })`, and saves the retro as `running`.
 *
 * @param {{
 *   db: import('node:sqlite').DatabaseSync,
 *   api: { createSession: (args: { prompt: string, project?: string | null }) => Promise<any> },
 *   target?: string | Record<string, unknown>,
 *   limit?: number,
 *   skillPath?: string,
 *   workspace?: string,
 *   now?: string,
 * }} params
 */
export async function startRetro({
  db,
  api,
  target = {},
  limit,
  maxSessions: maxSessionsOpt,
  maxChars: maxCharsOpt,
  includeRelated: includeRelatedOpt,
  countSuggestionRedirects: countSuggestionRedirectsOpt,
  cliCommand = DEFAULT_RETRO_CLI,
  skillPath,
  workspace,
  now = new Date().toISOString(),
} = {}) {
  if (!db) throw new Error('startRetro requires a database handle');
  if (!api || typeof api.createSession !== 'function') {
    throw new Error('startRetro requires api.createSession');
  }

  ensureAllSchemas(db);

  const retroSettings = readRetroSettings(workspace);
  const effectiveLimit =
    limit !== undefined && limit !== null
      ? normalizeLimit(limit)
      : retroSettings.retroGoals;
  const maxSessions = maxSessionsOpt ?? retroSettings.retroMaxSessions;
  const maxChars = maxCharsOpt ?? retroSettings.retroMaxChars;
  const includeRelated =
    typeof includeRelatedOpt === 'boolean'
      ? includeRelatedOpt
      : retroSettings.retroIncludeRelated;
  const countSuggestionRedirects =
    typeof countSuggestionRedirectsOpt === 'boolean'
      ? countSuggestionRedirectsOpt
      : retroSettings.countSuggestionRedirects;

  const parsedTarget = parseTarget(db, target);
  let template = null;
  let resolvedLoopId = null;

  if (
    parsedTarget.loopId !== null &&
    parsedTarget.loopId !== undefined &&
    String(parsedTarget.loopId).trim() !== ''
  ) {
    template = getLoopTemplate(db, parsedTarget.loopId);
    if (!template) {
      throw new Error(`Loop template not found: ${parsedTarget.loopId}`);
    }
    resolvedLoopId = template.id;
  }

  const promptTarget = template
    ? {
        type: 'loop',
        loopId: template.id,
        name: template.name,
        ...(parsedTarget.project ? { project: parsedTarget.project } : {}),
        ...parsedTarget.targetObj,
      }
    : parsedTarget.targetObj;

  const skillText = readRetroSkillText({ skillPath, workspace });
  const entries = loadScopedActiveEntries(db, {
    loopId: resolvedLoopId,
    project: parsedTarget.project,
    repo: parsedTarget.repo,
    goalId: parsedTarget.goalId,
  });

  const hasExplicitGoal =
    parsedTarget.goalId !== null &&
    parsedTarget.goalId !== undefined &&
    String(parsedTarget.goalId).trim() !== '';

  const window = hasExplicitGoal
    ? retroWindow(db, {
        loopId: resolvedLoopId,
        project: parsedTarget.project,
        goalId: parsedTarget.goalId,
        limit: 1,
        includeReviewed: true,
      })
    : retroWindow(db, {
        loopId: resolvedLoopId,
        project: parsedTarget.project,
        limit: effectiveLimit,
        includeReviewed: true,
      });

  if (hasExplicitGoal && window.goals.length === 0) {
    throw new Error(`Goal not found: ${parsedTarget.goalId}`);
  }

  const digestEntries = [];
  for (const g of window.goals) {
    const evidence = loadGoalEvidence(db, g.id, {
      includeRelated,
      coordinatorSessionId: g.coordinatorSessionId ?? null,
      until: now,
      countSuggestionRedirects,
    });
    if (!evidence) continue;
    const digest = buildGoalDigest(evidence, { maxSessions, maxChars });
    let digestText = formatDigest(digest, { maxChars });
    if (g.alreadyReviewed && !digestText.includes('[already reviewed]')) {
      digestText = digestText.replace(/^(# Goal [^\n]*)/, '$1 [already reviewed]');
    }
    digestEntries.push({
      goalId: g.id,
      alreadyReviewed: Boolean(g.alreadyReviewed),
      digest,
      digestText,
    });
  }

  // The prompt lists only the sessions each digest kept; the full window stays in the stored metrics.
  const promptWindow = (() => {
    if (digestEntries.length === 0) return window;
    const keptByGoal = new Map(
      digestEntries.map((d) => [d.goalId, (d.digest?.sessions ?? []).map((s) => s.id).filter(Boolean)]),
    );
    const goals = window.goals.map((g) => ({ ...g, sessionIds: keptByGoal.get(g.id) ?? [] }));
    return {
      ...window,
      goals,
      sessionIds: goals.flatMap((g) => g.sessionIds),
      omittedSessions: digestEntries.reduce((n, d) => n + (d.digest?.omittedSessions ?? 0), 0),
    };
  })();

  const prompt = buildRetroPrompt({
    target: promptTarget,
    template,
    entries,
    window: promptWindow,
    digests: digestEntries.map((d) => d.digestText),
    cliCommand,
    skillText,
  });

  const created = await api.createSession({
    prompt,
    project: parsedTarget.project,
    origin: 'retro',
    author: 'system',
  });

  const sessionId =
    typeof created === 'string'
      ? cleanOptional(created)
      : cleanOptional(created?.id ?? created?.session?.id);
  if (!sessionId) {
    throw new Error('api.createSession did not return a session id');
  }

  recordSessionOrigin(db, {
    sessionId,
    origin: 'retro',
    batchId: parsedTarget.batchId,
    now,
  });

  const title =
    cleanOptional(parsedTarget.targetObj?.title) ??
    (template ? `Retro: ${template.name}` : parsedTarget.project ? `Retro: ${parsedTarget.project}` : 'Loop retrospective');

  const retro = createRetro(db, {
    goalId: parsedTarget.goalId,
    loopId: resolvedLoopId,
    batchId: parsedTarget.batchId,
    sessionId,
    project: parsedTarget.project ?? cleanOptional(created?.project),
    repo: parsedTarget.repo,
    title,
    outcome: '',
    summary: '',
    wentWell: [],
    wentWrong: [],
    actionItems: [],
    metrics: {
      window,
      target: promptTarget,
      templateRevision: template?.revision ?? null,
      settings: {
        retroGoals: effectiveLimit,
        retroMaxSessions: maxSessions,
        retroMaxChars: maxChars,
        retroIncludeRelated: includeRelated,
      },
    },
    status: 'running',
    now,
  });

  saveRetroDigests(db, retro.id, digestEntries, { now });

  return retro;
}

function serializeProposal(parsed) {
  return {
    summary: parsed.summary,
    steps: parsed.steps,
    doneWhen: parsed.doneWhen,
    hardStops: parsed.hardStops,
    entries: parsed.entries,
    changes: parsed.changes,
    issues: parsed.issues ?? [],
  };
}

function serializeAnalysis(parsed) {
  if (!parsed || !parsed.ok) return null;
  return {
    gaps: parsed.gaps,
    bugs: parsed.bugs,
    interventions: parsed.interventions,
    wentWell: parsed.wentWell,
  };
}

/**
 * Collects the last assistant turn of a retro session, parses `<loop-analysis>` and `<loop-revision>`,
 * validates the proposal against default hard stops and caps, and marks the retro `ready` or `failed`.
 * Note: a proposal with no changes (`changes: []`, empty `entries` diffs) is valid and marks `ready`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} retroId
 * @param {{ now?: string }} [options]
 */
export function collectRetro(db, retroId, { now = new Date().toISOString() } = {}) {
  if (!db) throw new Error('collectRetro requires a database handle');
  ensureAllSchemas(db);

  const retro = getRetro(db, retroId);
  if (!retro) return null;

  if (!retro.sessionId) {
    const errMsg = 'Retro has no sessionId';
    return updateRetro(
      db,
      retro.id,
      {
        status: 'failed',
        outcome: 'failed',
        summary: trimSummary(errMsg, RETRO_CAPS.maxSummaryChars),
        errors: [errMsg],
        metrics: {
          ...retro.metrics,
          error: errMsg,
          proposal: null,
          validation: { ok: false, valid: false, errors: [errMsg], reason: errMsg },
        },
      },
      now,
    );
  }

  const session = getSession(db, retro.sessionId);
  const turns = getTurns(db, retro.sessionId);
  let lastAssistant = null;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].role === 'assistant') {
      lastAssistant = turns[i];
      break;
    }
  }

  const rawText = lastAssistant?.text ?? session?.last ?? '';
  const parsedAnalysis = parseRetroAnalysis(rawText);
  const analysis = serializeAnalysis(parsedAnalysis);
  const wentWell = parsedAnalysis.ok ? parsedAnalysis.wentWell : retro.wentWell;

  const parsed = parseRetroProposal(rawText);
  if (!parsed.ok) {
    const errMsg = parsed.error || 'Failed to parse retro proposal';
    const errors = [errMsg];
    const nextStatus = (retro.repairAttempts ?? 0) >= 1 ? 'failed' : 'needs_repair';
    return updateRetro(
      db,
      retro.id,
      {
        status: nextStatus,
        outcome: nextStatus,
        summary: trimSummary(errMsg, RETRO_CAPS.maxSummaryChars),
        errors,
        wentWell,
        metrics: {
          ...retro.metrics,
          turnId: lastAssistant?.id ?? null,
          error: errMsg,
          analysis,
          proposal: null,
          validation: { ok: false, valid: false, errors, reason: errMsg },
        },
      },
      now,
    );
  }

  const template = retro.loopId != null ? getLoopTemplate(db, retro.loopId) : null;
  const entries = loadScopedActiveEntries(db, {
    loopId: retro.loopId,
    project: retro.project,
    repo: retro.repo,
    goalId: retro.goalId,
  });
  const validation = validateProposal({ template, entries }, parsed);
  const proposal = serializeProposal(parsed);

  if (!validation.ok) {
    const errors =
      Array.isArray(validation.errors) && validation.errors.length > 0
        ? validation.errors
        : [validation.reason || 'Retro proposal failed validation'];
    const errMsg = validation.reason || errors[0];
    const nextStatus = (retro.repairAttempts ?? 0) >= 1 ? 'failed' : 'needs_repair';
    return updateRetro(
      db,
      retro.id,
      {
        status: nextStatus,
        outcome: nextStatus,
        summary: trimSummary(parsed.summary || errMsg, RETRO_CAPS.maxSummaryChars),
        errors,
        wentWell,
        actionItems: parsed.changes,
        metrics: {
          ...retro.metrics,
          turnId: lastAssistant?.id ?? null,
          error: errMsg,
          analysis,
          proposal,
          validation,
        },
      },
      now,
    );
  }

  saveRetroIssues(db, retro.id, parsed.issues ?? [], {
    loopId: retro.loopId,
    goalId: retro.goalId,
    project: retro.project,
    now,
  });

  return updateRetro(
    db,
    retro.id,
    {
      status: 'ready',
      outcome: 'ready',
      summary: trimSummary(parsed.summary, RETRO_CAPS.maxSummaryChars),
      errors: [],
      wentWell,
      actionItems: parsed.changes,
      metrics: {
        ...retro.metrics,
        turnId: lastAssistant?.id ?? null,
        error: null,
        analysis,
        proposal,
        validation,
      },
    },
    now,
  );
}

/**
 * Sends a single repair turn to a `needs_repair` retro session and resets status to `running`.
 * A subsequent validation failure in `collectRetro` will mark the retro `failed`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ sendMessage: (sessionId: string, prompt: string, opts?: Record<string, unknown>) => Promise<unknown> }} api
 * @param {number | string} id
 * @param {{ now?: string }} [options]
 */
export async function repairRetro(db, api, id, { now = new Date().toISOString() } = {}) {
  if (!db) throw new Error('repairRetro requires a database handle');
  if (!api || typeof api.sendMessage !== 'function') {
    throw new Error('repairRetro requires api.sendMessage');
  }
  ensureAllSchemas(db);

  const retro = getRetro(db, id);
  if (!retro) return null;

  if (retro.status !== 'needs_repair') {
    throw new Error(`Retro ${retro.id} does not need repair (status: ${retro.status})`);
  }
  if (!retro.sessionId) {
    throw new Error(`Retro ${retro.id} has no sessionId`);
  }
  if ((retro.repairAttempts ?? 0) >= 1) {
    return updateRetro(db, retro.id, { status: 'failed', outcome: 'failed' }, now);
  }

  const errors =
    Array.isArray(retro.errors) && retro.errors.length > 0
      ? retro.errors
      : Array.isArray(retro.metrics?.validation?.errors) && retro.metrics.validation.errors.length > 0
        ? retro.metrics.validation.errors
        : retro.metrics?.error
          ? [retro.metrics.error]
          : ['Previous <loop-revision> output failed validation'];

  const repairPrompt = [
    'Your previous `<loop-revision>` proposal failed validation with the following error(s):',
    ...errors.map((e) => `- ${e}`),
    '',
    'Please respond with a single corrected `<loop-revision>` JSON block that fixes all errors above while keeping all default hard stops intact and respecting all caps.',
  ].join('\n');

  await api.sendMessage(retro.sessionId, repairPrompt, { author: 'system' });

  return updateRetro(
    db,
    retro.id,
    {
      status: 'running',
      outcome: 'running',
      repairAttempts: (retro.repairAttempts ?? 0) + 1,
    },
    now,
  );
}

/**
 * Collects all `running` retros whose underlying session is no longer `running`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ now?: string }} [options]
 */
export function collectPendingRetros(db, { now = new Date().toISOString() } = {}) {
  if (!db) throw new Error('collectPendingRetros requires a database handle');
  ensureAllSchemas(db);

  const pending = listRetros(db, { status: 'running' });
  const collected = [];
  for (const retro of pending) {
    if (retro.sessionId) {
      const session = getSession(db, retro.sessionId);
      if (session && session.status === 'running') {
        continue;
      }
    }
    const res = collectRetro(db, retro.id, { now });
    if (res) collected.push(res);
  }
  return collected;
}

function mapPlaybookKind(rawKind, fallback = 'rule') {
  if (typeof rawKind !== 'string') return fallback;
  const norm = rawKind.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (RULE_KIND_ALIASES.has(norm)) return 'rule';
  if (PITFALL_KIND_ALIASES.has(norm)) return 'pitfall';
  if (DECISION_KIND_ALIASES.has(norm)) return 'decision';
  if (REFERENCE_KIND_ALIASES.has(norm)) return 'reference';
  return fallback;
}

function extractEntryId(item) {
  if (typeof item === 'number' && Number.isInteger(item)) return item;
  if (typeof item === 'string' && item.trim()) return item.trim();
  if (item && typeof item === 'object') {
    const raw = item.id ?? item.entryId ?? item.entry_id ?? item.playbookId ?? item.key;
    if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return null;
}

function selectAcceptedAdds(proposedAdds, selector) {
  if (!Array.isArray(proposedAdds) || proposedAdds.length === 0) return [];
  if (selector === true) return proposedAdds.slice();
  if (!selector || selector === false) return [];
  if (!Array.isArray(selector)) return [];

  if (selector.every((v) => typeof v === 'boolean')) {
    return proposedAdds.filter((_, idx) => selector[idx] === true);
  }

  const indices = new Set();
  const explicitObjects = [];
  for (const item of selector) {
    if (typeof item === 'number' && Number.isInteger(item)) {
      indices.add(item);
    } else if (typeof item === 'string' && /^\d+$/.test(item.trim())) {
      indices.add(Number(item.trim()));
    } else if (item && typeof item === 'object') {
      if (item.index !== undefined && Number.isInteger(Number(item.index))) {
        indices.add(Number(item.index));
      } else {
        explicitObjects.push(item);
      }
    }
  }

  const out = proposedAdds.filter((_, idx) => indices.has(idx));
  for (const obj of explicitObjects) {
    out.push(obj);
  }
  return out;
}

function selectAcceptedById(proposedItems, selector) {
  if (!Array.isArray(proposedItems) || proposedItems.length === 0) return [];
  if (selector === true) return proposedItems.slice();
  if (!selector || selector === false) return [];
  if (!Array.isArray(selector)) return [];

  if (selector.every((v) => typeof v === 'boolean')) {
    return proposedItems.filter((_, idx) => selector[idx] === true);
  }

  const wantedIds = new Set();
  for (const item of selector) {
    const id = extractEntryId(item);
    if (id !== null) wantedIds.add(String(id));
  }

  const matched = proposedItems.filter((item) => {
    const id = extractEntryId(item);
    return id !== null && wantedIds.has(String(id));
  });

  if (matched.length > 0) return matched;

  // Fallback to 0-based index selection only when proposal IDs are non-numeric strings.
  const allNonNumericIds = proposedItems.every((item) => {
    const id = extractEntryId(item);
    return id === null || !/^\d+$/.test(String(id));
  });
  if (allNonNumericIds) {
    const indices = new Set(
      selector.filter((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0),
    );
    if (indices.size > 0) {
      return proposedItems.filter((_, idx) => indices.has(idx));
    }
  }

  return [];
}

function deriveEntryTitle(item, body) {
  const explicit = cleanOptional(item?.title ?? item?.heading ?? item?.key);
  if (explicit) return explicit;
  const firstLine = String(body ?? '')
    .split(/\r?\n/)[0]
    .trim();
  if (!firstLine) return 'Retro rule';
  return firstLine.length > 80 ? `${firstLine.slice(0, 77).trimEnd()}...` : firstLine;
}

function buildAddInput(item, retro, now) {
  const obj = typeof item === 'string' ? { body: item } : item && typeof item === 'object' ? item : {};
  const body = String(
    obj.body ?? obj.content ?? obj.text ?? obj.rule ?? obj.lesson ?? obj.summary ?? '',
  ).trim();
  const title = deriveEntryTitle(obj, body);
  const kind = mapPlaybookKind(obj.kind ?? obj.type ?? obj.category, 'rule');
  const scope = cleanOptional(obj.scope);
  const stepKey =
    cleanOptional(obj.stepKey ?? obj.step_key ?? obj.step) ??
    (scope === 'step' ? cleanOptional(obj.scopeId ?? obj.scope_id) : null);

  let loopId = retro.loopId ?? null;
  if (obj.loopId !== undefined || obj.loop_id !== undefined) {
    loopId = obj.loopId ?? obj.loop_id;
  } else if (scope === 'project' || scope === 'repo') {
    loopId = null;
  }

  const project =
    obj.project !== undefined ? cleanOptional(obj.project) : retro.project ?? null;
  const repo = obj.repo !== undefined ? cleanOptional(obj.repo) : retro.repo ?? null;
  const goalId =
    obj.goalId !== undefined || obj.goal_id !== undefined
      ? (obj.goalId ?? obj.goal_id)
      : retro.goalId ?? null;

  return {
    goalId,
    loopId,
    project,
    repo,
    stepKey,
    kind,
    title,
    body,
    sourceRetroId: retro.id,
    now,
  };
}

function buildEditPatch(item, retro) {
  const patch = { sourceRetroId: retro.id };
  if (item.kind !== undefined || item.type !== undefined) {
    patch.kind = mapPlaybookKind(item.kind ?? item.type);
  }
  const title = cleanOptional(item.title ?? item.heading);
  if (title) patch.title = title;
  const rawBody =
    item.body ?? item.content ?? item.after ?? item.text ?? item.new ?? item.next ?? item.patch;
  if (rawBody !== undefined) {
    patch.body = rawBody == null ? '' : String(rawBody).trim();
  }
  if (item.stepKey !== undefined || item.step_key !== undefined) {
    patch.stepKey = cleanOptional(item.stepKey ?? item.step_key);
  }
  if (item.loopId !== undefined || item.loop_id !== undefined) {
    patch.loopId = item.loopId ?? item.loop_id;
  }
  if (item.project !== undefined) {
    patch.project = cleanOptional(item.project);
  }
  if (item.repo !== undefined) {
    patch.repo = cleanOptional(item.repo);
  }
  if (item.goalId !== undefined || item.goal_id !== undefined) {
    patch.goalId = item.goalId ?? item.goal_id;
  }
  return patch;
}

function snapshotPlaybookEntry(entry) {
  if (!entry) return null;
  return {
    id: entry.id,
    kind: entry.kind,
    title: entry.title,
    body: entry.body,
    status: entry.status,
    stepKey: entry.stepKey ?? null,
    retiredReason: entry.retiredReason ?? null,
  };
}

function jsonEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Applies only the accepted portions of a `ready` retro proposal, updates `reviewed_until`,
 * snapshots the loop template revision with `origin: 'retro'`, and marks the retro `applied`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} retroId
 * @param {boolean | 'all' | {
 *   steps?: boolean | unknown[],
 *   doneWhen?: boolean | string,
 *   hardStops?: boolean | unknown[],
 *   entries?: boolean | { add?: boolean | unknown[], edit?: boolean | unknown[], retire?: boolean | unknown[] },
 *   add?: boolean | unknown[],
 *   edit?: boolean | unknown[],
 *   retire?: boolean | unknown[],
 *   reviewedUntil?: string | null,
 *   now?: string,
 * }} [accept]
 */
export function applyRetro(db, retroId, accept = {}) {
  if (!db) throw new Error('applyRetro requires a database handle');
  ensureAllSchemas(db);

  const retro = getRetro(db, retroId);
  if (!retro) return null;

  if (retro.status !== 'ready') {
    throw new Error(`Retro ${retro.id} is not ready to apply (status: ${retro.status})`);
  }

  const proposal = retro.metrics?.proposal;
  if (!proposal || typeof proposal !== 'object') {
    throw new Error(`Retro ${retro.id} has no parsed proposal`);
  }

  const acceptAll = accept === true || accept === 'all';
  const acceptObj = accept && typeof accept === 'object' && !Array.isArray(accept) ? accept : null;
  const now = cleanOptional(acceptObj?.now) ?? new Date().toISOString();

  const template = retro.loopId != null ? getLoopTemplate(db, retro.loopId) : null;
  if (retro.loopId != null && !template) {
    throw new Error(`Loop template not found: ${retro.loopId}`);
  }

  let nextSteps;
  if (acceptAll || acceptObj?.steps === true) {
    if (proposal.steps !== null && proposal.steps !== undefined) {
      nextSteps = proposal.steps;
    }
  } else if (Array.isArray(acceptObj?.steps)) {
    if (!template || !jsonEqual(acceptObj.steps, template.steps)) {
      nextSteps = acceptObj.steps;
    }
  }

  let nextDoneWhen;
  if (acceptAll || acceptObj?.doneWhen === true) {
    if (proposal.doneWhen !== null && proposal.doneWhen !== undefined) {
      nextDoneWhen = proposal.doneWhen;
    }
  } else if (typeof acceptObj?.doneWhen === 'string') {
    if (!template || acceptObj.doneWhen !== template.doneWhen) {
      nextDoneWhen = acceptObj.doneWhen;
    }
  }

  let nextHardStops;
  if (acceptAll || acceptObj?.hardStops === true) {
    if (proposal.hardStops !== null && proposal.hardStops !== undefined) {
      nextHardStops = proposal.hardStops;
    }
  } else if (Array.isArray(acceptObj?.hardStops)) {
    if (!template || !jsonEqual(acceptObj.hardStops, template.hardStops)) {
      nextHardStops = acceptObj.hardStops;
    }
  }

  const entriesAccept = acceptAll ? true : acceptObj?.entries;
  const rawAddAccept =
    entriesAccept === true
      ? true
      : entriesAccept && typeof entriesAccept === 'object'
        ? entriesAccept.add
        : acceptObj?.add;
  const rawEditAccept =
    entriesAccept === true
      ? true
      : entriesAccept && typeof entriesAccept === 'object'
        ? entriesAccept.edit
        : acceptObj?.edit;
  const rawRetireAccept =
    entriesAccept === true
      ? true
      : entriesAccept && typeof entriesAccept === 'object'
        ? entriesAccept.retire
        : acceptObj?.retire;

  const proposedEntries = proposal.entries ?? { add: [], edit: [], retire: [] };
  const selectedAdds = selectAcceptedAdds(proposedEntries.add, rawAddAccept);
  const selectedEdits = selectAcceptedById(proposedEntries.edit, rawEditAccept);
  const selectedRetires = selectAcceptedById(proposedEntries.retire, rawRetireAccept);

  const currentEntries = loadScopedActiveEntries(db, {
    loopId: retro.loopId,
    project: retro.project,
    repo: retro.repo,
    goalId: retro.goalId,
  });

  const effectiveProposal = {
    ok: true,
    summary: proposal.summary ?? '',
    steps: nextSteps !== undefined ? nextSteps : null,
    doneWhen: nextDoneWhen !== undefined ? nextDoneWhen : null,
    hardStops: nextHardStops !== undefined ? nextHardStops : null,
    entries: {
      add: selectedAdds,
      edit: selectedEdits,
      retire: selectedRetires,
    },
    changes: proposal.changes ?? [],
  };

  const validation = validateProposal({ template, entries: currentEntries }, effectiveProposal);
  if (!validation.ok) {
    throw new Error(validation.reason || 'Accepted retro changes failed validation');
  }

  const reviewedUntil =
    cleanOptional(acceptObj?.reviewedUntil) ??
    cleanOptional(retro.metrics?.window?.until) ??
    now;

  return withSavepoint(db, 'retro_apply', () => {
    const addedIds = [];
    const editedIds = [];
    const retiredIds = [];
    const revisionEntries = [];
    const playbookChanges = [];

    for (const item of selectedRetires) {
      const id = extractEntryId(item);
      if (id === null) continue;
      const before = getEntry(db, id);
      const reason =
        (item && typeof item === 'object'
          ? cleanOptional(item.reason ?? item.why ?? item.retiredReason)
          : null) ??
        cleanOptional(proposal.summary) ??
        `Retired by retro #${retro.id}`;
      const retired = retireEntry(db, id, { reason, now });
      if (retired) {
        const beforeSnap = snapshotPlaybookEntry(before);
        const afterSnap = snapshotPlaybookEntry(retired);
        retiredIds.push(retired.id);
        playbookChanges.push({
          op: 'retire',
          id: retired.id,
          before: beforeSnap,
          after: afterSnap,
        });
        revisionEntries.push({
          op: 'retire',
          id: retired.id,
          kind: retired.kind,
          title: retired.title,
          applied: true,
          before: beforeSnap,
          after: afterSnap,
        });
      }
    }

    for (const item of selectedEdits) {
      const id = extractEntryId(item);
      if (id === null) continue;
      const before = getEntry(db, id);
      const updated = updateEntry(db, id, buildEditPatch(item, retro), now);
      if (updated) {
        const beforeSnap = snapshotPlaybookEntry(before);
        const afterSnap = snapshotPlaybookEntry(updated);
        editedIds.push(updated.id);
        playbookChanges.push({
          op: 'edit',
          id: updated.id,
          before: beforeSnap,
          after: afterSnap,
        });
        revisionEntries.push({
          op: 'edit',
          id: updated.id,
          kind: updated.kind,
          title: updated.title,
          applied: true,
          before: beforeSnap,
          after: afterSnap,
        });
      }
    }

    for (const item of selectedAdds) {
      const created = addEntry(db, buildAddInput(item, retro, now));
      const afterSnap = snapshotPlaybookEntry(created);
      addedIds.push(created.id);
      playbookChanges.push({
        op: 'add',
        id: created.id,
        before: null,
        after: afterSnap,
      });
      revisionEntries.push({
        op: 'add',
        id: created.id,
        kind: created.kind,
        title: created.title,
        applied: true,
        before: null,
        after: afterSnap,
      });
    }

    let updatedTemplate = null;
    if (template) {
      const templatePatch = {
        reviewedUntil,
        summary: proposal.summary || retro.summary || '',
        origin: 'retro',
        retroId: retro.id,
        entries: revisionEntries,
      };
      if (nextSteps !== undefined) templatePatch.steps = nextSteps;
      if (nextDoneWhen !== undefined) templatePatch.doneWhen = nextDoneWhen;
      if (nextHardStops !== undefined) templatePatch.hardStops = nextHardStops;

      updatedTemplate = updateLoopTemplate(db, template.id, templatePatch, now);
    }

    return updateRetro(
      db,
      retro.id,
      {
        status: 'applied',
        outcome: 'applied',
        metrics: {
          ...retro.metrics,
          reviewedUntil,
          applied: {
            steps: nextSteps !== undefined,
            doneWhen: nextDoneWhen !== undefined,
            hardStops: nextHardStops !== undefined,
            addedIds,
            editedIds,
            retiredIds,
            playbookChanges,
            templateRevision: updatedTemplate?.revision ?? null,
          },
        },
      },
      now,
    );
  });
}

function extractSafeStepTextEdits(template, proposedSteps) {
  if (!template || !Array.isArray(template.steps) || template.steps.length === 0) return undefined;
  if (!Array.isArray(proposedSteps) || proposedSteps.length === 0) return undefined;

  const byId = new Map();
  for (const s of proposedSteps) {
    if (s && typeof s === 'object' && !Array.isArray(s)) {
      const key = cleanOptional(s.id ?? s.stepKey ?? s.step_key ?? s.key);
      if (key) byId.set(key.toLowerCase(), s);
    }
  }

  let changed = false;
  const nextSteps = template.steps.map((cur, idx) => {
    if (typeof cur === 'string') {
      const prop = proposedSteps.length === template.steps.length ? proposedSteps[idx] : null;
      const nextText =
        typeof prop === 'string'
          ? prop.trim()
          : prop && typeof prop === 'object'
            ? cleanOptional(prop.prompt ?? prop.description ?? prop.text)
            : null;
      if (nextText && nextText !== cur) {
        changed = true;
        return nextText;
      }
      return cur;
    }

    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      const curKey = cleanOptional(cur.id ?? cur.stepKey ?? cur.step_key ?? cur.key);
      const prop =
        (curKey && byId.get(curKey.toLowerCase())) ||
        (proposedSteps.length === template.steps.length ? proposedSteps[idx] : null);
      if (!prop) return cur;

      const nextStep = { ...cur };
      if (typeof prop === 'string') {
        const trimmed = prop.trim();
        if (trimmed && trimmed !== cur.prompt) {
          nextStep.prompt = trimmed;
          changed = true;
        }
        return nextStep;
      }
      if (typeof prop === 'object' && !Array.isArray(prop)) {
        for (const field of ['prompt', 'description', 'text']) {
          if (typeof prop[field] === 'string') {
            const trimmed = prop[field].trim();
            if (trimmed && trimmed !== cur[field]) {
              nextStep[field] = trimmed;
              changed = true;
            }
          }
        }
        return nextStep;
      }
    }

    return cur;
  });

  return changed ? nextSteps : undefined;
}

/**
 * Automatically applies safe parts of a `ready` retro (playbook entries and step text only,
 * never hard stops or cycles) and records revision before/after + baseline counts in `retro_auto_applies`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} id
 * @param {{ baseline?: Record<string, unknown>, now?: string }} [options]
 */
export function autoApplyRetro(db, id, { baseline = {}, now = new Date().toISOString() } = {}) {
  if (!db) throw new Error('autoApplyRetro requires a database handle');
  ensureAllSchemas(db);

  const retro = getRetro(db, id);
  if (!retro) return null;

  const template = retro.loopId != null ? getLoopTemplate(db, retro.loopId) : null;
  const revisionBefore = template?.revision ?? null;
  const safeSteps = extractSafeStepTextEdits(template, retro.metrics?.proposal?.steps);

  const applied = applyRetro(db, retro.id, {
    entries: true,
    ...(safeSteps !== undefined ? { steps: safeSteps } : {}),
    doneWhen: false,
    hardStops: false,
    now,
  });

  const revisionAfter =
    applied?.metrics?.applied?.templateRevision ??
    (retro.loopId != null ? getLoopTemplate(db, retro.loopId)?.revision ?? null : null);

  const autoApply = recordRetroAutoApply(db, {
    retroId: retro.id,
    loopId: retro.loopId,
    revisionBefore,
    revisionAfter,
    baseline,
    now,
  });

  return {
    ...applied,
    autoApply,
  };
}

/**
 * Evaluates the latest active auto-apply for `loopId` against current intervention `counts`.
 * Calls `restoreLoopRevision` when `steering + friction` goes up compared to `baseline`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} loopId
 * @param {{ gate?: number, steering?: number, friction?: number }} [counts]
 * @param {{ now?: string }} [options]
 */
export function evaluateAutoApply(db, loopId, counts = {}, { now = new Date().toISOString() } = {}) {
  if (!db) throw new Error('evaluateAutoApply requires a database handle');
  ensureAllSchemas(db);

  const template = getLoopTemplate(db, loopId);
  const resolvedLoopId = template?.id ?? loopId;
  const latest = getLatestRetroAutoApply(db, resolvedLoopId, { status: 'applied' });
  if (!latest) {
    return {
      reverted: false,
      reason: 'no_auto_apply',
      autoApply: null,
      template: null,
    };
  }

  const baselineTotal =
    Number(latest.baseline?.steering ?? 0) + Number(latest.baseline?.friction ?? 0);
  const currentTotal = Number(counts?.steering ?? 0) + Number(counts?.friction ?? 0);

  if (currentTotal <= baselineTotal) {
    return {
      reverted: false,
      reason: 'within_baseline',
      baselineTotal,
      currentTotal,
      autoApply: latest,
      template: null,
    };
  }

  const restored =
    latest.revisionBefore != null
      ? restoreLoopRevision(db, resolvedLoopId, latest.revisionBefore, {
          retroId: latest.retroId,
          summary: `Auto-reverted retro #${latest.retroId} (steering+friction ${baselineTotal} -> ${currentTotal})`,
          now,
        })
      : null;

  const revertedRecord = markRetroAutoApplyReverted(db, latest.id, { now });

  return {
    reverted: true,
    reason: 'steering_plus_friction_increased',
    baselineTotal,
    currentTotal,
    autoApply: revertedRecord,
    template: restored,
  };
}

/**
 * Application-layer service for goal background jobs: reconciling template/coordinator
 * jobs, applying `<goal-signal>` reports, and approving pending coordinator jobs.
 */

import { jobsToArchive, waitSatisfied } from '../domain/goal-jobs.mjs';
import { syncFromSignalPrs } from '../domain/goal-prs.mjs';
import { normalizeTemplateSteps } from '../domain/loop-ledger.mjs';
import { getGoal } from '../infra/db/goals.mjs';
import { ensureGoalFactsSchema, setGoalFacts } from '../infra/db/goal-facts.mjs';
import {
  ensureGoalPrsSchema,
  supersedeGoalPr,
  upsertGoalPr,
} from '../infra/db/goal-prs.mjs';
import {
  archiveJob,
  ensureJobsSchema,
  listGoalJobs,
  recordJobSignal,
  upsertGoalJob,
} from '../infra/db/jobs.mjs';

/** Jobs live for one week unless a goal closes or the loop moves past them first. */
export const DEFAULT_GOAL_JOB_LIFETIME_SEC = 7 * 24 * 60 * 60;

function toEpochSec(now) {
  if (typeof now === 'number') return now;
  const parsed = Date.parse(String(now));
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : Math.floor(Date.now() / 1000);
}

function toIso(nowSec) {
  return new Date(nowSec * 1000).toISOString();
}

function slugJobName(text) {
  const slug = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'job';
}

function normalizeJobSpec(raw) {
  if (typeof raw === 'string') {
    const prompt = raw.trim();
    if (!prompt) return null;
    return { name: slugJobName(prompt), prompt };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const prompt =
    typeof raw.prompt === 'string'
      ? raw.prompt.trim()
      : typeof raw.description === 'string'
        ? raw.description.trim()
        : '';
  const name =
    (typeof raw.name === 'string' && raw.name.trim()) ||
    (typeof raw.id === 'string' && raw.id.trim()) ||
    slugJobName(prompt || raw.title || 'job');
  if (!name) return null;

  const source =
    typeof raw.source === 'string' && raw.source.trim().toLowerCase() === 'coordinator'
      ? 'coordinator'
      : 'template';

  return {
    name,
    prompt,
    everyMin: Number.isFinite(Number(raw.everyMin)) ? Number(raw.everyMin) : 60,
    kind: typeof raw.kind === 'string' && raw.kind.trim() ? raw.kind.trim() : 'agent',
    waitFor: raw.waitFor ?? null,
    source,
  };
}

function parseStepJobs(step) {
  const jobs = Array.isArray(step?.jobs) ? step.jobs : [];
  const out = [];
  for (const raw of jobs) {
    const spec = normalizeJobSpec(raw);
    if (spec) out.push(spec);
  }
  return out;
}

function attachStepIndex(job, stepIndexByKey) {
  const key = Array.isArray(job.stepKeys) ? job.stepKeys[0] : null;
  return { ...job, stepIndex: key != null && stepIndexByKey ? (stepIndexByKey.get(key) ?? null) : null };
}

/**
 * Reconcile a goal's background jobs from its loop template steps.
 * Jobs are named `goal-<id>-<step>-<job>`; re-creating an existing name updates it.
 * Template jobs are approved (and enabled once their `waitFor` is satisfied); coordinator
 * jobs stay off (`approved = 0`, `enabled = 0`) and are returned as `pending`. Each job's
 * lifetime defaults to 7 days (`expiresAt`). Jobs past the current step, expired, or under a
 * closed goal are archived.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{
 *   steps?: unknown[],
 *   met?: string[],
 *   currentStepIndex?: number | null,
 *   now?: number | string,
 *   lifetimeSec?: number,
 * }} [options]
 */
export function reconcileGoalJobs(
  db,
  goalId,
  { steps = [], met = [], currentStepIndex = null, now = Math.floor(Date.now() / 1000), lifetimeSec = DEFAULT_GOAL_JOB_LIFETIME_SEC } = {},
) {
  ensureJobsSchema(db);
  const nowSec = toEpochSec(now);
  const isoNow = toIso(nowSec);
  const expiresAt = nowSec + lifetimeSec;

  const normalizedSteps = normalizeTemplateSteps(steps);
  const stepIndexByKey = new Map(normalizedSteps.map((s) => [s.key, s.index]));
  const metList = Array.isArray(met) ? met : [];

  const jobs = [];
  for (const step of normalizedSteps) {
    for (const spec of parseStepJobs(step)) {
      const isTemplate = spec.source !== 'coordinator';
      const enabled = isTemplate && waitSatisfied(spec.waitFor, metList);
      const job = upsertGoalJob(db, {
        name: `goal-${goalId}-${step.key}-${spec.name}`,
        goalId,
        stepKeys: [step.key],
        source: isTemplate ? 'template' : 'coordinator',
        prompt: spec.prompt || null,
        kind: spec.kind,
        everyMin: spec.everyMin,
        approved: isTemplate,
        enabled,
        expiresAt,
        now: isoNow,
      });
      jobs.push(job);
    }
  }

  const existing = listGoalJobs(db, goalId);
  const goal = getGoal(db, goalId);
  const highestIndex = normalizedSteps.length > 0 ? Math.max(...normalizedSteps.map((s) => s.index)) : -1;

  const archived = [];
  const toArchive = jobsToArchive(
    existing.map((j) => attachStepIndex(j, stepIndexByKey)),
    currentStepIndex ?? highestIndex,
    goal?.status ?? null,
    nowSec,
  );
  for (const job of toArchive) {
    archiveJob(db, job.id, 'reconciled', isoNow);
    archived.push(job.name);
  }

  const pending = listGoalJobs(db, goalId)
    .filter((j) => j.source === 'coordinator' && !j.archivedAt && !j.approved)
    .map((j) => attachStepIndex(j, stepIndexByKey));

  return { jobs, pending, archived };
}

/**
 * Apply a parsed `<goal-signal>` to a goal: store its facts under the emitting job, record
 * the signal on that job, sync reported PRs (closed-but-not-merged become superseded), and
 * archive jobs that are past the current step, expired, or under a closed goal.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @param {{
 *   events?: unknown[], facts?: unknown, met?: string[], prs?: unknown[],
 * }} signal
 * @param {{
 *   jobName?: string | null,
 *   currentStepIndex?: number | null,
 *   stepIndexByKey?: Map<string, number> | null,
 *   now?: number | string,
 * }} [options]
 */
export function applyJobSignal(
  db,
  goalId,
  signal = {},
  { jobName = null, currentStepIndex = null, stepIndexByKey = null, now = Math.floor(Date.now() / 1000) } = {},
) {
  ensureJobsSchema(db);
  ensureGoalFactsSchema(db);
  ensureGoalPrsSchema(db);

  const nowSec = toEpochSec(now);
  const isoNow = toIso(nowSec);
  const signalObj = signal && typeof signal === 'object' ? signal : {};

  const factName = typeof jobName === 'string' && jobName.trim() ? jobName.trim() : 'coordinator';
  const facts = setGoalFacts(db, goalId, factName, signalObj.facts, isoNow).facts;

  let signalJobId = null;
  if (typeof jobName === 'string' && jobName.trim()) {
    const job = listGoalJobs(db, goalId).find((j) => j.name.toLowerCase() === jobName.trim().toLowerCase());
    if (job) {
      recordJobSignal(db, job.id, signalObj);
      signalJobId = job.id;
    }
  }

  const prs = [];
  for (const pr of syncFromSignalPrs(signalObj.prs)) {
    let saved;
    if (pr.state === 'superseded') {
      saved = supersedeGoalPr(db, goalId, pr, pr.supersededBy, isoNow);
      if (!saved) saved = upsertGoalPr(db, goalId, pr, isoNow);
    } else {
      saved = upsertGoalPr(db, goalId, pr, isoNow);
    }
    if (saved) prs.push(saved);
  }

  const goal = getGoal(db, goalId);
  const existing = listGoalJobs(db, goalId);
  const archived = [];
  const toArchive = jobsToArchive(
    existing.map((j) => attachStepIndex(j, stepIndexByKey)),
    currentStepIndex,
    goal?.status ?? null,
    nowSec,
  );
  for (const job of toArchive) {
    archiveJob(db, job.id, 'signal applied', isoNow);
    archived.push(job.name);
  }

  return { facts, prs, archived, signalJobId };
}

/**
 * Approve every pending (unapproved, unarchived) coordinator job for a goal, turning it on.
 * Returns the names of the jobs approved.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number | string} goalId
 * @returns {string[]}
 */
export function approvePendingJobs(db, goalId) {
  ensureJobsSchema(db);
  const pending = listGoalJobs(db, goalId).filter(
    (j) => j.source === 'coordinator' && !j.archivedAt && !j.approved,
  );
  const approved = [];
  for (const job of pending) {
    db.prepare('UPDATE jobs SET approved = 1, enabled = 1 WHERE id = ?1').run(job.id);
    approved.push(job.name);
  }
  return approved;
}

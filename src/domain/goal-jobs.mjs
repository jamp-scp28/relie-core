/**
 * Pure domain rules for goal background jobs: parsing `<goal-signal>` blocks,
 * deciding which jobs to archive, and wait-condition satisfaction.
 */

import { isClosed } from './goals.mjs';

const GOAL_SIGNAL_BLOCK_RE = /<goal-signal\b[^>]*>([\s\S]*?)<\/goal-signal>/gi;

function stripCodeFences(raw) {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

function normalizeSignalEvents(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const kind = typeof item.kind === 'string' ? item.kind.trim() : '';
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!kind && !text) continue;
    out.push({ kind, text });
  }
  return out;
}

function normalizeSignalFacts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const cleanKey = key.trim();
    if (cleanKey) out[cleanKey] = value;
  }
  return out;
}

function normalizeSignalMet(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/**
 * Parses a `<goal-signal>{...}</goal-signal>` block out of step/coordinator output.
 * Returns `{ events, facts, met, prs }`, or `null` when there is no block or its JSON
 * is invalid ("bad JSON gives nothing").
 * @param {unknown} text
 * @returns {{ events: Array<{ kind: string, text: string }>, facts: Record<string, unknown>,
 *   met: string[], prs: unknown[] } | null}
 */
export function parseGoalSignal(text) {
  if (typeof text !== 'string' || !text.trim()) return null;

  const matches = [...text.matchAll(GOAL_SIGNAL_BLOCK_RE)];
  if (matches.length === 0) return null;

  const rawInner = matches[matches.length - 1][1];
  const cleaned = stripCodeFences(rawInner);
  if (!cleaned) return null;

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  return {
    events: normalizeSignalEvents(parsed.events),
    facts: normalizeSignalFacts(parsed.facts),
    met: normalizeSignalMet(parsed.met),
    prs: Array.isArray(parsed.prs) ? parsed.prs : [],
  };
}

function toSec(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Returns the subset of `jobs` that should be archived:
 * - every non-archived job when the goal is closed (`done` / `dropped`);
 * - jobs whose step index is past `stepIndex` (the loop's current position), so going back
 *   a step keeps the job on the step you returned to;
 * - jobs whose `expiresAt` has passed (`expiresAt <= now`).
 * `now` and `expiresAt` are epoch seconds.
 * @param {unknown} jobs
 * @param {number | null | undefined} stepIndex
 * @param {unknown} goalStatus
 * @param {number | string} now
 * @returns {Array<Record<string, unknown>>}
 */
export function jobsToArchive(jobs, stepIndex, goalStatus, now) {
  const list = Array.isArray(jobs) ? jobs : [];
  const closed = isClosed(goalStatus);
  const nowSec = toSec(now);
  const current = toSec(stepIndex);

  return list.filter((job) => {
    if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
    if (job.archivedAt) return false;
    if (closed) return true;

    const jobStep = toSec(job.stepIndex);
    if (current !== null && jobStep !== null && jobStep > current) return true;

    const expiresAt = toSec(job.expiresAt);
    if (expiresAt !== null && nowSec !== null && expiresAt <= nowSec) return true;

    return false;
  });
}

/**
 * Whether a job's wait condition is satisfied by the reported `met` labels.
 * `waitFor` may be a single label or an array of labels (all must be met); a missing or
 * empty `waitFor` is already satisfied.
 * @param {unknown} waitFor
 * @param {unknown} met
 * @returns {boolean}
 */
export function waitSatisfied(waitFor, met) {
  const metSet = new Set(
    (Array.isArray(met) ? met : []).map((label) => String(label ?? '').trim()).filter(Boolean),
  );

  if (waitFor == null) return true;

  if (Array.isArray(waitFor)) {
    if (waitFor.length === 0) return true;
    return waitFor.every((label) => metSet.has(String(label ?? '').trim()));
  }

  const label = String(waitFor).trim();
  if (!label) return true;
  return metSet.has(label);
}

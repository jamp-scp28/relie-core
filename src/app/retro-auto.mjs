/**
 * Automatic retros for loops: starts a retro when a goal on a loop closes or when steering
 * piles up, repairs and collects retros, auto-applies the safe parts of a ready retro, and
 * reverts that apply when the next closed goal needs more steering/friction than the baseline.
 * Hard-stop and cycle changes are never applied here; they stay pending with a goal note.
 */

import { countInterventions } from '../domain/retro-digest.mjs';
import { isClosed } from '../domain/goals.mjs';
import { addEvent, addNote } from '../infra/db/goals.mjs';
import { listLoopTemplates } from '../infra/db/loops.mjs';
import { listRetroAutoApplies } from '../infra/db/retro-auto-applies.mjs';
import { loadGoalEvidence } from '../infra/db/retro-evidence.mjs';
import { listRetros, updateRetro } from '../infra/db/retros.mjs';
import { DEFAULT_RETRO_SETTINGS } from '../infra/settings.mjs';
import {
  autoApplyRetro,
  collectPendingRetros,
  evaluateAutoApply,
  repairRetro,
  retroWindow,
  startRetro,
} from './retro.mjs';

const EVAL_EVENT_KIND = 'retro_eval';

function toIso(now) {
  if (typeof now === 'function') return toIso(now());
  if (typeof now === 'number') return new Date(now).toISOString();
  if (typeof now === 'string' && now) return now;
  return new Date().toISOString();
}

function sameJson(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function ts(value) {
  const n = Date.parse(value ?? '');
  return Number.isFinite(n) ? n : null;
}

function isAfter(a, b) {
  const ta = ts(a);
  if (ta === null) return false;
  const tb = ts(b);
  return tb === null || ta > tb;
}

function closedGoalsForLoop(db, loopId) {
  return db
    .prepare(
      `SELECT g.id, g.status, g.closed_at AS closedAt
       FROM goals g JOIN goal_loops gl ON gl.goal_id = g.id
       WHERE gl.template_id = ?1 AND g.kind = 'goal'
       ORDER BY g.closed_at ASC, g.id ASC`,
    )
    .all(Number(loopId))
    .filter((g) => isClosed(g.status) && g.closedAt);
}

function goalCounts(db, goalId, now, { countSuggestionRedirects = true } = {}) {
  const evidence = loadGoalEvidence(db, goalId, {
    includeRelated: false,
    until: now,
    countSuggestionRedirects,
  });
  return evidence ? countInterventions(evidence) : countInterventions(null);
}

function pendingStopsOrCycles(template, proposal) {
  if (!template || !proposal || typeof proposal !== 'object') return [];
  const out = [];
  if (proposal.hardStops != null && !sameJson(proposal.hardStops, template.hardStops)) {
    out.push('hard stops');
  }
  if (proposal.cycles != null && !sameJson(proposal.cycles, template.cycles)) {
    out.push('cycles');
  }
  return out;
}

function noteGoalFor(db, loopId, retro) {
  if (retro.goalId != null) return retro.goalId;
  const closed = closedGoalsForLoop(db, loopId);
  return closed.length > 0 ? closed[closed.length - 1].id : null;
}

/**
 * Runs one pass of retro automation across all loops. Never throws for one loop's failure;
 * errors are returned in `errors`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ createSession: Function, sendMessage?: Function }} api
 * @param {Record<string, unknown>} [settings]  retro settings (`retroAutoOnClose`, `retroSteeringThreshold`, `retroAutoApply`, ...)
 * @param {string | number | (() => number)} [now]
 */
export async function runRetroAutomation(db, api, settings = {}, now = new Date().toISOString()) {
  const cfg = { ...DEFAULT_RETRO_SETTINGS, ...(settings ?? {}) };
  const countSuggestionRedirects =
    typeof settings?.countSuggestionRedirects === 'boolean'
      ? settings.countSuggestionRedirects
      : typeof settings?.retro?.countSuggestionRedirects === 'boolean'
        ? settings.retro.countSuggestionRedirects
        : DEFAULT_RETRO_SETTINGS.countSuggestionRedirects;
  const at = toIso(now);
  const result = { started: [], repaired: [], applied: [], pending: [], evaluated: [], errors: [] };
  const attempt = async (label, fn) => {
    try {
      await fn();
    } catch (err) {
      result.errors.push({ where: label, message: err?.message ?? String(err) });
    }
  };

  await attempt('collect', () => collectPendingRetros(db, { now: at }));

  let templates = [];
  try {
    templates = listLoopTemplates(db);
  } catch {
    return result;
  }

  for (const template of templates) {
    const loopId = template.id;
    await attempt(`loop ${loopId}`, async () => {
      const retros = listRetros(db, { loopId });
      const byCreated = retros.reduce(
        (best, r) => (best === null || isAfter(r.createdAt, best) ? r.createdAt : best),
        null,
      );
      const inFlight = retros.some((r) => r.status === 'running' || r.status === 'needs_repair');

      // 1. Repair retros whose output failed validation.
      for (const retro of retros.filter((r) => r.status === 'needs_repair')) {
        if (typeof api?.sendMessage !== 'function') break;
        const repaired = await repairRetro(db, api, retro.id, { now: at });
        result.repaired.push(repaired?.id ?? retro.id);
      }

      // 2. Auto-apply ready retros.
      if (cfg.retroAutoApply) {
        for (const retro of retros.filter((r) => r.status === 'ready')) {
          if (listRetroAutoApplies(db, { retroId: retro.id }).length > 0) continue;
          const pending = pendingStopsOrCycles(template, retro.metrics?.proposal);
          const windowGoals = Array.isArray(retro.metrics?.window?.goalIds)
            ? retro.metrics.window.goalIds
            : retro.goalId != null
              ? [retro.goalId]
              : [];
          const totals = { gate: 0, steering: 0, friction: 0, total: 0 };
          for (const goalId of windowGoals) {
            const c = goalCounts(db, goalId, at, { countSuggestionRedirects });
            for (const k of Object.keys(totals)) totals[k] += c[k];
          }
          // Evaluation compares one closed goal, so the baseline is the per-goal average.
          const n = Math.max(1, windowGoals.length);
          const baseline = {
            gate: Math.ceil(totals.gate / n),
            steering: Math.ceil(totals.steering / n),
            friction: Math.ceil(totals.friction / n),
          };
          baseline.total = baseline.gate + baseline.steering + baseline.friction;
          autoApplyRetro(db, retro.id, { baseline, now: at });
          result.applied.push(retro.id);

          if (pending.length > 0) {
            const goalId = noteGoalFor(db, loopId, retro);
            const text = `Retro #${retro.id} proposes ${pending.join(' and ')} changes for loop "${template.name}" that were not applied automatically. Review them with \`relie loop retro ${retro.id}\` and apply with \`relie loop edit ${template.name}\`.`;
            if (goalId != null) addNote(db, goalId, text, at);
            updateRetro(
              db,
              retro.id,
              { metrics: { ...retro.metrics, pendingChanges: pending } },
              at,
            );
            result.pending.push({ retroId: retro.id, changes: pending });
          }
        }
      }

      // 3. Evaluate the latest auto-apply against the next goal that closed after it.
      const lastApply = listRetroAutoApplies(db, { loopId, status: 'applied' })[0] ?? null;
      if (lastApply) {
        const next = closedGoalsForLoop(db, loopId).find((g) => isAfter(g.closedAt, lastApply.createdAt));
        if (next) {
          const marker = `retro #${lastApply.retroId}`;
          const seen = db
            .prepare(`SELECT 1 FROM goal_events WHERE goal_id = ?1 AND kind = ?2 AND data LIKE ?3 LIMIT 1`)
            .get(next.id, EVAL_EVENT_KIND, `${marker}:%`);
          if (!seen) {
            const verdict = evaluateAutoApply(
              db,
              loopId,
              goalCounts(db, next.id, at, { countSuggestionRedirects }),
              { now: at },
            );
            addEvent(db, { goal: next.id, kind: EVAL_EVENT_KIND, data: `${marker}: ${verdict.reason}`, now: at });
            if (verdict.reverted) {
              addNote(
                db,
                next.id,
                `Auto-reverted retro #${lastApply.retroId} on loop "${template.name}": steering+friction rose from ${verdict.baselineTotal} to ${verdict.currentTotal}.`,
                at,
              );
            }
            result.evaluated.push({ goalId: next.id, retroId: lastApply.retroId, reason: verdict.reason });
          }
        }
      }

      if (inFlight) return;

      // 4. Start a retro when a goal closed since the last one, or steering reached the threshold.
      let trigger = null;
      if (cfg.retroAutoOnClose) {
        const since = byCreated ?? template.reviewedUntil ?? null;
        const closed = closedGoalsForLoop(db, loopId).filter((g) => isAfter(g.closedAt, since));
        if (closed.length > 0) trigger = { reason: 'goal_closed', goalId: closed[closed.length - 1].id };
      }
      if (!trigger && Number(cfg.retroSteeringThreshold) > 0) {
        const since = byCreated ?? null;
        const window = retroWindow(db, { loopId, limit: cfg.retroGoals });
        let steering = 0;
        for (const g of window.goals) {
          if (since && !isAfter(g.updatedAt, since)) continue;
          steering += goalCounts(db, g.id, at, { countSuggestionRedirects }).steering;
        }
        if (steering >= Number(cfg.retroSteeringThreshold)) trigger = { reason: 'steering' };
      }
      if (!trigger) return;

      const retro = await startRetro({
        db,
        api,
        target: { loopId },
        limit: cfg.retroGoals,
        maxSessions: cfg.retroMaxSessions,
        maxChars: cfg.retroMaxChars,
        includeRelated: cfg.retroIncludeRelated,
        countSuggestionRedirects,
        now: at,
      });
      result.started.push({ retroId: retro.id, loopId, reason: trigger.reason });
    });
  }

  return result;
}

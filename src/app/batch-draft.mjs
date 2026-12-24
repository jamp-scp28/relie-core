/**
 * Batch drafts from a session's saved plan: what /batch-plan proposed, ready to review,
 * configure and launch.
 */
import { applyPlanToTasks, planFromTurns } from '../domain/batch-plan.mjs';
import { buildBatchDraft, isWaveStep } from '../domain/batches.mjs';
import { validateTaskPolicies } from '../domain/execution-policy.mjs';
import { listProposals } from '../infra/db/board.mjs';
import { getTurns } from '../infra/db/sessions.mjs';
import { draftEngine } from './batch-launch.mjs';

/** The /batch-plan reply (Expected result + wave table) in the session a batch or draft came from. */
export function readSourcePlan(db, sessionId) {
  const id = String(sessionId ?? '').trim();
  if (!db || !id || id === 'standalone') return null;
  try {
    return planFromTurns(getTurns(db, id), { snapshot: true });
  } catch {
    return null;
  }
}

const AUTO_PLAN_RE = /(^|\s)\/batch-plan\s+(?:--)?auto\b/i;

/**
 * How a session's plan should finish once launched: `auto` when the request that produced it was
 * `/batch-plan --auto …` (or `/batch-plan auto …`), else `manual`. Loop templates use this to ask for
 * a batch that resolves conflicts and merges on its own.
 */
export function planAutonomy(db, sessionId) {
  const id = String(sessionId ?? '').trim();
  if (!db || !id || id === 'standalone') return 'manual';
  try {
    const asks = getTurns(db, id).filter((t) => t?.role === 'user' && /\/batch-plan\b/i.test(String(t.text ?? '')));
    const last = asks[asks.length - 1];
    return last && AUTO_PLAN_RE.test(String(last.text)) ? 'auto' : 'manual';
  } catch {
    return 'manual';
  }
}

/** Fills a batch's (or draft's) missing Expected result, landing, layers, budget and per-task plan fields from `plan`. */
export function withPlan(target, plan) {
  if (!target || !plan) return target;
  const own = String(target.expectedResult ?? '').trim();
  const ownFinish = String(target.finish ?? '').trim();
  const ownLayers = Array.isArray(target.layers) && target.layers.length > 0 ? target.layers : null;
  const ownBudget = target.budget ?? null;
  return {
    ...target,
    repo: String(target.repo ?? '').trim() || plan.targetRepo || '',
    expectedResult: own || plan.expectedResult || '',
    ...(!ownFinish && plan.landing === 'stack' ? { finish: 'stack' } : {}),
    ...(!ownLayers && Array.isArray(plan.layers) && plan.layers.length > 0 ? { layers: plan.layers } : {}),
    ...(!ownBudget && plan.budget ? { budget: plan.budget } : {}),
    tasks: applyPlanToTasks(Array.isArray(target.tasks) ? target.tasks : [], plan.rows),
  };
}

/** The editable draft (concurrency, agent, model, tasks) for a goal's steps. */
export function openBatchDraft(db, goal, steps) {
  const built = buildBatchDraft(goal, steps);
  const plan = readSourcePlan(db, built.sourceSessionId);
  if (Array.isArray(plan?.layerErrors) && plan.layerErrors.length > 0) {
    throw new Error(`Invalid plan layers: ${plan.layerErrors.join('; ')}`);
  }
  const fallbacks = built.tasks.map((t) => t.engine || 'claude');
  const draft = withPlan(
    { ...built, tasks: built.tasks.map((t) => ({ ...t, engine: '' })) },
    plan,
  );
  draft.tasks = draft.tasks.map((t, i) => ({ ...t, engine: t.engine || fallbacks[i] }));
  const policyCheck = validateTaskPolicies(draft.tasks);
  if (!policyCheck.ok) {
    throw new Error(`Invalid execution policy: ${policyCheck.errors.join('; ')}`);
  }
  return {
    ...draft,
    concurrency: draft.maxConcurrency ?? 3,
    autonomy: planAutonomy(db, built.sourceSessionId),
    engine: draftEngine(draft),
    model: '',
    models: {},
  };
}

/**
 * True when the session wrote an actual batch plan (a Wave | Task table or a `<wave-plan>` block, as
 * /batch-plan does). Wave-tagged steps alone aren't enough: they're too easy to emit by habit.
 */
function hasExplicitPlan(db, sessionId) {
  return (readSourcePlan(db, sessionId)?.rows?.length ?? 0) > 0;
}

/**
 * Batch plans waiting to be launched, newest first: one per session whose open steps carry
 * `[Wave N]` tags. Shaped like a batch (`status: 'draft'`) so batch lists can show them.
 */
export function listBatchPlans(db, { goalId = null, sessionId = null } = {}) {
  if (!db) return [];
  const bySession = new Map();
  for (const step of listProposals(db)) {
    if (step.kind !== 'step') continue;
    if (goalId != null && step.goal !== goalId) continue;
    if (sessionId != null && step.session !== sessionId) continue;
    if (!bySession.has(step.session)) bySession.set(step.session, []);
    bySession.get(step.session).push(step);
  }
  return [...bySession.values()].filter((steps) => steps.some(isWaveStep) && hasExplicitPlan(db, steps[0].session)).map((steps) => {
    const [first] = steps;
    const goal = first.goal != null ? { id: first.goal, title: first.goalTitle } : { title: first.title };
    const { title, tasks } = buildBatchDraft(goal, steps);
    const sourcePlan = readSourcePlan(db, first.session);
    return withPlan({
      id: `plan:${first.session}`,
      ...(sourcePlan?.targetRepo ? { repo: sourcePlan.targetRepo } : {}),
      ...(sourcePlan?.landing === 'stack' ? { finish: 'stack' } : {}),
      ...(Array.isArray(sourcePlan?.layers) && sourcePlan.layers.length > 0 ? { layers: sourcePlan.layers } : {}),
      ...(sourcePlan?.budget ? { budget: sourcePlan.budget } : {}),
      sessionId: first.session,
      status: 'draft',
      autonomy: planAutonomy(db, first.session),
      title,
      goalId: first.goal,
      project: first.project,
      goal,
      steps,
      tasks: tasks.map((t, i) => ({ ...t, id: `plan-task-${t.proposalId}`, ord: i, status: 'planned' })),
    }, sourcePlan);
  });
}

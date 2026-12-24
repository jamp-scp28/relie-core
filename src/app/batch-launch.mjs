import { DEFAULT_ENGINES, listEngineIds } from '../domain/engines.mjs';
import { applyRunOptions } from '../domain/batches.mjs';
import { pickExecutionPolicy, validateTaskPolicies } from '../domain/execution-policy.mjs';

export function draftEngine(draft) {
  const own = draft?.engine;
  const valid = listEngineIds(draft?.models);
  if (valid.includes(own)) return own;
  const fromTask = (draft?.tasks ?? []).find((t) => valid.includes(t?.engine))?.engine;
  return fromTask ?? DEFAULT_ENGINES[0];
}

function isTaskSkipped(task) {
  return Boolean(task?.skip ?? task?.skipped);
}

export function batchLaunchRequest(draft) {
  const activeTasks = (draft?.tasks ?? []).filter((t) => !isTaskSkipped(t));
  const tasks = applyRunOptions(activeTasks, { engine: draftEngine(draft), model: draft?.model ?? '' });
  const policyCheck = validateTaskPolicies(tasks);
  if (!policyCheck.ok) {
    throw new Error(`Invalid execution policy: ${policyCheck.errors.join('; ')}`);
  }
  const proposalIdsToConsume = activeTasks
    .map((t) => t.proposalId)
    .filter((id) => id != null);
  return {
    goalId: draft?.goalId ?? null,
    sourceSessionId: draft?.sourceSessionId ?? null,
    title: draft?.title ?? '',
    ...(String(draft?.repoRoot ?? '').trim() ? { repoRoot: String(draft.repoRoot).trim() } : {}),
    ...(String(draft?.repo ?? '').trim() ? { repo: String(draft.repo).trim() } : {}),
    maxConcurrency: Math.max(1, Number(draft?.concurrency ?? draft?.maxConcurrency) || 3),
    autonomy: draft?.autonomy === 'auto' ? 'auto' : 'manual',
    ...(draft?.finish === 'pr' || draft?.finish === 'stack' ? { finish: draft.finish } : {}),
    ...(Array.isArray(draft?.layers) && draft.layers.length > 0 ? { layers: draft.layers } : {}),
    ...(draft?.budget ? { budget: draft.budget } : {}),
    ...(String(draft?.expectedResult ?? '').trim() ? { expectedResult: String(draft.expectedResult).trim() } : {}),
    ...(proposalIdsToConsume.length > 0 ? { proposalIdsToConsume } : {}),
    tasks: tasks.map((t) => {
      const policy = pickExecutionPolicy(t);
      return {
        ...(t.proposalId != null ? { proposalId: t.proposalId } : {}),
        ...(t.verification ? { verification: t.verification } : {}),
        title: t.title,
        prompt: t.prompt,
        wave: Math.max(1, Number(t.wave) || 1),
        ...(t.engine ? { engine: t.engine } : {}),
        ...(t.model ? { model: t.model } : {}),
        ...(Array.isArray(t.ownedFiles) && t.ownedFiles.length > 0 ? { ownedFiles: t.ownedFiles } : {}),
        ...(String(t.expectedOutcome ?? '').trim() ? { expectedOutcome: String(t.expectedOutcome).trim() } : {}),
        ...policy,
      };
    }),
  };
}

// Persists a routing decision for an ordinary/delegated standalone launch so the real turn
// metrics row can carry decisionId + a unique attemptId + role. Fail-open: never blocks a launch.
import { randomUUID } from 'node:crypto';
import { chooseRoute, getAdaptivePolicy } from './adaptive-brain.mjs';

/**
 * Turns already routed by the batch scheduler (batchId/attemptId/decisionId present) are skipped
 * so a batch attempt is never double recorded.
 */
export function withSessionRouting(db, { sessionId, session = null, prompt = '', opts = {} } = {}) {
  if (!db || !sessionId) return opts;
  if (opts.batchId != null || opts.attemptId || opts.decisionId) return opts;
  const { routingRole, ...rest } = opts;
  const role = routingRole || rest.role || undefined;
  try {
    // A disabled policy records no decision; the launch still gets its own attempt row.
    const enabled = getAdaptivePolicy(db).enabled;
    const engine = session?.engine || null;
    const model = rest.model || session?.model || null; // never fabricate a model
    const effort = rest.reasoningEffort || rest.effort || session?.effort || null;
    let decision;
    if (enabled && engine) {
      decision = chooseRoute(db, {
        task: {
          sessionId,
          goalId: session?.goalId ?? null,
          ...(role ? { role } : {}),
          title: session?.title ?? '',
          prompt: String(prompt).slice(0, 2000),
        },
        // The engine/model were already chosen (pins); the decision records exactly that.
        override: { engine, ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
        persist: true,
      });
    }
    return {
      ...rest,
      role: role || decision?.role,
      difficulty: rest.difficulty || decision?.difficulty,
      decisionId: decision?.decisionId ?? null,
      attemptId: `att_${randomUUID()}`,
    };
  } catch {
    return rest;
  }
}

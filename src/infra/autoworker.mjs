import { updateGoal } from './db/goals.mjs';
import { readWorkspaceSettings } from './settings.mjs';

/**
 * With `autoWorker: true` in settings.json, turns autopilot on for a new goal. No process is
 * launched: the open cockpit (or a manual `relie worker`) picks the goal up.
 */
export function startAutoWorker(db, { workspace, goalId } = {}) {
  if (!workspace || readWorkspaceSettings(workspace).autoWorker !== true) return false;
  updateGoal(db, goalId, { autopilot: true });
  return true;
}

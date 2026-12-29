import { resolve as resolvePath } from 'node:path';
import { RELIE_BIN } from '../app/windows.mjs';
import { formatTomlString } from './codex-config.mjs';

// Codex checks trust for each hook. Never bypass trust for other enabled hooks.
export const CODEX_HOOK_COVERAGE_LIMITATION =
  'Relie PreToolUse gating is not attached to this Codex run (hooks disabled or Relie hook CLI unavailable); ' +
  'Codex tool calls in this run are not checked by Relie hook rules (e.g. B9/B27).';

function quoteArg(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

/** Command string for `relie hook --engine codex`, with absolute quoted node/relie paths. */
export function buildCodexPreToolUseCommand({
  workspace = null,
  nodePath = process.execPath,
  relieBin = RELIE_BIN,
} = {}) {
  const parts = [quoteArg(resolvePath(nodePath)), quoteArg(resolvePath(relieBin)), 'hook', '--engine', 'codex'];
  if (typeof workspace === 'string' && workspace.trim().length > 0) {
    parts.push('--workspace', quoteArg(resolvePath(workspace.trim())));
  }
  return parts.join(' ');
}

/**
 * Per-invocation Codex CLI arguments registering Relie's PreToolUse hook. Identical for fresh
 * (`exec`) and resumed (`exec resume`) launches. Returns `{ args, registered, limitation }`; when
 * `enabled` is false the args are empty and `limitation` explains the coverage gap.
 */
export function buildCodexHookArgs({ enabled = true, workspace = null, nodePath, relieBin } = {}) {
  if (enabled !== true) {
    return { args: [], registered: false, limitation: CODEX_HOOK_COVERAGE_LIMITATION };
  }
  const command = buildCodexPreToolUseCommand({ workspace, nodePath, relieBin });
  const value =
    `hooks.PreToolUse=[{matcher="*",hooks=[{type="command",command=${formatTomlString(command)},timeout=30}]}]`;
  return {
    args: ['-c', value],
    registered: true,
    limitation: 'Codex must trust the Relie hook before it runs. Review its definition in /hooks.',
  };
}

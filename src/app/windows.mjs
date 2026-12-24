import { fileURLToPath } from 'node:url';

/** Absolute path of the `relie` CLI script, for re-launching it in another window. */
export const RELIE_BIN = fileURLToPath(new URL('../../bin/relie.mjs', import.meta.url));

/**
 * Env vars a parent Claude Code session sets that make a nested `claude`/`agy` think it is
 * running inside another agent (it then hangs or refuses to start an interactive session).
 */
export const NESTED_AGENT_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'];

/** Copy of `env` without the nested-agent markers, for spawning standalone CLI windows. */
export function cleanChildEnv(env = process.env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (NESTED_AGENT_ENV.includes(key.toUpperCase())) delete out[key];
  }
  return out;
}

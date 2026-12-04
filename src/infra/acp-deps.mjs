import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ACP_DIR = resolve(HERE, '..', '..', 'acp');
const CLAUDE_ACP_REL = join('node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js');

export function findNpmCli(execPath = process.execPath) {
  const nodeDir = dirname(execPath);
  return (
    [
      join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ].find((p) => existsSync(p)) ?? null
  );
}

/**
 * Ensures `@agentclientprotocol/claude-agent-acp` is installed in `acp/`
 * using `node.exe` + `npm-cli.js` (`shell: false`, `--ignore-scripts`),
 * mirroring `bin/relie-ui.mjs`. Returns the `dist/index.js` path or `null`.
 */
export function ensureClaudeAcpInstalled({
  acpDir = DEFAULT_ACP_DIR,
  env = process.env,
  spawnSyncFn = spawnSync,
  noInstall = false,
} = {}) {
  const marker = join(acpDir, CLAUDE_ACP_REL);
  if (existsSync(marker)) return marker;
  if (noInstall || env?.RELIE_NO_AUTO_INSTALL === '1') return null;

  const npmCli = findNpmCli(process.execPath);
  if (!npmCli || !existsSync(join(acpDir, 'package.json'))) return null;

  process.stderr.write('Installing @agentclientprotocol/claude-agent-acp in acp/ (one-time setup)...\n');
  const res = spawnSyncFn(
    process.execPath,
    [npmCli, 'install', '--no-audit', '--no-fund', '--ignore-scripts'],
    { cwd: acpDir, stdio: 'inherit', shell: false, windowsHide: false },
  );
  return res?.status === 0 && existsSync(marker) ? marker : null;
}

export function resolveClaudeAcpEntry({ acpDir = DEFAULT_ACP_DIR, env = process.env } = {}) {
  if (typeof env?.RELIE_CLAUDE_ACP_ENTRY === 'string' && env.RELIE_CLAUDE_ACP_ENTRY.length > 0) {
    return env.RELIE_CLAUDE_ACP_ENTRY;
  }
  const marker = join(acpDir, CLAUDE_ACP_REL);
  return existsSync(marker) ? marker : null;
}

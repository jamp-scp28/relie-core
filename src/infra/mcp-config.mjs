import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Resolves the first `.mcp.json` found across worktree (`cwd`), `repoRoot`,
 * `dirs`, and `workspace`. Returns `null` when none exists.
 */
export function resolveMcpConfigPath({ cwd = null, repoRoot = null, workspace = null, dirs = [] } = {}) {
  const candidates = [];
  const seen = new Set();
  const pushDir = (dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    const norm = resolve(dir);
    if (seen.has(norm)) return;
    seen.add(norm);
    candidates.push(norm);
  };

  pushDir(cwd);
  pushDir(repoRoot);
  if (Array.isArray(dirs)) {
    for (const d of dirs) pushDir(d);
  }
  pushDir(workspace);

  for (const dir of candidates) {
    const candidate = join(dir, '.mcp.json');
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Parses a `.mcp.json` file into an ACP `mcpServers` array suitable for
 * `session/new` and `session/load`.
 */
export function readMcpServers(mcpConfigPath) {
  if (!mcpConfigPath || !existsSync(mcpConfigPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
    const rawServers = parsed?.mcpServers;
    if (!rawServers || typeof rawServers !== 'object') return [];
    const list = [];
    for (const [name, cfg] of Object.entries(rawServers)) {
      if (!cfg || typeof cfg !== 'object') continue;
      if (typeof cfg.url === 'string' && cfg.url.length > 0) {
        const entry = {
          name,
          type: cfg.type === 'sse' ? 'sse' : 'http',
          url: cfg.url,
        };
        if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)) {
          entry.headers = Object.entries(cfg.headers).map(([k, v]) => ({ name: k, value: String(v) }));
        } else if (Array.isArray(cfg.headers)) {
          entry.headers = cfg.headers;
        }
        list.push(entry);
      } else if (typeof cfg.command === 'string' && cfg.command.length > 0) {
        const entry = {
          name,
          command: cfg.command,
          args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
        };
        if (cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)) {
          entry.env = Object.entries(cfg.env).map(([k, v]) => ({ name: k, value: String(v) }));
        } else if (Array.isArray(cfg.env)) {
          entry.env = cfg.env;
        }
        list.push(entry);
      }
    }
    return list;
  } catch {
    return [];
  }
}

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_WEB_PORT = 4317;

/** Returns the path to the persisted web server access file inside a workspace. */
export function webAccessPath(workspace) {
  return join(workspace, '.relie-core', 'web.json');
}

function parseValidPort(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : null;
}

/** Reads `{ port, token }` from `<workspace>/.relie-core/web.json` if present and valid. */
export function readWebAccess(workspace) {
  if (!workspace) return { port: null, token: null };
  try {
    const raw = JSON.parse(readFileSync(webAccessPath(workspace), 'utf8'));
    const port = parseValidPort(raw?.port);
    const token = typeof raw?.token === 'string' && raw.token.trim().length >= 16 ? raw.token.trim() : null;
    return { port, token };
  } catch {
    return { port: null, token: null };
  }
}

/** Persists `{ port, token }` to `<workspace>/.relie-core/web.json` with restrictive permissions. */
export function writeWebAccess(workspace, { port, token }) {
  if (!workspace) return;
  const dir = join(workspace, '.relie-core');
  const filePath = webAccessPath(workspace);
  mkdirSync(dir, { recursive: true });
  const data = {};
  const validPort = parseValidPort(port);
  if (validPort !== null) data.port = validPort;
  if (typeof token === 'string' && token.trim().length >= 16) data.token = token.trim();
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on platforms where chmod is a no-op (e.g. Windows).
  }
}

/**
 * Resolves the port and token for `relie-web`, reusing `<workspace>/.relie-core/web.json`
 * so installed PWAs keep the same origin and auth token across restarts.
 */
export function resolveWebConfig({
  workspace,
  explicitPort,
  explicitToken,
  newToken = false,
  env = process.env,
} = {}) {
  const saved = readWebAccess(workspace);

  const envToken = env?.RELIE_WEB_TOKEN?.trim() || null;
  const cliToken = typeof explicitToken === 'string' && explicitToken.trim() ? explicitToken.trim() : null;
  const tokenFromOverride = cliToken ?? envToken;
  const token = tokenFromOverride ?? (!newToken && saved.token ? saved.token : randomBytes(24).toString('hex'));

  const envPortRaw = env?.RELIE_WEB_PORT?.trim();
  const hasCliPort = explicitPort !== undefined && explicitPort !== null;
  const hasEnvPort = !hasCliPort && envPortRaw !== undefined && envPortRaw !== '';
  let port;
  let isExplicitPort = false;
  if (hasCliPort) {
    port = Number(explicitPort);
    isExplicitPort = true;
  } else if (hasEnvPort) {
    const parsedEnvPort = Number(envPortRaw);
    if (!Number.isInteger(parsedEnvPort) || parsedEnvPort < 0 || parsedEnvPort > 65535) {
      throw new Error(`Invalid RELIE_WEB_PORT: ${envPortRaw}`);
    }
    port = parsedEnvPort;
    isExplicitPort = true;
  } else {
    port = saved.port ?? DEFAULT_WEB_PORT;
  }

  return {
    port,
    token,
    isExplicitPort,
    hasSavedPort: saved.port !== null,
    savedPort: saved.port,
    savedToken: saved.token,
    shouldPersistToken: !tokenFromOverride,
  };
}

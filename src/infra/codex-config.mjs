/**
 * Pure-Node helpers for discovering the local OpenAI Codex CLI (`codex`),
 * reading its ChatGPT-backed `models_cache.json`, and translating workspace
 * `.mcp.json` entries into Codex `-c mcp_servers.*` overrides.
 *
 * EDR-safe: never spawns a shell, `where`, or external processes.
 */
import {
  existsSync as fsExistsSync,
  readdirSync as fsReaddirSync,
  readFileSync as fsReadFileSync,
  readlinkSync as fsReadlinkSync,
} from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { readMcpServers } from './mcp-config.mjs';

const WINDOWS_APPS_DIR = 'C:\\Program Files\\WindowsApps';

/**
 * Resolves the active `CODEX_HOME` directory (`env.CODEX_HOME` or `~/.codex`).
 */
export function resolveCodexHome({ env = process.env, homeDir = osHomedir() } = {}) {
  const fromEnv = typeof env?.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  if (fromEnv) return fromEnv;
  return homeDir ? join(homeDir, '.codex') : '';
}

function findExecutableInPath(names, { env = process.env, existsSync = fsExistsSync, pathDelimiter = delimiter } = {}) {
  const rawPath = env?.PATH || env?.Path || '';
  if (typeof rawPath !== 'string' || !rawPath) return null;
  for (const dir of rawPath.split(pathDelimiter)) {
    const clean = dir.trim().replace(/^"|"$/g, '');
    if (!clean) continue;
    for (const name of names) {
      const candidate = join(clean, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function readCodexCliPathFromConfig(codexHome, { existsSync = fsExistsSync, readFileSync = fsReadFileSync } = {}) {
  if (!codexHome) return null;
  const configPath = join(codexHome, 'config.toml');
  if (!existsSync(configPath)) return null;
  try {
    const raw = readFileSync(configPath, 'utf8');
    const match = raw.match(/^\s*CODEX_CLI_PATH\s*=\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)")/m);
    const candidate = (match?.[1] ?? match?.[2] ?? '').trim();
    if (candidate && existsSync(candidate)) return candidate;
    // CODEX_CLI_PATH can be missing or stale (Codex Desktop rewrites config.toml and
    // MSIX updates remove old package dirs). Other entries (notify, node_repl) also
    // embed the package root, so try `<root>\app\resources\codex.exe` for each.
    const roots = new Set();
    for (const m of raw.matchAll(/([A-Za-z]:[\\/]+[^'"\r\n]*?[\\/]+OpenAI\.Codex_[^\\/'"\r\n]+)/g)) {
      roots.add(m[1].replace(/[\\/]+/g, '\\'));
    }
    for (const root of [...roots].sort().reverse()) {
      const fromRoot = join(root, 'app', 'resources', 'codex.exe');
      if (existsSync(fromRoot)) return fromRoot;
    }
  } catch {
    // Ignore unreadable config.toml.
  }
  return null;
}

const CODEX_PACKAGE_ROOT_RE = /^(.*[\\/]OpenAI\.Codex_[^\\/]+)[\\/]/i;

/**
 * Codex Desktop registers MSIX app execution aliases under
 * `%LOCALAPPDATA%\Microsoft\WindowsApps` (e.g. `codex-core-command-runner.exe`).
 * Windows re-points them on every package update, and Node's `readlinkSync`
 * resolves these AppExecLink reparse points to the real exe path without admin
 * rights or spawning anything. Derive `<package root>\app\resources\codex.exe`.
 */
function findCodexViaAppAliases({
  localAppDataDir,
  existsSync = fsExistsSync,
  readdirSync = fsReaddirSync,
  readlinkSync = fsReadlinkSync,
} = {}) {
  if (!localAppDataDir) return null;
  const aliasDir = join(localAppDataDir, 'Microsoft', 'WindowsApps');
  if (!existsSync(aliasDir)) return null;
  const candidates = [];
  const collect = (dir) => {
    try {
      for (const name of readdirSync(dir)) {
        if (/\.exe$/i.test(name)) candidates.push(join(dir, name));
      }
    } catch {
      // Ignore unreadable alias dirs.
    }
  };
  try {
    for (const name of readdirSync(aliasDir)) {
      if (/^OpenAI\.Codex_/i.test(name)) collect(join(aliasDir, name));
    }
  } catch {
    return null;
  }
  for (const alias of candidates) {
    let target = '';
    try {
      target = String(readlinkSync(alias) || '');
    } catch {
      continue;
    }
    const root = target.match(CODEX_PACKAGE_ROOT_RE)?.[1];
    if (!root) continue;
    const bin = join(root, 'app', 'resources', 'codex.exe');
    if (existsSync(bin)) return bin;
  }
  return null;
}

function findWindowsAppsCodex({ existsSync = fsExistsSync, readdirSync = fsReaddirSync, windowsAppsDir = WINDOWS_APPS_DIR } = {}) {
  if (!windowsAppsDir || !existsSync(windowsAppsDir)) return null;
  try {
    const dirs = readdirSync(windowsAppsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^OpenAI\.Codex_/i.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidate = join(windowsAppsDir, dir, 'app', 'resources', 'codex.exe');
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // Ignore restricted WindowsApps directory permissions.
  }
  return null;
}

/**
 * Resolves the `codex` binary path without spawning any lookup process:
 *  1. `RELIE_CODEX_BIN` or `CODEX_CLI_PATH` env vars
 *  2. `codex` / `codex.exe` on `PATH`
 *  3. Codex Desktop MSIX app execution aliases in `%LOCALAPPDATA%\Microsoft\WindowsApps`
 *     (Windows; always point at the currently installed package)
 *  4. `CODEX_CLI_PATH` inside `$CODEX_HOME/config.toml` (set by Codex Desktop)
 *     (or any `OpenAI.Codex_*` package root referenced there, when that entry is stale)
 *  5. Latest `OpenAI.Codex_*` MSIX package under `C:\Program Files\WindowsApps` (Windows)
 *  6. `$CODEX_HOME/.sandbox-bin/codex(.exe)` (Codex Desktop's user-space CLI copy)
 *  7. Fallback `'codex'`
 */
export function resolveCodexBin(
  env = process.env,
  {
    platform = process.platform,
    homeDir = osHomedir(),
    existsSync = fsExistsSync,
    readdirSync = fsReaddirSync,
    readFileSync = fsReadFileSync,
    readlinkSync = fsReadlinkSync,
    windowsAppsDir = WINDOWS_APPS_DIR,
    localAppDataDir,
    pathDelimiter = delimiter,
  } = {},
) {
  const explicit = typeof env?.RELIE_CODEX_BIN === 'string' && env.RELIE_CODEX_BIN.trim()
    ? env.RELIE_CODEX_BIN.trim()
    : typeof env?.CODEX_CLI_PATH === 'string' && env.CODEX_CLI_PATH.trim()
      ? env.CODEX_CLI_PATH.trim()
      : '';
  if (explicit) return explicit;

  const pathNames = platform === 'win32' ? ['codex.exe', 'codex'] : ['codex'];
  const onPath = findExecutableInPath(pathNames, { env, existsSync, pathDelimiter });
  if (onPath) return onPath;

  if (platform === 'win32') {
    // MSIX app aliases always track the installed Codex Desktop version, so they
    // survive updates that leave config.toml pointing at a deleted package dir.
    const localAppData = localAppDataDir
      ?? ((typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim())
        || (homeDir ? join(homeDir, 'AppData', 'Local') : ''));
    const fromAlias = findCodexViaAppAliases({ localAppDataDir: localAppData, existsSync, readdirSync, readlinkSync });
    if (fromAlias) return fromAlias;
  }

  const codexHome = resolveCodexHome({ env, homeDir });
  const fromConfig = readCodexCliPathFromConfig(codexHome, { existsSync, readFileSync });
  if (fromConfig) return fromConfig;

  if (platform === 'win32') {
    // Listing WindowsApps needs admin rights (EPERM for normal users), so this mostly
    // helps elevated runs; the user-space sandbox copy below is the reliable fallback.
    const fromApps = findWindowsAppsCodex({ existsSync, readdirSync, windowsAppsDir });
    if (fromApps) return fromApps;
  }

  // Codex Desktop keeps a user-space copy of the CLI for its sandbox. On Windows that
  // copy is not refreshed on MSIX updates and Desktop never stages its sibling
  // `codex-code-mode-host.exe`, so a bare copy fails every command with "executable
  // not found". Only use it when the helper sits next to it.
  if (codexHome) {
    const sandboxDir = join(codexHome, '.sandbox-bin');
    const sandboxBin = join(sandboxDir, platform === 'win32' ? 'codex.exe' : 'codex');
    const usable = platform === 'win32'
      ? existsSync(sandboxBin) && existsSync(join(sandboxDir, 'codex-code-mode-host.exe'))
      : existsSync(sandboxBin);
    if (usable) return sandboxBin;
  }

  return 'codex';
}

/**
 * Reads `$CODEX_HOME/models_cache.json` (kept up to date by the Codex CLI / Desktop app)
 * and returns visible models as `[{ id, label }]`. Fail-open (`[]` when absent/invalid).
 */
export function readCodexModelsCache({
  env = process.env,
  homeDir = osHomedir(),
  existsSync = fsExistsSync,
  readFileSync = fsReadFileSync,
} = {}) {
  const codexHome = resolveCodexHome({ env, homeDir });
  if (!codexHome) return [];
  const cachePath = join(codexHome, 'models_cache.json');
  if (!existsSync(cachePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    const rawModels = Array.isArray(parsed?.models) ? parsed.models : [];
    const seen = new Set();
    const out = [];
    for (const m of rawModels) {
      if (!m || typeof m !== 'object') continue;
      if (typeof m.visibility === 'string' && m.visibility !== 'list') continue;
      const id = typeof m.slug === 'string' ? m.slug.trim() : typeof m.id === 'string' ? m.id.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label =
        typeof m.display_name === 'string' && m.display_name.trim()
          ? m.display_name.trim()
          : typeof m.label === 'string' && m.label.trim()
            ? m.label.trim()
            : id;
      out.push({ id, label });
    }
    return out;
  } catch {
    return [];
  }
}

/** Escapes a JS string as a double-quoted TOML basic string. */
export function formatTomlString(value) {
  const s = String(value ?? '');
  return (
    '"' +
    s
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t') +
    '"'
  );
}

/** Formats a string array as a TOML inline array. */
export function formatTomlStringArray(values) {
  const list = Array.isArray(values) ? values.filter((v) => typeof v === 'string' && v.length > 0) : [];
  return `[${list.map(formatTomlString).join(', ')}]`;
}

function formatTomlKey(key) {
  const clean = String(key ?? '').trim();
  return /^[A-Za-z0-9_-]+$/.test(clean) ? clean : formatTomlString(clean);
}

function formatTomlInlineTable(entries) {
  const pairs = [];
  for (const [k, v] of entries) {
    if (!k) continue;
    pairs.push(`${formatTomlKey(k)} = ${formatTomlString(v)}`);
  }
  return `{ ${pairs.join(', ')} }`;
}

/**
 * Translates a workspace `.mcp.json` file into Codex `-c mcp_servers.<name>.*=...` flags
 * so workspace MCP servers are injected into Codex headless runs just like Claude `--mcp-config`.
 */
export function buildCodexMcpConfigArgs(mcpConfigPath) {
  const servers = readMcpServers(mcpConfigPath);
  if (!servers.length) return [];
  const args = [];
  for (const srv of servers) {
    const key = formatTomlKey(srv.name);
    if (!key) continue;
    const prefix = `mcp_servers.${key}`;
    if (typeof srv.url === 'string' && srv.url.length > 0) {
      args.push('-c', `${prefix}.url=${formatTomlString(srv.url)}`);
      if (Array.isArray(srv.headers) && srv.headers.length > 0) {
        const pairs = srv.headers
          .filter((h) => h && typeof h.name === 'string' && h.name)
          .map((h) => [h.name, String(h.value ?? '')]);
        if (pairs.length > 0) {
          args.push('-c', `${prefix}.http_headers=${formatTomlInlineTable(pairs)}`);
        }
      }
    } else if (typeof srv.command === 'string' && srv.command.length > 0) {
      args.push('-c', `${prefix}.command=${formatTomlString(srv.command)}`);
      args.push('-c', `${prefix}.args=${formatTomlStringArray(srv.args ?? [])}`);
      if (Array.isArray(srv.env) && srv.env.length > 0) {
        const pairs = srv.env
          .filter((e) => e && typeof e.name === 'string' && e.name)
          .map((e) => [e.name, String(e.value ?? '')]);
        if (pairs.length > 0) {
          args.push('-c', `${prefix}.env=${formatTomlInlineTable(pairs)}`);
        }
      }
    }
  }
  return args;
}

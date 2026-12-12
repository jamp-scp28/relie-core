/**
 * Workspace plugin tool discovery, path resolution, and sandboxed execution.
 *
 * Scans `plugins/<plugin>/tools/<tool>` in both the workspace and the
 * relie-core repository (`<relie-core>/plugins`), restricts execution to `.mjs`
 * files located strictly inside a `plugins/` directory, and invokes tools
 * directly via `process.execPath` with `shell: false`.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_TIMEOUT_MS = 300_000;
export const MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Built-in plugins shipped with relie-core (this repository's `plugins/`).
 * Tools here are always available, in addition to `<workspace>/plugins`.
 */
export const CORE_PLUGINS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'plugins',
);

const SIGKILL_GRACE_MS = 150;
const MOCK_CLOSE_GRACE_MS = 150;
const EXIT_TO_CLOSE_GRACE_MS = 50;

function isWithinDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith('../') &&
    !path.isAbsolute(rel)
  );
}

function safeReaddir(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
}

function isRealDirInside(rootReal, dirPath) {
  try {
    if (!fs.statSync(dirPath).isDirectory()) return false;
    return isWithinDir(rootReal, fs.realpathSync(dirPath));
  } catch {
    return false;
  }
}

/**
 * Lists tools under a single `plugins/` root (`<root>/<plugin>/tools/<tool>`).
 * Only `.mjs` files contained inside `plugins/` are marked `runnable: true`.
 *
 * @param {string} pluginsDir
 * @returns {Array<{plugin: string, tool: string, ref: string, path: string, runnable: boolean}>}
 */
function listToolsUnder(pluginsDir) {
  const pluginEntries = safeReaddir(pluginsDir);
  if (!pluginEntries) {
    return [];
  }

  let realPluginsDir;
  try {
    if (!fs.statSync(pluginsDir).isDirectory()) return [];
    realPluginsDir = fs.realpathSync(pluginsDir);
  } catch {
    return [];
  }

  const results = [];

  for (const pluginEntry of pluginEntries) {
    const plugin = pluginEntry.name;
    const pluginDir = path.join(pluginsDir, plugin);

    if (pluginEntry.isSymbolicLink()) {
      if (!isRealDirInside(realPluginsDir, pluginDir)) continue;
    } else if (!pluginEntry.isDirectory()) {
      continue;
    }

    const toolsDir = path.join(pluginDir, 'tools');
    if (!isRealDirInside(realPluginsDir, toolsDir)) {
      continue;
    }

    const toolEntries = safeReaddir(toolsDir);
    if (!toolEntries) continue;

    for (const toolEntry of toolEntries) {
      const tool = toolEntry.name;
      const toolPath = path.join(toolsDir, tool);

      let insidePlugins = true;
      if (toolEntry.isSymbolicLink()) {
        try {
          if (!fs.statSync(toolPath).isFile()) continue;
          insidePlugins = isWithinDir(realPluginsDir, fs.realpathSync(toolPath));
        } catch {
          // Broken symlink: not runnable, skip or mark non-runnable if dangling.
          continue;
        }
      } else if (!toolEntry.isFile()) {
        continue;
      }

      const runnable = insidePlugins && path.extname(tool) === '.mjs';
      results.push({
        plugin,
        tool,
        ref: `${plugin}/${tool}`,
        path: toolPath,
        runnable,
      });
    }
  }

  return results;
}

/**
 * Lists tools under `<workspace>/plugins/<plugin>/tools/<tool>` merged with the
 * built-in tools shipped under `<relie-core>/plugins`. Workspace tools override
 * core tools that share the same `plugin/tool` ref.
 *
 * @param {string} workspace
 * @returns {Array<{plugin: string, tool: string, ref: string, path: string, runnable: boolean}>}
 */
export function listPluginTools(workspace) {
  const workspaceTools =
    typeof workspace === 'string' && workspace.trim()
      ? listToolsUnder(path.resolve(workspace, 'plugins'))
      : [];
  const coreTools = listToolsUnder(CORE_PLUGINS_DIR);

  const byRef = new Map();
  for (const tool of coreTools) byRef.set(tool.ref, tool);
  for (const tool of workspaceTools) byRef.set(tool.ref, tool);

  return [...byRef.values()].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

function validateRefSegments(ref) {
  if (typeof ref !== 'string' || !ref.trim()) {
    throw new Error('Plugin tool ref must be a non-empty string');
  }
  if (ref.includes('\0')) {
    throw new Error(`Invalid plugin tool ref: ${ref}`);
  }
  if (path.isAbsolute(ref) || /^[a-zA-Z]:/.test(ref) || ref.startsWith('/') || ref.startsWith('\\')) {
    throw new Error(`Plugin tool path is outside plugins/: ${ref}`);
  }

  const parts = ref.split(/[/\\]/);
  if (parts.some((part) => part === '..')) {
    throw new Error(`Plugin tool path is outside plugins/: ${ref}`);
  }
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] === '.' || parts[1] === '.') {
    throw new Error(`Invalid plugin tool ref (expected 'plugin/tool.mjs'): ${ref}`);
  }

  const [plugin, tool] = parts;
  if (path.extname(tool) !== '.mjs') {
    throw new Error(`Plugin tool must be a .mjs file: ${ref}`);
  }

  return { plugin, tool };
}

function verifyExistingPathContainment(pluginsRoot, pluginDir, toolsDir, candidate) {
  let realPluginsRoot;
  try {
    if (!fs.existsSync(pluginsRoot)) return;
    if (!fs.statSync(pluginsRoot).isDirectory()) {
      throw new Error(`plugins/ is not a directory: ${pluginsRoot}`);
    }
    realPluginsRoot = fs.realpathSync(pluginsRoot);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }

  for (const dir of [pluginDir, toolsDir]) {
    try {
      const realDir = fs.realpathSync(dir);
      if (!isWithinDir(realPluginsRoot, realDir)) {
        throw new Error(`Plugin tool path resolves outside plugins/: ${dir}`);
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
  }

  try {
    fs.lstatSync(candidate);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }

  const realCandidate = fs.realpathSync(candidate);
  if (!isWithinDir(realPluginsRoot, realCandidate)) {
    throw new Error(`Plugin tool path resolves outside plugins/: ${candidate}`);
  }
  if (fs.statSync(realCandidate).isDirectory()) {
    throw new Error(`Plugin tool path is a directory, not a .mjs file: ${candidate}`);
  }
}

function resolveCandidate(pluginsRoot, plugin, tool, ref) {
  const pluginDir = path.resolve(pluginsRoot, plugin);
  const toolsDir = path.resolve(pluginDir, 'tools');
  const candidate = path.resolve(toolsDir, tool);

  if (!isWithinDir(pluginsRoot, candidate) || !isWithinDir(toolsDir, candidate)) {
    throw new Error(`Plugin tool path is outside plugins/: ${ref}`);
  }

  verifyExistingPathContainment(pluginsRoot, pluginDir, toolsDir, candidate);

  return candidate;
}

function lstatExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a plugin tool ref (`plugin/tool.mjs`) to its absolute file path,
 * looking in `<workspace>/plugins` first and falling back to
 * `<relie-core>/plugins` for built-in tools. Throws if `ref` is not a `.mjs`
 * file or escapes the plugins directory.
 *
 * @param {string} workspace
 * @param {string} ref
 * @returns {string}
 */
export function resolvePluginTool(workspace, ref) {
  if (typeof workspace !== 'string' || !workspace.trim()) {
    throw new Error('workspace must be a non-empty string');
  }

  const { plugin, tool } = validateRefSegments(ref);

  const workspaceCandidate = resolveCandidate(
    path.resolve(workspace, 'plugins'),
    plugin,
    tool,
    ref,
  );
  if (lstatExists(workspaceCandidate)) {
    return workspaceCandidate;
  }

  return resolveCandidate(CORE_PLUGINS_DIR, plugin, tool, ref);
}

function decodeCappedUtf8(chunks, totalBytes, truncated) {
  if (totalBytes === 0) return '';
  let buf = Buffer.concat(chunks, totalBytes);
  if (!truncated) {
    return buf.toString('utf8');
  }

  // Trim any incomplete trailing UTF-8 multi-byte sequence so byte length stays <= MAX_OUTPUT_BYTES.
  let end = buf.length;
  let contCount = 0;
  while (end > 0 && contCount < 3 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    contCount += 1;
  }
  if (end > 0) {
    const lead = buf[end - 1];
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;

    if (expectedLen > 1 && contCount + 1 < expectedLen) {
      buf = buf.subarray(0, end - 1);
    }
  }
  return buf.toString('utf8');
}

/**
 * Executes a `.mjs` plugin tool directly with `process.execPath` and no shell.
 * Kills the child on timeout and caps combined stdout/stderr output at 64KB.
 *
 * @param {object} options
 * @param {string} options.workspace
 * @param {string} options.ref
 * @param {string[]} [options.args]
 * @param {string} [options.cwd]
 * @param {Record<string, string>} [options.env]
 * @param {number} [options.timeoutMs=300000]
 * @param {typeof nodeSpawn} [options.spawn]
 * @returns {Promise<{ok: boolean, code: number | null, output: string}>}
 */
export async function runPluginTool({
  workspace,
  ref,
  args = [],
  cwd,
  env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawn = nodeSpawn,
} = {}) {
  const toolPath = resolvePluginTool(workspace, ref);

  const normalizedArgs = args === undefined || args === null ? [] : args;
  if (!Array.isArray(normalizedArgs)) {
    throw new TypeError('args must be an array');
  }
  const safeArgs = normalizedArgs.map((item) => String(item));

  const effectiveTimeoutMs =
    timeoutMs === undefined || timeoutMs === null ? DEFAULT_TIMEOUT_MS : timeoutMs;
  if (
    typeof effectiveTimeoutMs !== 'number' ||
    !Number.isFinite(effectiveTimeoutMs) ||
    effectiveTimeoutMs <= 0
  ) {
    throw new RangeError('timeoutMs must be a positive finite number');
  }

  if (typeof spawn !== 'function') {
    throw new TypeError('spawn must be a function');
  }

  const spawnOptions = {
    cwd: cwd !== undefined && cwd !== null ? cwd : path.resolve(workspace),
    shell: false,
  };
  if (env !== undefined && env !== null) {
    spawnOptions.env = env;
  }

  const child = spawn(process.execPath, [toolPath, ...safeArgs], spawnOptions);

  return await new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let errored = false;
    let settled = false;
    let exitCodeSeen;

    let timeoutTimer = null;
    let sigkillTimer = null;
    let mockCloseTimer = null;
    let exitGraceTimer = null;

    const cleanupTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (mockCloseTimer) clearTimeout(mockCloseTimer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      timeoutTimer = null;
      sigkillTimer = null;
      mockCloseTimer = null;
      exitGraceTimer = null;
    };

    const appendChunk = (chunk) => {
      if (chunk === undefined || chunk === null || totalBytes >= MAX_OUTPUT_BYTES) {
        if (chunk !== undefined && chunk !== null) truncated = true;
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buf.length === 0) return;

      const remaining = MAX_OUTPUT_BYTES - totalBytes;
      if (buf.length <= remaining) {
        chunks.push(buf);
        totalBytes += buf.length;
      } else {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
      }
    };

    const settle = (code, fallbackMessage = '') => {
      if (settled) return;
      settled = true;
      cleanupTimers();

      let output = decodeCappedUtf8(chunks, totalBytes, truncated);
      if (!output && fallbackMessage) {
        const msgBuf = Buffer.from(fallbackMessage, 'utf8');
        if (msgBuf.length <= MAX_OUTPUT_BYTES) {
          output = fallbackMessage;
        } else {
          output = decodeCappedUtf8([msgBuf.subarray(0, MAX_OUTPUT_BYTES)], MAX_OUTPUT_BYTES, true);
        }
      }

      const normalizedCode = code === undefined ? null : code;
      resolve({
        ok: !timedOut && !errored && normalizedCode === 0,
        code: normalizedCode,
        output,
      });
    };

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', appendChunk);
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', appendChunk);
    }

    child.on('error', (err) => {
      errored = true;
      settle(null, err ? err.message : 'Failed to spawn plugin tool');
    });

    child.on('exit', (code) => {
      exitCodeSeen = code;
      if (settled || exitGraceTimer) return;
      // Real Node ChildProcess emits 'close' right after stdio drains; this only catches mocks that emit 'exit' alone.
      exitGraceTimer = setTimeout(() => {
        settle(exitCodeSeen);
      }, EXIT_TO_CLOSE_GRACE_MS);
    });

    child.on('close', (code) => {
      settle(code !== undefined ? code : exitCodeSeen);
    });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        if (typeof child.kill === 'function') {
          child.kill('SIGTERM');
        }
      } catch {
        // Ignore errors if the process already exited.
      }

      sigkillTimer = setTimeout(() => {
        if (settled) return;
        try {
          if (typeof child.kill === 'function') {
            child.kill('SIGKILL');
          }
        } catch {
          // Ignore errors if the process already exited.
        }
        mockCloseTimer = setTimeout(() => {
          settle(exitCodeSeen ?? null);
        }, MOCK_CLOSE_GRACE_MS);
      }, SIGKILL_GRACE_MS);
    }, effectiveTimeoutMs);
  });
}

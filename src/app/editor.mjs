import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync as fsExistsSync } from 'node:fs';
import path from 'node:path';
import { cleanChildEnv } from './windows.mjs';

const PLUS_LINE_EDITORS = new Set(['vi', 'vim', 'nvim', 'emacs', 'emacsclient', 'nano']);
const CODE_EDITORS = new Set(['code', 'code-insiders', 'codium', 'cursor']);

/**
 * Splits a shell command string into `[cmd, ...args]`, respecting single and double quotes
 * without corrupting Windows backslash paths.
 */
function splitCommand(raw) {
  if (typeof raw !== 'string') return [];
  const str = raw.trim();
  if (!str) return [];

  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && str[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }

  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

/** Locates an executable on `PATH` using `existsSync` (no subprocess). */
function findOnPath(name, { env = process.env, platform = process.platform, existsSync = fsExistsSync } = {}) {
  const pathVal = env?.PATH ?? env?.Path ?? '';
  if (!pathVal) return null;

  const isWin = platform === 'win32';
  const sep = isWin ? ';' : ':';
  const join = isWin ? path.win32.join : path.posix.join;
  const candidates = isWin ? [`${name}.cmd`, `${name}.exe`, name] : [name];

  for (const rawDir of String(pathVal).split(sep)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const candidate of candidates) {
      const full = join(dir, candidate);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

function editorName(cmd) {
  return path.win32.basename(cmd).toLowerCase().replace(/\.(exe|cmd|bat)$/i, '');
}

function normalizeLine(line) {
  if (line === null || line === undefined || line === '') return null;
  const n = Number(line);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.trunc(n);
}

function buildEditorArgs(cmd, baseArgs, file, line) {
  const lineNum = normalizeLine(line);
  const name = editorName(cmd);

  if (CODE_EDITORS.has(name)) {
    return lineNum ? [...baseArgs, '-g', `${file}:${lineNum}`] : [...baseArgs, file];
  }
  if (PLUS_LINE_EDITORS.has(name)) {
    return lineNum ? [...baseArgs, `+${lineNum}`, file] : [...baseArgs, file];
  }
  return [...baseArgs, file];
}

/**
 * Resolves the editor command `{ cmd, args }` for opening `file` (optionally at `line`).
 * Order: `$VISUAL` -> `$EDITOR` -> `code -g file:line` (when on `PATH`) -> `notepad` (win32) or `vi`.
 */
export function editorCommand({
  file,
  line = null,
  env = process.env,
  platform = process.platform,
  existsSync = fsExistsSync,
  hasCode = null,
} = {}) {
  if (!file || typeof file !== 'string') {
    return null;
  }

  for (const key of ['VISUAL', 'EDITOR']) {
    const tokens = splitCommand(env?.[key]);
    if (tokens.length > 0) {
      const [cmd, ...baseArgs] = tokens;
      return { cmd, args: buildEditorArgs(cmd, baseArgs, file, line) };
    }
  }

  const codeAvailable = hasCode ?? Boolean(findOnPath('code', { env, platform, existsSync }));
  if (codeAvailable) {
    return { cmd: 'code', args: buildEditorArgs('code', [], file, line) };
  }

  const fallback = platform === 'win32' ? 'notepad' : 'vi';
  return { cmd: fallback, args: buildEditorArgs(fallback, [], file, line) };
}

/**
 * Spawns an editor command in the current terminal with inherited stdio and no shell,
 * stripping nested agent env markers via `cleanChildEnv`.
 * Returns `null` if `spec` is missing, or `{ code, signal }` once exited.
 */
export async function runEditor(spec, { spawn = nodeSpawn, env = process.env } = {}) {
  if (!spec || !spec.cmd) return null;

  const spawnOpts = {
    stdio: 'inherit',
    shell: false,
    windowsHide: false,
    env: cleanChildEnv(env),
  };
  if (spec.cwd) {
    spawnOpts.cwd = spec.cwd;
  }

  const child = spawn(spec.cmd, spec.args ?? [], spawnOpts);

  if (!child || typeof child.on !== 'function') {
    return { code: child?.status ?? 0, signal: null };
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ code: code ?? 0, signal: signal ?? null });
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.on('exit', finish);
    child.on('close', finish);
  });
}

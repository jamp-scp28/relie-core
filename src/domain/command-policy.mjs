/**
 * Command allowlist policy for determining whether a shell command string is a
 * routine, read-only / standard check command that can run without prompting.
 */

const GIT_ALLOWED_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show']);
const NPM_ALLOWED_SCRIPTS = new Set(['test', 'build', 'lint']);
const CARGO_ALLOWED_SUBCOMMANDS = new Set(['test', 'build', 'check']);

const FORBIDDEN_UNQUOTED_CHARS = new Set([
  '$',
  '`',
  ';',
  '|',
  '<',
  '>',
  '(',
  ')',
  '{',
  '}',
  '*',
  '?',
  '[',
  ']',
]);

const NODE_UNSAFE_FLAGS = [
  '--import',
  '-r',
  '--require',
  '-e',
  '--eval',
  '-p',
  '--print',
  '--loader',
  '--experimental-loader',
];
const NPM_UNSAFE_FLAGS = ['--script-shell', '--prefix'];
const CARGO_UNSAFE_FLAGS = ['--config'];

/**
 * Splits a command string on unquoted `&&` and whitespace into per-command
 * token arrays. Returns `null` if the command contains newlines, unclosed
 * quotes, substitutions, redirects, or disallowed shell operators.
 */
function parseCommandParts(cmd) {
  if (typeof cmd !== 'string' || /[\r\n\0]/.test(cmd) || cmd.trim() === '') {
    return null;
  }

  const parts = [];
  let tokens = [];
  let token = '';
  let hasToken = false;
  let quote = null;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];

    if (quote !== null) {
      if (ch === '$' || ch === '`' || (quote === '"' && ch === '\\')) {
        return null;
      }
      if (ch === quote) {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= cmd.length || !/[A-Za-z0-9_.]/.test(cmd[i + 1])) {
        return null;
      }
      token += ch;
      hasToken = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (FORBIDDEN_UNQUOTED_CHARS.has(ch)) {
      return null;
    }

    if (ch === '&') {
      if (cmd[i + 1] !== '&' || cmd[i + 2] === '&') {
        return null;
      }
      if (hasToken) {
        tokens.push(token);
        token = '';
        hasToken = false;
      }
      if (tokens.length === 0) {
        return null;
      }
      parts.push(tokens);
      tokens = [];
      i += 1;
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(token);
        token = '';
        hasToken = false;
      }
      continue;
    }

    token += ch;
    hasToken = true;
  }

  if (quote !== null) {
    return null;
  }

  if (hasToken) {
    tokens.push(token);
  }
  if (tokens.length === 0) {
    return null;
  }
  parts.push(tokens);

  return parts;
}

function hasBlockedFlag(tokens, startIndex, blockedFlags) {
  for (let i = startIndex; i < tokens.length; i += 1) {
    const arg = tokens[i];
    if (blockedFlags.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) {
      return true;
    }
  }
  return false;
}

function isAllowedGitCommand(tokens) {
  const sub = tokens[1];
  if (!GIT_ALLOWED_SUBCOMMANDS.has(sub)) {
    return false;
  }
  for (let i = 2; i < tokens.length; i += 1) {
    const arg = tokens[i];
    if (arg.startsWith('--ou') || arg.startsWith('--ext')) {
      return false;
    }
  }
  return true;
}

function isAllowedPart(tokens) {
  if (tokens.some((t) => t.startsWith('-') && t.includes('\\'))) {
    return false;
  }

  const [bin, sub, arg2] = tokens;

  switch (bin) {
    case 'cd':
      return tokens.length === 1 || (tokens.length === 2 && sub.length > 0);
    case 'git':
      return isAllowedGitCommand(tokens);
    case 'npm':
      return (
        (sub === 'test' || (sub === 'run' && NPM_ALLOWED_SCRIPTS.has(arg2))) &&
        !hasBlockedFlag(tokens, 2, NPM_UNSAFE_FLAGS)
      );
    case 'node':
      return sub === '--test' && !hasBlockedFlag(tokens, 2, NODE_UNSAFE_FLAGS);
    case 'cargo':
      return CARGO_ALLOWED_SUBCOMMANDS.has(sub) && !hasBlockedFlag(tokens, 2, CARGO_UNSAFE_FLAGS);
    default:
      return false;
  }
}

/**
 * Returns `true` only when `cmd` consists of routine commands (`git`
 * `status`/`diff`/`log`/`show` without `--output`/`--ext-diff`, `npm test`,
 * `npm run test`/`build`/`lint`, `node --test`, `cargo test`/`build`/`check`),
 * optionally chained with `cd` and `&&`, and free of other shell operators,
 * redirects, substitutions, and newlines.
 */
export function isRoutineCommand(cmd) {
  const parts = parseCommandParts(cmd);
  if (!parts) {
    return false;
  }
  return parts.every(isAllowedPart);
}

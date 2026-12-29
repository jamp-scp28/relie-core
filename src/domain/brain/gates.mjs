/**
 * Deterministic `GATES` evaluator (`<1ms`, zero LLM calls).
 * Evaluates approved `kind = 'check'` brain entries against live tool calls
 * from both Claude Code and Antigravity (`agy`).
 *
 * Fails open on malformed regexes or errors so a broken check never deadlocks a session.
 */
import { isApprovedStatus, parseTriggers } from './decide.mjs';

const CANONICAL_TOOL_ALIASES = new Map([
  // Shell execution
  ['bash', 'shell'],
  ['powershell', 'shell'],
  ['pwsh', 'shell'],
  ['run_powershell', 'shell'],
  ['execute_powershell', 'shell'],
  ['run_command', 'shell'],
  ['exec_command', 'shell'],
  ['shell_command', 'shell'],
  ['execute_bash', 'shell'],
  ['shell', 'shell'],
  // File writes / edits
  ['write', 'write'],
  ['edit', 'write'],
  ['multiedit', 'write'],
  ['notebookedit', 'write'],
  ['write_to_file', 'write'],
  ['write_file', 'write'],
  ['edit_file', 'write'],
  ['replace_file_content', 'write'],
  ['multi_replace_file_content', 'write'],
  // File reads
  ['read', 'read'],
  ['read_file', 'read'],
  ['view_file', 'read'],
]);

export function canonicalToolFamily(toolName) {
  const raw = String(toolName ?? '').trim().toLowerCase();
  if (!raw) return '';
  return CANONICAL_TOOL_ALIASES.get(raw) ?? raw;
}

export function extractTargetPath(input) {
  if (!input || typeof input !== 'object') return '';
  return String(
    input.file_path ??
      input.path ??
      input.Path ??
      input.TargetFile ??
      input.target_file ??
      input.notebook_path ??
      '',
  ).trim();
}

export function extractCommand(toolName, input, explicitCommand = null) {
  if (typeof explicitCommand === 'string' && explicitCommand.trim()) {
    return explicitCommand.trim();
  }
  if (!input || typeof input !== 'object') return '';
  const family = canonicalToolFamily(toolName);
  if (family !== 'shell' && !input.command && !input.CommandLine && !input.cmd && !input.Command) {
    return '';
  }
  return String(
    input.command ??
      input.CommandLine ??
      input.cmd ??
      input.Command ??
      (family === 'shell' ? input.script : '') ??
      '',
  ).trim();
}

const PROTECTED_BRANCH_EXACT = new Set(['main', 'master', 'develop', 'dev', 'trunk', 'head', 'prod', 'production']);
const PROTECTED_BRANCH_PREFIXES = ['release/', 'hotfix/', 'prod/', 'production/'];
const RELIE_OWNED_BRANCH_RE = /^relie\/[A-Za-z0-9._/-]+$/;

const GIT_GLOBAL_VALUE_OPTS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
]);

const GIT_PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);

const GIT_COMMIT_VALUE_OPTS = new Set([
  '-m',
  '--message',
  '-F',
  '--file',
  '-C',
  '--reuse-message',
  '-c',
  '--reedit-message',
  '--fixup',
  '--squash',
  '-t',
  '--template',
  '--author',
  '--date',
  '--cleanup',
  '-u',
  '--untracked-files',
  '-S',
  '--gpg-sign',
  '--pathspec-from-file',
  '--trailer',
]);

const GIT_COMMIT_VALUE_SHORT = new Set(['m', 'F', 'C', 'c', 't', 'u', 'S']);

/**
 * Splits a shell command line into individual command segments on `&&`, `||`, `;`, `|`,
 * newlines, or subshell parens outside single/double quotes.
 */
export function splitShellSegments(command) {
  const str = String(command ?? '');
  const segments = [];
  let current = '';
  let quote = null;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = '';
  };

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    const next = str[i + 1] ?? '';

    if (quote) {
      current += ch;
      if (quote === '"' && (ch === '\\' || ch === '`') && next) {
        current += next;
        i += 1;
      } else if (quote === "'" && ch === "'" && next === "'") {
        // PowerShell escaped single quote ''
        current += next;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '(' || ch === ')') {
      pushCurrent();
      continue;
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      pushCurrent();
      i += 1;
      continue;
    }

    if (ch === '|') {
      pushCurrent();
      continue;
    }

    current += ch;
  }

  pushCurrent();
  return segments;
}

function tokenizeShellSegment(segment) {
  const str = String(segment ?? '');
  const tokens = [];
  let current = '';
  let inToken = false;
  let quoted = false;
  let quote = null;

  const pushToken = () => {
    if (inToken) {
      tokens.push({ text: current, quoted });
      current = '';
      inToken = false;
      quoted = false;
    }
  };

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    const next = str[i + 1] ?? '';

    if (quote) {
      if (quote === '"' && (ch === '\\' || ch === '`') && (next === '"' || next === '\\' || next === '`')) {
        current += next;
        i += 1;
      } else if (quote === "'" && ch === "'" && next === "'") {
        current += "'";
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      quoted = true;
      continue;
    }

    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }

    inToken = true;
    current += ch;
  }

  pushToken();
  return tokens;
}

function isGitExecutable(token) {
  const lower = String(token ?? '').trim().toLowerCase();
  return (
    lower === 'git' ||
    lower === 'git.exe' ||
    lower.endsWith('/git') ||
    lower.endsWith('\\git') ||
    lower.endsWith('/git.exe') ||
    lower.endsWith('\\git.exe')
  );
}

function parseGitInvocation(segment) {
  const tokens = tokenizeShellSegment(segment);
  if (tokens.length === 0) return null;

  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (!t.quoted && t.text === '&') {
      // PowerShell call operator `& git ...`
      idx += 1;
      continue;
    }
    if (!t.quoted && (t.text === 'env' || t.text === 'command')) {
      idx += 1;
      continue;
    }
    if (!t.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.text)) {
      idx += 1;
      continue;
    }
    break;
  }

  if (idx >= tokens.length || !isGitExecutable(tokens[idx].text)) return null;
  idx += 1;

  // Skip global git options before the subcommand.
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (t.quoted || !t.text.startsWith('-')) break;
    if (t.text === '--') {
      idx += 1;
      break;
    }
    if (GIT_GLOBAL_VALUE_OPTS.has(t.text)) {
      idx += 2;
      continue;
    }
    idx += 1;
  }

  if (idx >= tokens.length) return null;
  const subcommand = tokens[idx].text.toLowerCase();
  return { subcommand, args: tokens.slice(idx + 1) };
}

function normalizeBranchRef(rawRef) {
  const clean = String(rawRef ?? '').trim().replace(/^refs\/heads\//i, '');
  return clean;
}

function isProtectedBranch(branch) {
  const norm = normalizeBranchRef(branch).toLowerCase();
  if (!norm) return true;
  if (PROTECTED_BRANCH_EXACT.has(norm)) return true;
  return PROTECTED_BRANCH_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

function isAuthorizedRelieRestackBranch(branch, authorizedBranches) {
  const norm = normalizeBranchRef(branch);
  if (!norm || norm.includes('..') || isProtectedBranch(norm)) return false;
  if (RELIE_OWNED_BRANCH_RE.test(norm)) return true;
  if (authorizedBranches instanceof Set && authorizedBranches.has(norm)) return true;
  return false;
}

function collectAuthorizedRestackBranches({ goal, goalFacts, authorizedRestackBranches } = {}) {
  const set = new Set();
  const addFrom = (val) => {
    if (!Array.isArray(val)) return;
    for (const item of val) {
      const norm = normalizeBranchRef(item);
      if (norm && !isProtectedBranch(norm)) set.add(norm);
    }
  };
  addFrom(authorizedRestackBranches);
  addFrom(goal?.authorizedRestackBranches);
  if (Array.isArray(goalFacts)) {
    for (const row of goalFacts) {
      addFrom(row?.facts?.authorizedRestackBranches ?? row?.authorizedRestackBranches);
    }
  } else if (goalFacts && typeof goalFacts === 'object') {
    addFrom(goalFacts.authorizedRestackBranches);
  }
  return set;
}

function isGitPushForceBlocked(args, authorizedBranches) {
  let hasHardForce = false;
  let hasForceWithLease = false;
  let hasForceIfIncludes = false;
  let hasUnsafeScopeFlag = false;
  let hasRepoOption = false;
  let hasInvalidLeaseRef = false;
  let afterDoubleDash = false;
  const positionals = [];

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    const text = tok.text;

    if (afterDoubleDash || tok.quoted || !text.startsWith('-') || text === '-') {
      positionals.push(text);
      continue;
    }

    if (text === '--') {
      afterDoubleDash = true;
      continue;
    }

    if (text === '--force') {
      hasHardForce = true;
      continue;
    }

    if (text === '--force-with-lease') {
      hasForceWithLease = true;
      continue;
    }

    if (text.startsWith('--force-with-lease=')) {
      hasForceWithLease = true;
      const spec = text.slice('--force-with-lease='.length);
      const leaseRef = spec.split(':')[0];
      if (leaseRef && !isAuthorizedRelieRestackBranch(leaseRef, authorizedBranches)) {
        hasInvalidLeaseRef = true;
      }
      continue;
    }

    if (text === '--force-if-includes') {
      hasForceIfIncludes = true;
      continue;
    }

    if (
      text === '--all' ||
      text === '--mirror' ||
      text === '--delete' ||
      text === '-d' ||
      text === '--tags' ||
      text === '--prune'
    ) {
      hasUnsafeScopeFlag = true;
      continue;
    }

    if (text.startsWith('--repo=')) {
      hasRepoOption = true;
      continue;
    }

    if (GIT_PUSH_VALUE_OPTS.has(text)) {
      if (text === '--repo') hasRepoOption = true;
      i += 1;
      continue;
    }

    if (!text.startsWith('--') && /^-[A-Za-z]+$/.test(text)) {
      const flags = text.slice(1);
      if (flags.includes('f')) hasHardForce = true;
      if (flags.includes('d')) hasUnsafeScopeFlag = true;
      if (flags.endsWith('o')) i += 1;
      continue;
    }
  }

  const refspecs = hasRepoOption ? positionals : positionals.slice(1);
  const remote = hasRepoOption ? '(repo)' : positionals[0] ?? '';
  const hasPlusRefspec = refspecs.some((r) => r.startsWith('+'));

  const isForcePush = hasHardForce || hasForceWithLease || hasForceIfIncludes || hasPlusRefspec;
  if (!isForcePush) return false;

  // Preserve ONLY authorized Relie restacking:
  // --force-with-lease (never --force / -f / +refspec / unsafe scope flags)
  // targeting explicit Relie-owned (or explicitly authorized) non-protected branch(es).
  if (
    !hasForceWithLease ||
    hasHardForce ||
    hasPlusRefspec ||
    hasUnsafeScopeFlag ||
    hasInvalidLeaseRef ||
    !remote ||
    refspecs.length === 0
  ) {
    return true;
  }

  for (const rawRefspec of refspecs) {
    if (!rawRefspec || rawRefspec.startsWith('+')) return true;
    let dst = rawRefspec;
    if (rawRefspec.includes(':')) {
      const [src, target, ...extra] = rawRefspec.split(':');
      if (!src || !target || extra.length > 0) return true;
      dst = target;
    }
    if (!isAuthorizedRelieRestackBranch(dst, authorizedBranches)) {
      return true;
    }
  }

  return false;
}

function isGitNoVerifyBlocked(subcommand, args) {
  if (subcommand === 'push') {
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i];
      const text = tok.text;
      if (afterDoubleDash || tok.quoted || !text.startsWith('-') || text === '-') continue;
      if (text === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (text === '--no-verify') return true;
      if (GIT_PUSH_VALUE_OPTS.has(text)) {
        i += 1;
        continue;
      }
      if (!text.startsWith('--') && /^-[A-Za-z]+$/.test(text) && text.endsWith('o')) {
        i += 1;
      }
    }
    return false;
  }

  if (subcommand === 'commit') {
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i];
      const text = tok.text;
      if (afterDoubleDash || tok.quoted || !text.startsWith('-') || text === '-') continue;
      if (text === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (text === '--no-verify') return true;
      if (GIT_COMMIT_VALUE_OPTS.has(text)) {
        i += 1;
        continue;
      }
      if (!text.startsWith('--') && /^-[A-Za-z]+$/.test(text)) {
        const flags = text.slice(1);
        for (let j = 0; j < flags.length; j += 1) {
          const ch = flags[j];
          if (ch === 'n') return true;
          if (GIT_COMMIT_VALUE_SHORT.has(ch)) {
            if (j === flags.length - 1) i += 1;
            break;
          }
        }
      }
    }
    return false;
  }

  return false;
}

function matchesCommandGuard(guard, cmd, ctx) {
  if (!cmd) return false;
  const segments = splitShellSegments(cmd);
  if (segments.length === 0) return false;

  if (guard === 'git-force-push') {
    const authorizedBranches = collectAuthorizedRestackBranches(ctx);
    return segments.some((seg) => {
      const parsed = parseGitInvocation(seg);
      return parsed?.subcommand === 'push' && isGitPushForceBlocked(parsed.args, authorizedBranches);
    });
  }

  if (guard === 'git-no-verify') {
    return segments.some((seg) => {
      const parsed = parseGitInvocation(seg);
      return (
        (parsed?.subcommand === 'commit' || parsed?.subcommand === 'push') &&
        isGitNoVerifyBlocked(parsed.subcommand, parsed.args)
      );
    });
  }

  return false;
}

function matchesCommandPattern(triggers, cmd) {
  const re = safeRegex(triggers.commandPattern);
  if (!re || !cmd) return false;
  const allowRe = triggers.allowCommandPattern ? safeRegex(triggers.allowCommandPattern) : null;
  if (!allowRe) {
    return re.test(cmd);
  }
  const segments = splitShellSegments(cmd);
  if (segments.length === 0) return false;
  return segments.some((seg) => re.test(seg) && !allowRe.test(seg));
}

function safeRegex(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) return null;
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}

function matchesTool(triggers, toolName) {
  if (!Array.isArray(triggers.tools) || triggers.tools.length === 0) return true;
  const raw = String(toolName ?? '').trim().toLowerCase();
  const family = canonicalToolFamily(toolName);
  return triggers.tools.some((t) => {
    const target = String(t ?? '').trim().toLowerCase();
    return target === '*' || target === raw || target === family;
  });
}

function isStepDone(ledger, stepKey) {
  if (!stepKey) return true;
  const rows = Array.isArray(ledger) ? ledger : Array.isArray(ledger?.steps) ? ledger.steps : [];
  return rows.some(
    (s) =>
      String(s?.stepKey ?? s?.step_key ?? s?.key ?? '').toLowerCase() === String(stepKey).toLowerCase() &&
      String(s?.status ?? '').toLowerCase() === 'done',
  );
}

function hasGoalFact(goalFacts, factKey) {
  if (!factKey) return true;
  if (!goalFacts || typeof goalFacts !== 'object') return false;
  if (Array.isArray(goalFacts)) {
    return goalFacts.some((row) => {
      const obj = row?.facts ?? row;
      return obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, factKey) && Boolean(obj[factKey]);
    });
  }
  return Object.prototype.hasOwnProperty.call(goalFacts, factKey) && Boolean(goalFacts[factKey]);
}

/**
 * Evaluates deterministic brain gate checks against a pending tool call.
 * Returns `{ blocked: false, reason: null, entryId: null }` when allowed or on error.
 */
export function evaluateBrainGates({
  entries = [],
  toolName = '',
  input = {},
  command = null,
  goal = null,
  ledger = null,
  goalFacts = null,
  authorizedRestackBranches = null,
} = {}) {
  try {
    if (!Array.isArray(entries) || entries.length === 0) {
      return { blocked: false, reason: null, entryId: null };
    }

    const cmd = extractCommand(toolName, input, command);
    const targetPath = extractTargetPath(input);

    for (const entry of entries) {
      if (!entry || entry.kind !== 'check' || !isApprovedStatus(entry.status)) continue;
      const triggers = parseTriggers(entry.triggers ?? entry.triggersJson ?? entry.triggers_json);
      if (!matchesTool(triggers, toolName)) continue;

      if (triggers.commandGuard) {
        if (
          !matchesCommandGuard(triggers.commandGuard, cmd, {
            goal,
            goalFacts,
            authorizedRestackBranches,
          })
        ) {
          continue;
        }
      } else if (triggers.commandPattern) {
        if (!matchesCommandPattern(triggers, cmd)) continue;
      }

      if (triggers.pathPattern) {
        const re = safeRegex(triggers.pathPattern);
        if (!re || !targetPath || !re.test(targetPath)) continue;
      }

      // Precondition checks require live workflow context (ledger/goalFacts/goal).
      // In standalone hook mode where those contexts are null/unavailable, skip precondition
      // checks instead of falsely blocking every tool call.
      const hasPrecondition = Boolean(
        triggers.requireStepCompleted || triggers.requireGoalFact || triggers.requireGoalField,
      );
      if (hasPrecondition) {
        if (triggers.requireStepCompleted && ledger == null) continue;
        if (triggers.requireGoalFact && goalFacts == null) continue;
        if (triggers.requireGoalField && goal == null) continue;
      }

      // Check preconditions: if any required condition is missing, block with reason.
      let violated = false;

      if (triggers.requireStepCompleted) {
        if (!isStepDone(ledger, triggers.requireStepCompleted)) {
          violated = true;
        }
      }

      if (triggers.requireGoalFact) {
        if (!hasGoalFact(goalFacts, triggers.requireGoalFact)) {
          violated = true;
        }
      }

      if (triggers.requireGoalField) {
        const field = String(triggers.requireGoalField);
        const val = goal?.[field];
        if (val == null || String(val).trim() === '') {
          violated = true;
        }
      }

      // Unconditional block when no precondition is specified (e.g. forbidden command pattern).
      if (
        !triggers.requireStepCompleted &&
        !triggers.requireGoalFact &&
        !triggers.requireGoalField &&
        (triggers.commandGuard || triggers.commandPattern || triggers.pathPattern)
      ) {
        violated = true;
      }

      if (violated) {
        const reason =
          (typeof triggers.blockReason === 'string' && triggers.blockReason.trim()) ||
          [entry.title, entry.body].filter(Boolean).join(': ') ||
          `Blocked by brain check [B#${entry.id}]`;
        return {
          blocked: true,
          reason: `[B#${entry.id}] ${reason}`,
          entryId: Number(entry.id),
        };
      }
    }

    return { blocked: false, reason: null, entryId: null };
  } catch {
    // Fail open on unexpected errors, except for protected git shell requests (B9/B27).
    if (isProtectedShellRequest(toolName, input, command)) {
      return {
        blocked: true,
        reason: '[B#9/B#27] Gate evaluation failed on a protected git push/commit request; denied.',
        entryId: null,
      };
    }
    return { blocked: false, reason: null, entryId: null };
  }
}

/**
 * Cheap, throw-safe check: does this shell request look like a force-push or --no-verify git call?
 * Used to fail closed when gate evaluation itself errors.
 */
export function isProtectedShellRequest(toolName, input, command = null) {
  try {
    if (canonicalToolFamily(toolName) !== 'shell') return false;
    const raw = typeof command === 'string' && command.trim() ? command : extractCommand(toolName, input);
    const text = String(raw ?? '');
    if (!/\bgit\b/i.test(text)) return false;
    if (!/\b(push|commit)\b/i.test(text)) return false;
    return /--force|--no-verify|(^|\s)-[a-z]*[fn]\b|\s\+\S/i.test(text);
  } catch {
    return true;
  }
}

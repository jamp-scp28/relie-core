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
  ['run_command', 'shell'],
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
  if (family !== 'shell' && !input.command && !input.CommandLine && !input.cmd) return '';
  return String(input.command ?? input.CommandLine ?? input.cmd ?? '').trim();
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

      if (triggers.commandPattern) {
        const re = safeRegex(triggers.commandPattern);
        if (!re || !cmd || !re.test(cmd)) continue;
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
        (triggers.commandPattern || triggers.pathPattern)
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
    // Fail open on unexpected errors.
    return { blocked: false, reason: null, entryId: null };
  }
}

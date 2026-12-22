/**
 * Built-in git safety brain checks (`src/infra/db/git-checks.mjs`).
 *
 * Idempotently ensures deterministic `kind = 'check'` entries exist in `brain_items`
 * for:
 *  1. Blocking force-push in any flag order across all shells, preserving ONLY
 *     authorized Relie restacking (`--force-with-lease` on Relie-owned branches).
 *  2. Blocking `git commit` / `git push` with `--no-verify` (and `git commit -n`).
 *
 * Upgrades legacy reported force-push checks in place by signature (not by row ID),
 * and respects checks that the user has explicitly retired.
 */
import { addBrainItem, ensureBrainSchema, listBrainItems, updateBrainItem } from './brain.mjs';

export const GIT_FORCE_PUSH_CHECK_ID = 'git-no-force-push';
export const GIT_NO_VERIFY_CHECK_ID = 'git-no-verify';

export const FORCE_PUSH_COMMAND_PATTERN =
  '\\bgit(?:\\.exe)?\\b[^;&|\\n]*\\bpush\\b[^;&|\\n]*(?:--force(?:-with-lease(?:=[^\\s;&|]+)?|-if-includes)?\\b|(?<=\\s)-[a-z]*f[a-z]*\\b|\\s\\+[^\\s;&|]+)';

export const AUTHORIZED_RELIE_RESTACK_PATTERN =
  '^\\s*(?:&\\s*)?git(?:\\.exe)?\\b[^;&|\\n]*\\bpush\\b(?=[^;&|\\n]*--force-with-lease\\b)(?![^;&|\\n]*(?:--force\\b|\\s-[a-z]*f[a-z]*\\b|\\s\\+[^\\s;&|]+|--all\\b|--mirror\\b|--delete\\b|\\s-d\\b|--no-verify\\b))[^;&|\\n]*\\brelie\\/[A-Za-z0-9._/-]+\\s*$';

export const NO_VERIFY_COMMAND_PATTERN =
  '\\bgit(?:\\.exe)?\\b[^;&|\\n]*(?:\\b(?:commit|push)\\b[^;&|\\n]*--no-verify\\b|\\bcommit\\b[^;&|\\n]*(?<=\\s)-[a-z]*n[a-z]*\\b)';

const FORCE_PUSH_CHECK_SPEC = Object.freeze({
  checkId: GIT_FORCE_PUSH_CHECK_ID,
  sourceKind: 'builtin_check',
  sourceRef: GIT_FORCE_PUSH_CHECK_ID,
  title: 'Block force-push (except authorized Relie restacking)',
  body: 'Blocks git push --force / -f / +refspec / --force-with-lease in any flag order across all shells. Allows --force-with-lease only for authorized Relie restacking on Relie-owned branches.',
  triggers: Object.freeze({
    tools: ['shell'],
    commandPattern: FORCE_PUSH_COMMAND_PATTERN,
    allowCommandPattern: AUTHORIZED_RELIE_RESTACK_PATTERN,
    commandGuard: 'git-force-push',
    blockReason:
      'Force-push is blocked. Only authorized Relie restacking with --force-with-lease on Relie-owned branches is allowed.',
  }),
});

const NO_VERIFY_CHECK_SPEC = Object.freeze({
  checkId: GIT_NO_VERIFY_CHECK_ID,
  sourceKind: 'builtin_check',
  sourceRef: GIT_NO_VERIFY_CHECK_ID,
  title: 'Block git commit/push --no-verify',
  body: 'Blocks skipping git hooks with --no-verify on git commit or git push (and -n on git commit) across all shells.',
  triggers: Object.freeze({
    tools: ['shell'],
    commandPattern: NO_VERIFY_COMMAND_PATTERN,
    commandGuard: 'git-no-verify',
    blockReason: 'Skipping git hooks with --no-verify is blocked on git commit and git push.',
  }),
});

function isGlobalUnconditionalCheck(item) {
  if (!item || item.kind !== 'check') return false;
  if (item.goalId != null || item.loopId != null || item.project || item.repo || item.stepKey) {
    return false;
  }
  const t = item.triggers ?? {};
  if (t.requireStepCompleted || t.requireGoalFact || t.requireGoalField) return false;
  return true;
}

function hasLegacyForcePushSignature(item) {
  if (!isGlobalUnconditionalCheck(item)) return false;
  if (item.status === 'retired') return false;
  if (item.checkId && item.checkId !== GIT_FORCE_PUSH_CHECK_ID) return false;
  const pattern = typeof item.triggers?.commandPattern === 'string' ? item.triggers.commandPattern : '';
  if (!pattern) return false;
  return /git.*push.*(?:--force|-f\b|force-with-lease)/i.test(pattern);
}

function hasLegacyNoVerifySignature(item) {
  if (!isGlobalUnconditionalCheck(item)) return false;
  if (item.status === 'retired') return false;
  if (item.checkId && item.checkId !== GIT_NO_VERIFY_CHECK_ID) return false;
  const pattern = typeof item.triggers?.commandPattern === 'string' ? item.triggers.commandPattern : '';
  if (!pattern) return false;
  return /git.*--no-verify/i.test(pattern);
}

function triggersMatchSpec(existingTriggers, specTriggers) {
  const cur = existingTriggers && typeof existingTriggers === 'object' ? existingTriggers : {};
  const curTools = Array.isArray(cur.tools) ? cur.tools.map((t) => String(t).toLowerCase()) : [];
  const specTools = specTriggers.tools.map((t) => String(t).toLowerCase());
  if (curTools.length !== specTools.length || curTools.some((t, i) => t !== specTools[i])) {
    return false;
  }
  if ((cur.commandPattern ?? '') !== (specTriggers.commandPattern ?? '')) return false;
  if ((cur.allowCommandPattern ?? '') !== (specTriggers.allowCommandPattern ?? '')) return false;
  if ((cur.commandGuard ?? '') !== (specTriggers.commandGuard ?? '')) return false;
  if ((cur.blockReason ?? '') !== (specTriggers.blockReason ?? '')) return false;
  return true;
}

function ensureSingleGitCheck(db, allChecks, spec, legacyMatcher, now) {
  const byId = allChecks.find(
    (c) =>
      c.checkId === spec.checkId ||
      (c.sourceKind === spec.sourceKind && c.sourceRef === spec.sourceRef),
  );
  if (byId) {
    // Respect explicit retirement so we never re-enable a check the user disabled.
    if (byId.status === 'retired') {
      return { action: 'retired', item: byId };
    }
    if (byId.checkId === spec.checkId && triggersMatchSpec(byId.triggers, spec.triggers)) {
      return { action: 'unchanged', item: byId };
    }
    const updated = updateBrainItem(
      db,
      byId.id,
      {
        checkId: spec.checkId,
        title: spec.title,
        body: spec.body,
        triggers: { ...spec.triggers },
      },
      now,
    );
    return { action: 'upgraded', item: updated };
  }

  // Upgrade any existing legacy check matching the reported signature in place.
  const legacy = allChecks.find(legacyMatcher);
  if (legacy) {
    const updated = updateBrainItem(
      db,
      legacy.id,
      {
        checkId: spec.checkId,
        title: spec.title,
        body: spec.body,
        triggers: { ...spec.triggers },
      },
      now,
    );
    return { action: 'upgraded', item: updated };
  }

  const created = addBrainItem(db, {
    kind: 'check',
    status: 'approved',
    checkId: spec.checkId,
    sourceKind: spec.sourceKind,
    sourceRef: spec.sourceRef,
    title: spec.title,
    body: spec.body,
    triggers: { ...spec.triggers },
    now,
  });
  return { action: 'created', item: created };
}

/**
 * Idempotently ensures built-in git safety brain checks exist in `brain_items`,
 * upgrading legacy force-push / no-verify checks by signature.
 */
export function ensureGitChecks(db, { now = new Date().toISOString() } = {}) {
  ensureBrainSchema(db);
  const allChecks = listBrainItems(db, { kind: 'check', limit: 500 });

  const results = [
    ensureSingleGitCheck(db, allChecks, FORCE_PUSH_CHECK_SPEC, hasLegacyForcePushSignature, now),
    ensureSingleGitCheck(db, allChecks, NO_VERIFY_CHECK_SPEC, hasLegacyNoVerifySignature, now),
  ];

  const created = [];
  const upgraded = [];
  const unchanged = [];
  const retired = [];
  for (const r of results) {
    if (!r.item) continue;
    if (r.action === 'created') created.push(r.item);
    else if (r.action === 'upgraded') upgraded.push(r.item);
    else if (r.action === 'retired') retired.push(r.item);
    else unchanged.push(r.item);
  }

  return {
    created,
    upgraded,
    unchanged,
    retired,
    checks: results.map((r) => r.item).filter(Boolean),
  };
}

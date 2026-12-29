import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { checkBrainGatesForTool, runBrainHook } from '../src/app/brain.mjs';
import {
  canonicalToolFamily,
  evaluateBrainGates,
  extractCommand,
} from '../src/domain/brain/gates.mjs';
import {
  addBrainItem,
  ensureBrainSchema,
  listBrainItems,
  retireBrainItem,
} from '../src/infra/db/brain.mjs';
import {
  ensureGitChecks,
  GIT_FORCE_PUSH_CHECK_ID,
  GIT_NO_VERIFY_CHECK_ID,
} from '../src/infra/db/git-checks.mjs';

function openMemDb() {
  const db = new DatabaseSync(':memory:');
  ensureBrainSchema(db);
  return db;
}

const SHELL_INVOCATIONS = [
  { label: 'Claude Bash', toolName: 'Bash', makeInput: (cmd) => ({ command: cmd }) },
  { label: 'Claude PowerShell', toolName: 'PowerShell', makeInput: (cmd) => ({ command: cmd }) },
  { label: 'pwsh', toolName: 'pwsh', makeInput: (cmd) => ({ command: cmd }) },
  { label: 'Antigravity run_command', toolName: 'run_command', makeInput: (cmd) => ({ CommandLine: cmd }) },
];

describe('brain/gates: shell tool canonicalization', () => {
  it('maps PowerShell and shell variants to canonical shell family', () => {
    for (const name of ['Bash', 'bash', 'PowerShell', 'powershell', 'pwsh', 'run_powershell', 'execute_powershell', 'run_command', 'execute_bash', 'shell']) {
      assert.equal(canonicalToolFamily(name), 'shell', `expected ${name} -> shell`);
    }
    assert.equal(canonicalToolFamily('Write'), 'write');
    assert.equal(canonicalToolFamily('Read'), 'read');
  });

  it('extracts commands from Bash, PowerShell, and agy tool payloads', () => {
    assert.equal(extractCommand('PowerShell', { command: 'git status' }), 'git status');
    assert.equal(extractCommand('PowerShell', { Command: 'git push -f' }), 'git push -f');
    assert.equal(extractCommand('pwsh', { script: 'git commit -n -m "x"' }), 'git commit -n -m "x"');
    assert.equal(extractCommand('run_command', { CommandLine: 'git push --force' }), 'git push --force');
    assert.equal(extractCommand('Write', { file_path: 'a.js', script: 'ignored' }), '');
  });
});

describe('brain/gates: exec_command / shell_command (cmd|command) enforcement', () => {
  const protectedCmds = ['git push --force origin main', 'git commit --no-verify -m x'];
  for (const toolName of ['exec_command', 'shell_command']) {
    for (const key of ['cmd', 'command']) {
      it(`blocks protected ${toolName} with ${key}; allows safe`, () => {
        const db = openMemDb();
        try {
          ensureGitChecks(db);
          assert.equal(canonicalToolFamily(toolName), 'shell');
          for (const c of protectedCmds) {
            const r = checkBrainGatesForTool(db, { toolName, input: { [key]: c } });
            assert.equal(r.blocked, true, c);
          }
          const ok = checkBrainGatesForTool(db, { toolName, input: { [key]: 'git status' } });
          assert.equal(ok.blocked, false);
        } finally {
          db.close();
        }
      });
    }
  }

  it('denies protected shell requests when evaluation throws, allows safe ones', () => {
    const throwing = { get length() { throw new Error('boom'); } };
    const bad = evaluateBrainGates({
      entries: new Proxy([], { get() { throw new Error('boom'); } }),
      toolName: 'exec_command',
      input: { cmd: 'git push --force origin x' },
    });
    assert.equal(bad.blocked, true);
    const safe = evaluateBrainGates({
      entries: new Proxy([], { get() { throw new Error('boom'); } }),
      toolName: 'exec_command',
      input: { cmd: 'git status' },
    });
    assert.equal(safe.blocked, false);
    void throwing;
  });
});

describe('brain/git-checks: ensureGitChecks(db)', () => {
  it('seeds force-push and no-verify checks idempotently on a fresh database', () => {
    const db = openMemDb();
    try {
      const first = ensureGitChecks(db, { now: '2026-12-22T12:00:00.000Z' });
      assert.equal(first.created.length, 2);
      assert.equal(first.upgraded.length, 0);
      assert.equal(first.unchanged.length, 0);

      const checks = listBrainItems(db, { kind: 'check' });
      assert.equal(checks.length, 2);
      const byCheckId = new Map(checks.map((c) => [c.checkId, c]));
      assert.ok(byCheckId.has(GIT_FORCE_PUSH_CHECK_ID));
      assert.ok(byCheckId.has(GIT_NO_VERIFY_CHECK_ID));
      assert.deepEqual(byCheckId.get(GIT_FORCE_PUSH_CHECK_ID).triggers.tools, ['shell']);
      assert.deepEqual(byCheckId.get(GIT_NO_VERIFY_CHECK_ID).triggers.tools, ['shell']);

      // Second call must be a complete no-op (no duplicates, no timestamp churn).
      const second = ensureGitChecks(db, { now: '2026-12-22T13:00:00.000Z' });
      assert.equal(second.created.length, 0);
      assert.equal(second.upgraded.length, 0);
      assert.equal(second.unchanged.length, 2);
      assert.equal(listBrainItems(db, { kind: 'check' }).length, 2);
      for (const c of listBrainItems(db, { kind: 'check' })) {
        assert.equal(c.updatedAt, '2026-12-22T12:00:00.000Z');
      }
    } finally {
      db.close();
    }
  });

  it('idempotently upgrades the reported legacy force-push check in place by signature', () => {
    const db = openMemDb();
    try {
      const unrelated = addBrainItem(db, {
        kind: 'check',
        status: 'approved',
        title: 'Block rm -rf',
        triggers: { tools: ['shell'], commandPattern: 'rm\\s+-rf' },
      });
      const legacy = addBrainItem(db, {
        kind: 'check',
        status: 'approved',
        title: 'Block force push',
        triggers: {
          tools: ['Bash'],
          commandPattern: 'git\\s+push\\s+--force',
          blockReason: 'Force push is blocked.',
        },
      });

      const first = ensureGitChecks(db, { now: '2026-12-22T12:05:00.000Z' });
      assert.equal(first.upgraded.length, 1);
      assert.equal(first.upgraded[0].id, legacy.id);
      assert.equal(first.upgraded[0].checkId, GIT_FORCE_PUSH_CHECK_ID);
      assert.deepEqual(first.upgraded[0].triggers.tools, ['shell']);
      assert.equal(first.upgraded[0].triggers.commandGuard, 'git-force-push');
      assert.equal(first.created.length, 1);
      assert.equal(first.created[0].checkId, GIT_NO_VERIFY_CHECK_ID);

      // Total checks: unrelated + upgraded legacy + new no-verify = 3 (no duplicate force-push check).
      const all = listBrainItems(db, { kind: 'check' });
      assert.equal(all.length, 3);
      const stillUnrelated = all.find((c) => c.id === unrelated.id);
      assert.equal(stillUnrelated.triggers.commandPattern, 'rm\\s+-rf');

      // Re-running is idempotent.
      const second = ensureGitChecks(db, { now: '2026-12-22T12:10:00.000Z' });
      assert.equal(second.created.length, 0);
      assert.equal(second.upgraded.length, 0);
      assert.equal(second.unchanged.length, 2);
      assert.equal(listBrainItems(db, { kind: 'check' }).length, 3);
    } finally {
      db.close();
    }
  });

  it('respects explicitly retired git checks without re-enabling or duplicating them', () => {
    const db = openMemDb();
    try {
      const seeded = ensureGitChecks(db);
      const fp = seeded.checks.find((c) => c.checkId === GIT_FORCE_PUSH_CHECK_ID);
      retireBrainItem(db, fp.id, 'user opted out');

      const again = ensureGitChecks(db);
      assert.equal(again.created.length, 0);
      assert.equal(again.upgraded.length, 0);
      assert.equal(again.retired.length, 1);
      assert.equal(again.retired[0].id, fp.id);
      assert.equal(listBrainItems(db, { kind: 'check' }).length, 2);
    } finally {
      db.close();
    }
  });
});

describe('brain/gates: force-push, no-verify, and authorized Relie restacking across shells', () => {
  it('blocks force-push variants (including reordered flags and +refspecs) across all shells', () => {
    const db = openMemDb();
    try {
      ensureGitChecks(db);
      const entries = listBrainItems(db, { kind: 'check', status: 'approved' });

      const blockedForceCommands = [
        'git push --force',
        'git push --force origin main',
        'git push -f',
        'git push -f origin feature/x',
        'git push origin main --force',
        'git push origin main -f',
        'git push -u origin feature/x --force',
        'git push -u origin feature/x -f',
        'git push -uf origin main',
        'git push -fu origin feature/x',
        'git push origin +main',
        'git push origin +HEAD:feature/x',
        'git push origin +relie/batch-95',
        'git -C C:\\repo push origin main -f',
        'git --git-dir=.git push origin main --force',
        'git status && git push origin main --force',
        'git push --force-with-lease origin relie/batch-95 && git push -f origin main',
        '& git.exe push origin main --force',
        'Set-Location C:\\repo; git push origin main -f',
        // Unauthorized --force-with-lease attempts
        'git push --force-with-lease',
        'git push --force-with-lease origin',
        'git push --force-with-lease origin main',
        'git push --force-with-lease origin master',
        'git push --force-with-lease origin feature/unlisted',
        'git push --force-with-lease origin relie/batch-95:main',
        'git push --force-with-lease origin :relie/batch-95',
        'git push --force-with-lease --force origin relie/batch-95',
        'git push --force-with-lease -f origin relie/batch-95',
        'git push --force-with-lease origin relie/batch-95 main',
        'git push --force-with-lease=main:abc123 origin relie/batch-95',
        'git push --force-if-includes origin relie/batch-95',
        'git push --force origin relie/batch-95',
        'git push -f origin relie/batch-95',
      ];

      for (const shell of SHELL_INVOCATIONS) {
        for (const cmd of blockedForceCommands) {
          const res = evaluateBrainGates({
            entries,
            toolName: shell.toolName,
            input: shell.makeInput(cmd),
          });
          assert.equal(res.blocked, true, `expected BLOCKED for [${shell.label}] ${cmd}`);
          assert.match(res.reason, /Force-push is blocked/i);
        }
      }
    } finally {
      db.close();
    }
  });

  it('blocks git commit/push --no-verify (and commit -n) across all shells', () => {
    const db = openMemDb();
    try {
      ensureGitChecks(db);
      const entries = listBrainItems(db, { kind: 'check', status: 'approved' });

      const blockedNoVerifyCommands = [
        'git commit --no-verify -m "wip"',
        'git commit -m "wip" --no-verify',
        'git commit -n -m "wip"',
        'git commit -an -m "wip"',
        'git commit -nm "wip"',
        'git commit --amend --no-verify',
        'git -C C:\\repo commit -m "wip" --no-verify',
        'git push --no-verify',
        'git push origin feature/x --no-verify',
        'git push --no-verify origin feature/x',
        'git push --force-with-lease --no-verify origin relie/batch-95',
        'git add . && git commit -m "wip" --no-verify',
        '& git.exe commit -m "wip" --no-verify',
      ];

      for (const shell of SHELL_INVOCATIONS) {
        for (const cmd of blockedNoVerifyCommands) {
          const res = evaluateBrainGates({
            entries,
            toolName: shell.toolName,
            input: shell.makeInput(cmd),
          });
          assert.equal(res.blocked, true, `expected BLOCKED for [${shell.label}] ${cmd}`);
          assert.match(res.reason, /--no-verify/i);
        }
      }
    } finally {
      db.close();
    }
  });

  it('preserves authorized Relie restacking and safe git commands across all shells', () => {
    const db = openMemDb();
    try {
      ensureGitChecks(db);
      const entries = listBrainItems(db, { kind: 'check', status: 'approved' });

      const safeCommands = [
        'git status',
        'git diff',
        'git log -n 5 --oneline',
        'git commit -m "feat: add brain gates"',
        'git commit -am "fix: preserve restacking"',
        'git commit -m "never pass --no-verify or --force"',
        'git push',
        'git push origin feature/my-branch',
        'git push -u origin feature/my-branch',
        'git push -n origin main',
        'git push --dry-run origin main',
        'git fetch --force',
        'git checkout -f',
        'echo "git push --force origin main"',
        // Authorized Relie restacking on relie-owned branches
        'git push --force-with-lease origin relie/batch-95',
        'git push origin relie/batch-95 --force-with-lease',
        'git push --force-with-lease origin relie/batch-95-w1',
        'git push --force-with-lease origin relie/batch-95-l2',
        'git push --force-with-lease origin HEAD:relie/batch-95-l1',
        'git push --force-with-lease=refs/heads/relie/batch-95:abc123 origin relie/batch-95',
        'git push --force-with-lease --force-if-includes origin relie/batch-95',
        'git -C C:\\repo push --force-with-lease origin relie/batch-95',
        'git status && git push --force-with-lease origin relie/batch-95',
      ];

      for (const shell of SHELL_INVOCATIONS) {
        for (const cmd of safeCommands) {
          const res = evaluateBrainGates({
            entries,
            toolName: shell.toolName,
            input: shell.makeInput(cmd),
          });
          assert.equal(res.blocked, false, `expected ALLOWED for [${shell.label}] ${cmd}, got: ${res.reason}`);
        }
      }
    } finally {
      db.close();
    }
  });

  it('allows explicitly authorized non-protected stack branches while still blocking protected branches', () => {
    const db = openMemDb();
    try {
      ensureGitChecks(db);
      const entries = listBrainItems(db, { kind: 'check', status: 'approved' });

      const goalFacts = { authorizedRestackBranches: ['feature/stack-l1', 'main'] };

      const allowed = evaluateBrainGates({
        entries,
        toolName: 'PowerShell',
        input: { command: 'git push --force-with-lease origin feature/stack-l1' },
        goalFacts,
      });
      assert.equal(allowed.blocked, false);

      const blockedOther = evaluateBrainGates({
        entries,
        toolName: 'PowerShell',
        input: { command: 'git push --force-with-lease origin feature/other' },
        goalFacts,
      });
      assert.equal(blockedOther.blocked, true);

      // Protected branch `main` must remain blocked even if mistakenly included in authorizedRestackBranches.
      const blockedMain = evaluateBrainGates({
        entries,
        toolName: 'PowerShell',
        input: { command: 'git push --force-with-lease origin main' },
        goalFacts,
      });
      assert.equal(blockedMain.blocked, true);
    } finally {
      db.close();
    }
  });

  it('integrates end-to-end with checkBrainGatesForTool and runBrainHook for PowerShell and agy', () => {
    const db = openMemDb();
    try {
      ensureGitChecks(db);

      const psBlocked = checkBrainGatesForTool(db, {
        sessionId: 'sess-ps',
        toolName: 'PowerShell',
        input: { command: 'git push origin main -f' },
      });
      assert.equal(psBlocked.blocked, true);

      const claudeHook = runBrainHook(db, {
        engine: 'claude',
        rawInput: {
          hook_event_name: 'PreToolUse',
          tool_name: 'PowerShell',
          tool_input: { command: 'git commit -m "wip" --no-verify' },
        },
      });
      assert.equal(claudeHook.hookSpecificOutput?.permissionDecision, 'deny');

      const agyHookAllow = runBrainHook(db, {
        engine: 'agy',
        rawInput: {
          hook_event_name: 'PreToolUse',
          toolCall: {
            name: 'run_command',
            args: { CommandLine: 'git push --force-with-lease origin relie/batch-95' },
          },
        },
      });
      assert.deepEqual(agyHookAllow, { decision: 'allow' });
    } finally {
      db.close();
    }
  });
});

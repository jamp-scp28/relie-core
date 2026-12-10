import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HELP_TEXT, parseCliArgs } from '../src/api/cli/args.mjs';
import { isReadOnlyCommand } from '../src/api/cli/commands.mjs';
import { runCli } from '../src/api/cli/index.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { createLoopTemplate, ensureLoopsSchema } from '../src/infra/db/loops.mjs';
import { openDb } from '../src/infra/db/mod.mjs';
import { getEntry } from '../src/infra/db/playbook.mjs';
import { createPostmortem, ensurePostmortemsSchema } from '../src/infra/db/postmortems.mjs';
import { createFixture, SCHEMA_SQL, SCHEMA_VERSION } from './fixtures/schema.mjs';

function makeStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    toString() {
      return buf;
    },
  };
}

async function invoke(db, argv, extra = {}) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runCli(argv, { db, stdout, stderr, ...extra });
  return { code, stdout: stdout.toString(), stderr: stderr.toString() };
}

describe('CLI playbook args & readonly classification', () => {
  it('registers playbook in HELP_TEXT, parseCliArgs, and isReadOnlyCommand', () => {
    assert.match(HELP_TEXT, /playbook list\|add\|edit\|retire/);

    assert.equal(isReadOnlyCommand(['playbook', 'list']), true);
    assert.equal(isReadOnlyCommand(['playbook', 'add']), false);
    assert.equal(isReadOnlyCommand(['playbook', 'edit']), false);
    assert.equal(isReadOnlyCommand(['playbook', 'retire']), false);

    const parsed = parseCliArgs([
      'playbook',
      'add',
      'Always',
      'close',
      'DB',
      '--loop',
      'verify-loop',
      '--project',
      'relie',
      '--goal',
      '42',
      '--repo',
      'relie-core',
      '--step',
      'verify',
      '--kind',
      'pitfall',
      '--body',
      'Wrap assertions in try/finally',
      '--json',
    ]);
    assert.deepEqual(parsed.positionals, ['playbook', 'add', 'Always', 'close', 'DB']);
    assert.equal(parsed.values.loop, 'verify-loop');
    assert.equal(parsed.values.project, 'relie');
    assert.equal(parsed.values.goal, '42');
    assert.equal(parsed.values.repo, 'relie-core');
    assert.equal(parsed.values.step, 'verify');
    assert.equal(parsed.values.kind, 'pitfall');
    assert.equal(parsed.values.body, 'Wrap assertions in try/finally');
    assert.equal(parsed.values.json, true);
  });
});

describe('CLI playbook commands', () => {
  it('supports list, add, edit, and retire with all scope filters in text and --json modes', async () => {
    const db = createFixture();
    try {
      const emptyText = await invoke(db, ['playbook', 'list']);
      assert.equal(emptyText.code, 0);
      assert.equal(emptyText.stdout, '(no playbook entries)\n');

      const emptyJson = await invoke(db, ['playbook', 'list', '--json']);
      assert.equal(emptyJson.code, 0);
      assert.deepEqual(JSON.parse(emptyJson.stdout), []);

      ensureLoopsSchema(db);
      const loopA = createLoopTemplate(db, { name: 'delivery' });
      const loopB = createLoopTemplate(db, { name: 'triage' });
      const goalId = addGoal(db, { project: 'relie', title: 'Ship playbook CLI' });

      const add1 = await invoke(db, [
        'playbook',
        'add',
        'Timeout',
        'flag',
        '--loop',
        'delivery',
        '--project',
        'relie',
        '--goal',
        String(goalId),
        '--repo',
        'relie-core',
        '--step',
        'verify',
        '--kind',
        'rule',
        '--body',
        'Always pass --test-timeout=300000',
        '--json',
      ]);
      assert.equal(add1.code, 0, add1.stderr);
      const e1 = JSON.parse(add1.stdout);
      assert.equal(e1.title, 'Timeout flag');
      assert.equal(e1.kind, 'rule');
      assert.equal(e1.status, 'active');
      assert.equal(e1.loopId, loopA.id);
      assert.equal(e1.project, 'relie');
      assert.equal(e1.goalId, goalId);
      assert.equal(e1.repo, 'relie-core');
      assert.equal(e1.stepKey, 'verify');
      assert.equal(e1.body, 'Always pass --test-timeout=300000');

      const add2 = await invoke(db, [
        'playbook',
        'add',
        '--title',
        'ANSI escape codes',
        '--loop',
        String(loopB.id),
        '--project',
        'web',
        '--repo',
        'relie-web',
        '--step',
        'test',
        '--kind',
        'pitfall',
        '--content',
        'Strip ANSI before matching Ink text',
      ]);
      assert.equal(add2.code, 0, add2.stderr);
      assert.match(add2.stdout, /Added pitfall #2: ANSI escape codes/);

      // Filter by each scope option
      const byLoopName = await invoke(db, ['playbook', 'list', '--loop', 'delivery', '--json']);
      assert.equal(byLoopName.code, 0, byLoopName.stderr);
      assert.deepEqual(JSON.parse(byLoopName.stdout).map((r) => r.id), [e1.id]);

      const byProject = await invoke(db, ['playbook', 'list', '--project', 'WEB', '--json']);
      assert.equal(byProject.code, 0);
      assert.deepEqual(JSON.parse(byProject.stdout).map((r) => r.id), [2]);

      const byGoal = await invoke(db, ['playbook', 'list', '--goal', String(goalId), '--json']);
      assert.equal(byGoal.code, 0);
      assert.deepEqual(JSON.parse(byGoal.stdout).map((r) => r.id), [e1.id]);

      const byRepo = await invoke(db, ['playbook', 'list', '--repo', 'relie-web', '--json']);
      assert.equal(byRepo.code, 0);
      assert.deepEqual(JSON.parse(byRepo.stdout).map((r) => r.id), [2]);

      const byStep = await invoke(db, ['playbook', 'list', '--step', 'verify', '--json']);
      assert.equal(byStep.code, 0);
      assert.deepEqual(JSON.parse(byStep.stdout).map((r) => r.id), [e1.id]);

      const byKind = await invoke(db, ['playbook', 'list', '--kind', 'pitfall', '--json']);
      assert.equal(byKind.code, 0);
      assert.deepEqual(JSON.parse(byKind.stdout).map((r) => r.id), [2]);

      const textList = await invoke(db, ['playbook', 'list', '--limit', '1']);
      assert.equal(textList.code, 0);
      assert.match(textList.stdout, /^#2 \[pitfall\/active\] ANSI escape codes \(loop:#2, project:web, repo:relie-web, step:test\)/);

      // Unknown loop name on list returns empty cleanly
      const unknownLoopList = await invoke(db, ['playbook', 'list', '--loop', 'missing-loop', '--json']);
      assert.equal(unknownLoopList.code, 0);
      assert.deepEqual(JSON.parse(unknownLoopList.stdout), []);

      // Edit entry
      const edited = await invoke(db, [
        'playbook',
        'edit',
        String(e1.id),
        '--title',
        'Enforce test timeout',
        '--body',
        'Run node --test --test-timeout=300000',
        '--kind',
        'pitfall',
        '--step',
        'test',
        '--loop',
        'triage',
        '--json',
      ]);
      assert.equal(edited.code, 0, edited.stderr);
      const updated = JSON.parse(edited.stdout);
      assert.equal(updated.title, 'Enforce test timeout');
      assert.equal(updated.body, 'Run node --test --test-timeout=300000');
      assert.equal(updated.kind, 'pitfall');
      assert.equal(updated.stepKey, 'test');
      assert.equal(updated.loopId, loopB.id);

      // Retire entry
      const retired = await invoke(db, [
        'playbook',
        'retire',
        String(e1.id),
        '--reason',
        'Configured in package.json',
      ]);
      assert.equal(retired.code, 0, retired.stderr);
      assert.match(retired.stdout, /Retired pitfall #1: Enforce test timeout/);

      const fetched = getEntry(db, e1.id);
      assert.equal(fetched.status, 'retired');
      assert.equal(fetched.retiredReason, 'Configured in package.json');
      assert.ok(fetched.retiredAt);

      const activeOnly = await invoke(db, ['playbook', 'list', '--status', 'active', '--json']);
      assert.deepEqual(JSON.parse(activeOnly.stdout).map((r) => r.id), [2]);

      const retiredOnly = await invoke(db, ['playbook', 'list', '--status', 'retired', '--json']);
      assert.deepEqual(JSON.parse(retiredOnly.stdout).map((r) => r.id), [e1.id]);

      // Error cases
      const emptyTitle = await invoke(db, ['playbook', 'add']);
      assert.equal(emptyTitle.code, 1);

      const badKind = await invoke(db, ['playbook', 'add', 'Bad', '--kind', 'bogus']);
      assert.equal(badKind.code, 1);
      assert.match(badKind.stderr, /Invalid playbook kind/);

      const badLoop = await invoke(db, ['playbook', 'add', 'Bad', '--loop', 'nope']);
      assert.equal(badLoop.code, 1);
      assert.match(badLoop.stderr, /Loop not found/);

      const noPatch = await invoke(db, ['playbook', 'edit', '2']);
      assert.equal(noPatch.code, 1);
      assert.match(noPatch.stderr, /Nothing to update/);

      const missingRetire = await invoke(db, ['playbook', 'retire', '999']);
      assert.equal(missingRetire.code, 1);
      assert.match(missingRetire.stderr, /not found/);
    } finally {
      db.close();
    }
  });

  it('migrates legacy postmortems on write and interoperates with postmortem alias', async () => {
    const db = createFixture();
    try {
      ensurePostmortemsSchema(db);
      createPostmortem(db, {
        project: 'relie',
        kind: 'gotcha',
        title: 'Legacy gotcha',
        summary: 'Legacy summary',
        lesson: 'Legacy lesson',
      });

      const addNew = await invoke(db, [
        'postmortem',
        'add',
        'New alias rule',
        '--kind',
        'lesson',
        '--project',
        'relie',
        '--lesson',
        'Keep tests fast',
        '--json',
      ]);
      assert.equal(addNew.code, 0, addNew.stderr);

      const listed = await invoke(db, ['playbook', 'list', '--project', 'relie', '--json']);
      assert.equal(listed.code, 0, listed.stderr);
      const entries = JSON.parse(listed.stdout);
      assert.equal(entries.length, 2);
      assert.ok(entries.some((e) => e.title === 'Legacy gotcha' && e.kind === 'pitfall'));
      assert.ok(entries.some((e) => e.title === 'New alias rule' && e.kind === 'rule'));
    } finally {
      db.close();
    }
  });

  it('handles readonly file-backed DBs gracefully when playbook_entries does not exist yet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-cli-playbook-ro-'));
    const dbFile = join(dir, 'relie.db');
    try {
      const seed = openDb(dbFile);
      seed.exec(SCHEMA_SQL);
      seed.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      seed.close();

      const res = await invoke(null, ['playbook', 'list', '--db', dbFile, '--json']);
      assert.equal(res.code, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.stdout), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

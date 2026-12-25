import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBatchRunner } from '../src/infra/batch-runner.mjs';
import { getBatch } from '../src/infra/db/batches.mjs';
import { addTurn } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'relie-batch-git-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return { root, repo };
}

it('reviews the integration checkout and rechecks a corrective wave before auto merge', async () => {
  const {root, repo} = makeRepo();
  const db = createFixture();
  try {
    const observed = [];
    const runner = {
      async send(session, prompt, {cwd}) {
        const file = join(cwd, 'README.md');
        if (prompt.startsWith('Review batch')) {
          observed.push(readFileSync(file, 'utf8').trim());
          const text = observed.at(-1) === 'visible'
            ? '[R1] PASS - README contains visible\n[T1] PASS - README contains visible\nRESULT: APPROVE'
            : '[T1] FAIL - eligibility alone\nRESULT: NEEDS_FIX';
          addTurn(db, {session, role:'assistant', text});
        } else {
          writeFileSync(file, prompt.startsWith('Fix the issues') ? 'visible\n' : 'eligible\n');
        }
        return {status:'idle'};
      },
    };
    const br = createBatchRunner({db, runner, workspace:repo});
    const {id} = await br.startBatch({
      title:'Acceptance', autonomy:'auto', tasks:[{title:'Visibility', prompt:'Update README.md'}],
      planText: '## Expected Result\n- [R1] Visible\n| Wave | Task | Owned files | Expected Outcome | Verification |\n|---|---|---|---|---|\n| 1 | Visibility | README.md | [R1] visible | read file |',
    });
    await waitFor(() => getBatch(db,id).status === 'merged', 20000, () => JSON.stringify(getBatch(db,id).reviews));
    assert.deepEqual(observed, ['eligible', 'visible']);
    assert.equal(readFileSync(join(repo,'README.md'),'utf8').trim(), 'visible');
  } finally {
    db.close();
    rmSync(root, {recursive:true, force:true});
  }
});

async function waitFor(fn, ms = 10000, describeState = () => '') {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timed out waiting ${describeState()}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('batch runner merge with real git', () => {
  it('records a merge conflict for R, leaves the checkout untouched, and merges after resolving', async () => {
    const { root, repo } = makeRepo();
    try {
      const db = createFixture();
      const runner = {
        send: async (_sessionId, prompt, opts) => {
          if (prompt.includes('Audit and resolve')) {
            // Resolver: follow the prompt — merge base into the integration branch and fix the conflict.
            assert.match(prompt, /git merge main/);
            try {
              git(opts.cwd, 'merge', 'main');
            } catch {
              // Expected conflict.
            }
            writeFileSync(join(opts.cwd, 'README.md'), 'base\nfrom main\nfrom task\n');
            return { status: 'idle', code: 0, stopped: false };
          }
          writeFileSync(join(opts.cwd, 'README.md'), 'base\nfrom task\n');
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const br = createBatchRunner({ db, runner, workspace: repo });
      const started = await br.startBatch({ title: 'Conflicting', tasks: [{ title: 'Edit readme', prompt: 'edit', wave: 1 }] });
      const id = started.id;
      await waitFor(() => getBatch(db, id).status === 'completed', 10000, () => JSON.stringify(getBatch(db, id).tasks.map((t) => [t.title.slice(0, 20), t.status, t.error])));

      // Base moves on with a conflicting edit while the batch ran.
      writeFileSync(join(repo, 'README.md'), 'base\nfrom main\n');
      git(repo, 'commit', '-q', '-am', 'main edit');
      const headBefore = git(repo, 'rev-parse', 'HEAD');

      await assert.rejects(() => br.mergeBatch(id), /conflicts in README\.md.*press R/);
      assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore);
      assert.equal(git(repo, 'status', '--porcelain'), '', 'checkout left clean, no half-done merge');
      assert.equal(existsSync(join(repo, '.git', 'MERGE_HEAD')), false);

      const blocked = getBatch(db, id);
      assert.equal(blocked.status, 'blocked');
      const mergeTask = blocked.tasks.find((t) => t.title.startsWith('[Merge into base]'));
      assert.equal(mergeTask.status, 'conflict');
      assert.match(mergeTask.error, /README\.md/);

      // R now has something to resolve.
      const resolved = await br.resolveBatch(id);
      assert.equal(resolved.ok, true);
      await waitFor(() => getBatch(db, id).status === 'completed', 10000, () => JSON.stringify(getBatch(db, id).tasks.map((t) => [t.title.slice(0, 20), t.status, t.error])));

      const merged = await br.mergeBatch(id);
      assert.equal(merged.batch.status, 'merged');
      assert.equal(readFileSync(join(repo, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), 'base\nfrom main\nfrom task\n');
      assert.equal(existsSync(blocked.integrationWorktree), false, 'integration worktree cleaned up');
      assert.equal(git(repo, 'branch', '--list', 'relie/batch-*'), '', 'merged branches deleted');
      await assert.rejects(() => br.mergeBatch(id), /already merged/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to merge into a checkout that already has a merge in progress or uncommitted changes', async () => {
    const { root, repo } = makeRepo();
    try {
      const db = createFixture();
      const runner = {
        send: async (_s, _p, opts) => {
          writeFileSync(join(opts.cwd, 'new.txt'), 'task\n');
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const br = createBatchRunner({ db, runner, workspace: repo });
      const { id } = await br.startBatch({ title: 'Clean', tasks: [{ title: 'Add file', prompt: 'add', wave: 1 }] });
      await waitFor(() => getBatch(db, id).status === 'completed', 10000, () => JSON.stringify(getBatch(db, id).tasks.map((t) => [t.title.slice(0, 20), t.status, t.error])));

      writeFileSync(join(repo, 'README.md'), 'dirty\n');
      await assert.rejects(() => br.mergeBatch(id), /uncommitted changes/);
      assert.equal(getBatch(db, id).status, 'completed', 'a refused merge changes nothing');
      git(repo, 'checkout', '--', 'README.md');

      const res = await br.mergeBatch(id);
      assert.equal(res.batch.status, 'merged');
      assert.equal(readFileSync(join(repo, 'new.txt'), 'utf8').replace(/\r\n/g, '\n'), 'task\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('marks a task conflict (not done) when its branch conflicts with the integration branch', async () => {
    const { root, repo } = makeRepo();
    try {
      const db = createFixture();
      const runner = {
        send: async (_s, prompt, opts) => {
          writeFileSync(join(opts.cwd, 'README.md'), `${prompt}\n`);
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const br = createBatchRunner({ db, runner, workspace: repo });
      const { id } = await br.startBatch({
        title: 'Parallel clash',
        maxConcurrency: 2,
        tasks: [
          { title: 'A', prompt: 'from A', wave: 1 },
          { title: 'B', prompt: 'from B', wave: 1 },
        ],
      });
      const b = await waitFor(() => {
        const cur = getBatch(db, id);
        return cur.status === 'blocked' ? cur : null;
      });
      const statuses = b.tasks.map((t) => t.status).sort();
      assert.deepEqual(statuses, ['conflict', 'done'], JSON.stringify(b.tasks.map((t) => [t.status, t.error])));
      assert.equal(existsSync(join(b.integrationWorktree, '.git')), true);
      assert.equal(git(b.integrationWorktree, 'status', '--porcelain'), '', 'integration worktree not left mid-merge');
      await assert.rejects(() => br.mergeBatch(id), /press R/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('batch runner stores the plan', () => {
  it('persists expectedResult and each task ownedFiles/expectedOutcome', async () => {
    const { root, repo } = makeRepo();
    try {
      const db = createFixture();
      const runner = { send: async () => ({ status: 'idle', code: 0, stopped: false }), stop: () => true };
      const br = createBatchRunner({ db, runner, workspace: repo });
      const { id } = await br.startBatch({
        title: 'Planned',
        expectedResult: '- It works\n- Stays on the branch',
        tasks: [
          { title: 'A', prompt: 'a', wave: 1, ownedFiles: ['src/a.mjs', ' ', 'test/a.test.mjs'], expectedOutcome: ' A done ' },
          { title: 'B', prompt: 'b', wave: 1 },
        ],
      });
      const batch = getBatch(db, id);
      assert.equal(batch.expectedResult, '- It works\n- Stays on the branch');
      assert.deepEqual(batch.tasks[0].ownedFiles, ['src/a.mjs', 'test/a.test.mjs']);
      assert.equal(batch.tasks[0].expectedOutcome, 'A done');
      assert.deepEqual(batch.tasks[1].ownedFiles, []);
      assert.equal(batch.tasks[1].expectedOutcome, '');
      await waitFor(() => getBatch(db, id).status !== 'running');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('batch runner worktree isolation, wave merging, fixWave, and review verdicts', () => {
  it('excludes main repoRoot from isolated task dirs and merges integrationBranch into wave > 1 worktrees', async () => {
    const { root, repo } = makeRepo();
    const db = createFixture();
    try {
      const workspace = join(root, 'workspace');
      const map = join(workspace, 'maps', 'linked-alias', 'CODEMAP.md');
      mkdirSync(join(workspace, 'maps', 'linked-alias'), { recursive: true });
      writeFileSync(map, 'MAP_CONTENT_MARKER');
      db.prepare('INSERT INTO links(name,path,created_at) VALUES (?,?,?)').run('linked-alias',repo,'now');
      const seen = [];
      const runner = {
        send: async (_sessionId, prompt, opts) => {
          seen.push({ prompt, cwd: opts.cwd, dirs: opts.dirs, note: opts.note });
          if (prompt === 'wave-1') {
            writeFileSync(join(opts.cwd, 'ARCHITECTURE.md'), 'Current architecture');
            writeFileSync(join(opts.cwd, 'w1.txt'), 'from wave 1\n');
          } else if (prompt === 'wave-2') {
            assert.equal(readFileSync(join(opts.cwd, 'ARCHITECTURE.md'), 'utf8'), 'Current architecture');
            assert.equal(existsSync(join(opts.cwd, 'w1.txt')), true, 'wave 2 worktree should have wave 1 changes');
            writeFileSync(join(opts.cwd, 'w2.txt'), 'from wave 2\n');
          }
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const br = createBatchRunner({ db, runner, workspace });
      const { id } = await br.startBatch({
        title: 'Multi-wave',
        repoRoot: repo,
        tasks: [
          { title: 'W1', prompt: 'wave-1', wave: 1 },
          { title: 'W2', prompt: 'wave-2', wave: 2 },
        ],
      });
      const batch = await waitFor(() => {
        const cur = getBatch(db, id);
        return cur.status === 'completed' ? cur : null;
      });
      assert.equal(seen.length, 2);
      for (const call of seen) {
        assert.ok(call.note.includes(map));
        assert.match(call.note, /ARCHITECTURE\.md in this worktree/);
        assert.doesNotMatch(call.note, /MAP_CONTENT_MARKER/);
        assert.equal(call.dirs.some((d) => d.replace(/\\/g, '/').toLowerCase() === repo.replace(/\\/g, '/').toLowerCase()), false, 'repoRoot excluded from dirs');
      }
      assert.equal(existsSync(join(batch.integrationWorktree, 'w1.txt')), true);
      assert.equal(existsSync(join(batch.integrationWorktree, 'w2.txt')), true);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs and commits fixWave inside integrationWorktree and merges into base', async () => {
    const { root, repo } = makeRepo();
    try {
      const db = createFixture();
      const fixCalls = [];
      const runner = {
        send: async (_sessionId, prompt, opts) => {
          if (prompt.includes('Fix the issues reported')) {
            fixCalls.push({ cwd: opts.cwd, dirs: opts.dirs, note: opts.note });
            writeFileSync(join(opts.cwd, 'fixed.txt'), 'fixed in intWt\n');
          } else {
            writeFileSync(join(opts.cwd, 'initial.txt'), 'initial\n');
          }
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const br = createBatchRunner({ db, runner, workspace: repo });
      const { id } = await br.startBatch({
        title: 'Fix wave git',
        tasks: [{ title: 'T1', prompt: 't1', wave: 1 }],
      });
      const completed = await waitFor(() => {
        const cur = getBatch(db, id);
        return cur.status === 'completed' ? cur : null;
      });

      await br.fixWave(id);
      await waitFor(() => {
        const cur = getBatch(db, id);
        return cur.status === 'completed' && cur.tasks.length === 2 && cur.tasks.every((t) => t.status === 'done');
      });

      assert.equal(fixCalls.length, 1);
      assert.match(fixCalls[0].note, /ARCHITECTURE\.md in this worktree/);
      assert.doesNotMatch(fixCalls[0].note, /CODEMAP\.md/);
      assert.equal(fixCalls[0].cwd, completed.integrationWorktree);
      assert.equal(fixCalls[0].dirs.some((d) => d.replace(/\\/g, '/').toLowerCase() === repo.replace(/\\/g, '/').toLowerCase()), false);
      assert.equal(git(completed.integrationWorktree, 'status', '--porcelain'), '', 'fixWave changes committed');
      assert.equal(existsSync(join(repo, 'fixed.txt')), false, 'main repoRoot untouched before merge');

      const merged = await br.mergeBatch(id);
      assert.equal(merged.batch.status, 'merged');
      assert.equal(readFileSync(join(repo, 'fixed.txt'), 'utf8').replace(/\r\n/g, '\n'), 'fixed in intWt\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes reviews only on APPROVE or APPROVE_WITH_NOTES', async () => {
    const { root, repo } = makeRepo();
    try {
      const db = createFixture();
      let reviewReply = 'RESULT: NEEDS_FIX';
      const runner = {
        send: async (sessionId, prompt) => {
          if (prompt.startsWith('Review batch')) {
            assert.match(prompt, /RESULT:/);
            addTurn(db, { session: sessionId, role: 'assistant', text: reviewReply });
          }
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const br = createBatchRunner({ db, runner, workspace: repo });
      const { id } = await br.startBatch({ title: 'Reviewed', tasks: [{ title: 'T1', prompt: 't1', wave: 1 }] });
      await waitFor(() => getBatch(db, id).status === 'completed');

      const r1 = await br.startReview(id);
      const rev1 = await waitFor(() => {
        const found = getBatch(db, id).reviews.find((r) => r.id === r1.review.id);
        return found?.status === 'completed' ? found : null;
      });
      assert.equal(rev1.verdict, 'needs_fix');

      reviewReply = 'Looks good, minor note.\nRESULT: APPROVE_WITH_NOTES';
      const r2 = await br.startReview(id);
      const rev2 = await waitFor(() => {
        const found = getBatch(db, id).reviews.find((r) => r.id === r2.review.id);
        return found?.status === 'completed' ? found : null;
      });
      assert.equal(rev2.verdict, 'pass');

      reviewReply = 'No result token emitted';
      const r3 = await br.startReview(id);
      const rev3 = await waitFor(() => {
        const found = getBatch(db, id).reviews.find((r) => r.id === r3.review.id);
        return found?.status === 'completed' ? found : null;
      });
      assert.equal(rev3.verdict, 'needs_fix');

      reviewReply = 'Clean.\nRESULT: APPROVE';
      const r4 = await br.startReview(id);
      const rev4 = await waitFor(() => {
        const found = getBatch(db, id).reviews.find((r) => r.id === r4.review.id);
        return found?.status === 'completed' ? found : null;
      });
      assert.equal(rev4.verdict, 'pass');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('acceptance gate on every landing path', () => {
  const PLAN = '## Expected Result\n- [R1] Visible\n| Wave | Task | Owned files | Expected Outcome | Verification |\n|---|---|---|---|---|\n| 1 | Visibility | README.md | [R1] visible | read file |';

  function gatedRunner(db, verdicts) {
    return {
      async send(session, prompt, { cwd }) {
        if (prompt.startsWith('Review batch')) {
          const next = verdicts.shift() ?? 'pass';
          if (next === 'crash') return { status: 'error', code: 1, errorText: "You've hit your usage limit" };
          addTurn(db, { session, role: 'assistant', text: next === 'pass' ? '[R1] PASS - README contains visible\n[T1] PASS - README contains visible\nRESULT: APPROVE' : '[T1] FAIL - missing\nRESULT: NEEDS_FIX' });
          return { status: 'idle' };
        }
        writeFileSync(join(cwd, 'README.md'), 'visible\n');
        return { status: 'idle' };
      },
      stop: () => true,
    };
  }

  it('refuses to merge, open a PR or land on resume until acceptance passes even with --override', async () => {
    const { root, repo } = makeRepo();
    const db = createFixture();
    try {
      const verdicts = ['needs_fix', 'crash'];
      const br = createBatchRunner({ db, runner: gatedRunner(db, verdicts), workspace: repo });
      const { id } = await br.startBatch({ title: 'Gated', tasks: [{ title: 'Visibility', prompt: 'Update README.md' }], planText: PLAN });
      await waitFor(() => getBatch(db, id).status === 'completed', 10000);
      assert.ok(getBatch(db, id).preflight?.acceptance, 'plan carries acceptance criteria');

      await assert.rejects(() => br.mergeBatch(id), /can't land: no acceptance review has run/);
      await assert.rejects(() => br.landBatch(id), /no acceptance review has run/);
      await assert.rejects(() => br.openPullRequest(id), /no acceptance review has run/);

      await br.startReview(id, { profile: 'acceptance', wait: true });
      await assert.rejects(() => br.mergeBatch(id), /acceptance review #\d+ returned needs_fix/);

      await br.startReview(id, { profile: 'acceptance', wait: true });
      assert.equal(br.acceptanceGate(id).ok, false);
      await assert.rejects(() => br.mergeBatch(id), /acceptance review #\d+ (did not finish|returned needs_fix)/);

      await assert.rejects(br.mergeBatch(id, { override: true }), /can't land/);
      await assert.rejects(br.openPullRequest(id, { override: true }), /can't land/);
      assert.equal(readFileSync(join(repo, 'README.md'), 'utf8').trim(), 'base');
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('lands normally once the newest acceptance review passes', async () => {
    const { root, repo } = makeRepo();
    const db = createFixture();
    try {
      const br = createBatchRunner({ db, runner: gatedRunner(db, ['needs_fix', 'pass', 'pass']), workspace: repo });
      const { id } = await br.startBatch({ title: 'Gated pass', tasks: [{ title: 'Visibility', prompt: 'Update README.md' }], planText: PLAN });
      await waitFor(() => getBatch(db, id).status === 'completed', 10000);
      await br.startReview(id, { profile: 'acceptance', wait: true });
      await br.startReview(id, { profile: 'acceptance', wait: true });
      assert.deepEqual(br.acceptanceGate(id), { ok: true });
      git(getBatch(db, id).integrationWorktree, 'commit', '--allow-empty', '-m', 'unreviewed change');
      await assert.rejects(br.mergeBatch(id, { override: true }), /no matching acceptance/);
      await br.startReview(id, { profile: 'acceptance', wait: true });
      assert.equal((await br.mergeBatch(id)).batch.status, 'merged');
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('records the runner failure reason, not the last progress line, so usage limits are detected', async () => {
    const { root, repo } = makeRepo();
    const db = createFixture();
    try {
      const runner = {
        async send(session) {
          addTurn(db, { session, role: 'assistant', text: "I'll check the architecture first." });
          return { status: 'error', code: 1, errorText: "codex.exe stopped unexpectedly (exit code 1: You've hit your usage limit)" };
        },
        stop: () => true,
      };
      const br = createBatchRunner({ db, runner, workspace: repo });
      const { id } = await br.startBatch({ title: 'Quota', tasks: [{ title: 'Edit', prompt: 'edit' }] });
      await waitFor(() => getBatch(db, id).status === 'blocked', 10000);
      const task = getBatch(db, id).tasks[0];
      assert.match(task.error, /hit your usage limit/);
      assert.match(task.error, /Last reply: I'll check/);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

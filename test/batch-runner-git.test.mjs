import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBatchRunner } from '../src/infra/batch-runner.mjs';
import { getBatch } from '../src/infra/db/batches.mjs';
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

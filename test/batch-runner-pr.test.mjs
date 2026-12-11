import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBatchRunner, PR_OPEN_STATUS } from '../src/infra/batch-runner.mjs';
import { getBatch } from '../src/infra/db/batches.mjs';
import { createFixture } from './fixtures/schema.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** A repo on `main` with a bare `origin` remote to push to. */
function makeRepoWithRemote({ remote = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'relie-batch-pr-'));
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  if (remote) {
    git(root, 'init', '-q', '--bare', 'origin.git');
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'push', '-q', 'origin', 'main');
  }
  return { root, repo, origin };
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

const addFileRunner = {
  send: async (_s, _p, opts) => {
    writeFileSync(join(opts.cwd, 'new.txt'), 'task\n');
    return { status: 'idle', code: 0, stopped: false };
  },
  stop: () => true,
};

/** Fake `gh`: no existing PR, then `pr create` prints a URL. Records every call. */
function fakeGh({ existing = null, failCreate = null } = {}) {
  const calls = [];
  const gh = async (cwd, args) => {
    calls.push({ cwd, args });
    if (args[0] === 'pr' && args[1] === 'list') {
      if (!existing) return { stdout: '[]', stderr: '' };
      return { stdout: JSON.stringify([{ url: existing.url, number: existing.number ?? 3 }]), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'create') {
      if (failCreate) throw failCreate;
      return { stdout: 'https://github.com/acme/repo/pull/7', stderr: '' };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { gh, calls };
}

const tasksState = (db, id) => () => JSON.stringify(getBatch(db, id).tasks.map((t) => [t.title.slice(0, 20), t.status, t.error]));

describe('batch runner: land as a pull request', () => {
  it('pushes the integration branch, opens a PR, ends pr_open, and leaves main untouched', async () => {
    const { root, repo, origin } = makeRepoWithRemote();
    try {
      const db = createFixture();
      const { gh, calls } = fakeGh();
      const br = createBatchRunner({ db, runner: addFileRunner, workspace: repo, gh });
      const { id } = await br.startBatch({ title: 'Add a file', finish: 'pr', tasks: [{ title: 'Add file', prompt: 'add', wave: 1 }] });
      assert.equal(getBatch(db, id).finish, 'pr');
      await waitFor(() => getBatch(db, id).status === 'completed', 10000, tasksState(db, id));

      const before = getBatch(db, id);
      const headBefore = git(repo, 'rev-parse', 'HEAD');
      const res = await br.openPullRequest(id);

      assert.equal(res.prUrl, 'https://github.com/acme/repo/pull/7');
      assert.equal(res.batch.status, PR_OPEN_STATUS);
      assert.equal(res.batch.prUrl, 'https://github.com/acme/repo/pull/7');
      assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore, 'main checkout untouched');
      assert.equal(existsSync(join(repo, 'new.txt')), false);

      // The branch is on the remote with the task's work.
      const branch = before.integrationBranch;
      assert.ok(git(origin, 'rev-parse', `refs/heads/${branch}`));
      assert.equal(git(origin, 'show', `${branch}:new.txt`).replace(/\r\n/g, '\n'), 'task');

      const create = calls.find((c) => c.args[1] === 'create');
      assert.deepEqual(create.args.slice(0, 6), ['pr', 'create', '--base', 'main', '--head', branch]);
      assert.equal(create.args[create.args.indexOf('--title') + 1], 'Add a file');
      assert.match(create.args[create.args.indexOf('--body') + 1], /\[W1\] Add file/);

      // Worktrees cleaned, the PR's head branch kept, task branches gone.
      assert.equal(existsSync(before.integrationWorktree), false);
      assert.notEqual(git(repo, 'branch', '--list', branch), '');
      assert.equal(git(repo, 'branch', '--list', `${branch}-t*`), '');

      await assert.rejects(() => br.openPullRequest(id), /already has a pull request open/);
      await assert.rejects(() => br.mergeBatch(id), /already has a pull request open/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reuses an already-open PR for the branch instead of creating another', async () => {
    const { root, repo } = makeRepoWithRemote();
    try {
      const db = createFixture();
      const { gh, calls } = fakeGh({ existing: { url: 'https://github.com/acme/repo/pull/3', state: 'OPEN' } });
      const br = createBatchRunner({ db, runner: addFileRunner, workspace: repo, gh });
      const { id } = await br.startBatch({ title: 'Reuse', tasks: [{ title: 'Add file', prompt: 'add', wave: 1 }] });
      await waitFor(() => getBatch(db, id).status === 'completed', 10000, tasksState(db, id));

      const res = await br.openPullRequest(id);
      assert.equal(res.prUrl, 'https://github.com/acme/repo/pull/3');
      assert.equal(calls.some((c) => c.args[1] === 'create'), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses without a remote, and reports a missing gh after pushing, leaving the batch completed', async () => {
    const noRemote = makeRepoWithRemote({ remote: false });
    const withRemote = makeRepoWithRemote();
    try {
      const db = createFixture();
      const br = createBatchRunner({ db, runner: addFileRunner, workspace: noRemote.repo, gh: fakeGh().gh });
      const { id } = await br.startBatch({ title: 'No remote', tasks: [{ title: 'Add file', prompt: 'add', wave: 1 }] });
      await waitFor(() => getBatch(db, id).status === 'completed', 10000, tasksState(db, id));
      await assert.rejects(() => br.openPullRequest(id), /no git remote/);
      assert.equal(getBatch(db, id).status, 'completed');

      const db2 = createFixture();
      const missing = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
      const br2 = createBatchRunner({ db: db2, runner: addFileRunner, workspace: withRemote.repo, gh: fakeGh({ failCreate: missing }).gh });
      const b2 = await br2.startBatch({ title: 'No gh', tasks: [{ title: 'Add file', prompt: 'add', wave: 1 }] });
      await waitFor(() => getBatch(db2, b2.id).status === 'completed', 10000, tasksState(db2, b2.id));
      await assert.rejects(() => br2.openPullRequest(b2.id), /gh\) was not found/);
      const after = getBatch(db2, b2.id);
      assert.equal(after.status, 'completed');
      assert.equal(existsSync(after.integrationWorktree), true, 'nothing cleaned up when the PR was not opened');
    } finally {
      rmSync(noRemote.root, { recursive: true, force: true });
      rmSync(withRemote.root, { recursive: true, force: true });
    }
  });

  it('an auto batch with finish=pr opens the PR on its own instead of merging', async () => {
    const { root, repo } = makeRepoWithRemote();
    try {
      const db = createFixture();
      const { gh } = fakeGh();
      const br = createBatchRunner({ db, runner: addFileRunner, workspace: repo, gh });
      const headBefore = git(repo, 'rev-parse', 'HEAD');
      const { id } = await br.startBatch({
        title: 'Auto PR',
        autonomy: 'auto',
        finish: 'pr',
        tasks: [{ title: 'Add file', prompt: 'add', wave: 1 }],
      });
      await waitFor(() => getBatch(db, id).status === PR_OPEN_STATUS, 10000, tasksState(db, id));
      assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore, 'nothing merged into main');
      const notes = db.prepare("SELECT data FROM goal_events WHERE kind = 'note'").all().map((r) => r.data);
      assert.equal(notes.some((n) => /merged batch/.test(n)), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('setFinish switches landing and rejects unknown modes and landed batches', async () => {
    const { root, repo } = makeRepoWithRemote();
    try {
      const db = createFixture();
      const br = createBatchRunner({ db, runner: addFileRunner, workspace: repo, gh: fakeGh().gh });
      const { id } = await br.startBatch({ title: 'Switch', tasks: [{ title: 'Add file', prompt: 'add', wave: 1 }] });
      await waitFor(() => getBatch(db, id).status === 'completed', 10000, tasksState(db, id));
      assert.equal(getBatch(db, id).finish, 'merge');
      await assert.rejects(() => br.setFinish(id, 'squash'), /Unknown finish/);
      assert.equal((await br.setFinish(id, 'pr')).batch.finish, 'pr');
      await br.openPullRequest(id);
      await assert.rejects(() => br.setFinish(id, 'merge'), /pr_open/);
      assert.equal(readFileSync(join(repo, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), 'base\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses pr-provider adapter for finish=pr on Azure DevOps remotes', async () => {
    const { root, repo, origin } = makeRepoWithRemote();
    try {
      git(repo, 'remote', 'set-url', 'origin', 'https://dev.azure.com/acme-org/core-proj/_git/relie-repo');
      git(repo, 'remote', 'set-url', '--push', 'origin', origin);

      const db = createFixture();
      const apiCalls = [];
      const fakeFetch = async (url, init = {}) => {
        apiCalls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null, auth: init.headers?.Authorization });
        if ((init.method || 'GET') === 'GET') {
          return { ok: true, status: 200, json: async () => ({ value: [] }) };
        }
        return {
          ok: true,
          status: 201,
          json: async () => ({
            pullRequestId: 42,
            _links: { web: { href: 'https://dev.azure.com/acme-org/core-proj/_git/relie-repo/pullrequest/42' } },
          }),
        };
      };

      const br = createBatchRunner({ db, runner: addFileRunner, workspace: repo, fetch: fakeFetch, pat: 'ado-secret-pat' });
      const { id } = await br.startBatch({ title: 'Azure PR', finish: 'pr', tasks: [{ title: 'Add file', prompt: 'add', wave: 1 }] });
      await waitFor(() => getBatch(db, id).status === 'completed', 10000, tasksState(db, id));

      const res = await br.openPullRequest(id);
      assert.equal(res.prUrl, 'https://dev.azure.com/acme-org/core-proj/_git/relie-repo/pullrequest/42');
      assert.equal(res.batch.status, PR_OPEN_STATUS);
      assert.equal(apiCalls.length, 2);
      assert.equal(apiCalls[0].method, 'GET');
      assert.equal(apiCalls[1].method, 'POST');
      assert.equal(apiCalls[1].body.targetRefName, 'refs/heads/main');
      assert.match(apiCalls[1].body.description, /\[W1\] Add file/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

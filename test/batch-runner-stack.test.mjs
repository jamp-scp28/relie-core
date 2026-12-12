import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBatchRunner, PR_OPEN_STATUS } from '../src/infra/batch-runner.mjs';
import { getBatch } from '../src/infra/db/batches.mjs';
import { listGoalPrs, upsertGoalPr } from '../src/infra/db/goal-prs.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createRoutes } from '../web/server/routes.mjs';
import { createFixture } from './fixtures/schema.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function makeRepoWithRemote({ remoteUrl = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'relie-batch-stack-'));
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

  if (remoteUrl !== false) {
    git(root, 'init', '-q', '--bare', 'origin.git');
    if (remoteUrl) {
      git(repo, 'remote', 'add', 'origin', remoteUrl);
      git(repo, 'remote', 'set-url', '--push', 'origin', origin);
      // Push directly via bare path when remote fetch url is a fake HTTPS URL.
      git(repo, 'push', '-q', origin, 'main');
    } else {
      git(repo, 'remote', 'add', 'origin', origin);
      git(repo, 'push', '-q', 'origin', 'main');
    }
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

const tasksState = (db, id) => () =>
  JSON.stringify(getBatch(db, id).tasks.map((t) => [t.wave, t.title.slice(0, 20), t.status, t.error]));

const waveRunner = {
  send: async (_sessionId, prompt, opts) => {
    if (prompt.startsWith('Audit and resolve') || prompt.startsWith('Restack and verify')) {
      return { status: 'idle', code: 0, stopped: false };
    }
    const name = prompt.trim().replace(/[^a-z0-9_-]/gi, '_');
    writeFileSync(join(opts.cwd, `${name}.txt`), `${prompt}\n`);
    return { status: 'idle', code: 0, stopped: false };
  },
  stop: () => true,
};

function makeMockRes() {
  const res = {
    status: null,
    headers: null,
    raw: '',
    json: null,
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers;
    },
    end(payload) {
      res.raw = payload ? String(payload) : '';
      res.json = res.raw ? JSON.parse(res.raw) : null;
    },
  };
  return res;
}

describe('batch runner: stacked PRs & wave snapshots', () => {
  it('snapshots <int>-wN at wave N completion, saves layers, and opens bottom-up GitHub PRs reusing open ones', async () => {
    const { root, repo, origin } = makeRepoWithRemote({ remoteUrl: 'https://github.com/acme/relie-core.git' });
    const db = createFixture();
    try {
      const ghCalls = [];
      let nextPr = 200;
      const openByHead = new Map([
        ['feature/stack-demo-w1', { url: 'https://github.com/acme/relie-core/pull/101', number: 101 }],
      ]);

      const gh = async (cwd, args) => {
        ghCalls.push({ cwd, args });
        if (args[0] === 'pr' && args[1] === 'list') {
          const head = args[args.indexOf('--head') + 1];
          const found = openByHead.get(head);
          return { stdout: JSON.stringify(found ? [found] : []), stderr: '' };
        }
        if (args[0] === 'pr' && args[1] === 'create') {
          const num = nextPr++;
          const head = args[args.indexOf('--head') + 1];
          const url = `https://github.com/acme/relie-core/pull/${num}`;
          openByHead.set(head, { url, number: num });
          return { stdout: url, stderr: '' };
        }
        throw new Error(`unexpected gh ${args.join(' ')}`);
      };

      const br = createBatchRunner({ db, runner: waveRunner, workspace: repo, gh });
      const { id } = await br.startBatch({
        title: 'Stack demo',
        branch: 'feature/stack-demo',
        finish: 'stack',
        maxConcurrency: 2,
        tasks: [
          { title: 'W1 Task A', prompt: 'w1-a', wave: 1 },
          { title: 'W1 Task B', prompt: 'w1-b', wave: 1 },
          { title: 'W2 Task C', prompt: 'w2-c', wave: 2 },
          { title: 'W3 Task D', prompt: 'w3-d', wave: 3 },
        ],
      });

      const completed = await waitFor(
        () => {
          const b = getBatch(db, id);
          return b.status === 'completed' ? b : null;
        },
        10000,
        tasksState(db, id),
      );

      // Wave branches snapshotted at each wave boundary without leaking later waves into earlier branches.
      assert.equal(completed.layers.length, 3);
      assert.deepEqual(
        completed.layers.map((l) => ({ wave: l.wave, branch: l.branch, base: l.base })),
        [
          { wave: 1, branch: 'feature/stack-demo-w1', base: 'main' },
          { wave: 2, branch: 'feature/stack-demo-w2', base: 'feature/stack-demo-w1' },
          { wave: 3, branch: 'feature/stack-demo-w3', base: 'feature/stack-demo-w2' },
        ],
      );

      const w1Files = git(repo, 'ls-tree', '-r', '--name-only', 'feature/stack-demo-w1').split(/\r?\n/);
      assert.ok(w1Files.includes('w1-a.txt'));
      assert.ok(w1Files.includes('w1-b.txt'));
      assert.equal(w1Files.includes('w2-c.txt'), false);
      assert.equal(w1Files.includes('w3-d.txt'), false);

      const w2Files = git(repo, 'ls-tree', '-r', '--name-only', 'feature/stack-demo-w2').split(/\r?\n/);
      assert.ok(w2Files.includes('w1-a.txt'));
      assert.ok(w2Files.includes('w2-c.txt'));
      assert.equal(w2Files.includes('w3-d.txt'), false);

      const w3Files = git(repo, 'ls-tree', '-r', '--name-only', 'feature/stack-demo-w3').split(/\r?\n/);
      assert.ok(w3Files.includes('w3-d.txt'));

      const headBefore = git(repo, 'rev-parse', 'HEAD');
      const landed = await br.landBatch(id);
      assert.equal(landed.batch.status, PR_OPEN_STATUS);
      assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore, 'main checkout untouched');

      // Every layer pushed to origin.
      assert.ok(git(origin, 'rev-parse', 'refs/heads/feature/stack-demo-w1'));
      assert.ok(git(origin, 'rev-parse', 'refs/heads/feature/stack-demo-w2'));
      assert.ok(git(origin, 'rev-parse', 'refs/heads/feature/stack-demo-w3'));

      // w1 reused #101; w2 and w3 created bottom-up.
      const creates = ghCalls.filter((c) => c.args[1] === 'create');
      assert.equal(creates.length, 2);
      assert.equal(creates[0].args[creates[0].args.indexOf('--head') + 1], 'feature/stack-demo-w2');
      assert.equal(creates[0].args[creates[0].args.indexOf('--base') + 1], 'feature/stack-demo-w1');
      assert.equal(creates[1].args[creates[1].args.indexOf('--head') + 1], 'feature/stack-demo-w3');
      assert.equal(creates[1].args[creates[1].args.indexOf('--base') + 1], 'feature/stack-demo-w2');

      const bodyW2 = creates[0].args[creates[0].args.indexOf('--body') + 1];
      const bodyW3 = creates[1].args[creates[1].args.indexOf('--body') + 1];
      assert.match(bodyW2, /### Stack/);
      assert.match(bodyW2, /#101/);
      assert.match(bodyW2, /← \*\*this PR\*\*/);
      assert.match(bodyW3, /### Stack/);
      assert.match(bodyW3, /#200/);

      assert.deepEqual(landed.batch.layers, [
        {
          wave: 1,
          branch: 'feature/stack-demo-w1',
          base: 'main',
          prUrl: 'https://github.com/acme/relie-core/pull/101',
          prState: 'OPEN',
        },
        {
          wave: 2,
          branch: 'feature/stack-demo-w2',
          base: 'feature/stack-demo-w1',
          prUrl: 'https://github.com/acme/relie-core/pull/200',
          prState: 'OPEN',
        },
        {
          wave: 3,
          branch: 'feature/stack-demo-w3',
          base: 'feature/stack-demo-w2',
          prUrl: 'https://github.com/acme/relie-core/pull/201',
          prState: 'OPEN',
        },
      ]);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('auto-detects Azure DevOps from push remote and lands stacked PRs via adapter', async () => {
    const { root, repo, origin } = makeRepoWithRemote({ remoteUrl: 'https://dev.azure.com/acme/proj/_git/app' });
    const db = createFixture();
    try {
      const azureCreates = [];
      let prSeq = 50;
      const fakeFetch = async (url, init = {}) => {
        const method = init.method || 'GET';
        if (method === 'GET') {
          return { ok: true, status: 200, json: async () => ({ value: [] }) };
        }
        const body = JSON.parse(init.body);
        azureCreates.push({ url, body });
        const prId = prSeq++;
        return {
          ok: true,
          status: 201,
          json: async () => ({
            pullRequestId: prId,
            _links: { web: { href: `https://dev.azure.com/acme/proj/_git/app/pullrequest/${prId}` } },
          }),
        };
      };

      const br = createBatchRunner({
        db,
        runner: waveRunner,
        workspace: repo,
        fetch: fakeFetch,
        pat: 'ado-pat-123',
      });

      const { id } = await br.startBatch({
        title: 'Azure stack',
        branch: 'feature/ado-stack',
        finish: 'stack',
        autonomy: 'auto',
        tasks: [
          { title: 'Layer 1', prompt: 'l1', wave: 1 },
          { title: 'Layer 2', prompt: 'l2', wave: 2 },
        ],
      });

      const landed = await waitFor(
        () => {
          const b = getBatch(db, id);
          return b.status === PR_OPEN_STATUS ? b : null;
        },
        10000,
        tasksState(db, id),
      );

      assert.equal(azureCreates.length, 2);
      assert.equal(azureCreates[0].body.sourceRefName, 'refs/heads/feature/ado-stack-w1');
      assert.equal(azureCreates[0].body.targetRefName, 'refs/heads/main');
      assert.equal(azureCreates[1].body.sourceRefName, 'refs/heads/feature/ado-stack-w2');
      assert.equal(azureCreates[1].body.targetRefName, 'refs/heads/feature/ado-stack-w1');
      assert.match(azureCreates[1].body.description, /### Stack/);
      assert.match(azureCreates[1].body.description, /#50/);
      assert.ok(git(origin, 'rev-parse', 'refs/heads/feature/ado-stack-w1'));
      assert.ok(git(origin, 'rev-parse', 'refs/heads/feature/ado-stack-w2'));
      assert.equal(landed.layers.length, 2);
      assert.equal(landed.layers[0].prUrl, 'https://dev.azure.com/acme/proj/_git/app/pullrequest/50');
      assert.equal(landed.layers[1].prUrl, 'https://dev.azure.com/acme/proj/_git/app/pullrequest/51');
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('merges w1..wN into base in order when landing with no provider', async () => {
    const { root, repo } = makeRepoWithRemote({ remoteUrl: false });
    const db = createFixture();
    try {
      const br = createBatchRunner({ db, runner: waveRunner, workspace: repo });
      const { id } = await br.startBatch({
        title: 'Local stack merge',
        branch: 'feature/local-stack',
        finish: 'stack',
        tasks: [
          { title: 'Wave 1', prompt: 'local-w1', wave: 1 },
          { title: 'Wave 2', prompt: 'local-w2', wave: 2 },
        ],
      });

      await waitFor(() => getBatch(db, id).status === 'completed', 10000, tasksState(db, id));
      const landed = await br.landBatch(id);
      assert.equal(landed.batch.status, 'merged');
      assert.equal(readFileSync(join(repo, 'local-w1.txt'), 'utf8').replace(/\r\n/g, '\n'), 'local-w1\n');
      assert.equal(readFileSync(join(repo, 'local-w2.txt'), 'utf8').replace(/\r\n/g, '\n'), 'local-w2\n');

      // Two merge commits landed on main in wave 1 then wave 2 order.
      const log = git(repo, 'log', '--oneline', '-n', '5');
      const idxW1 = log.indexOf('wave 1');
      const idxW2 = log.indexOf('wave 2');
      assert.ok(idxW2 >= 0 && idxW1 > idxW2, `expected wave 2 merged after wave 1 in:\n${log}`);
      assert.equal(git(repo, 'branch', '--list', 'feature/local-stack-w*'), '');
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('includes stacked layers and restack instructions in resolver prompt and supports restackBatch + routes', async () => {
    const { root, repo } = makeRepoWithRemote({ remoteUrl: 'https://github.com/acme/relie-core.git' });
    const db = createFixture();
    try {
      const seenPrompts = [];
      let failWave2Once = true;
      const runner = {
        send: async (_sid, prompt, opts) => {
          seenPrompts.push(prompt);
          if (prompt.startsWith('Audit and resolve') || prompt.startsWith('Restack and verify')) {
            return { status: 'idle', code: 0, stopped: false };
          }
          if (prompt === 'fail-w2' && failWave2Once) {
            failWave2Once = false;
            return { status: 'error', code: 1, stopped: false };
          }
          writeFileSync(join(opts.cwd, `${prompt}.txt`), `${prompt}\n`);
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const gh = async (_cwd, args) => {
        if (args[0] === 'pr' && args[1] === 'list') return { stdout: '[]', stderr: '' };
        if (args[0] === 'pr' && args[1] === 'create') {
          const head = args[args.indexOf('--head') + 1];
          const num = head.endsWith('-w1') ? 11 : 12;
          return { stdout: `https://github.com/acme/relie-core/pull/${num}`, stderr: '' };
        }
        throw new Error(`unexpected gh ${args.join(' ')}`);
      };

      const br = createBatchRunner({ db, runner, workspace: repo, gh });
      const { id } = await br.startBatch({
        title: 'Restack flow',
        branch: 'feature/restack',
        finish: 'stack',
        tasks: [
          { title: 'W1', prompt: 'ok-w1', wave: 1 },
          { title: 'W2', prompt: 'fail-w2', wave: 2 },
        ],
      });

      await waitFor(() => getBatch(db, id).status === 'blocked', 10000, tasksState(db, id));

      // resolveBatch prompt lists layers and restack instructions.
      await br.resolveBatch(id);
      const resolvePrompt = seenPrompts.at(-1);
      assert.match(resolvePrompt, /Stacked layers:/);
      assert.match(resolvePrompt, /feature\/restack-w1/);
      assert.match(resolvePrompt, /feature\/restack-w2/);
      assert.match(resolvePrompt, /after fixing layer K, rebase K\+1\.\.N in order/i);
      assert.match(resolvePrompt, /--force-with-lease/);
      assert.match(resolvePrompt, /relie-owned branches only/i);

      await waitFor(() => getBatch(db, id).status === 'completed', 10000, tasksState(db, id));
      await br.openPullRequest(id);
      assert.equal(getBatch(db, id).status, PR_OPEN_STATUS);

      // restackBatch on a pr_open stacked batch queues the resolver with restack instructions.
      const restackRes = await br.restackBatch(id);
      assert.equal(restackRes.ok, true);
      const restackPrompt = seenPrompts.at(-1);
      assert.match(restackPrompt, /feature\/restack-w1.*pull\/11/);
      assert.match(restackPrompt, /feature\/restack-w2.*pull\/12/);
      assert.match(restackPrompt, /after fixing layer K, rebase K\+1\.\.N in order/i);
      assert.match(restackPrompt, /--force-with-lease/);
      assert.match(restackPrompt, /relie-owned branches only/i);

      await waitFor(() => getBatch(db, id).status === 'completed', 10000, tasksState(db, id));

      // Wire check: standalone-api + POST /api/batches/:id/restack.
      const api = createStandaloneApi({ db, runner, workspace: repo });
      const routes = createRoutes({ api, db, workspace: repo });
      const res = makeMockRes();
      const handled = await routes(
        { method: 'POST' },
        res,
        new URL(`http://localhost/api/batches/${id}/restack`),
        {},
      );
      assert.equal(handled, true);
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.match(res.json.resolverTask.title, /^\[Resolve & Unblock\]/);
      await waitFor(() => getBatch(db, id).status === 'completed', 10000, tasksState(db, id));
      await api.shutdown?.();
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('snapshots declared multi-wave layers on their last wave, forces stacked PRs over finish=pr, formats PR titles, and records goal_prs', async () => {
    const { root, repo } = makeRepoWithRemote({ remoteUrl: 'https://github.com/acme/relie-core.git' });
    const db = createFixture();
    try {
      const goalId = addGoal(db, { title: 'ENG-77 Multi-layer rollout', project: 'relie-core' });
      const ghCalls = [];
      let nextPr = 300;
      const gh = async (cwd, args) => {
        ghCalls.push({ cwd, args });
        if (args[0] === 'pr' && args[1] === 'list') return { stdout: '[]', stderr: '' };
        if (args[0] === 'pr' && args[1] === 'create') {
          const num = nextPr++;
          return { stdout: `https://github.com/acme/relie-core/pull/${num}`, stderr: '' };
        }
        throw new Error(`unexpected gh ${args.join(' ')}`);
      };

      const br = createBatchRunner({ db, runner: waveRunner, workspace: repo, gh });
      const { id } = await br.startBatch({
        goalId,
        title: 'ENG-77 Rollout',
        branch: 'feature/ENG-77-rollout',
        finish: 'pr',
        layers: [
          { index: 1, name: 'Core', waves: [1] },
          { index: 2, name: 'UI', waves: [2, 3] },
        ],
        tasks: [
          { title: 'W1 Task', prompt: 'core-w1', wave: 1 },
          { title: 'W2 Task', prompt: 'ui-w2', wave: 2 },
          { title: 'W3 Task', prompt: 'ui-w3', wave: 3 },
        ],
      });

      const completed = await waitFor(
        () => {
          const b = getBatch(db, id);
          return b.status === 'completed' ? b : null;
        },
        10000,
        tasksState(db, id),
      );

      assert.equal(completed.layers.length, 2);
      assert.equal(completed.layers[0].branch, 'feature/ENG-77-rollout-l1');
      assert.equal(completed.layers[0].base, 'main');
      assert.equal(completed.layers[1].branch, 'feature/ENG-77-rollout-l2');
      assert.equal(completed.layers[1].base, 'feature/ENG-77-rollout-l1');

      const l1Files = git(repo, 'ls-tree', '-r', '--name-only', 'feature/ENG-77-rollout-l1').split(/\r?\n/);
      assert.ok(l1Files.includes('core-w1.txt'));
      assert.equal(l1Files.includes('ui-w2.txt'), false);

      const l2Files = git(repo, 'ls-tree', '-r', '--name-only', 'feature/ENG-77-rollout-l2').split(/\r?\n/);
      assert.ok(l2Files.includes('ui-w2.txt'));
      assert.ok(l2Files.includes('ui-w3.txt'));

      const landed = await br.landBatch(id);
      assert.equal(landed.batch.status, PR_OPEN_STATUS);

      const creates = ghCalls.filter((c) => c.args[1] === 'create');
      assert.equal(creates.length, 2);
      assert.equal(creates[0].args[creates[0].args.indexOf('--title') + 1], 'ENG-77 Rollout (1/2): Core');
      assert.equal(creates[1].args[creates[1].args.indexOf('--title') + 1], 'ENG-77 Rollout (2/2): UI');

      const goalPrs = listGoalPrs(db, goalId);
      assert.equal(goalPrs.length, 2);
      assert.deepEqual(
        goalPrs.map((p) => ({
          branch: p.branch,
          base: p.base,
          ticket: p.ticket,
          stackKey: p.stackKey,
          layerIndex: p.layerIndex,
          layerCount: p.layerCount,
          layerName: p.layerName,
          state: p.state,
        })),
        [
          {
            branch: 'feature/ENG-77-rollout-l1',
            base: 'main',
            ticket: 'ENG-77',
            stackKey: 'feature/ENG-77-rollout',
            layerIndex: 1,
            layerCount: 2,
            layerName: 'Core',
            state: 'open',
          },
          {
            branch: 'feature/ENG-77-rollout-l2',
            base: 'feature/ENG-77-rollout-l1',
            ticket: 'ENG-77',
            stackKey: 'feature/ENG-77-rollout',
            layerIndex: 2,
            layerCount: 2,
            layerName: 'UI',
            state: 'open',
          },
        ],
      );
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to open a PR when mayOpenPr disallows it, adds a goal note naming the existing PR, and hands back', async () => {
    const { root, repo } = makeRepoWithRemote({ remoteUrl: 'https://github.com/acme/relie-core.git' });
    const db = createFixture();
    try {
      const goalId = addGoal(db, { title: 'ENG-88 Single PR gate', project: 'relie-core' });
      const repoName = 'repo';
      upsertGoalPr(db, goalId, {
        repo: repoName,
        ticket: 'ENG-88',
        branch: 'feature/ENG-88-existing',
        base: 'main',
        number: 77,
        url: 'https://github.com/acme/relie-core/pull/77',
        state: 'open',
      });

      let ghCalled = false;
      const gh = async () => {
        ghCalled = true;
        return { stdout: '', stderr: '' };
      };
      const br = createBatchRunner({ db, runner: waveRunner, workspace: repo, gh });
      const { id } = await br.startBatch({
        goalId,
        title: 'ENG-88 Duplicate PR',
        branch: 'feature/ENG-88-new',
        finish: 'pr',
        tasks: [{ title: 'Work', prompt: 'work-file', wave: 1 }],
      });

      await waitFor(() => getBatch(db, id).status === 'completed', 10000, tasksState(db, id));
      await assert.rejects(() => br.openPullRequest(id), /PR already open.*pull\/77/i);
      assert.equal(ghCalled, false);

      const notes = db.prepare("SELECT data FROM goal_events WHERE goal_id = ?1 AND kind = 'note'").all(goalId);
      assert.ok(notes.some((n) => n.data.includes('https://github.com/acme/relie-core/pull/77')));
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks a task with plan_deviation and records a plan_deviation goal event when diff violates ownedFiles or budget', async () => {
    const { root, repo } = makeRepoWithRemote({ remoteUrl: false });
    const db = createFixture();
    try {
      const goalId = addGoal(db, { title: 'ENG-99 Diff check', project: 'relie-core' });
      const devRunner = {
        send: async (_sid, _prompt, opts) => {
          writeFileSync(join(opts.cwd, 'unowned.txt'), 'oops\n');
          return { status: 'idle', code: 0, stopped: false };
        },
        stop: () => true,
      };
      const br = createBatchRunner({ db, runner: devRunner, workspace: repo });
      const { id } = await br.startBatch({
        goalId,
        title: 'ENG-99 Deviation',
        branch: 'feature/ENG-99-dev',
        budget: { files: 5, lines: 100, generated: [] },
        tasks: [{ title: 'Allowed only', prompt: 'do work', wave: 1, ownedFiles: ['allowed.txt'] }],
      });

      const blocked = await waitFor(
        () => {
          const b = getBatch(db, id);
          return b.status === 'blocked' ? b : null;
        },
        10000,
        tasksState(db, id),
      );

      assert.equal(blocked.tasks[0].status, 'blocked');
      assert.match(blocked.tasks[0].error, /^plan_deviation:.*unowned\.txt/);

      const events = db.prepare("SELECT data FROM goal_events WHERE goal_id = ?1 AND kind = 'plan_deviation'").all(goalId);
      assert.equal(events.length, 1);
      assert.match(events[0].data, /^plan_deviation:.*unowned\.txt/);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

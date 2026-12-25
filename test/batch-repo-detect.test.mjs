import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { execFileSync } from 'node:child_process';
import { chooseBatchRepo, createBatchRunner, detectGitRepo, linkedRepoDirs } from '../src/infra/batch-runner.mjs';
import { createFixture } from './fixtures/schema.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
}

describe('detectGitRepo', () => {
  let root;
  let relie;
  let relieCore;
  before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-detect-')));
    relie = join(root, 'relie');
    relieCore = join(root, 'relie-core');
    initRepo(relie);
    initRepo(relieCore);
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const pick = async (hint) => basename((await detectGitRepo([relie, relieCore], hint)).repoRoot);

  it('picks relie-core when the hint spells it with a space or other separators', async () => {
    assert.equal(await pick('Goal #161: Relie core - web'), 'relie-core');
    assert.equal(await pick('Relie_Core web'), 'relie-core');
    assert.equal(await pick('wire jobs in relie-core: worker'), 'relie-core');
  });

  it('still picks relie when only relie is named', async () => {
    assert.equal(await pick('Fix the relie cockpit'), 'relie');
  });

  it('does not match a repo name inside a longer word', async () => {
    assert.equal(await pick('reliecore-ish unrelated'), 'relie');
  });
});

describe('chooseBatchRepo', () => {
  const candidates = [
    { name: 'relie', repoRoot: 'C:/repos/relie', baseBranch: 'main' },
    { name: 'relie-core', repoRoot: 'C:/repos/relie-core', baseBranch: 'main' },
  ];

  it('prefers an explicit repoRoot pick over everything else', () => {
    const res = chooseBatchRepo(candidates, { repoRoot: String.raw`c:\repos\relie-core\ `.trim(), repo: 'relie', hintText: 'relie' });
    assert.equal(res.name, 'relie-core');
    assert.equal(res.source, 'selected');
  });

  it('uses the plan-declared repo name before guessing from the title', () => {
    const res = chooseBatchRepo(candidates, { repo: 'Relie-Core', hintText: 'fix relie' });
    assert.equal(res.name, 'relie-core');
    assert.equal(res.source, 'plan');
    assert.equal(res.ambiguous, false);
  });

  it('errors instead of silently falling back when the declared/picked repo is missing', () => {
    assert.match(chooseBatchRepo(candidates, { repo: 'flowmap' }).error, /flowmap.*relie, relie-core/);
    assert.match(chooseBatchRepo(candidates, { repoRoot: 'C:/elsewhere' }).error, /not available/);
  });

  it('flags a default pick among several repos as ambiguous', () => {
    const res = chooseBatchRepo(candidates, { hintText: 'unrelated words' });
    assert.equal(res.source, 'default');
    assert.equal(res.ambiguous, true);
    const single = chooseBatchRepo([candidates[1]], { hintText: '' });
    assert.equal(single.ambiguous, false);
  });
});

describe('linked repos', () => {
  it('matches a workspace link by name or folder, ignoring case and separators', () => {
    const links = [
      { name: 'relie', path: 'C:/repos/relie' },
      { name: 'core', path: String.raw`C:\repos\relie-core\ `.trim() },
      { name: 'Relie Core', path: 'D:/other/rc' },
    ];
    assert.deepEqual(linkedRepoDirs(links, 'relie-core'), [String.raw`C:\repos\relie-core\ `.trim(), 'D:/other/rc']);
    assert.deepEqual(linkedRepoDirs(links, ''), []);
    assert.deepEqual(linkedRepoDirs(links, 'missing'), []);
  });

  it('previews the plan repo from a workspace link when the session has no folders', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-link-')));
    const repo = join(root, 'relie-core');
    initRepo(repo);
    const db = createFixture();
    try {
      createSession(db, { id: 'planner', title: 'Planner', engine: 'claude' });
      db.prepare('INSERT INTO links (name, path, created_at) VALUES (?1, ?2, ?3)').run('relie-core', repo, new Date().toISOString());
      const br = createBatchRunner({ db, runner: {}, workspace: join(root, 'not-a-repo') });
      const preview = await br.previewBatchRepo({ sourceSessionId: 'planner', repo: 'relie-core' });
      assert.equal(preview.error, undefined);
      assert.equal(preview.name, 'relie-core');
      assert.equal(basename(preview.repoRoot), 'relie-core');
      const missing = await br.previewBatchRepo({ sourceSessionId: 'planner', repo: 'unknown-repo' });
      assert.match(String(missing.error ?? ''), /unknown-repo/);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

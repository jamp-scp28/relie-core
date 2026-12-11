import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createPr,
  detectPrProvider,
  findOpenPr,
  parseAzureRemote,
} from '../src/infra/pr-provider.mjs';

function makeTempGitRepo(remoteUrl, remoteName = 'origin') {
  const dir = mkdtempSync(join(tmpdir(), 'relie-pr-provider-'));
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(
    join(dir, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "${remoteName}"]\n\turl = ${remoteUrl}\n`,
  );
  return dir;
}

function makeFakeGh({ listResult = [], createStdout = 'https://github.com/acme/repo/pull/42\n', fail = null } = {}) {
  const calls = [];
  const gh = async (cwd, args) => {
    calls.push({ cwd, args });
    if (fail) throw fail;
    if (args[0] === 'pr' && args[1] === 'list') {
      return { stdout: JSON.stringify(listResult), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'create') {
      return { stdout: createStdout, stderr: '' };
    }
    throw new Error(`Unexpected gh args: ${args.join(' ')}`);
  };
  return { gh, calls };
}

function makeFakeFetch({ ok = true, status = 200, body = {}, textBody = null } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    return {
      ok,
      status,
      json: async () => body,
      text: async () => (textBody != null ? textBody : JSON.stringify(body)),
    };
  };
  return { fetch, calls };
}

describe('detectPrProvider', () => {
  it('detects github for github.com HTTPS and SSH remotes', () => {
    assert.equal(detectPrProvider('https://github.com/acme/relie-core.git'), 'github');
    assert.equal(detectPrProvider('https://user@github.com/acme/relie-core'), 'github');
    assert.equal(detectPrProvider('git@github.com:acme/relie-core.git'), 'github');
    assert.equal(detectPrProvider('ssh://git@github.com:22/acme/relie-core.git'), 'github');
  });

  it('detects azure for dev.azure.com and *.visualstudio.com remotes', () => {
    assert.equal(detectPrProvider('https://dev.azure.com/myorg/myproj/_git/myrepo'), 'azure');
    assert.equal(detectPrProvider('https://myorg@dev.azure.com/myorg/myproj/_git/myrepo'), 'azure');
    assert.equal(detectPrProvider('git@ssh.dev.azure.com:v3/myorg/myproj/myrepo'), 'azure');
    assert.equal(detectPrProvider('ssh://git@ssh.dev.azure.com/v3/myorg/myproj/myrepo'), 'azure');
    assert.equal(detectPrProvider('https://myorg.visualstudio.com/myproj/_git/myrepo'), 'azure');
    assert.equal(detectPrProvider('https://myorg.visualstudio.com/DefaultCollection/myproj/_git/myrepo'), 'azure');
    assert.equal(detectPrProvider('myorg@vs-ssh.visualstudio.com:v3/myorg/myproj/myrepo'), 'azure');
  });

  it('returns null for other hosts, spoofed domains, local paths, and empty values', () => {
    assert.equal(detectPrProvider('https://gitlab.com/acme/repo.git'), null);
    assert.equal(detectPrProvider('https://evil-github.com/acme/repo.git'), null);
    assert.equal(detectPrProvider('https://github.com.evil.com/acme/repo.git'), null);
    assert.equal(detectPrProvider('https://visualstudio.com/myproj/_git/myrepo'), null);
    assert.equal(detectPrProvider('https://notdev.azure.com/myorg/myproj/_git/myrepo'), null);
    assert.equal(detectPrProvider('/tmp/local/repo.git'), null);
    assert.equal(detectPrProvider('C:\\Users\\dev\\repo'), null);
    assert.equal(detectPrProvider(''), null);
    assert.equal(detectPrProvider(null), null);
    assert.equal(detectPrProvider(undefined), null);
  });
});

describe('parseAzureRemote', () => {
  it('parses dev.azure.com HTTPS URLs', () => {
    assert.deepEqual(
      parseAzureRemote('https://dev.azure.com/myorg/myproj/_git/myrepo'),
      { org: 'myorg', project: 'myproj', repo: 'myrepo' },
    );
    assert.deepEqual(
      parseAzureRemote('https://myorg@dev.azure.com/myorg/My%20Project/_git/my%20repo.git'),
      { org: 'myorg', project: 'My Project', repo: 'my repo' },
    );
    assert.deepEqual(
      parseAzureRemote('https://dev.azure.com/myorg/_git/myrepo'),
      { org: 'myorg', project: 'myrepo', repo: 'myrepo' },
    );
  });

  it('parses *.visualstudio.com HTTPS URLs with and without DefaultCollection', () => {
    assert.deepEqual(
      parseAzureRemote('https://myorg.visualstudio.com/myproj/_git/myrepo'),
      { org: 'myorg', project: 'myproj', repo: 'myrepo' },
    );
    assert.deepEqual(
      parseAzureRemote('https://myorg.visualstudio.com/DefaultCollection/myproj/_git/myrepo'),
      { org: 'myorg', project: 'myproj', repo: 'myrepo' },
    );
    assert.deepEqual(
      parseAzureRemote('https://myorg.visualstudio.com/_git/myrepo'),
      { org: 'myorg', project: 'myrepo', repo: 'myrepo' },
    );
  });

  it('parses Azure SSH remotes (ssh.dev.azure.com and vs-ssh.visualstudio.com)', () => {
    assert.deepEqual(
      parseAzureRemote('git@ssh.dev.azure.com:v3/myorg/myproj/myrepo'),
      { org: 'myorg', project: 'myproj', repo: 'myrepo' },
    );
    assert.deepEqual(
      parseAzureRemote('ssh://git@ssh.dev.azure.com:22/v3/myorg/myproj/myrepo.git'),
      { org: 'myorg', project: 'myproj', repo: 'myrepo' },
    );
    assert.deepEqual(
      parseAzureRemote('myorg@vs-ssh.visualstudio.com:v3/myorg/myproj/myrepo'),
      { org: 'myorg', project: 'myproj', repo: 'myrepo' },
    );
    assert.deepEqual(
      parseAzureRemote('ssh://myorg@vs-ssh.visualstudio.com/v3/myorg/myproj/myrepo'),
      { org: 'myorg', project: 'myproj', repo: 'myrepo' },
    );
  });

  it('returns null for non-Azure or incomplete URLs', () => {
    assert.equal(parseAzureRemote('https://github.com/acme/repo.git'), null);
    assert.equal(parseAzureRemote('https://dev.azure.com/myorg/myproj'), null);
    assert.equal(parseAzureRemote(''), null);
    assert.equal(parseAzureRemote(null), null);
  });
});

describe('findOpenPr & createPr (GitHub)', () => {
  it('finds an existing open GitHub PR via gh', async () => {
    const { gh, calls } = makeFakeGh({
      listResult: [{ url: 'https://github.com/acme/repo/pull/19', number: 19 }],
    });

    const pr = await findOpenPr({
      provider: 'github',
      repoRoot: '/fake/repo',
      head: 'feat/my-branch',
      gh,
    });

    assert.deepEqual(pr, { url: 'https://github.com/acme/repo/pull/19', number: 19 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cwd, '/fake/repo');
    assert.deepEqual(calls[0].args, [
      'pr', 'list',
      '--head', 'feat/my-branch',
      '--state', 'open',
      '--json', 'url,number',
    ]);
  });

  it('returns null when no open GitHub PR exists', async () => {
    const { gh } = makeFakeGh({ listResult: [] });
    const pr = await findOpenPr({
      provider: 'github',
      repoRoot: '/fake/repo',
      head: 'feat/none',
      gh,
    });
    assert.equal(pr, null);
  });

  it('creates a GitHub PR (with and without draft) and parses url and number', async () => {
    const { gh, calls } = makeFakeGh({
      createStdout: 'Creating pull request...\nhttps://github.com/acme/repo/pull/88\n',
    });

    const pr = await createPr({
      provider: 'github',
      repoRoot: '/fake/repo',
      head: 'feat/new',
      base: 'main',
      title: 'Add provider',
      body: 'Implements PR provider',
      draft: true,
      gh,
    });

    assert.deepEqual(pr, { url: 'https://github.com/acme/repo/pull/88', number: 88 });
    assert.deepEqual(calls[0].args, [
      'pr', 'create',
      '--base', 'main',
      '--head', 'feat/new',
      '--title', 'Add provider',
      '--body', 'Implements PR provider',
      '--draft',
    ]);

    await createPr({
      provider: 'github',
      repoRoot: '/fake/repo',
      head: 'feat/ready',
      base: 'main',
      title: 'Ready PR',
      body: '',
      draft: false,
      gh,
    });
    assert.equal(calls[1].args.includes('--draft'), false);
  });
});

describe('findOpenPr & createPr (Azure DevOps)', () => {
  it('queries active PRs via Azure REST pullrequests API (api-version=7.1) with Basic PAT auth', async () => {
    const repo = makeTempGitRepo('https://dev.azure.com/contoso/My%20Project/_git/core-app');
    try {
      const { fetch, calls } = makeFakeFetch({
        body: {
          value: [
            {
              pullRequestId: 105,
              url: 'https://dev.azure.com/contoso/guid/_apis/git/repositories/guid/pullRequests/105',
            },
          ],
        },
      });

      const pr = await findOpenPr({
        provider: 'azure',
        repoRoot: repo,
        head: 'feat/azure-pr',
        fetch,
        pat: 'secret-pat-token',
      });

      assert.deepEqual(pr, {
        url: 'https://dev.azure.com/contoso/My%20Project/_git/core-app/pullrequest/105',
        number: 105,
      });
      assert.equal(calls.length, 1);

      const reqUrl = new URL(calls[0].url);
      assert.equal(
        `${reqUrl.origin}${reqUrl.pathname}`,
        'https://dev.azure.com/contoso/My%20Project/_apis/git/repositories/core-app/pullrequests',
      );
      assert.equal(reqUrl.searchParams.get('searchCriteria.sourceRefName'), 'refs/heads/feat/azure-pr');
      assert.equal(reqUrl.searchParams.get('searchCriteria.status'), 'active');
      assert.equal(reqUrl.searchParams.get('api-version'), '7.1');

      assert.equal(calls[0].init.method, 'GET');
      assert.equal(
        calls[0].init.headers.Authorization,
        `Basic ${Buffer.from(':secret-pat-token', 'utf8').toString('base64')}`,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('returns null when Azure returns no active PRs and avoids double refs/heads/ prefix', async () => {
    const repo = makeTempGitRepo('git@ssh.dev.azure.com:v3/contoso/proj/app');
    try {
      const { fetch, calls } = makeFakeFetch({ body: { value: [] } });
      const pr = await findOpenPr({
        provider: 'azure',
        repoRoot: repo,
        head: 'refs/heads/feat/already-prefixed',
        fetch,
        pat: 'pat-123',
      });
      assert.equal(pr, null);
      const reqUrl = new URL(calls[0].url);
      assert.equal(reqUrl.searchParams.get('searchCriteria.sourceRefName'), 'refs/heads/feat/already-prefixed');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('creates an Azure PR via POST pullrequests?api-version=7.1 and returns web url and number', async () => {
    const repo = makeTempGitRepo('https://contoso.visualstudio.com/DefaultCollection/proj/_git/app');
    try {
      const { fetch, calls } = makeFakeFetch({
        status: 201,
        body: {
          pullRequestId: 314,
          url: 'https://dev.azure.com/contoso/guid/_apis/git/repositories/guid/pullRequests/314',
        },
      });

      const pr = await createPr({
        provider: 'azure',
        repoRoot: repo,
        head: 'feat/work',
        base: 'main',
        title: 'Azure PR',
        body: 'Created via REST API',
        draft: true,
        fetch,
        pat: 'my-pat',
      });

      assert.deepEqual(pr, {
        url: 'https://dev.azure.com/contoso/proj/_git/app/pullrequest/314',
        number: 314,
      });
      assert.equal(calls.length, 1);
      assert.equal(
        calls[0].url,
        'https://dev.azure.com/contoso/proj/_apis/git/repositories/app/pullrequests?api-version=7.1',
      );
      assert.equal(calls[0].init.method, 'POST');
      assert.equal(
        calls[0].init.headers.Authorization,
        `Basic ${Buffer.from(':my-pat', 'utf8').toString('base64')}`,
      );
      assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
      assert.deepEqual(JSON.parse(calls[0].init.body), {
        sourceRefName: 'refs/heads/feat/work',
        targetRefName: 'refs/heads/main',
        title: 'Azure PR',
        description: 'Created via REST API',
        isDraft: true,
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('surfaces Azure REST error status and message, and rejects missing PAT', async () => {
    const repo = makeTempGitRepo('https://dev.azure.com/contoso/proj/_git/app');
    try {
      const { fetch } = makeFakeFetch({
        ok: false,
        status: 409,
        body: { message: 'An active pull request for the source and target branch already exists.' },
      });

      await assert.rejects(
        () =>
          createPr({
            provider: 'azure',
            repoRoot: repo,
            head: 'feat/x',
            base: 'main',
            title: 'Dup',
            fetch,
            pat: 'my-pat',
          }),
        /Azure DevOps API error \(409\): An active pull request/,
      );

      await assert.rejects(
        () =>
          findOpenPr({
            provider: 'azure',
            repoRoot: repo,
            head: 'feat/x',
            fetch,
            pat: '',
          }),
        /PAT is required/,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('auto-detects provider from repoRoot git config (including git worktrees)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'relie-pr-wt-'));
    try {
      const mainGit = join(root, 'main', '.git');
      const wtMeta = join(mainGit, 'worktrees', 'wt1');
      const wtDir = join(root, 'wt1');
      mkdirSync(wtMeta, { recursive: true });
      mkdirSync(wtDir, { recursive: true });
      writeFileSync(
        join(mainGit, 'config'),
        '[remote "origin"]\n\turl = https://dev.azure.com/myorg/proj/_git/repo\n',
      );
      writeFileSync(join(wtMeta, 'commondir'), '../..\n');
      writeFileSync(join(wtDir, '.git'), `gitdir: ${wtMeta}\n`);

      const { fetch } = makeFakeFetch({
        body: { value: [{ pullRequestId: 77 }] },
      });

      const pr = await findOpenPr({
        repoRoot: wtDir,
        head: 'feat/wt',
        fetch,
        pat: 'tok',
      });
      assert.deepEqual(pr, {
        url: 'https://dev.azure.com/myorg/proj/_git/repo/pullrequest/77',
        number: 77,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

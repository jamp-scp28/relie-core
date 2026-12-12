import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  formatGoalSignal as formatPrSignal,
  parseArgs as parsePrArgs,
  watchPr,
} from '../plugins/github-pr/tools/pr-watch.mjs';
import {
  formatGoalSignal as formatJiraSignal,
  parseArgs as parseJiraArgs,
  watchJira,
} from '../plugins/jira/tools/jira-watch.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function stubGh(prJson, graphqlPayload) {
  const calls = [];
  const gh = async (cwd, args) => {
    calls.push({ cwd, args });
    if (args[0] === 'pr' && args[1] === 'view') {
      return { stdout: JSON.stringify(prJson), stderr: '' };
    }
    if (args[0] === 'api' && args[1] === 'graphql') {
      return { stdout: JSON.stringify(graphqlPayload), stderr: '' };
    }
    throw new Error(`unexpected gh args: ${args.join(' ')}`);
  };
  gh.calls = calls;
  return gh;
}

function makeThreads(nodes) {
  return { data: { repository: { pullRequest: { reviewThreads: { totalCount: nodes.length, nodes } } } } };
}

describe('pr-watch parseArgs', () => {
  it('parses --repo-root, --pr, and --ticket', () => {
    assert.deepEqual(
      parsePrArgs(['--repo-root', '/repo', '--pr', '12', '--ticket', 'KEY-1']),
      { repoRoot: '/repo', pr: '12', branch: null, ticket: 'KEY-1', help: false },
    );
  });

  it('parses --branch and equals forms', () => {
    assert.deepEqual(
      parsePrArgs(['--repo-root=/repo', '--branch', 'main', '--ticket=KEY-2']),
      { repoRoot: '/repo', pr: null, branch: 'main', ticket: 'KEY-2', help: false },
    );
  });

  it('rejects unknown arguments', () => {
    assert.throws(() => parsePrArgs(['--nope']), /Unknown argument/);
  });
});

describe('pr-watch watchPr', () => {
  it('reports merged, approved, passing, and clear threads', async () => {
    const gh = stubGh(
      {
        number: 42,
        url: 'https://github.com/acme/widgets/pull/42',
        state: 'MERGED',
        title: 'Add watcher',
        headRefName: 'feature/watch',
        headRefOid: 'abc123',
        baseRefName: 'main',
        mergeCommit: { oid: 'merge-sha' },
        reviewDecision: 'APPROVED',
        statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      },
      makeThreads([
        { isResolved: true, comments: { nodes: [{ author: { login: 'alice', __typename: 'User' } }] } },
      ]),
    );

    const signal = await watchPr({ repoRoot: '/repo', pr: 42, ticket: 'PROJ-1', gh });
    assert.deepEqual(signal.met, ['pr-merged:42', 'pr-approved:42', 'checks-passed:42', 'threads-clear:42']);
    assert.deepEqual(signal.prs, [
      {
        repo: 'acme/widgets',
        number: 42,
        url: 'https://github.com/acme/widgets/pull/42',
        branch: 'feature/watch',
        base: 'main',
        ticket: 'PROJ-1',
        state: 'MERGED',
        headSha: 'abc123',
        mergeCommit: 'merge-sha',
        reviewDecision: 'APPROVED',
        checks: { passed: true, total: 1, failed: 0, pending: 0 },
        threads: { open: 0, bot: 0 },
      },
    ]);

    const wrapped = formatPrSignal(signal);
    assert.equal(wrapped, `<goal-signal>${JSON.stringify(signal)}</goal-signal>`);
    assert.ok(wrapped.startsWith('<goal-signal>{"events":'));
  });

  it('resolves by branch, flags bot threads, and reports closed + failing checks', async () => {
    const gh = stubGh(
      {
        number: 7,
        url: 'https://github.com/acme/widgets/pull/7',
        state: 'CLOSED',
        title: 'Closed work',
        headRefName: 'feature/closed',
        headRefOid: 'def456',
        baseRefName: 'main',
        mergeCommit: null,
        reviewDecision: 'CHANGES_REQUESTED',
        statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }],
      },
      makeThreads([
        { isResolved: false, comments: { nodes: [{ author: { login: 'datadog', __typename: 'Bot' } }] } },
        { isResolved: false, comments: { nodes: [{ author: { login: 'code-review', __typename: 'User' } }] } },
        { isResolved: true, comments: { nodes: [{ author: { login: 'bob', __typename: 'User' } }] } },
      ]),
    );

    const signal = await watchPr({ repoRoot: '/repo', branch: 'feature/closed', gh });
    assert.deepEqual(signal.met, ['pr-closed:7']);
    assert.equal(signal.prs[0].state, 'CLOSED');
    assert.equal(signal.prs[0].mergeCommit, null);
    assert.equal(signal.prs[0].reviewDecision, 'CHANGES_REQUESTED');
    assert.equal(signal.prs[0].checks.passed, false);
    assert.equal(signal.prs[0].checks.failed, 1);
    assert.deepEqual(signal.prs[0].threads, { open: 2, bot: 2 });

    // gh pr view was invoked with the branch name.
    const viewCall = gh.calls.find((c) => c.args[0] === 'pr');
    assert.deepEqual(viewCall.args.slice(0, 3), ['pr', 'view', 'feature/closed']);
    // gh api graphql carries the repo owner/name derived from the PR url.
    const gqlCall = gh.calls.find((c) => c.args[0] === 'api');
    assert.ok(gqlCall.args.includes('owner=acme'));
    assert.ok(gqlCall.args.includes('repo=widgets'));
  });

  it('emits checks-passed only when every check passed', async () => {
    const gh = stubGh(
      {
        number: 1,
        url: 'https://github.com/acme/widgets/pull/1',
        state: 'OPEN',
        headRefName: 'feature/pending',
        headRefOid: 'aaa',
        baseRefName: 'main',
        mergeCommit: null,
        reviewDecision: null,
        statusCheckRollup: [
          { name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'lint', status: 'IN_PROGRESS', conclusion: null },
        ],
      },
      makeThreads([]),
    );

    const signal = await watchPr({ repoRoot: '/repo', pr: 1, gh });
    assert.deepEqual(signal.met, ['threads-clear:1']);
    assert.equal(signal.prs[0].checks.passed, false);
    assert.equal(signal.prs[0].checks.pending, 1);
  });

  it('throws a clear error when no PR is found', async () => {
    const gh = async () => ({ stdout: '', stderr: '' });
    await assert.rejects(
      () => watchPr({ repoRoot: '/repo', pr: 99, gh }),
      /No pull request found for 99/,
    );
  });

  it('surfaces GraphQL errors', async () => {
    const gh = async (cwd, args) => {
      if (args[0] === 'pr') {
        return { stdout: JSON.stringify({ number: 5, url: 'https://github.com/acme/widgets/pull/5', state: 'OPEN' }), stderr: '' };
      }
      return { stdout: JSON.stringify({ errors: [{ message: 'boom' }] }), stderr: '' };
    };
    await assert.rejects(() => watchPr({ repoRoot: '/repo', pr: 5, gh }), /GraphQL error/);
  });

  it('validates arguments', async () => {
    const gh = async () => ({ stdout: '', stderr: '' });
    await assert.rejects(() => watchPr({ repoRoot: '', pr: 1, gh }), /--repo-root is required/);
    await assert.rejects(() => watchPr({ repoRoot: '/repo', gh }), /Exactly one of --pr or --branch/);
    await assert.rejects(() => watchPr({ repoRoot: '/repo', pr: 1, branch: 'main', gh }), /Exactly one of --pr or --branch/);
  });
});

describe('jira-watch parseArgs', () => {
  it('parses --key and --workspace', () => {
    assert.deepEqual(parseJiraArgs(['--key', 'PROJ-1']), { key: 'PROJ-1', workspace: null, help: false });
    assert.deepEqual(parseJiraArgs(['--key=PROJ-1', '--workspace', '/ws']), { key: 'PROJ-1', workspace: '/ws', help: false });
  });

  it('rejects unknown arguments', () => {
    assert.throws(() => parseJiraArgs(['--bad']), /Unknown argument/);
  });
});

describe('jira-watch watchJira', () => {
  function writeCreds(workspace, creds) {
    const file = path.join(workspace, 'secrets', 'plugins', 'jira-api.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(creds), 'utf8');
    return file;
  }

  it('reports status and detects a human reply', async () => {
    const workspace = makeTempDir('relie-jira-');
    writeCreds(workspace, { baseUrl: 'https://acme.atlassian.net', email: 'bot@acme.com', apiToken: 'tok' });
    const payload = {
      fields: {
        status: { name: 'In Review' },
        summary: 'Wire watcher',
        comment: {
          comments: [
            { author: { emailAddress: 'bot@acme.com' }, body: 'first' },
            { author: { emailAddress: 'human@acme.com' }, body: 'please review' },
          ],
        },
      },
    };

    let capturedUrl = null;
    let capturedInit = null;
    const fetchFn = async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return { ok: true, status: 200, json: async () => payload, text: async () => '' };
    };

    const signal = await watchJira({ key: 'proj-42', workspace, fetchFn });
    assert.equal(
      capturedUrl,
      'https://acme.atlassian.net/rest/api/3/issue/PROJ-42?fields=status,summary,comment',
    );
    assert.equal(
      capturedInit.headers.Authorization,
      `Basic ${Buffer.from('bot@acme.com:tok').toString('base64')}`,
    );

    assert.deepEqual(signal.met, ['jira-status:PROJ-42=In Review', 'jira-reply:PROJ-42']);
    assert.deepEqual(signal.issues, [
      {
        key: 'PROJ-42',
        url: 'https://acme.atlassian.net/browse/PROJ-42',
        status: 'In Review',
        summary: 'Wire watcher',
        reply: true,
        comments: 2,
      },
    ]);
    assert.equal(formatJiraSignal(signal), `<goal-signal>${JSON.stringify(signal)}</goal-signal>`);
  });

  it('omits jira-reply when only the configured account has commented', async () => {
    const workspace = makeTempDir('relie-jira-');
    writeCreds(workspace, { baseUrl: 'https://acme.atlassian.net', email: 'bot@acme.com', apiToken: 'tok' });
    const payload = {
      fields: {
        status: { name: 'Done' },
        summary: 'x',
        comment: { comments: [{ author: { emailAddress: 'bot@acme.com' } }] },
      },
    };
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => payload, text: async () => '' });

    const signal = await watchJira({ key: 'PROJ-1', workspace, fetchFn });
    assert.deepEqual(signal.met, ['jira-status:PROJ-1=Done']);
    assert.equal(signal.issues[0].reply, false);
  });

  it('throws when credentials are missing', async () => {
    const workspace = makeTempDir('relie-jira-');
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
    await assert.rejects(() => watchJira({ key: 'PROJ-1', workspace, fetchFn }), /Missing Jira credentials/);
  });

  it('surfaces Jira API errors', async () => {
    const workspace = makeTempDir('relie-jira-');
    writeCreds(workspace, { baseUrl: 'https://acme.atlassian.net', email: 'bot@acme.com', apiToken: 'tok' });
    const fetchFn = async () => ({
      ok: false,
      status: 404,
      json: async () => ({}),
      text: async () => JSON.stringify({ errorMessages: ['Issue does not exist'] }),
    });
    await assert.rejects(
      () => watchJira({ key: 'PROJ-1', workspace, fetchFn }),
      /Jira API error \(404\): Issue does not exist/,
    );
  });

  it('requires a key', async () => {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
    await assert.rejects(() => watchJira({ key: '', fetchFn }), /--key is required/);
  });
});

/**
 * github-pr/pr-watch — watch a GitHub pull request and emit a goal signal.
 *
 * Reads the pull request via `gh pr view --json` and its review threads via
 * `gh api graphql`, then prints a single `<goal-signal>` JSON line carrying the
 * PR's merge / approval / check / review-thread state and the met labels the
 * Relie loop consumes (`pr-merged:N`, `pr-approved:N`, `checks-passed:N`,
 * `pr-closed:N`, `threads-clear:N`).
 *
 * `gh` is invoked through `execFile` with no shell.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const execFileAsync = promisify(execFile);

const PR_JSON_FIELDS = [
  'number',
  'url',
  'state',
  'title',
  'headRefName',
  'headRefOid',
  'baseRefName',
  'mergeCommit',
  'reviewDecision',
  'statusCheckRollup',
].join(',');

const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILING_CONCLUSIONS = new Set([
  'FAILURE',
  'CANCELLED',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STALE',
  'STARTUP_FAILURE',
]);

// Review-thread authors treated as bots in addition to GraphQL Bot/Mannequin actors.
const BOT_LOGINS = new Set([
  'datadog',
  'code-review',
  'dependabot',
  'renovate',
  'github-actions',
  'codecov',
  'sonarcloud',
  'snyk',
  'vercel',
  'netlify',
]);

async function defaultGh(cwd, args) {
  try {
    const { stdout, stderr } = await execFileAsync('gh', args, {
      cwd,
      timeout: 120_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout: String(stdout).trim(), stderr: String(stderr).trim() };
  } catch (err) {
    const stderr = String(err?.stderr ?? '').trim();
    const message = err?.message ?? String(err);
    throw new Error(stderr || message || 'gh command failed');
  }
}

function parseJson(text) {
  try {
    return JSON.parse(String(text ?? '').trim() || 'null');
  } catch {
    return null;
  }
}

function repoFromUrl(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  } catch {
    // Fall through to empty string.
  }
  return '';
}

function summarizeChecks(rollup) {
  const items = Array.isArray(rollup) ? rollup : [];
  const total = items.length;
  let failed = 0;
  let pending = 0;
  for (const item of items) {
    const conclusion = item?.conclusion ?? null;
    if (conclusion && FAILING_CONCLUSIONS.has(conclusion)) {
      failed += 1;
    } else if (conclusion && PASSING_CONCLUSIONS.has(conclusion)) {
      // Passed; nothing to add.
    } else {
      pending += 1;
    }
  }
  return { passed: total > 0 && failed === 0 && pending === 0, total, failed, pending };
}

function isBotAuthor(author) {
  if (!author) return false;
  const typename = String(author.__typename ?? '');
  if (typename === 'Bot' || typename === 'Mannequin') return true;
  const login = String(author.login ?? '').trim().toLowerCase();
  if (!login) return false;
  return BOT_LOGINS.has(login.replace(/\[bot\]$/, ''));
}

async function fetchThreads({ gh, repoRoot, repo, number }) {
  const [owner, name] = repo.split('/');
  const query = [
    'query($owner:String!,$repo:String!,$number:Int!){',
    'repository(owner:$owner,name:$repo){',
    'pullRequest(number:$number){',
    'reviewThreads(first:100){totalCount nodes{isResolved comments(first:1){nodes{author{login __typename}}}}}}',
    '}',
    '}',
    '}',
  ].join('');

  const res = await gh(repoRoot, [
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `repo=${name}`,
    '-F',
    `number=${number}`,
  ]);

  const payload = parseJson(res?.stdout);
  if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
    throw new Error(`GitHub GraphQL error: ${JSON.stringify(payload.errors)}`);
  }
  const prNode = payload?.data?.repository?.pullRequest;
  if (!prNode) {
    throw new Error(`GitHub GraphQL returned no pull request #${number} for ${repo}`);
  }
  const nodes = Array.isArray(prNode.reviewThreads?.nodes) ? prNode.reviewThreads.nodes : [];
  const threads = nodes.map((node) => ({
    resolved: node?.isResolved === true,
    author: node?.comments?.nodes?.[0]?.author ?? null,
  }));
  return {
    total: threads.length,
    open: threads.filter((t) => !t.resolved).length,
    bot: threads.filter((t) => isBotAuthor(t.author)).length,
  };
}

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const out = { repoRoot: null, pr: null, branch: null, ticket: null, help: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    if (arg === '--repo-root') {
      out.repoRoot = args[++i];
      continue;
    }
    if (arg.startsWith('--repo-root=')) {
      out.repoRoot = arg.slice('--repo-root='.length);
      continue;
    }
    if (arg === '--pr') {
      out.pr = args[++i];
      continue;
    }
    if (arg.startsWith('--pr=')) {
      out.pr = arg.slice('--pr='.length);
      continue;
    }
    if (arg === '--branch') {
      out.branch = args[++i];
      continue;
    }
    if (arg.startsWith('--branch=')) {
      out.branch = arg.slice('--branch='.length);
      continue;
    }
    if (arg === '--ticket') {
      out.ticket = args[++i];
      continue;
    }
    if (arg.startsWith('--ticket=')) {
      out.ticket = arg.slice('--ticket='.length);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

/**
 * Watches a pull request and returns the goal-signal payload (without the
 * `<goal-signal>` wrapper). `gh` is `(cwd, args) => Promise<{stdout, stderr}>`.
 */
export async function watchPr({
  repoRoot = null,
  pr = null,
  branch = null,
  ticket = null,
  gh = defaultGh,
} = {}) {
  const root = String(repoRoot ?? '').trim();
  if (!root) throw new Error('--repo-root is required');

  const prNumber = pr === null || pr === undefined || pr === '' ? null : String(pr);
  const branchName = branch === null || branch === undefined || branch === '' ? null : String(branch);
  if ((prNumber ? 1 : 0) + (branchName ? 1 : 0) !== 1) {
    throw new Error('Exactly one of --pr or --branch is required');
  }

  const target = prNumber ?? branchName;
  const res = await gh(root, ['pr', 'view', target, '--json', PR_JSON_FIELDS]);
  const data = parseJson(res?.stdout);
  if (!data || typeof data !== 'object' || data.number === null || data.number === undefined) {
    throw new Error(`No pull request found for ${target}`);
  }

  const number = Number(data.number);
  const url = String(data.url ?? '');
  const repo = repoFromUrl(url);
  if (!repo) throw new Error(`Could not determine repository from PR url: ${url || '(empty)'}`);

  const state = String(data.state ?? '');
  const headBranch = String(data.headRefName ?? branchName ?? '');
  const base = String(data.baseRefName ?? '');
  const headSha = String(data.headRefOid ?? '');
  const mergeCommit = data.mergeCommit?.oid ? String(data.mergeCommit.oid) : null;
  const reviewDecision = data.reviewDecision ? String(data.reviewDecision) : null;
  const ticketValue = ticket ? String(ticket) : null;

  const checks = summarizeChecks(data.statusCheckRollup);
  const threads = await fetchThreads({ gh, repoRoot: root, repo, number });

  const met = [];
  if (state === 'MERGED') met.push(`pr-merged:${number}`);
  if (reviewDecision === 'APPROVED') met.push(`pr-approved:${number}`);
  if (checks.passed) met.push(`checks-passed:${number}`);
  if (state === 'CLOSED') met.push(`pr-closed:${number}`);
  if (threads.open === 0) met.push(`threads-clear:${number}`);

  return {
    events: [
      { type: 'pr', number, state, branch: headBranch, base },
      {
        type: 'checks',
        number,
        passed: checks.passed,
        total: checks.total,
        failed: checks.failed,
        pending: checks.pending,
      },
      { type: 'review', number, decision: reviewDecision },
      { type: 'threads', number, open: threads.open, bot: threads.bot, total: threads.total },
    ],
    facts: {
      repo,
      number,
      state,
      branch: headBranch,
      base,
      ticket: ticketValue,
      headSha,
      reviewDecision,
      mergeCommit,
      checksPassed: checks.passed,
      openThreads: threads.open,
      botThreads: threads.bot,
    },
    met,
    prs: [
      {
        repo,
        number,
        url,
        branch: headBranch,
        base,
        ticket: ticketValue,
        state,
        headSha,
        mergeCommit,
        reviewDecision,
        checks: { passed: checks.passed, total: checks.total, failed: checks.failed, pending: checks.pending },
        threads: { open: threads.open, bot: threads.bot },
      },
    ],
  };
}

export function formatGoalSignal(signal) {
  return `<goal-signal>${JSON.stringify(signal)}</goal-signal>`;
}

function isMainModule() {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

function usage() {
  return [
    'usage: pr-watch.mjs --repo-root <path> (--pr <N> | --branch <B>) [--ticket <KEY>]',
    '',
    'Watches a GitHub pull request and prints one <goal-signal> JSON line.',
  ].join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return;
  }
  const signal = await watchPr(opts);
  console.log(formatGoalSignal(signal));
}

if (isMainModule()) {
  main().catch((err) => {
    console.error(`pr-watch: ${err?.message ?? err}`);
    process.exitCode = 1;
  });
}

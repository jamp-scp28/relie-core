import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const AZURE_API_VERSION = '7.1';

/** Runs the GitHub CLI directly (no shell). */
async function defaultGh(cwd, args) {
  const { stdout, stderr } = await execFileAsync('gh', args, {
    cwd,
    windowsHide: false,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 120_000,
  });
  return { stdout: String(stdout).trim(), stderr: String(stderr).trim() };
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Extracts `{ host, path, isSsh }` from HTTPS, `ssh://`, `git://`, or SCP-like git remote URLs.
 * Returns `null` for empty, local filesystem paths, or unparseable values.
 */
function parseRemoteComponents(remoteUrl) {
  const raw = String(remoteUrl ?? '').trim();
  if (!raw) return null;

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    try {
      const parsed = new URL(raw);
      const host = parsed.hostname.toLowerCase();
      if (!host) return null;
      return { host, path: parsed.pathname };
    } catch {
      return null;
    }
  }

  // SCP-like syntax: [user@]host:path (exclude Windows drive letters like C:\foo)
  const scp = /^(?:[^@/\s\\]+@)?([^:/\s\\]+):(.+)$/.exec(raw);
  if (scp) {
    const host = scp[1].toLowerCase();
    const path = scp[2];
    if (host.length === 1 && /^[\\/]/.test(path)) return null;
    return { host, path };
  }

  return null;
}

/**
 * Detects the PR provider for a git remote URL.
 * Returns `'github'` for `github.com`, `'azure'` for `dev.azure.com` (including `ssh.dev.azure.com`)
 * or `*.visualstudio.com`, else `null`.
 * @param {string} remoteUrl
 * @returns {'github' | 'azure' | null}
 */
export function detectPrProvider(remoteUrl) {
  const parsed = parseRemoteComponents(remoteUrl);
  if (!parsed) return null;
  const { host } = parsed;
  if (host === 'github.com') return 'github';
  if (
    host === 'dev.azure.com' ||
    host === 'ssh.dev.azure.com' ||
    (host.endsWith('.visualstudio.com') && host.length > '.visualstudio.com'.length)
  ) {
    return 'azure';
  }
  return null;
}

function stripGitSuffix(name) {
  return name.endsWith('.git') ? name.slice(0, -4) : name;
}

/**
 * Parses an Azure DevOps git remote URL into `{ org, project, repo }`, or `null` if invalid.
 * Supports HTTPS (`dev.azure.com` and `*.visualstudio.com`, with or without `DefaultCollection`)
 * and SSH (`git@ssh.dev.azure.com:v3/...`, `ssh://...`, `*@vs-ssh.visualstudio.com:v3/...`).
 * @param {string} url
 * @returns {{ org: string, project: string, repo: string } | null}
 */
export function parseAzureRemote(url) {
  const parsed = parseRemoteComponents(url);
  if (!parsed) return null;
  const { host, path } = parsed;
  const segments = path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean)
    .map(safeDecode);

  if (segments.length === 0) return null;

  // SSH v3 format: v3/{org}/{project}/{repo}
  if (
    (host === 'ssh.dev.azure.com' || host === 'dev.azure.com' || host === 'vs-ssh.visualstudio.com') &&
    segments[0] === 'v3' &&
    segments.length === 4
  ) {
    const [, org, project, rawRepo] = segments;
    const repo = stripGitSuffix(rawRepo);
    return org && project && repo ? { org, project, repo } : null;
  }

  // Modern HTTPS: https://dev.azure.com/{org}/{project}/_git/{repo} (or {org}/_git/{repo})
  if (host === 'dev.azure.com') {
    if (segments.length === 4 && segments[2] === '_git') {
      const [org, project, , rawRepo] = segments;
      const repo = stripGitSuffix(rawRepo);
      return org && project && repo ? { org, project, repo } : null;
    }
    if (segments.length === 3 && segments[1] === '_git') {
      const [org, , rawRepo] = segments;
      const repo = stripGitSuffix(rawRepo);
      return org && repo ? { org, project: repo, repo } : null;
    }
    return null;
  }

  // Legacy HTTPS: https://{org}.visualstudio.com/[DefaultCollection/][{project}/]_git/{repo}
  if (host.endsWith('.visualstudio.com') && host.length > '.visualstudio.com'.length && host !== 'vs-ssh.visualstudio.com') {
    const org = host.slice(0, -'.visualstudio.com'.length);
    const rest = segments[0]?.toLowerCase() === 'defaultcollection' ? segments.slice(1) : segments;
    if (rest.length === 3 && rest[1] === '_git') {
      const [project, , rawRepo] = rest;
      const repo = stripGitSuffix(rawRepo);
      return org && project && repo ? { org, project, repo } : null;
    }
    if (rest.length === 2 && rest[0] === '_git') {
      const repo = stripGitSuffix(rest[1]);
      return org && repo ? { org, project: repo, repo } : null;
    }
  }

  return null;
}

function resolveGitConfigPath(repoRoot) {
  if (!repoRoot) return null;
  let dir = resolve(repoRoot);
  for (;;) {
    const dotGit = join(dir, '.git');
    if (existsSync(dotGit)) {
      const stat = statSync(dotGit);
      if (stat.isDirectory()) {
        const cfg = join(dotGit, 'config');
        return existsSync(cfg) ? cfg : null;
      }
      if (stat.isFile()) {
        const content = readFileSync(dotGit, 'utf8');
        const match = /^gitdir:\s*(.+)$/im.exec(content);
        if (match) {
          const gitDir = resolve(dir, match[1].trim());
          const commonDirFile = join(gitDir, 'commondir');
          if (existsSync(commonDirFile)) {
            const common = readFileSync(commonDirFile, 'utf8').trim();
            const cfg = join(resolve(gitDir, common), 'config');
            if (existsSync(cfg)) return cfg;
          }
          const cfg = join(gitDir, 'config');
          if (existsSync(cfg)) return cfg;
        }
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function parseGitRemoteUrls(configText) {
  const remotes = new Map();
  let currentRemote = null;
  for (const rawLine of String(configText ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      const m = /^\[remote\s+"([^"]+)"\]$/i.exec(line);
      currentRemote = m ? m[1] : null;
      continue;
    }
    if (!currentRemote) continue;
    const kv = /^url\s*=\s*(.+)$/i.exec(line);
    if (kv) {
      let val = kv[1].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (val) remotes.set(currentRemote, val);
    }
  }
  return remotes;
}

function readRepoRemoteUrl(repoRoot) {
  const configPath = resolveGitConfigPath(repoRoot);
  if (!configPath) return null;
  const remotes = parseGitRemoteUrls(readFileSync(configPath, 'utf8'));
  if (remotes.has('origin')) return remotes.get('origin');
  if (remotes.size === 1) return remotes.values().next().value;
  return null;
}

function firstUrl(text) {
  const m = /https?:\/\/\S+/.exec(String(text ?? ''));
  return m ? m[0] : '';
}

function parseGithubPrNumber(url) {
  const m = /\/pull\/(\d+)/.exec(String(url ?? ''));
  return m ? Number(m[1]) : null;
}

function toRefName(branch) {
  const b = String(branch ?? '').trim();
  if (!b) return '';
  return b.startsWith('refs/heads/') ? b : `refs/heads/${b}`;
}

function basicAuthHeader(pat) {
  const token = String(pat ?? '').trim();
  if (!token) {
    throw new Error('Azure DevOps PAT is required');
  }
  return `Basic ${Buffer.from(`:${token}`, 'utf8').toString('base64')}`;
}

function azurePullRequestsEndpoint({ org, project, repo }) {
  return `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repo)}/pullrequests`;
}

function azurePrWebUrl({ org, project, repo }, pullRequestId) {
  return `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${pullRequestId}`;
}

function extractAzurePrResult(pr, remote) {
  const number = Number(pr?.pullRequestId);
  if (!Number.isFinite(number)) {
    throw new Error('Azure DevOps API response did not include a valid pullRequestId');
  }
  const webLink = pr?._links?.web?.href;
  const rawUrl = typeof pr?.url === 'string' && !pr.url.includes('/_apis/') ? pr.url : '';
  const url = webLink || rawUrl || azurePrWebUrl(remote, number);
  return { url, number };
}

async function readAzureError(res) {
  let detail = '';
  try {
    if (typeof res.text === 'function') {
      const raw = await res.text();
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          detail = parsed?.message || raw;
        } catch {
          detail = raw;
        }
      }
    } else if (typeof res.json === 'function') {
      const parsed = await res.json();
      detail = parsed?.message || JSON.stringify(parsed);
    }
  } catch {
    // Ignore error body parse failures and surface the HTTP status.
  }
  return detail ? `Azure DevOps API error (${res.status}): ${detail}` : `Azure DevOps API error (${res.status})`;
}

function resolveAzureContext(repoRoot, remoteUrl) {
  const resolvedUrl = remoteUrl || readRepoRemoteUrl(repoRoot);
  if (!resolvedUrl) {
    throw new Error(`Could not determine git remote URL for ${repoRoot || '(unknown repo)'}`);
  }
  const parsed = parseAzureRemote(resolvedUrl);
  if (!parsed) {
    throw new Error(`Remote URL is not a valid Azure DevOps repository: ${resolvedUrl}`);
  }
  return parsed;
}

function resolveProvider(provider, repoRoot, remoteUrl) {
  if (provider != null && provider !== '') {
    if (provider !== 'github' && provider !== 'azure') {
      throw new Error(`Unsupported PR provider: ${provider}`);
    }
    return provider;
  }
  const resolvedUrl = remoteUrl || readRepoRemoteUrl(repoRoot);
  const detected = detectPrProvider(resolvedUrl);
  if (!detected) {
    throw new Error(`Unsupported or undetectable PR provider for ${repoRoot || '(unknown repo)'}`);
  }
  return detected;
}

async function azureRequest(url, { method = 'GET', body, fetchFn, pat }) {
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch is required for Azure DevOps PR operations');
  }
  const auth = basicAuthHeader(pat);
  const headers = {
    Authorization: auth,
    Accept: 'application/json',
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetchFn(url, init);
  if (!res.ok) {
    throw new Error(await readAzureError(res));
  }
  return res.json();
}

/**
 * Finds an already-open pull request for `head`.
 * Returns `{ url, number }` if found, or `null` if no open PR exists.
 */
export async function findOpenPr({ provider, repoRoot, remoteUrl, head, gh = defaultGh, fetch: fetchFn = globalThis.fetch, pat } = {}) {
  const headBranch = String(head ?? '').trim();
  if (!headBranch) throw new Error('head branch is required');

  const resolvedProvider = resolveProvider(provider, repoRoot, remoteUrl);

  if (resolvedProvider === 'github') {
    const res = await gh(repoRoot, ['pr', 'list', '--head', headBranch, '--state', 'open', '--json', 'url,number']);
    const list = JSON.parse(res?.stdout || '[]');
    if (!Array.isArray(list) || list.length === 0) return null;
    const pr = list[0];
    const url = String(pr?.url ?? '');
    if (!url) return null;
    const number = Number.isFinite(Number(pr?.number)) ? Number(pr.number) : parseGithubPrNumber(url);
    return { url, number };
  }

  const remote = resolveAzureContext(repoRoot, remoteUrl);
  const params = new URLSearchParams({
    'searchCriteria.sourceRefName': toRefName(headBranch),
    'searchCriteria.status': 'active',
    'api-version': AZURE_API_VERSION,
  });
  const endpoint = `${azurePullRequestsEndpoint(remote)}?${params.toString()}`;
  const data = await azureRequest(endpoint, { method: 'GET', fetchFn, pat });
  const list = Array.isArray(data?.value) ? data.value : [];
  if (list.length === 0) return null;
  return extractAzurePrResult(list[0], remote);
}

/**
 * Creates a pull request on the target provider (`github` or `azure`) and returns `{ url, number }`.
 */
export async function createPr({ provider, repoRoot, remoteUrl, head, base, title, body = '', draft = false, gh = defaultGh, fetch: fetchFn = globalThis.fetch, pat } = {}) {
  const headBranch = String(head ?? '').trim();
  const baseBranch = String(base ?? '').trim();
  const prTitle = String(title ?? '').trim();
  if (!headBranch) throw new Error('head branch is required');
  if (!baseBranch) throw new Error('base branch is required');
  if (!prTitle) throw new Error('title is required');

  const resolvedProvider = resolveProvider(provider, repoRoot, remoteUrl);

  if (resolvedProvider === 'github') {
    const args = [
      'pr', 'create',
      '--base', baseBranch,
      '--head', headBranch,
      '--title', prTitle,
      '--body', String(body ?? ''),
    ];
    if (draft) args.push('--draft');
    const res = await gh(repoRoot, args);
    const url = firstUrl(res?.stdout) || firstUrl(res?.stderr);
    if (!url) {
      throw new Error('gh pr create did not return a pull request URL');
    }
    return { url, number: parseGithubPrNumber(url) };
  }

  const remote = resolveAzureContext(repoRoot, remoteUrl);
  const endpoint = `${azurePullRequestsEndpoint(remote)}?api-version=${AZURE_API_VERSION}`;
  const payload = {
    sourceRefName: toRefName(headBranch),
    targetRefName: toRefName(baseBranch),
    title: prTitle,
    description: String(body ?? ''),
    isDraft: Boolean(draft),
  };
  const pr = await azureRequest(endpoint, { method: 'POST', body: payload, fetchFn, pat });
  return extractAzurePrResult(pr, remote);
}

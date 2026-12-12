/**
 * jira/jira-watch — watch a Jira issue and emit a goal signal.
 *
 * Reads Jira Cloud credentials from `<workspace>/secrets/plugins/jira-api.json`,
 * fetches the issue status and comments from the Jira REST API with `fetch`, and
 * prints a single `<goal-signal>` JSON line carrying the met labels
 * `jira-status:<KEY>=<status>` and `jira-reply:<KEY>`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CREDENTIALS_REL = path.join('secrets', 'plugins', 'jira-api.json');

function parseJson(text) {
  try {
    return JSON.parse(String(text ?? '').trim() || 'null');
  } catch {
    return null;
  }
}

function readCredentials(workspace, readFileSyncFn) {
  const file = path.resolve(workspace, CREDENTIALS_REL);
  let raw;
  try {
    raw = readFileSyncFn(file, 'utf8');
  } catch {
    throw new Error(`Missing Jira credentials file: ${file}`);
  }
  const creds = parseJson(raw);
  const baseUrl = String(creds?.baseUrl ?? '').replace(/\/+$/, '');
  const email = String(creds?.email ?? '');
  const apiToken = String(creds?.apiToken ?? '');
  if (!baseUrl) throw new Error(`Jira credentials missing "baseUrl" (in ${file})`);
  if (!email || !apiToken) throw new Error(`Jira credentials missing "email"/"apiToken" (in ${file})`);
  return { baseUrl, email, apiToken };
}

function basicAuth(email, apiToken) {
  return `Basic ${Buffer.from(`${email}:${apiToken}`, 'utf8').toString('base64')}`;
}

async function readErrorBody(res) {
  try {
    const text = await res.text();
    if (!text) return `HTTP ${res.status}`;
    const parsed = parseJson(text);
    const messages = Array.isArray(parsed?.errorMessages) ? parsed.errorMessages : [];
    if (messages.length > 0) return messages.join('; ');
    if (typeof parsed?.message === 'string') return parsed.message;
    return text;
  } catch {
    return `HTTP ${res.status}`;
  }
}

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const out = { key: null, workspace: null, help: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    if (arg === '--key') {
      out.key = args[++i];
      continue;
    }
    if (arg.startsWith('--key=')) {
      out.key = arg.slice('--key='.length);
      continue;
    }
    if (arg === '--workspace') {
      out.workspace = args[++i];
      continue;
    }
    if (arg.startsWith('--workspace=')) {
      out.workspace = arg.slice('--workspace='.length);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

/**
 * Watches a Jira issue and returns the goal-signal payload (without the
 * `<goal-signal>` wrapper). `fetchFn` is the (injectable) fetch implementation.
 */
export async function watchJira({
  key = null,
  workspace = null,
  fetchFn = globalThis.fetch,
  readFileSyncFn = fs.readFileSync,
} = {}) {
  const issueKey = String(key ?? '').trim().toUpperCase();
  if (!issueKey) throw new Error('--key is required');
  if (typeof fetchFn !== 'function') throw new TypeError('fetch is required');

  const ws = workspace === null || workspace === undefined || workspace === '' ? process.cwd() : workspace;
  const creds = readCredentials(ws, readFileSyncFn);
  const auth = basicAuth(creds.email, creds.apiToken);
  const endpoint = `${creds.baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=status,summary,comment`;

  const res = await fetchFn(endpoint, {
    headers: { Authorization: auth, Accept: 'application/json' },
  });
  if (!res || typeof res.ok !== 'boolean') {
    throw new Error('Jira API fetch did not return a Response');
  }
  if (!res.ok) {
    throw new Error(`Jira API error (${res.status}): ${await readErrorBody(res)}`);
  }
  const data = await res.json();

  const status = String(data?.fields?.status?.name ?? '');
  const summary = String(data?.fields?.summary ?? '');
  const comments = Array.isArray(data?.fields?.comment?.comments)
    ? data.fields.comment.comments
    : [];
  const selfEmail = creds.email.toLowerCase();
  const hasReply = comments.some((c) => {
    const email = String(c?.author?.emailAddress ?? '').toLowerCase();
    return Boolean(email) && email !== selfEmail;
  });

  const url = `${creds.baseUrl}/browse/${encodeURIComponent(issueKey)}`;

  const met = [`jira-status:${issueKey}=${status}`];
  if (hasReply) met.push(`jira-reply:${issueKey}`);

  return {
    events: [
      { type: 'jira', key: issueKey, status, reply: hasReply },
      { type: 'comments', key: issueKey, total: comments.length, reply: hasReply },
    ],
    facts: { key: issueKey, status, reply: hasReply, summary, url },
    met,
    issues: [
      { key: issueKey, url, status, summary, reply: hasReply, comments: comments.length },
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
    'usage: jira-watch.mjs --key <ISSUE-KEY> [--workspace <path>]',
    '',
    'Watches a Jira issue and prints one <goal-signal> JSON line.',
  ].join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return;
  }
  const signal = await watchJira({ key: opts.key, workspace: opts.workspace });
  console.log(formatGoalSignal(signal));
}

if (isMainModule()) {
  main().catch((err) => {
    console.error(`jira-watch: ${err?.message ?? err}`);
    process.exitCode = 1;
  });
}

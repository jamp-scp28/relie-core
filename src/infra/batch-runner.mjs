/**
 * Standalone batch wave runner for `relie-core` (no desktop app required).
 * Manages wave scheduling, concurrency, optional git worktree isolation,
 * cancel/resolve/merge, and batch reviews/fix waves backed by `relie.db`.
 */
import {
  attributeReviewEvidence,
  handleTaskFailure,
  recordTaskAttemptFinish,
  recordTaskAttemptStart,
  recoverWaitingTasks,
  selectLaunchRoute,
} from '../app/adaptive-scheduler.mjs';
import { checkpointTask, scheduleReset } from '../app/recovery.mjs';
import { prepareBrainDelivery } from '../app/brain.mjs';
import { readSourcePlan, withPlan } from '../app/batch-draft.mjs';
import { planFromTurns } from '../domain/batch-plan.mjs';
import { acceptanceSnapshot, evidencePasses, reviewInstructions, taskContext } from '../domain/batch-acceptance.mjs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildBatchWakePrompt, formatTaskCommitMessage, parseReviewResult, proposeBranchName, REVIEW_RESULT_RULE, stackLayout } from '../domain/batches.mjs';
import { mayOpenPr, ticketFromText } from '../domain/goal-prs.mjs';
import { checkDiffAgainstPlan } from '../domain/plan-diff.mjs';
import { BACKGROUND_PROCESS_TIMEOUT_RULE } from '../app/turn-note.mjs';
import { RelieApiError } from './api.mjs';
import {
  createBatchRecord,
  getBatch,
  normalizeAutonomy,
  normalizeFinish,
  insertBatchTask,
  reconcileOrphanedBatches,
  setBatchAutonomy,
  setBatchFinish,
  setBatchLayers,
  setBatchPrUrl,
  updateBatchStatus,
  updateBatchWorktree,
  updateTaskStatus,
} from './db/batches.mjs';
import { createPr as defaultCreatePr, detectPrProvider as defaultDetectPrProvider, findOpenPr as defaultFindOpenPr } from './pr-provider.mjs';
import { selectRouteForTask } from './quota-router.mjs';
import { readProviderSecrets } from './settings.mjs';
import { addEvent, getGoal } from './db/goals.mjs';
import { listGoalPrs, upsertGoalPr } from './db/goal-prs.mjs';
import { recordSessionOrigin } from './db/provenance.mjs';
import { createSession as createSessionDb, getTurns } from './db/sessions.mjs';

const execFileAsync = promisify(execFile);

/** Title prefix that marks a batch task as the resolver session (matches the desktop server). */
const RESOLVER_PREFIX = '[Resolve & Unblock]';
/**
 * Title prefix of the placeholder task recorded when merging the integration branch into the
 * base branch conflicts. It is never launched; it exists so `R` has something to resolve.
 */
const MERGE_PREFIX = '[Merge into base]';
const FAILED_STATUSES = new Set(['failed', 'blocked', 'conflict']);
/** Batch status once a `pr` batch has pushed its branch and opened a pull request (its finished state). */
export const PR_OPEN_STATUS = 'pr_open';
/** Batch statuses after which nothing more runs or lands. */
const FINAL_BATCH_STATUSES = new Set(['merged', 'cancelled', PR_OPEN_STATUS]);

/** Runs the GitHub CLI directly (no shell), the same way git is run. */
async function defaultGh(cwd, args) {
  const { stdout, stderr } = await execFileAsync('gh', args, {
    cwd,
    windowsHide: false,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 120_000,
  });
  return { stdout: String(stdout).trim(), stderr: String(stderr).trim() };
}

function oneLine(text) {
  return String(text ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
}
/**
 * Resolver rounds an `auto` batch may launch on its own before it stops and hands back to you
 * (each failure or merge conflict that needs a resolver uses one round).
 */
export const MAX_AUTO_RESOLVE_ROUNDS = 3;

function taskKind(task) {
  if (task?.taskKind) return task.taskKind;
  const title = String(task?.title ?? '');
  if (title.startsWith(RESOLVER_PREFIX)) return 'resolve';
  if (title.startsWith(MERGE_PREFIX)) return 'merge';
  return 'work';
}

function isResolverTask(task) {
  return taskKind(task) === 'resolve';
}

function isMergeTask(task) {
  return taskKind(task) === 'merge';
}

/**
 * Errors that come from the engine's provider (out of credit, usage or rate limits), not from the
 * task's work. Retrying on the same engine fails the same way, so these need another engine.
 */
const PROVIDER_ERROR_RE =
  /\b(?:402|429)\b|insufficient[_\s-]*(?:balance|credit|quota|funds)|out of (?:usage )?credits|usage limit|hit your [\w\s-]*limit|rate[_\s-]*limit|quota (?:exceeded|reached)|exceeded your (?:current )?quota|credit balance is too low/i;

/** True when a task error looks like a provider failure (credit, usage or rate limit). */
export function isProviderError(text) {
  return PROVIDER_ERROR_RE.test(String(text ?? ''));
}

/** A resolver round that counts toward the auto limit: one a provider failure killed doesn't. */
function isCountedResolverRound(task) {
  return isResolverTask(task) && task.status !== 'skipped';
}

function cleanOverride(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** A `git merge` hit conflicts; the merge was aborted so the checkout is back to its prior state. */
export class MergeConflictError extends Error {
  constructor(files) {
    super(`merge conflicts in ${files.length > 0 ? files.join(', ') : '(unknown files)'}`);
    this.name = 'MergeConflictError';
    this.files = files;
  }
}

/** Commits any leftover resolver edits in the integration worktree (refusing unresolved conflicts). */
async function commitResolverWork(worktreePath, batchId) {
  if (!worktreePath || !existsSync(worktreePath)) return;
  // Unstaged-but-fixed files are fine (`git add` below stages them); only refuse leftover markers.
  const unresolved = (await conflictedFiles(worktreePath)).filter((f) => {
    try {
      return /^(<{7}|>{7})( |$)/m.test(readFileSync(join(worktreePath, f), 'utf8'));
    } catch {
      return false;
    }
  });
  if (unresolved.length > 0) {
    throw new Error(`resolver left unresolved conflicts in ${unresolved.join(', ')}`);
  }
  const { stdout: dirty } = await gitRun(worktreePath, ['status', '--porcelain']);
  if (!dirty && !(await mergeInProgress(worktreePath))) return;
  await gitRun(worktreePath, ['add', '-A']);
  await gitRun(worktreePath, ['commit', '--no-edit', '-m', `relie(batch #${batchId}): resolve batch conflicts and failures`]);
}

export async function gitRun(cwd, args, { raw = false } = {}) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    windowsHide: false,
    timeout: 60000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: raw ? stdout : stdout.trim(), stderr: stderr.trim() };
}

/** Like `gitRun` but returns null instead of throwing. */
async function gitTry(cwd, args) {
  try {
    return await gitRun(cwd, args);
  } catch {
    return null;
  }
}

/** Short, human-readable text for a failed git command (stderr first, not the full command line). */
function gitErrorText(err) {
  const text = String(err?.stderr || err?.stdout || err?.message || err).trim();
  return text.split(/\r?\n/).filter(Boolean).slice(0, 4).join(' ').slice(0, 400);
}

async function mergeInProgress(cwd) {
  return (await gitTry(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) != null;
}

async function conflictedFiles(cwd) {
  const res = await gitTry(cwd, ['diff', '--name-only', '--diff-filter=U']);
  return res?.stdout ? res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
}

/**
 * Runs `git merge <args>` in `cwd`. On conflict the merge is aborted (so the checkout is left exactly
 * as it was) and a `MergeConflictError` listing the conflicted files is thrown. Other failures rethrow.
 */
export async function mergeOrAbort(cwd, args) {
  try {
    await gitRun(cwd, ['merge', ...args]);
  } catch (err) {
    if (await mergeInProgress(cwd)) {
      const files = await conflictedFiles(cwd);
      await gitTry(cwd, ['merge', '--abort']);
      throw new MergeConflictError(files);
    }
    throw err;
  }
}

/** Lowercases and folds every non-alphanumeric run into one space so "Relie core" matches "relie-core". */
function normalizeRepoHint(text) {
  return ` ${String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
}

/** Git repos behind `candidateDirs` (deduped by top-level): `[{ name, repoRoot, baseBranch }]`. */
export async function listRepoCandidates(candidateDirs) {
  const found = [];
  const seen = new Set();
  for (const dir of candidateDirs ?? []) {
    if (!dir || !existsSync(dir)) continue;
    try {
      const { stdout: root } = await gitRun(dir, ['rev-parse', '--show-toplevel']);
      if (!root || seen.has(root.toLowerCase())) continue;
      seen.add(root.toLowerCase());
      const { stdout: branch } = await gitRun(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
      let baseBranch = branch && branch !== 'HEAD' ? branch : '';
      if (!baseBranch) {
        const { stdout: sha } = await gitRun(root, ['rev-parse', '--short', 'HEAD']);
        baseBranch = sha || 'main';
      }
      found.push({ name: basename(root), repoRoot: root, baseBranch });
    } catch {
      // Not a git repo; try next candidate.
    }
  }
  return found;
}

/**
 * Workspace links (`relie link add <name> <path>`) whose name or folder matches the plan's repo,
 * so a plan can target a registered repo even when the session has no folders attached.
 */
export function linkedRepoDirs(links, repo) {
  const want = normalizeRepoHint(repo).trim();
  if (!want) return [];
  return (Array.isArray(links) ? links : [])
    .filter((l) => l?.path && (normalizeRepoHint(l.name).trim() === want
      || normalizeRepoHint(basename(String(l.path).replace(/[\\/]+$/, ''))).trim() === want))
    .map((l) => String(l.path));
}

function sameRepoPath(a, b) {
  const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) !== '' && norm(a) === norm(b);
}

/**
 * Picks the batch's repo from `candidates`. Precedence: explicit `repoRoot` (the UI's pick) >
 * `repo` name (the plan's "Target Repository" / wave-plan `repo`) > a repo name mentioned in
 * `hintText` (longest wins) > the first candidate. `source` says which rule decided; `ambiguous`
 * is true when it was a guess among several repos. An explicit pick that matches nothing returns
 * `error` instead of silently falling back.
 */
export function chooseBatchRepo(candidates, { repoRoot = '', repo = '', hintText = '' } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const names = list.map((c) => c.name).join(', ') || 'none';
  const pick = (c, source, ambiguous = false) => ({
    repoRoot: c.repoRoot,
    baseBranch: c.baseBranch,
    name: c.name,
    source,
    ambiguous,
  });

  const wantRoot = String(repoRoot ?? '').trim();
  if (wantRoot) {
    const hit = list.find((c) => sameRepoPath(c.repoRoot, wantRoot));
    return hit ? pick(hit, 'selected') : { error: `Selected repo ${wantRoot} is not available (found: ${names})` };
  }

  const wantName = normalizeRepoHint(repo).trim();
  if (wantName) {
    const hit = list.find((c) => normalizeRepoHint(c.name).trim() === wantName);
    return hit
      ? pick(hit, 'plan')
      : { error: `Plan targets repo "${String(repo).trim()}" but this session's folders hold: ${names}` };
  }

  if (list.length === 0) return { repoRoot: '', baseBranch: '', name: '', source: 'none', ambiguous: false };

  // Longest mentioned name wins, so "Relie core" picks relie-core over relie. Whole words only.
  const hint = normalizeRepoHint(hintText);
  const scored = list
    .map((c) => {
      const n = normalizeRepoHint(c.name).trim();
      return { c, score: n && hint.includes(` ${n} `) ? n.length : 0 };
    })
    .sort((a, b) => b.score - a.score);
  if (scored[0].score > 0) {
    return pick(scored[0].c, 'title', scored.length > 1 && scored[1].score === scored[0].score);
  }
  return pick(list[0], 'default', list.length > 1);
}

/** Back-compat helper: `{ repoRoot, baseBranch }` guessed from `hintText` among `candidateDirs`. */
export async function detectGitRepo(candidateDirs, hintText = '') {
  const res = chooseBatchRepo(await listRepoCandidates(candidateDirs), { hintText });
  return { repoRoot: res.repoRoot ?? '', baseBranch: res.baseBranch ?? '' };
}

function worktreeRootFor(repoRoot, workspace) {
  if (repoRoot) return join(dirname(repoRoot), '.relie-worktrees');
  if (workspace) return join(workspace, '.relie-worktrees');
  return '';
}

function samePath(a, b) {
  if (!a || !b) return false;
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

async function resolveUniqueBranchName(repoRoot, desired) {
  const valid = await gitTry(repoRoot, ['check-ref-format', '--branch', desired]);
  const base = valid ? desired : 'feature/batch-work';
  const exists = await gitTry(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${base}`]);
  if (!exists) return base;
  for (let suffix = 2; suffix <= 50; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    const taken = await gitTry(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`]);
    if (!taken) return candidate;
  }
  return `${base}-${Date.now()}`;
}

async function setupTaskWorktree(repoRoot, integrationBranch, wtPath, branchName) {
  mkdirSync(dirname(wtPath), { recursive: true });
  await gitRun(repoRoot, ['worktree', 'add', '-b', branchName, wtPath, integrationBranch]);
}

async function syncTaskWorktreeWithIntegration(repoRoot, integrationBranch, task) {
  if (!repoRoot || !integrationBranch || !task.worktreePath || !task.branchName) return;
  if (task.branchName === integrationBranch || !existsSync(task.worktreePath)) return;
  const { stdout: ahead } = await gitRun(repoRoot, [
    'rev-list',
    '--count',
    `${task.branchName}..${integrationBranch}`,
  ]);
  if (Number(ahead) > 0) {
    if (await mergeInProgress(task.worktreePath)) await gitTry(task.worktreePath, ['merge', '--abort']);
    await mergeOrAbort(task.worktreePath, ['--no-edit', integrationBranch]);
  }
}

async function commitAndMergeTask(repoRoot, integrationBranch, task) {
  if (!repoRoot || !task.worktreePath || !task.branchName || !integrationBranch) return;
  if (!existsSync(task.worktreePath)) return;

  const { stdout: dirty } = await gitRun(task.worktreePath, ['status', '--porcelain']);
  if (dirty) {
    await gitRun(task.worktreePath, ['add', '-A']);
    await gitRun(task.worktreePath, ['commit', '-m', formatTaskCommitMessage({ title: task.title, integrationBranch })]);
  }

  if (task.branchName === integrationBranch) return;

  const { stdout: ahead } = await gitRun(repoRoot, [
    'rev-list',
    '--count',
    `${integrationBranch}..${task.branchName}`,
  ]);
  if (Number(ahead) > 0) {
    const intWt = task.integrationWorktree;
    if (!intWt || !existsSync(intWt)) {
      // Previously this silently skipped the merge and still marked the task done, losing its work.
      throw new Error(`integration worktree is missing, so branch ${task.branchName} was not merged`);
    }
    // A merge left half-done by an earlier crash would make every later task merge fail.
    if (await mergeInProgress(intWt)) await gitTry(intWt, ['merge', '--abort']);
    await mergeOrAbort(intWt, ['--no-edit', task.branchName]);
  }
}

function parseBatchId(id) {
  const bid = Number(id);
  if (!Number.isInteger(bid) || bid <= 0) {
    throw new RelieApiError(`Invalid batch id: ${id}`, 400);
  }
  return bid;
}

/**
 * Creates a standalone batch orchestrator backed by `db` and `runner`.
 */
export function createBatchRunner({
  db,
  runner,
  dispatchTurn = null,
  workspace = null,
  nowFn = () => new Date().toISOString(),
  gh = defaultGh,
  fetch = globalThis.fetch,
  pat = null,
  prProvider = null,
  adaptive = undefined,
  maxTaskRetries = 1,
}) {
  const activeBatches = new Set();
  /** `auto` batches with a resolve/merge step in flight (so one settle never starts two). */
  const autoInFlight = new Map();
  /** Per-batch promise chain: parallel tasks that finish together must merge into the integration worktree one at a time. */
  const integrationLocks = new Map();
  /** In-memory retry counters for adaptive single-task recovery (keyed by task.id). */
  const taskRetries = new Map();
  /** In-memory escalated effort overrides for retried tasks (keyed by task.id). */
  const taskEfforts = new Map();

  const detectProviderFn = prProvider?.detectPrProvider ?? defaultDetectPrProvider;
  const findOpenPrFn = prProvider?.findOpenPr ?? defaultFindOpenPr;
  const createPrFn = prProvider?.createPr ?? defaultCreatePr;

  function resolvePat() {
    if (pat != null && String(pat).trim()) return String(pat).trim();
    const fromSecrets = readProviderSecrets(workspace)?.azureDevOpsPat;
    if (typeof fromSecrets === 'string' && fromSecrets.trim()) return fromSecrets.trim();
    return String(process.env.AZURE_DEVOPS_PAT ?? '').trim();
  }

  function hasDeclaredStack(batch) {
    return (batch?.layers ?? []).filter((l) => l && Array.isArray(l.waves) && l.waves.length > 0).length >= 2;
  }

  function isStackedBatch(batch) {
    return normalizeFinish(batch?.finish) === 'stack' || hasDeclaredStack(batch);
  }

  function prRepoName(batch) {
    return (batch?.repoRoot ? basename(batch.repoRoot) : '') || String(batch?.project ?? '').trim();
  }

  function batchTicket(batch) {
    let goal = null;
    if (batch?.goalId != null) {
      try {
        goal = getGoal(db, batch.goalId);
      } catch {
        goal = null;
      }
    }
    return ticketFromText(`${goal?.title ?? ''} ${batch?.title ?? ''}`);
  }

  function formatExistingPrLabel(existing) {
    if (!existing) return 'existing PR';
    if (existing.kind === 'single') {
      const p = existing.pr;
      return p?.url || (p?.number ? `#${p.number}` : p?.branch) || 'existing PR';
    }
    if (existing.kind === 'stack') {
      const first = existing.layers?.[0];
      return first?.url
        || existing.layers?.map((l) => l.url || (l.number ? `#${l.number}` : l.branch)).filter(Boolean).join(', ')
        || 'existing stacked PRs';
    }
    return 'existing PR';
  }

  function checkGoalPrAllowed(batch, { branch = '', stackKey = '' } = {}) {
    const repo = prRepoName(batch);
    if (batch?.goalId == null) return { allowed: true, repo, ticket: '' };
    const ticket = batchTicket(batch);
    const existingPrs = listGoalPrs(db, batch.goalId);
    const gate = mayOpenPr(existingPrs, { repo, ticket, stackKey, branch });
    if (!gate.allowed) {
      const label = formatExistingPrLabel(gate.existing);
      goalNote(batch, `PR already open for ${ticket || repo || `batch #${batch.id}`}: ${label}`);
      if (normalizeAutonomy(batch.autonomy) !== 'auto') {
        wakeOrigin(batch.id);
      }
      throw new RelieApiError(`PR already open: ${label}`, 409);
    }
    return { allowed: true, repo, ticket };
  }

  function resolveBatchLayers(batch) {
    const existingByKey = new Map();
    for (const l of batch?.layers ?? []) {
      if (l.index != null) existingByKey.set(`idx:${l.index}`, l);
      existingByKey.set(`wave:${Number(l.wave)}`, l);
    }
    const layout = stackLayout(batch);
    if (layout.length > 0) {
      return layout.map((l) => {
        const prev = (l.index != null ? existingByKey.get(`idx:${l.index}`) : null) ?? existingByKey.get(`wave:${l.wave}`);
        return {
          ...(l.index != null ? { index: l.index } : {}),
          ...(l.name || prev?.name ? { name: l.name || prev?.name } : {}),
          ...(Array.isArray(l.waves) && l.waves.length > 0 ? { waves: l.waves } : {}),
          wave: l.wave,
          branch: prev?.branch || l.branch,
          base: prev?.base || l.base,
          prUrl: prev?.prUrl ?? '',
          prState: prev?.prState ?? '',
        };
      });
    }
    return [...(batch?.layers ?? [])].sort((a, b) => Number(a.wave) - Number(b.wave));
  }

  /**
   * For stacked batches (`finish === 'stack'` or 2+ declared layers), snapshots each layer's
   * branch at `<int>` whenever every non-skipped task in that layer's waves is done (i.e. when its
   * last wave finishes), and persists the layers via `setBatchLayers`. Never overwrites an already
   * snapshotted layer whose ref already exists.
   */
  async function snapshotCompletedWaves(batchId) {
    const batch = getBatch(db, batchId);
    if (!batch || !isStackedBatch(batch)) return;
    const repo = batch.repoRoot;
    const intBranch = batch.integrationBranch;
    if (!repo || !intBranch || !existsSync(repo)) return;

    const layout = stackLayout(batch);
    if (layout.length === 0) return;

    const existingByKey = new Map();
    for (const l of batch.layers ?? []) {
      if (l.index != null) existingByKey.set(`idx:${l.index}`, l);
      existingByKey.set(`wave:${Number(l.wave)}`, l);
    }
    const tasks = batch.tasks ?? [];
    const doneLayers = [];
    const hasDeclared = layout.some((l) => Array.isArray(l.waves) && l.waves.length > 0);

    for (let i = 0; i < layout.length; i += 1) {
      const layer = layout[i];
      const layerWaves = Array.isArray(layer.waves) && layer.waves.length > 0 ? layer.waves : [layer.wave];
      const layerTasks = tasks.filter(
        (t) => layerWaves.includes(Number(t.wave) || 1) && String(t.status ?? '').trim().toLowerCase() !== 'skipped',
      );
      const layerDone =
        layerTasks.length > 0 &&
        layerTasks.every((t) => {
          const st = String(t.status ?? '').trim().toLowerCase();
          return st === 'done' || st === 'merged';
        });
      if (!layerDone) break;

      const prev = (layer.index != null ? existingByKey.get(`idx:${layer.index}`) : null) ?? existingByKey.get(`wave:${layer.wave}`);
      const refExists = Boolean(await gitTry(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${layer.branch}`]));
      if (!prev?.branch || !refExists) {
        await gitRun(repo, ['branch', '-f', layer.branch, intBranch]);
      }
      doneLayers.push({
        ...(layer.index != null ? { index: layer.index } : {}),
        ...(layer.name || prev?.name ? { name: layer.name || prev?.name } : {}),
        ...(Array.isArray(layer.waves) && layer.waves.length > 0 ? { waves: layer.waves } : {}),
        wave: layer.wave,
        branch: layer.branch,
        base: layer.base,
        prUrl: prev?.prUrl ?? '',
        prState: prev?.prState ?? '',
      });
    }

    if (doneLayers.length > 0) {
      if (hasDeclared && doneLayers.length < layout.length) {
        const remaining = layout.slice(doneLayers.length).map((layer) => {
          const prev = (layer.index != null ? existingByKey.get(`idx:${layer.index}`) : null) ?? existingByKey.get(`wave:${layer.wave}`);
          return {
            ...(layer.index != null ? { index: layer.index } : {}),
            ...(layer.name || prev?.name ? { name: layer.name || prev?.name } : {}),
            ...(Array.isArray(layer.waves) && layer.waves.length > 0 ? { waves: layer.waves } : {}),
            wave: layer.wave,
            branch: prev?.branch ?? '',
            base: prev?.base ?? '',
            prUrl: prev?.prUrl ?? '',
            prState: prev?.prState ?? '',
          };
        });
        setBatchLayers(db, batch.id, [...doneLayers, ...remaining], nowFn());
      } else {
        setBatchLayers(db, batch.id, doneLayers, nowFn());
      }
    }
  }

  function withIntegrationLock(batchId, fn) {
    const prev = integrationLocks.get(batchId) ?? Promise.resolve();
    const run = prev.then(fn);
    const settled = run.catch(() => {});
    integrationLocks.set(batchId, settled);
    settled.then(() => {
      if (integrationLocks.get(batchId) === settled) integrationLocks.delete(batchId);
    });
    return run;
  }

  function requireBatch(id) {
    const bid = parseBatchId(id);
    const batch = getBatch(db, bid);
    if (!batch) {
      throw new RelieApiError(`Batch #${id} not found`, 404);
    }
    return batch;
  }

  function resolveCandidateDirs(body) {
    const dirs = [];
    if (body?.sourceSessionId) {
      try {
        const row = db.prepare('SELECT dirs FROM sessions WHERE id = ?1').get(body.sourceSessionId);
        if (row?.dirs) {
          const parsed = JSON.parse(row.dirs);
          if (Array.isArray(parsed)) dirs.push(...parsed);
        }
      } catch {
        // Ignore malformed dirs JSON.
      }
    }
    if (workspace) dirs.push(workspace);
    return dirs;
  }

  function resolveSessionDirs(batch, task) {
    const dirs = [];
    if (task.worktreePath) {
      dirs.push(task.worktreePath);
      if (workspace && !samePath(workspace, batch.repoRoot) && !dirs.some((d) => samePath(d, workspace))) {
        dirs.push(workspace);
      }
      return dirs;
    }
    if (batch.repoRoot && !dirs.some((d) => samePath(d, batch.repoRoot))) dirs.push(batch.repoRoot);
    if (workspace && !dirs.some((d) => samePath(d, workspace))) dirs.push(workspace);
    return dirs;
  }

  function batchMapNote(batch) {
    if (!batch.repoRoot) return '';
    let map = '';
    if (workspace && !samePath(workspace, batch.repoRoot)) {
      const links = db.prepare('SELECT name, path FROM links ORDER BY name').all();
      for (const link of links) {
        if (!samePath(link.path, batch.repoRoot) || !/^[\p{L}\p{N}_. -]+$/u.test(link.name) || /[. ]$/.test(link.name)) continue;
        const file = join(workspace, 'maps', link.name, 'CODEMAP.md');
        if (existsSync(file)) {
          map = ` Then consult the relevant entries in "${file}".`;
          break;
        }
      }
    }
    return '\n\nBefore exploring, consult ARCHITECTURE.md in this worktree if present.' + map +
      ' Start with the assigned symbols and targeted reads. Verify paths and definitions against this worktree, as prior waves may have changed them. ' +
      'If guidance is missing or stale, search as needed and report corrections. Only the assigned documentation owner edits ARCHITECTURE.md.';
  }

  function isAdaptiveTaskRecovery(batch, task) {
    if (adaptive === false || batch?.preflight?.adaptive === false || task?.adaptive === false) return false;
    return adaptive === true || batch?.preflight?.adaptive === true || task?.adaptive === true;
  }

  function maybeRecoverTask(batch, task, sessionId, errText, doneAt) {
    if (!isAdaptiveTaskRecovery(batch, task) || isResolverTask(task)) return false;
    const priorRetries = taskRetries.get(task.id) ?? 0;
    const nowMs = Date.parse(doneAt) || Date.now();
    const recovery = handleTaskFailure(db, {
      batch,
      task: {
        ...task,
        effort: taskEfforts.get(task.id) ?? task.effort ?? undefined,
      },
      sessionId,
      error: errText,
      maxTaskRetries,
      priorRetries,
      nowMs,
      now: doneAt,
    });
    if (recovery.action === 'switch_route' || recovery.action === 'escalate') {
      taskRetries.set(task.id, priorRetries + 1);
      const nextEngine = recovery.route?.engine ?? task.engine ?? null;
      const nextModel = recovery.route?.model ?? (nextEngine !== task.engine ? null : task.model ?? null);
      if (recovery.route?.effort) taskEfforts.set(task.id, recovery.route.effort);
      db.prepare(
        "UPDATE batch_tasks SET status = 'queued', error = NULL, session_id = NULL, engine = ?1, model = ?2, updated_at = ?3 WHERE id = ?4",
      ).run(nextEngine, nextModel, doneAt, task.id);
      goalNote(
        batch,
        `adaptive recovery for task #${task.id}: ${recovery.action} -> ${nextEngine}${nextModel ? ` (${nextModel})` : ''}${recovery.route?.effort ? ` [${recovery.route.effort}]` : ''}`,
      );
      return true;
    }
    if (recovery.action === 'wait_reset') {
      db.prepare(
        "UPDATE batch_tasks SET status = 'waiting_reset', error = ?1, session_id = NULL, updated_at = ?2 WHERE id = ?3",
      ).run(String(errText ?? '').slice(0, 500), doneAt, task.id);
      goalNote(
        batch,
        `task #${task.id} waiting for quota reset until ${new Date(recovery.resetAt).toISOString()}`,
      );
      return true;
    }
    return false;
  }

  function launchTask(batch, task) {
    const now = nowFn();
    const nowMs = Date.parse(now) || Date.now();
    const taskWithEffort = taskEfforts.has(task.id) ? { ...task, effort: taskEfforts.get(task.id) } : task;
    const useAdaptiveRoute = isAdaptiveTaskRecovery(batch, task)
      ? true
      : (adaptive ?? batch?.preflight?.adaptive ?? task?.adaptive ?? false);
    const route = selectLaunchRoute(db, { batch, task: taskWithEffort, adaptive: useAdaptiveRoute, nowMs, now });

    // Launch zero workers when all eligible routes are exhausted / cooling down.
    if (!route.launchWorker || route.waiting) {
      const resetMs = route.nextResetAt ? route.nextResetAt * 1000 : nowMs + 5 * 60_000;
      const errMsg = `waiting_reset: ${route.reason || 'all eligible routes exhausted'}`;
      const cp = checkpointTask(db, {
        batchId: batch.id,
        taskId: task.id,
        reason: 'waiting_reset',
        route: { engine: route.engine ?? task.engine ?? null, model: route.model ?? task.model ?? null, effort: route.effort ?? null },
        error: errMsg,
        summary: errMsg,
        resetAt: resetMs,
        nowMs,
        now,
      });
      scheduleReset(db, cp.checkpoint.id, { resetAt: resetMs, nowMs, now });
      db.prepare(
        "UPDATE batch_tasks SET status = 'waiting_reset', error = ?1, updated_at = ?2 WHERE id = ?3",
      ).run(errMsg, now, task.id);
      queueMicrotask(() => scheduleNext(batch.id));
      return;
    }

    const sessionId = `sess-${randomUUID()}`;
    const engine = route.engine || task.engine || 'claude';
    const effectiveModel = route.fallbackUsed ? (route.model || null) : (route.model || task.model || null);
    const effectiveEffort = route.effort || taskWithEffort.effort || null;
    const dirs = resolveSessionDirs(batch, task);

    createSessionDb(db, {
      id: sessionId,
      title: task.title || `Batch #${batch.id} task #${task.id}`,
      engine,
      project: batch.project ?? null,
      goalId: batch.goalId ?? null,
      now,
    });
    recordSessionOrigin(db, {
      sessionId,
      origin: isResolverTask(task) ? 'resolver' : 'batch_task',
      batchId: batch.id,
      now,
    });
    if (effectiveModel) {
      db.prepare('UPDATE sessions SET model = ?1 WHERE id = ?2').run(effectiveModel, sessionId);
    }
    if (dirs.length > 0) {
      db.prepare('UPDATE sessions SET dirs = ?1 WHERE id = ?2').run(JSON.stringify(dirs), sessionId);
    }

    updateTaskStatus(db, task.id, 'running', { error: null, sessionId, now });

    const attemptId = `att_${randomUUID()}`;
    const startedMs = Date.now();
    recordTaskAttemptStart(db, {
      batch,
      task: { ...task, engine, model: effectiveModel, effort: effectiveEffort },
      sessionId,
      route,
      attemptId,
      retryCount: taskRetries.get(task.id) ?? 0,
      now,
    });

    const cwd = task.worktreePath && existsSync(task.worktreePath)
      ? task.worktreePath
      : (batch.repoRoot && existsSync(batch.repoRoot) ? batch.repoRoot : workspace);

    let handoffNote = '';
    if (task.wave > 1 && Array.isArray(batch.tasks)) {
      const priorDone = batch.tasks.filter((t) => t.wave < task.wave && t.status === 'done' && t.sessionId);
      const snippets = [];
      for (const prev of priorDone.slice(-5)) {
        const lastReply = getTurns(db, prev.sessionId).filter((t) => t.role === 'assistant').pop()?.text;
        if (lastReply) {
          snippets.push(`### [W${prev.wave}] ${prev.title}\n${lastReply.slice(0, 600)}`);
        }
      }
      if (snippets.length > 0) {
        handoffNote = `\n\nPrior wave findings:\n${snippets.join('\n\n')}`;
      }
    }
    const commitPolicy = batch.integrationBranch
      ? `\n\nCommit policy: commit your finished changes on your task branch (do not merge into ${batch.baseBranch || 'base'} or push).`
      : '';
    const prompt = task.extraContext ? `${task.prompt}\n\n${task.extraContext}` : task.prompt;
    const brain = prepareBrainDelivery(db, { sessionId, prompt: task.prompt, goalId: batch.goalId });
    const taskNote = `${brain.block ? '\n\n' + brain.block : ''}${handoffNote}${commitPolicy}\n\n${BACKGROUND_PROCESS_TIMEOUT_RULE}`;

    const prepare =
      task.wave > 1 &&
      !isResolverTask(task) &&
      batch.repoRoot &&
      batch.integrationBranch &&
      task.worktreePath &&
      existsSync(task.worktreePath)
        ? withIntegrationLock(batch.id, () =>
            syncTaskWorktreeWithIntegration(batch.repoRoot, batch.integrationBranch, task))
        : Promise.resolve();

    prepare
      .then(() =>
        runner.send(sessionId, prompt, {
          ...(cwd ? { cwd } : {}),
          ...(batch.repoRoot ? { repoRoot: batch.repoRoot } : {}),
          ...(effectiveModel ? { model: effectiveModel } : {}),
          onPromptDelivered: brain.onPromptDelivered,
          note: taskNote + batchMapNote(batch),
          dirs,
          author: 'system',
        }))
      .then(async (res) => {
        const doneAt = nowFn();
        const current = db.prepare('SELECT status FROM batch_tasks WHERE id = ?1').get(task.id);
        if (!current || current.status === 'cancelled') return;

        // Some providers emit an idle exit with only a quota notice.
        if (res?.status === 'idle' && !res.stopped) {
          const reply = getTurns(db, sessionId).filter(t => t.role === 'assistant').at(-1)?.text ?? '';
          if (/^\s*(?:⚠\uFE0F?\s*)?Individual quota reached\.\s*Please upgrade your subscription/i.test(reply)) {
            res = { ...res, status: 'error' };
          }
        }
        if (res?.stopped) {
          recordTaskAttemptFinish(db, {
            attemptId,
            sessionId,
            task,
            outcome: 'cancelled',
            accepted: null,
            durationMs: Date.now() - startedMs,
            now: doneAt,
          });
          db.prepare("UPDATE batch_tasks SET status = 'cancelled', updated_at = ?1 WHERE id = ?2").run(doneAt, task.id);
        } else if (res?.status === 'idle' && isResolverTask(task)) {
          try {
            await withIntegrationLock(batch.id, async () => {
              await commitResolverWork(task.worktreePath, batch.id);
              db.prepare("UPDATE batch_tasks SET status = 'done', error = NULL, updated_at = ?1 WHERE id = ?2").run(doneAt, task.id);
              db.prepare(
                "UPDATE batch_tasks SET status = 'done', updated_at = ?1 WHERE batch_id = ?2 AND id != ?3 AND status IN ('failed', 'blocked', 'conflict')",
              ).run(doneAt, batch.id, task.id);
              await snapshotCompletedWaves(batch.id);
            });
            recordTaskAttemptFinish(db, {
              attemptId,
              sessionId,
              task,
              outcome: 'pending',
              accepted: null,
              durationMs: Date.now() - startedMs,
              now: doneAt,
            });
          } catch (commitErr) {
            recordTaskAttemptFinish(db, {
              attemptId,
              sessionId,
              task,
              outcome: 'failed',
              accepted: false,
              durationMs: Date.now() - startedMs,
              now: doneAt,
            });
            db.prepare(
              "UPDATE batch_tasks SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3",
            ).run(`Auto-commit of resolver changes failed: ${commitErr?.message ?? commitErr}`, doneAt, task.id);
          }
        } else if (res?.status === 'idle') {
          try {
            const batchRow = db
              .prepare('SELECT repo_root, base_branch, integration_branch, integration_worktree FROM batches WHERE id = ?1')
              .get(batch.id);
            await withIntegrationLock(batch.id, async () => {
              await commitAndMergeTask(batchRow?.repo_root, batchRow?.integration_branch, {
                ...task,
                integrationWorktree: batchRow?.integration_worktree,
              });
              if (batchRow?.repo_root && batchRow?.base_branch && batchRow?.integration_branch && existsSync(batchRow.repo_root)) {
                const diffRes = await gitTry(batchRow.repo_root, [
                  'diff',
                  '--numstat',
                  `${batchRow.base_branch}...${batchRow.integration_branch}`,
                ]);
                if (diffRes && typeof diffRes.stdout === 'string') {
                  const currentBatch = getBatch(db, batch.id);
                  const declaredOwned = [...new Set(
                    (currentBatch?.tasks ?? []).flatMap((t) => (Array.isArray(t.ownedFiles) ? t.ownedFiles : [])),
                  )];
                  const budget = currentBatch?.budget ?? null;
                  if (declaredOwned.length > 0 || budget != null) {
                    const diffCheck = checkDiffAgainstPlan({
                      numstat: diffRes.stdout,
                      ownedFiles: declaredOwned.length > 0 ? declaredOwned : null,
                      budget,
                    });
                    if (!diffCheck.ok) {
                      const errMsg = `plan_deviation: ${diffCheck.summary}`;
                      recordTaskAttemptFinish(db, {
                        attemptId,
                        sessionId,
                        task,
                        outcome: 'failed',
                        accepted: false,
                        durationMs: Date.now() - startedMs,
                        evidence: { source: 'plan_deviation', summary: diffCheck.summary },
                        now: doneAt,
                      });
                      db.prepare("UPDATE batch_tasks SET status = 'blocked', error = ?1, updated_at = ?2 WHERE id = ?3").run(
                        errMsg,
                        doneAt,
                        task.id,
                      );
                      if (batch.goalId != null) {
                        try {
                          addEvent(db, {
                            goal: batch.goalId,
                            kind: 'plan_deviation',
                            session: sessionId,
                            data: errMsg,
                            now: doneAt,
                          });
                        } catch {
                          // goal_events is optional in older DBs.
                        }
                      }
                      return;
                    }
                  }
                }
              }
              db.prepare("UPDATE batch_tasks SET status = 'done', updated_at = ?1 WHERE id = ?2").run(doneAt, task.id);
              recordTaskAttemptFinish(db, {
                attemptId,
                sessionId,
                task,
                outcome: 'pending',
                accepted: null,
                durationMs: Date.now() - startedMs,
                now: doneAt,
              });
              await snapshotCompletedWaves(batch.id);
            });
          } catch (mergeErr) {
            const isConflict = mergeErr instanceof MergeConflictError;
            recordTaskAttemptFinish(db, {
              attemptId,
              sessionId,
              task,
              outcome: 'failed',
              accepted: false,
              durationMs: Date.now() - startedMs,
              evidence: { source: isConflict ? 'merge_conflict' : 'merge_error' },
              now: doneAt,
            });
            db.prepare(
              'UPDATE batch_tasks SET status = ?1, error = ?2, updated_at = ?3 WHERE id = ?4',
            ).run(
              isConflict ? 'conflict' : 'failed',
              isConflict
                ? `Merge into integration branch ${mergeErr.message}`
                : `Merge into integration branch failed: ${gitErrorText(mergeErr)}`,
              doneAt,
              task.id,
            );
          }
        } else {
          const turns = getTurns(db, sessionId);
          const lastReply = turns.filter((t) => t.role === 'assistant').pop()?.text ?? '';
          // Prefer the runner's failure reason: the last reply may be the agent's own progress text,
          // which hides provider errors (usage limits) from the retry-on-another-engine handback.
          const runnerErr = typeof res?.errorText === 'string' ? res.errorText.trim() : '';
          const lastErr = runnerErr
            ? (lastReply && !lastReply.includes(runnerErr) ? `${runnerErr}\n\nLast reply: ${lastReply}` : runnerErr)
            : lastReply || 'Task exited with error';
          recordTaskAttemptFinish(db, {
            attemptId,
            sessionId,
            task,
            outcome: 'failed',
            accepted: false,
            durationMs: Date.now() - startedMs,
            evidence: { source: 'task_error', error: lastErr.slice(0, 300) },
            now: doneAt,
          });
          if (!maybeRecoverTask(batch, { ...task, engine, model: effectiveModel, effort: effectiveEffort }, sessionId, lastErr, doneAt)) {
            db.prepare(
              "UPDATE batch_tasks SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3",
            ).run(lastErr.slice(0, 500), doneAt, task.id);
          }
        }
      })
      .catch((err) => {
        const doneAt = nowFn();
        const current = db.prepare('SELECT status FROM batch_tasks WHERE id = ?1').get(task.id);
        if (!current || current.status === 'cancelled') return;
        const isConflict = err instanceof MergeConflictError;
        const errText = isConflict
          ? `Merge from integration branch ${err.message}`
          : String(err?.message ?? err).slice(0, 500);
        recordTaskAttemptFinish(db, {
          attemptId,
          sessionId,
          task,
          outcome: 'failed',
          accepted: false,
          durationMs: Date.now() - startedMs,
          evidence: { source: isConflict ? 'merge_conflict' : 'exception', error: errText.slice(0, 300) },
          now: doneAt,
        });
        if (isConflict || !maybeRecoverTask(batch, { ...task, engine, model: effectiveModel, effort: effectiveEffort }, sessionId, errText, doneAt)) {
          db.prepare(
            'UPDATE batch_tasks SET status = ?1, error = ?2, updated_at = ?3 WHERE id = ?4',
          ).run(isConflict ? 'conflict' : 'failed', errText, doneAt, task.id);
        }
      })
      .finally(() => {
        scheduleNext(batch.id);
      });
  }

  /**
   * Wakes the session that started the batch (once per transition into completed/blocked) with
   * a summary prompt. No-op for standalone batches or when the source session no longer exists.
   */
  function wakeOrigin(batchId) {
    try {
      const batch = getBatch(db, batchId);
      const src = batch?.sourceSessionId;
      if (!src || src === 'standalone') return;
      const row = db.prepare('SELECT dirs FROM sessions WHERE id = ?1').get(src);
      if (!row) return;
      let dirs = [];
      try {
        const parsed = row.dirs ? JSON.parse(row.dirs) : [];
        if (Array.isArray(parsed)) dirs = parsed;
      } catch {
        // Ignore malformed dirs JSON.
      }
      if (batch.integrationWorktree && !dirs.some((d) => samePath(d, batch.integrationWorktree))) {
        dirs.push(batch.integrationWorktree);
      }
      const sendWake = typeof dispatchTurn === 'function' ? dispatchTurn : runner.send;
      Promise.resolve()
        .then(() =>
          sendWake(src, buildBatchWakePrompt(batch), {
            dirs,
            ...(batch.integrationWorktree ? { cwd: batch.integrationWorktree } : {}),
            author: 'system',
          }),
        )
        .catch(() => {});
    } catch {
      // Waking the origin session is best-effort.
    }
  }

  function goalNote(batch, text) {
    if (batch?.goalId == null) return;
    try {
      addEvent(db, { goal: batch.goalId, kind: 'note', data: text, now: nowFn() });
    } catch {
      // goal_events is optional in older DBs.
    }
  }

  /**
   * A batch just became `completed` or `blocked`. A `manual` batch wakes its source session (you
   * decide what's next); an `auto` batch moves itself on: it launches a resolver for failures and
   * merge conflicts (up to MAX_AUTO_RESOLVE_ROUNDS) and merges into base once clean. Whenever it
   * can't go on alone it records why on the goal and wakes the source session like a manual batch.
   */
  function settle(batch, status) {
    if (normalizeAutonomy(batch?.autonomy) !== 'auto') {
      wakeOrigin(batch.id);
      return;
    }
    if (autoInFlight.has(batch.id)) return;
    const run = Promise.resolve()
      .then(() => autoAdvance(batch.id, status))
      .catch((err) => {
        goalNote(batch, `auto batch #${batch.id} stopped: ${String(err?.message ?? err).slice(0, 300)}`);
        wakeOrigin(batch.id);
      })
      .finally(() => {
        if (autoInFlight.get(batch.id) === run) autoInFlight.delete(batch.id);
      });
    autoInFlight.set(batch.id, run);
  }

  /** Hands an `auto` batch back to you: a goal note saying why, plus the usual wake. */
  function handBack(batch, reason) {
    goalNote(batch, `auto batch #${batch.id} needs you: ${reason}`);
    wakeOrigin(batch.id);
  }

  async function reviewHead(batch) {
    if (!batch.integrationBranch) return null;
    const cwd = batch.integrationWorktree;
    if (!cwd || !existsSync(cwd)) throw new Error('Missing integration checkout');
    const branch = await gitRun(cwd, ['branch', '--show-current']);
    const dirty = await gitRun(cwd, ['status', '--porcelain']);
    if (branch.stdout !== batch.integrationBranch || dirty.stdout) throw new Error('Review requires a clean integration branch');
    return (await gitRun(cwd, ['rev-parse', 'HEAD'])).stdout;
  }

  async function autoAdvance(batchId, status) {
    const batch = getBatch(db, batchId);
    if (!batch || batch.status !== status) return;
    if (status === 'blocked') {
      const failed = (batch.tasks ?? []).filter((t) => FAILED_STATUSES.has(t.status));
      if (failed.length > 0 && failed.every((t) => isProviderError(t.error))) {
        // A resolver on the same engine would hit the same credit or rate limit, and burn a round.
        handBack(
          batch,
          `${failed.length} task(s) failed on an engine provider error (out of credit or rate limited); ` +
            `relaunch them on another engine: relie batch retry ${batch.id} --engine <claude|agy|codex|deepseek>`,
        );
        return;
      }
      const rounds = (batch.tasks ?? []).filter(isCountedResolverRound).length;
      if (rounds >= MAX_AUTO_RESOLVE_ROUNDS) {
        handBack(batch, `still blocked after ${rounds} resolver round(s)`);
        return;
      }
      goalNote(batch, `auto batch #${batch.id}: resolver round ${rounds + 1}/${MAX_AUTO_RESOLVE_ROUNDS}`);
      await resolveBatch(batch.id);
      return;
    }
    if (status !== 'completed') return;
    if (batch.preflight?.acceptance) {
      const head = await reviewHead(batch);
      const reviewed = await startReview(batch.id, { profile: 'acceptance', wait: true });
      const current = getBatch(db, batch.id);
      if (current.status !== 'completed' || current.autonomy !== 'auto') return;
      if (await reviewHead(current) !== head || current.tasks.length !== batch.tasks.length) {
        handBack(batch, 'Integration changed during review. Review the new changes before landing.');
        return;
      }
      const review = reviewed.review;
      if (review?.verdict !== 'pass') {
        const actionable = review?.status === 'completed' && /RESULT:\s*NEEDS_FIX\s*$/i.test(review.summary);
        if (actionable && !current.tasks.some(t => t.title === 'Fix review findings')) {
          goalNote(batch, 'Acceptance review requested a corrective wave');
          await fixWave(batch.id, { reviewId: review.id });
        } else {
          handBack(batch, 'Acceptance evidence missing or incomplete. See review findings.');
        }
        return;
      }
    }
    const finishMode = normalizeFinish(batch.finish);
    const stacked = isStackedBatch(batch);
    if (finishMode === 'pr' && !stacked) {
      try {
        const res = await openPullRequest(batch.id);
        goalNote(batch, `auto batch #${batch.id} opened PR ${res.prUrl || ''}`.trim());
      } catch (err) {
        // Push or provider failures (no remote, gh missing or signed out, missing PAT) need a person.
        handBack(batch, `PR refused: ${String(err?.message ?? err).slice(0, 300)}`);
      }
      return;
    }
    if (stacked && (finishMode === 'stack' || finishMode === 'pr')) {
      const { remote, provider } = await resolveRemoteAndProvider(batch.repoRoot);
      if ((remote && provider) || finishMode === 'pr') {
        try {
          const res = await openPullRequest(batch.id);
          goalNote(batch, `auto batch #${batch.id} opened stacked PRs ${res.prUrl || ''}`.trim());
        } catch (err) {
          handBack(batch, `stacked PR refused: ${String(err?.message ?? err).slice(0, 300)}`);
        }
        return;
      }
    }
    try {
      await mergeBatch(batch.id);
      goalNote(batch, `auto batch #${batch.id} merged into ${batch.baseBranch || 'base'}`);
    } catch (err) {
      const after = getBatch(db, batch.id);
      // A merge conflict re-blocks the batch with a `[Merge into base]` task: resolve it, then merge again.
      if (after?.status === 'blocked' && (after.tasks ?? []).some((t) => isMergeTask(t) && t.status === 'conflict')) {
        await autoAdvance(batch.id, 'blocked');
        return;
      }
      // Anything else (checkout dirty, not on base, merge already in progress) needs a person.
      handBack(batch, `merge refused: ${String(err?.message ?? err).slice(0, 300)}`);
    }
  }

  function scheduleNext(batchId) {
    if (activeBatches.has(batchId)) return;
    activeBatches.add(batchId);
    try {
      const batch = getBatch(db, batchId);
      if (!batch || FINAL_BATCH_STATUSES.has(batch.status)) return;

      const tasks = batch.tasks ?? [];
      const running = tasks.filter((t) => t.status === 'running');
      const queued = tasks.filter((t) => t.status === 'queued');
      const waitingReset = tasks.filter((t) => t.status === 'waiting_reset');
      const failed = tasks.filter((t) => FAILED_STATUSES.has(t.status));

      // A queued resolver runs alone and takes priority over the "blocked" gate.
      const queuedResolver = queued.find(isResolverTask);
      if (queuedResolver) {
        if (running.length === 0) launchTask(batch, queuedResolver);
        return;
      }
      if (running.some(isResolverTask)) return;

      if (queued.length === 0 && running.length === 0) {
        if (waitingReset.length > 0 && failed.length === 0) {
          updateBatchStatus(db, batchId, 'waiting_reset', nowFn());
          return;
        }
        const nextStatus = failed.length > 0 ? 'blocked' : 'completed';
        if (updateBatchStatus(db, batchId, nextStatus, nowFn())) settle(batch, nextStatus);
        return;
      }

      if (failed.length > 0 && running.length === 0) {
        // Failures stop later waves, but tasks relaunched in or before the failed wave (a partial
        // retry while other failures remain) still run.
        const gateWave = Math.min(...failed.map((t) => Number(t.wave) || 1));
        if (!queued.some((t) => (Number(t.wave) || 1) <= gateWave)) {
          if (updateBatchStatus(db, batchId, 'blocked', nowFn())) settle(batch, 'blocked');
          return;
        }
      }

      if (queued.length === 0) return;

      const activeWave = running.length > 0
        ? Math.min(...running.map((t) => t.wave))
        : Math.min(...queued.map((t) => t.wave));

      const slots = Math.max(1, batch.maxConcurrency) - running.length;
      if (slots <= 0) return;

      const eligible = queued.filter((t) => t.wave <= activeWave).slice(0, slots);
      for (const task of eligible) {
        launchTask(batch, task);
      }
    } finally {
      activeBatches.delete(batchId);
    }
  }

  /** Hint text for repo guessing: title, expected result, and every task's title + prompt. */
  function repoHintText(body) {
    const tasks = Array.isArray(body?.tasks) ? body.tasks : [];
    return [body?.title ?? '', body?.expectedResult ?? '', ...tasks.map((t) => `${t?.title ?? ''} ${t?.prompt ?? ''}`)].join('\n');
  }

  /** The plan-declared repo: `body.repo`, else the repo most tasks name (`task.repo`). */
  function declaredRepo(body) {
    const own = String(body?.repo ?? '').trim();
    if (own) return own;
    const counts = new Map();
    for (const t of Array.isArray(body?.tasks) ? body.tasks : []) {
      const r = String(t?.repo ?? '').trim();
      if (r) counts.set(r, (counts.get(r) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
  }

  async function resolveBatchRepo(body = {}) {
    const candidates = await listRepoCandidates(resolveCandidateDirs(body));
    const explicitRoot = String(body?.repoRoot ?? '').trim();
    // An explicit path outside the session's folders is still fine if it is a git repo.
    if (explicitRoot && !candidates.some((c) => sameRepoPath(c.repoRoot, explicitRoot))) {
      for (const extra of await listRepoCandidates([explicitRoot])) {
        if (!candidates.some((c) => sameRepoPath(c.repoRoot, extra.repoRoot))) candidates.push(extra);
      }
    }
    // A plan naming a repo the session's folders lack can still use a matching workspace link.
    const wanted = declaredRepo(body);
    const wantedNorm = normalizeRepoHint(wanted).trim();
    if (!explicitRoot && wantedNorm && !candidates.some((c) => normalizeRepoHint(c.name).trim() === wantedNorm)) {
      let links = [];
      try {
        links = db.prepare('SELECT name, path FROM links').all();
      } catch {
        // No links table in this database.
      }
      for (const extra of await listRepoCandidates(linkedRepoDirs(links, wanted))) {
        if (!candidates.some((c) => sameRepoPath(c.repoRoot, extra.repoRoot))) candidates.push(extra);
      }
    }
    const choice = chooseBatchRepo(candidates, {
      repoRoot: explicitRoot,
      repo: wanted,
      hintText: repoHintText(body),
    });
    return { ...choice, candidates };
  }

  /** What `startBatch(body)` would branch, without creating anything (for the approval UI). */
  async function previewBatchRepo(body = {}) {
    const res = await resolveBatchRepo(body);
    let review;
    if (body.tasks?.length) {
      try {
        const { acceptance } = prepareLaunch(body);
        if (acceptance) review = acceptance;
      } catch (err) {
        review = { error: err.message };
        if (body.sourceSessionId) {
          const source = readSourcePlan(db, body.sourceSessionId);
          if (source) Object.assign(review, { request: source.request, plan: source.planText });
        }
      }
    }
    return {
      ...(review ? { review } : {}),
      repoRoot: res.repoRoot ?? '',
      name: res.name ?? '',
      baseBranch: res.baseBranch ?? '',
      source: res.source ?? (res.error ? 'error' : 'none'),
      ambiguous: Boolean(res.ambiguous),
      ...(res.error ? { error: res.error } : {}),
      candidates: res.candidates.map(({ name, repoRoot, baseBranch }) => ({ name, repoRoot, baseBranch })),
    };
  }

  function prepareLaunch(body) {
    const source = body.sourceSessionId && body.sourceSessionId !== 'standalone'
      ? getTurns(db, body.sourceSessionId)
      : body.planText ? [{ role: 'assistant', text: body.planText }] : [];
    let plan;
    try {
      plan = planFromTurns(source, { snapshot: true });
    } catch (err) {
      throw new RelieApiError(err.message, 400);
    }
    if (body.planTurnId != null && body.planTurnId !== plan?.planTurnId) {
      throw new RelieApiError('The source plan changed. Reopen the batch and review the updated plan.', 409);
    }
    const targetGoal = plan?.planText.match(/(?:target repository[^\n]*?\bgoal|target goal)\s*:?\s*#(\d+)/i)?.[1];
    if (targetGoal && Number(targetGoal) !== Number(body.goalId)) {
      throw new RelieApiError(`Plan targets goal #${targetGoal}. Launch it under that goal or correct the plan.`, 400);
    }
    if (plan?.rows.length && body.expectedResult?.trim() && body.expectedResult.trim() !== plan.expectedResult) {
      throw new RelieApiError('Expected Result differs from the saved plan. Refresh the draft or revise the plan.', 400);
    }
    const planned = source.some(t => t.role === 'user' && /\/batch-plan\b/i.test(t.text)) || body.planText;
    if (planned && !plan?.rows.length) throw new RelieApiError('Batch plan has no readable task rows', 400);
    if (plan?.layerErrors.length) throw new RelieApiError(plan.layerErrors.join('; '), 400);
    if (plan?.rows.length) body = withPlan(body, plan);
    const tasksInput = Array.isArray(body?.tasks) ? body.tasks : [];
    if (tasksInput.length === 0) {
      throw new RelieApiError('Batch requires at least one task', 400);
    }

    let acceptance = null;
    if (plan?.rows.length) {
      try {
        acceptance = { ...acceptanceSnapshot(plan, tasksInput), planTurnId: plan.planTurnId };
      } catch (err) {
        throw new RelieApiError(err.message, 400);
      }
    }
    return { body, tasksInput, acceptance };
  }

  async function startBatch(input = {}) {
    const { body, tasksInput, acceptance } = prepareLaunch(input);
    const now = nowFn();
    const goalId = body.goalId ?? null;
    const sourceSessionId = body.sourceSessionId ?? 'standalone';
    const maxConcurrency = Math.max(1, Number(body.maxConcurrency) || 3);
    const autonomy = normalizeAutonomy(body.autonomy);
    const finish = normalizeFinish(body.finish);

    let project = body.project ?? null;
    if (!project && goalId != null) {
      const g = db.prepare('SELECT project FROM goals WHERE id = ?1').get(goalId);
      project = g?.project ?? null;
    }
    if (!project && body.sourceSessionId) {
      const s = db.prepare('SELECT project FROM sessions WHERE id = ?1').get(body.sourceSessionId);
      project = s?.project ?? null;
    }

    const title = String(body.title ?? '').trim() || (goalId != null ? `Goal #${goalId} batch` : 'Batch run');
    const expectedResult = String(body.expectedResult ?? '').trim() || null;
    const target = await resolveBatchRepo(body);
    if (target.error) throw new RelieApiError(target.error, 400);
    const { repoRoot, baseBranch } = target;

    const batchId = createBatchRecord(db, {
      goalId,
      sourceSessionId,
      title,
      project,
      repoRoot,
      baseBranch,
      maxConcurrency,
      expectedResult,
      autonomy,
      finish,
      layers: Array.isArray(body.layers) ? body.layers : [],
      budget: body.budget && typeof body.budget === 'object' ? body.budget : null,
      now,
    });
    if (acceptance) {
      db.prepare('UPDATE batches SET preflight_json = ? WHERE id = ?').run(JSON.stringify({ acceptance }), batchId);
    }
    const wtBase = worktreeRootFor(repoRoot, workspace);
    let integrationBranch = '';
    let integrationWorktree = '';

    if (repoRoot && baseBranch && wtBase) {
      const proposedBranch = proposeBranchName({ branch: body.branch, title, goalId });
      integrationBranch = await resolveUniqueBranchName(repoRoot, proposedBranch);
      integrationWorktree = join(wtBase, `batch-${batchId}-int`);
      try {
        await setupTaskWorktree(repoRoot, baseBranch, integrationWorktree, integrationBranch);
        updateBatchWorktree(db, batchId, { integrationBranch, integrationWorktree });
      } catch (err) {
        updateBatchStatus(db, batchId, 'blocked', now);
        throw new RelieApiError(`Failed to create integration worktree: ${gitErrorText(err)}`, 500);
      }
    }

    for (let i = 0; i < tasksInput.length; i += 1) {
      const t = tasksInput[i];
      const wave = Math.max(1, Number(t?.wave) || 1);
      const taskTitle = String(t?.title ?? `Task ${i + 1}`).trim() || `Task ${i + 1}`;
      const prompt = String(t?.prompt ?? taskTitle);
      const resolvedRoute =
        !t?.engine && typeof t?.role === 'string' && t.role
          ? selectRouteForTask({ db, task: { role: t.role, model: t.model } })
          : null;
      const engine = typeof t?.engine === 'string' && t.engine ? t.engine : (resolvedRoute?.engine ?? null);
      const model = typeof t?.model === 'string' && t.model ? t.model : (resolvedRoute?.model || null);

      let worktreePath = '';
      let branchName = '';
      if (repoRoot && integrationBranch && wtBase) {
        branchName = `${integrationBranch}-t${i + 1}`;
        worktreePath = join(wtBase, `batch-${batchId}-t${i + 1}`);
        try {
          await setupTaskWorktree(repoRoot, integrationBranch, worktreePath, branchName);
        } catch (err) {
          updateBatchStatus(db, batchId, 'blocked', now);
          throw new RelieApiError(`Failed to create task worktree for "${taskTitle}": ${gitErrorText(err)}`, 500);
        }
      }

      const ownedFiles = Array.isArray(t?.ownedFiles)
        ? t.ownedFiles.map((f) => String(f ?? '').trim()).filter(Boolean)
        : [];
      const expectedOutcome = String(t?.expectedOutcome ?? '').trim();
      insertBatchTask(db, {
        batchId,
        ord: i,
        wave,
        title: taskTitle,
        prompt,
        engine,
        model,
        role: t?.role,
        difficulty: t?.difficulty,
        complexity: t?.complexity,
        effort: t?.effort,
        reasoningEffort: t?.reasoningEffort,
        enginePin: t?.enginePin,
        modelPin: t?.modelPin,
        pins: t?.pins,
        allowFallback: t?.allowFallback,
        fallback: t?.fallback,
        limits: t?.limits,
        budget: t?.budget,
        worktreePath,
        branchName,
        ownedFiles,
        expectedOutcome,
        extraContext: acceptance ? [t.extraContext, taskContext(acceptance, i, expectedResult)].filter(Boolean).join('\n\n')
          : [t.extraContext, expectedResult, expectedOutcome, t.verification].filter(Boolean).join('\n\n'),
        now,
      });
    }

    if (Array.isArray(body.proposalIdsToConsume) && body.proposalIdsToConsume.length > 0) {
      const del = db.prepare('DELETE FROM proposals WHERE id = ?1');
      for (const pid of body.proposalIdsToConsume) {
        const num = Number(pid);
        if (Number.isInteger(num) && num > 0) del.run(num);
      }
    }

    scheduleNext(batchId);
    const created = getBatch(db, batchId);
    return { ...created, batch: created };
  }

  async function cancelBatch(id) {
    const batch = requireBatch(id);
    const now = nowFn();
    for (const task of batch.tasks ?? []) {
      if (task.status === 'running' && task.sessionId) {
        try {
          runner.stop(task.sessionId);
        } catch {
          // Ignore stop errors for already-exited sessions.
        }
      }
    }
    db.prepare(
      "UPDATE batch_tasks SET status = 'cancelled', updated_at = ?1 WHERE batch_id = ?2 AND status IN ('queued', 'running')",
    ).run(now, batch.id);
    db.prepare("UPDATE batches SET status = 'cancelled', updated_at = ?1 WHERE id = ?2").run(now, batch.id);
    const updated = getBatch(db, batch.id);
    return { ok: true, batch: updated };
  }

  function buildResolverPrompt(batch, { intWt, failedTasks = [], restackOnly = false } = {}) {
    const tasks = batch.tasks ?? [];
    const mergeTask = failedTasks.find(isMergeTask) ?? null;
    const summaryLines = tasks.map((t) => {
      let line = `- [W${t.wave}] #${t.id} (${t.status}) ${t.title}`;
      if (t.branchName && FAILED_STATUSES.has(t.status)) line += ` | branch: \`${t.branchName}\``;
      if (t.error && String(t.error).trim()) line += ` | error: ${String(t.error).trim()}`;
      return line;
    });
    const workDirNote = intWt
      ? `Work inside the integration worktree \`${intWt}\` on branch \`${batch.integrationBranch}\` (base \`${batch.baseBranch}\`).`
      : 'Work in the assigned project directory.';
    const commitNote = batch.integrationBranch
      ? `5. Commit all resolved changes to \`${batch.integrationBranch}\` (do NOT merge into \`${batch.baseBranch}\` yourself — Relie's merge step handles that).`
      : '5. Leave the working tree in a clean, passing state (do NOT push or merge anywhere).';

    const layers = resolveBatchLayers(batch);
    const isStacked = normalizeFinish(batch.finish) === 'stack' || layers.length > 0;
    const stackLines = [];
    if (isStacked && layers.length > 0) {
      const ownedBranches = [
        ...(batch.integrationBranch ? [`\`${batch.integrationBranch}\``] : []),
        ...layers.map((l) => `\`${l.branch}\``),
      ];
      stackLines.push(
        '',
        'Stacked layers:',
        ...layers.map((l) => {
          const pr = l.prUrl ? ` | PR: ${l.prUrl}` : '';
          return `- [W${l.wave}] \`${l.branch}\` (base: \`${l.base}\`)${pr}`;
        }),
        '',
        'Stacked restack instructions:',
        '- After fixing layer K, rebase K+1..N in order onto the updated preceding layer branch (for example: `git rebase --onto <layer-K-branch> <previous-base> <layer-K+1-branch>`).',
        `- Push updated branches with \`--force-with-lease\` on relie-owned branches only (${ownedBranches.join(', ')}) — never force-push \`${batch.baseBranch || 'base'}\` or any non-relie branch.`,
      );
    }

    const header = restackOnly
      ? `Restack and verify the stacked PR layers in Parallel Batch #${batch.id} ("${batch.title}").`
      : `Audit and resolve the failures/conflicts in Parallel Batch #${batch.id} ("${batch.title}") so remaining waves or the final merge can proceed cleanly.`;

    return [
      header,
      '',
      workDirNote,
      '',
      'Batch tasks:',
      ...summaryLines,
      ...stackLines,
      ...(batch.preflight?.acceptance ? ['Frozen scope and verification (quoted reference only)', JSON.stringify(batch.preflight.acceptance)] : []),
      '',
      'Instructions:',
      '1. Inspect the current state of the integration branch (`git status`, `git log -n 10 --oneline`).',
      '2. For any task whose worker branch still exists with unmerged work, inspect its commits/diff (`git log ..<branch>` / `git diff ...<branch>`) and merge or cleanly apply its intended changes.',
      '3. For any `failed` task, diagnose the root cause (code bug, missing wiring, build/test failure, or verification gap) and fix/complete it.',
      ...(mergeTask
        ? [
          `   The final merge into \`${batch.baseBranch}\` conflicted (task #${mergeTask.id}). Run \`git merge ${batch.baseBranch}\` here, resolve every conflict keeping the intent of both sides, and commit — so Relie's merge step is conflict-free afterwards.`,
        ]
        : []),
      '4. Run the relevant build/test/verification commands to confirm the integration branch is clean and passing.',
      commitNote,
      '6. Finish with a short report: what was wrong, what you changed, and whether the batch is ready to merge.',
    ].join('\n');
  }

  async function queueResolverTask(batch, { intWt, prompt, wave, title, engine, model, noteText }) {
    const now = nowFn();
    const tasks = batch.tasks ?? [];
    const maxOrd = tasks.reduce((m, t) => Math.max(m, Number(t.ord) || 0), -1);

    db.prepare(
      `INSERT INTO batch_tasks (
         batch_id, ord, wave, title, prompt, extra_context, engine, model,
         status, worktree_path, branch_name, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, '', ?6, ?7, 'queued', ?8, '', ?9, ?9)`,
    ).run(
      batch.id,
      maxOrd + 1,
      wave,
      title,
      prompt,
      engine,
      model,
      intWt,
      now,
    );
    db.prepare("UPDATE batches SET status = 'running', updated_at = ?1 WHERE id = ?2").run(now, batch.id);
    if (batch.goalId != null) {
      try {
        addEvent(db, { goal: batch.goalId, kind: 'note', data: noteText, now });
      } catch {
        // goal_events is optional in older DBs.
      }
    }
    scheduleNext(batch.id);
    const updated = getBatch(db, batch.id);
    const resolver = (updated?.tasks ?? []).filter(isResolverTask).pop() ?? null;
    return { ok: true, batch: updated, resolverTask: resolver, sessionId: resolver?.sessionId ?? null };
  }

  /**
   * Relaunches a batch's failed work tasks, optionally on another engine/model, in their own
   * worktrees (partial work there is kept). Resolver tasks a provider error killed are skipped so
   * they don't block the batch or use up auto resolver rounds. Merge conflicts aren't retried:
   * they need a resolver (`resolveBatch`).
   * @param {number|string} id
   * @param {{ engine?: string|null, model?: string|null, taskIds?: number[]|null }} [opts]
   */
  async function retryTasks(id, { engine = null, model = null, taskIds = null, allowRunningPeers = false, effort = null } = {}) {
    let batch = requireBatch(id);
    if (FINAL_BATCH_STATUSES.has(batch.status)) {
      throw new RelieApiError(`Batch #${batch.id} is ${batch.status}; nothing to retry`, 409);
    }
    if (!allowRunningPeers && (batch.tasks ?? []).some((t) => t.status === 'running')) {
      throw new RelieApiError('Batch is currently running — wait for it to stop before retrying', 409);
    }
    const wanted = Array.isArray(taskIds) && taskIds.length > 0 ? new Set(taskIds.map(Number)) : null;
    const retryable = (t) => taskKind(t) === 'work' && (t.status === 'failed' || t.status === 'blocked' || t.status === 'waiting_reset');
    if (wanted) {
      for (const tid of wanted) {
        const t = (batch.tasks ?? []).find((x) => x.id === tid);
        if (!t) throw new RelieApiError(`Task #${tid} is not in batch #${batch.id}`, 404);
        if (!retryable(t)) {
          throw new RelieApiError(
            `Task #${tid} is ${t.status}${taskKind(t) !== 'work' ? ` (${taskKind(t)} task)` : ''}; only failed work tasks can be retried`,
            400,
          );
        }
      }
    }
    const targets = (batch.tasks ?? []).filter((t) => retryable(t) && (!wanted || wanted.has(t.id)));
    if (targets.length === 0) {
      throw new RelieApiError('No failed tasks to retry (merge conflicts need a resolver)', 400);
    }

    batch = skipDeadResolvers(batch);
    const pickedEngine = cleanOverride(engine);
    const pickedModel = cleanOverride(model);
    const pickedEffort = cleanOverride(effort);
    const now = nowFn();
    const stmt = db.prepare(
      `UPDATE batch_tasks
       SET status = 'queued', error = NULL, session_id = NULL, engine = ?1, model = ?2, updated_at = ?3
       WHERE id = ?4`,
    );
    for (const t of targets) {
      const nextEngine = pickedEngine ?? t.engine ?? null;
      // A model belongs to its engine: switching engines drops the old model unless one is given.
      const nextModel = pickedModel ?? (pickedEngine && pickedEngine !== t.engine ? null : t.model ?? null);
      if (pickedEffort) taskEfforts.set(t.id, pickedEffort);
      stmt.run(nextEngine, nextModel, now, t.id);
    }
    db.prepare("UPDATE batches SET status = 'running', updated_at = ?1 WHERE id = ?2").run(now, batch.id);
    const route = pickedEngine ? ` on ${pickedEngine}${pickedModel ? ` (${pickedModel})` : ''}` : '';
    goalNote(batch, `retrying ${targets.length} failed task(s) in batch #${batch.id}${route}`);
    scheduleNext(batch.id);
    return { ok: true, batch: getBatch(db, batch.id), retried: targets.map((t) => t.id) };
  }

  /**
   * Spawns a "[Resolve & Unblock]" agent session (as a batch task) that audits and fixes the
   * batch's failed/conflicted tasks inside the integration worktree. When it finishes cleanly,
   * its changes are committed to the integration branch, the failed tasks are marked done, and
   * remaining waves continue — after which the batch can be merged, reviewed or fixed.
   */
  /**
   * Marks failed resolver tasks that a provider error killed as `skipped`: they did no work, so they
   * neither block the batch nor count as a resolver round. Returns the batch, re-read when changed.
   */
  function skipDeadResolvers(batch) {
    const dead = (batch.tasks ?? []).filter(
      (t) => isResolverTask(t) && FAILED_STATUSES.has(t.status) && isProviderError(t.error),
    );
    if (dead.length === 0) return batch;
    const now = nowFn();
    const stmt = db.prepare("UPDATE batch_tasks SET status = 'skipped', updated_at = ?1 WHERE id = ?2");
    for (const t of dead) stmt.run(now, t.id);
    return getBatch(db, batch.id);
  }

  async function resolveBatch(id, { engine: engineOverride = null, model: modelOverride = null } = {}) {
    let batch = requireBatch(id);
    if (batch.tasks?.some((t) => t.status === 'running')) {
      throw new RelieApiError('Batch is currently running — wait for it to stop before resolving', 409);
    }
    batch = skipDeadResolvers(batch);
    const tasks = batch.tasks ?? [];
    if (tasks.some((t) => t.status === 'running')) {
      throw new RelieApiError('Batch is currently running — wait for it to stop before resolving', 409);
    }
    if (tasks.some((t) => isResolverTask(t) && t.status === 'queued')) {
      throw new RelieApiError('A resolver is already queued for this batch', 409);
    }
    const failedTasks = tasks.filter((t) => FAILED_STATUSES.has(t.status));
    if (failedTasks.length === 0) {
      throw new RelieApiError('No failed or conflicted tasks to resolve', 400);
    }

    const intWt = await ensureIntegrationWorktree(batch);
    const prompt = buildResolverPrompt(batch, { intWt, failedTasks, restackOnly: false });
    const resolverWave = Math.min(...failedTasks.map((t) => Number(t.wave) || 1));
    const execTasks = tasks.filter((t) => !isMergeTask(t));
    const pickedEngine = cleanOverride(engineOverride);
    const engine = pickedEngine
      || failedTasks.find((t) => t.engine)?.engine || execTasks.find((t) => t.engine)?.engine || null;
    // A model belongs to its engine: picking another engine drops the old task's model.
    const model = cleanOverride(modelOverride)
      || (pickedEngine ? null : failedTasks.find((t) => t.model)?.model || execTasks.find((t) => t.model)?.model || null);

    return queueResolverTask(batch, {
      intWt,
      prompt,
      wave: resolverWave,
      title: `${RESOLVER_PREFIX} Audit and resolve batch #${batch.id} issues`,
      engine,
      model,
      noteText: `started resolver for batch #${batch.id}${pickedEngine ? ` on ${pickedEngine}${model ? ` (${model})` : ''}` : ''}`,
    });
  }

  /**
   * Queues the resolver with stacked layer information and restack instructions (fix layer K,
   * rebase K+1..N in order, and push with `--force-with-lease` on relie-owned branches only).
   */
  async function restackBatch(id) {
    const batch = requireBatch(id);
    if (batch.status === 'merged' || batch.status === 'cancelled') {
      throw new RelieApiError(`Batch #${batch.id} is ${batch.status}`, 409);
    }
    const tasks = batch.tasks ?? [];
    if (tasks.some((t) => t.status === 'running')) {
      throw new RelieApiError('Batch is currently running — wait for it to stop before restacking', 409);
    }
    if (tasks.some((t) => isResolverTask(t) && t.status === 'queued')) {
      throw new RelieApiError('A resolver is already queued for this batch', 409);
    }
    const layers = resolveBatchLayers(batch);
    if (layers.length === 0 || (normalizeFinish(batch.finish) !== 'stack' && (batch.layers ?? []).length === 0)) {
      throw new RelieApiError(`Batch #${batch.id} has no stacked layers to restack`, 400);
    }

    const intWt = await ensureIntegrationWorktree(batch);
    const failedTasks = tasks.filter((t) => FAILED_STATUSES.has(t.status));
    const prompt = buildResolverPrompt(batch, { intWt, failedTasks, restackOnly: true });
    const execTasks = tasks.filter((t) => !isMergeTask(t));
    const engine = execTasks.find((t) => t.engine)?.engine || null;
    const model = execTasks.find((t) => t.model)?.model || null;

    return queueResolverTask(batch, {
      intWt,
      prompt,
      wave: layers[0]?.wave ?? 1,
      title: `${RESOLVER_PREFIX} Restack batch #${batch.id} layers`,
      engine,
      model,
      noteText: `started restack resolver for batch #${batch.id}`,
    });
  }

  /**
   * Returns a usable integration worktree path for `batch` (re-attaching it if it was deleted) with
   * no half-finished merge in it, or '' when the batch has no git integration branch.
   */
  async function ensureIntegrationWorktree(batch) {
    const repo = batch.repoRoot;
    const branch = batch.integrationBranch;
    let intWt = batch.integrationWorktree && existsSync(batch.integrationWorktree) ? batch.integrationWorktree : '';
    if (!intWt && repo && branch && existsSync(repo)) {
      const path = batch.integrationWorktree || join(worktreeRootFor(repo, workspace), `batch-${batch.id}-int`);
      await gitTry(repo, ['worktree', 'prune']);
      if (!existsSync(path) && (await gitTry(repo, ['worktree', 'add', path, branch]))) {
        intWt = path;
        db.prepare('UPDATE batches SET integration_worktree = ?1, updated_at = ?2 WHERE id = ?3').run(path, nowFn(), batch.id);
      }
    }
    if (intWt && (await mergeInProgress(intWt))) await gitTry(intWt, ['merge', '--abort']);
    return intWt;
  }

  /** Records (or refreshes) the `[Merge into base]` conflict task so `R` can resolve it, and blocks the batch. */
  function recordMergeConflict(batch, files) {
    const now = nowFn();
    const tasks = batch.tasks ?? [];
    const error = `Merging ${batch.integrationBranch} into ${batch.baseBranch} conflicts in: ${files.length > 0 ? files.join(', ') : '(unknown files)'}`;
    const existing = tasks.find(isMergeTask);
    if (existing) {
      db.prepare("UPDATE batch_tasks SET status = 'conflict', error = ?1, updated_at = ?2 WHERE id = ?3").run(error, now, existing.id);
    } else {
      const maxWave = tasks.reduce((m, t) => Math.max(m, Number(t.wave) || 1), 1);
      const maxOrd = tasks.reduce((m, t) => Math.max(m, Number(t.ord) || 0), -1);
      db.prepare(
        `INSERT INTO batch_tasks (
           batch_id, ord, wave, title, prompt, extra_context, engine, model,
           status, error, worktree_path, branch_name, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, '', NULL, NULL, 'conflict', ?6, '', '', ?7, ?7)`,
      ).run(
        batch.id,
        maxOrd + 1,
        maxWave,
        `${MERGE_PREFIX} ${batch.integrationBranch} → ${batch.baseBranch}`,
        `Merge ${batch.integrationBranch} into ${batch.baseBranch}`,
        error,
        now,
      );
    }
    db.prepare("UPDATE batches SET status = 'blocked', updated_at = ?1 WHERE id = ?2").run(now, batch.id);
    if (batch.goalId != null) {
      try {
        addEvent(db, { goal: batch.goalId, kind: 'note', data: `batch #${batch.id} merge conflict: ${error}`, now });
      } catch {
        // goal_events is optional in older DBs.
      }
    }
  }

  /**
   * Removes the batch's worktrees and merged branches after a successful merge. Uses the
   * non-forcing git commands, so a worktree with uncommitted files or a branch with unmerged
   * commits is kept rather than lost.
   */
  async function cleanupBatchWorktrees(batch) {
    const repo = batch.repoRoot;
    const paths = new Set((batch.tasks ?? []).map((t) => t.worktreePath).filter(Boolean));
    if (batch.integrationWorktree) paths.add(batch.integrationWorktree);
    for (const p of paths) {
      if (existsSync(p)) await gitTry(repo, ['worktree', 'remove', p]);
    }
    await gitTry(repo, ['worktree', 'prune']);
    for (const t of batch.tasks ?? []) {
      if (t.branchName) await gitTry(repo, ['branch', '-d', t.branchName]);
    }
    if (isStackedBatch(batch)) {
      for (const layer of resolveBatchLayers(batch)) {
        if (layer.branch) await gitTry(repo, ['branch', '-d', layer.branch]);
      }
    }
    if (batch.integrationBranch && batch.integrationBranch.startsWith('relie/')) {
      await gitTry(repo, ['branch', '-d', batch.integrationBranch]);
    }
    if (!batch.integrationWorktree || !existsSync(batch.integrationWorktree)) {
      db.prepare("UPDATE batches SET integration_worktree = '' WHERE id = ?1").run(batch.id);
    }
  }

  /**
   * Merges the integration branch into the base branch in the main checkout. Refuses up front when
   * the batch is unfinished or the checkout isn't safe to merge into; on a conflict the merge is
   * aborted (checkout untouched) and a `[Merge into base]` conflict task is recorded for `R`.
   */
  /** Throws unless `batch` is finished, clean and not already landed (shared by merge and PR). */
  /**
   * Acceptance gate: a batch launched with acceptance criteria lands only after its newest acceptance
   * review finished with a pass and no task finished after that review (merge-into-base tasks aside).
   * Returns { ok: true } or { ok: false, reason }.
   */
  function acceptanceGate(batch) {
    if (!batch?.preflight?.acceptance) return { ok: true };
    const reviews = (batch.reviews ?? []).filter((r) => r.profile === 'acceptance').sort((a, b) => a.id - b.id);
    const last = reviews.at(-1);
    if (!last) return { ok: false, reason: 'no acceptance review has run' };
    if (last.status !== 'completed') return { ok: false, reason: `acceptance review #${last.id} did not finish (${last.status})` };
    if (last.verdict !== 'pass') return { ok: false, reason: `acceptance review #${last.id} returned ${last.verdict || 'no verdict'}` };
    if (!evidencePasses(batch.preflight.acceptance, last.summary)) {
      return { ok: false, reason: 'missing requirement or task evidence. Replan if the snapshot has no requirements' };
    }
    const reviewedAt = String(last.updatedAt ?? last.createdAt ?? '');
    const later = (batch.tasks ?? []).filter((t) => !isMergeTask(t) && String(t.updatedAt ?? '') > reviewedAt && t.status !== 'skipped');
    if (later.length > 0) {
      return { ok: false, reason: `${later.length} task(s) changed after acceptance review #${last.id} passed` };
    }
    return { ok: true };
  }

  async function assertReadyToLand(batch, verb) {
    const tasks = batch.tasks ?? [];
    if (batch.status === 'merged') {
      throw new RelieApiError(`Batch #${batch.id} is already merged`, 409);
    }
    if (batch.status === PR_OPEN_STATUS) {
      throw new RelieApiError(`Batch #${batch.id} already has a pull request open${batch.prUrl ? `: ${batch.prUrl}` : ''}`, 409);
    }
    if (batch.status === 'cancelled') {
      throw new RelieApiError(`Batch #${batch.id} is cancelled`, 409);
    }
    if (tasks.some((t) => t.status === 'running' || t.status === 'queued')) {
      throw new RelieApiError(`Batch #${batch.id} still has running or queued tasks — wait for it to finish before ${verb}`, 409);
    }
    const open = tasks.filter((t) => FAILED_STATUSES.has(t.status) && !isMergeTask(t));
    if (open.length > 0) {
      throw new RelieApiError(
        `Batch #${batch.id} has ${open.length} failed/conflicted task(s) — press R to resolve them before ${verb}`,
        409,
      );
    }
    const gate = acceptanceGate(batch);
    if (!gate.ok) {
      throw new RelieApiError(
        `Batch #${batch.id} can't land: ${gate.reason}. Fix it (relie batch fix ${batch.id} --engine <e>) and ` +
          `re-run acceptance (relie batch review ${batch.id} --profile acceptance). Planned batches require passing evidence.`,
        409,
      );
    }
    if (batch.preflight?.acceptance && batch.integrationBranch) {
      const review = batch.reviews.filter(r => r.profile === 'acceptance').sort((a, b) => b.id - a.id)[0];
      const head = await reviewHead(batch);
      let reviewedHead;
      try { reviewedHead = JSON.parse(review.resultJson)?.head; } catch { /* legacy review */ }
      if (!head || reviewedHead !== head) {
        throw new RelieApiError('Integration commit has no matching acceptance review. Re-run acceptance.', 409);
      }
    }
  }

  async function mergeBatch(id) {
    const batch = requireBatch(id);
    await assertReadyToLand(batch, 'merging');

    const repo = batch.repoRoot;
    const base = batch.baseBranch;
    const intBranch = batch.integrationBranch;
    if (repo && intBranch && base && existsSync(repo)) {
      if (await mergeInProgress(repo)) {
        throw new RelieApiError(
          `${repo} already has a merge in progress — finish it (git commit) or abort it (git merge --abort), then merge again`,
          409,
        );
      }
      const cur = (await gitTry(repo, ['rev-parse', '--abbrev-ref', 'HEAD']))?.stdout ?? '';
      if (cur !== base) {
        throw new RelieApiError(`${repo} is on '${cur || 'unknown'}', not '${base}' — check out ${base}, then merge again`, 409);
      }
      const dirty = (await gitTry(repo, ['status', '--porcelain', '--untracked-files=no']))?.stdout ?? '';
      if (dirty) {
        throw new RelieApiError(`${repo} has uncommitted changes — commit or stash them, then merge again`, 409);
      }

      try {
        if (isStackedBatch(batch)) {
          const layers = resolveBatchLayers(batch);
          const layerBranches = [];
          for (const layer of layers) {
            if (layer.branch && (await gitTry(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${layer.branch}`]))) {
              layerBranches.push(layer);
            }
          }
          if (layerBranches.length > 0) {
            for (const layer of layerBranches) {
              const ahead = Number((await gitTry(repo, ['rev-list', '--count', `${base}..${layer.branch}`]))?.stdout ?? 0);
              if (ahead > 0) {
                await mergeOrAbort(repo, ['--no-ff', '-m', `Merge batch #${batch.id} wave ${layer.wave} (${batch.title}) into ${base}`, layer.branch]);
              }
            }
          } else {
            await mergeOrAbort(repo, ['--no-ff', '-m', `Merge batch #${batch.id} (${batch.title}) into ${base}`, intBranch]);
          }
        } else {
          await mergeOrAbort(repo, ['--no-ff', '-m', `Merge batch #${batch.id} (${batch.title}) into ${base}`, intBranch]);
        }
      } catch (err) {
        if (err instanceof MergeConflictError) {
          recordMergeConflict(batch, err.files);
          throw new RelieApiError(
            `Merging batch #${batch.id} into ${base} ${err.message}. Your checkout was left untouched — press R to launch a resolver, then M again.`,
            409,
          );
        }
        throw new RelieApiError(`Merge failed: ${gitErrorText(err)}`, 409);
      }
      await cleanupBatchWorktrees(batch);
    }

    const now = nowFn();
    db.prepare(
      "UPDATE batch_tasks SET status = 'done', error = NULL, updated_at = ?1 WHERE batch_id = ?2 AND status = 'conflict' AND title LIKE ?3",
    ).run(now, batch.id, `${MERGE_PREFIX}%`);
    db.prepare("UPDATE batches SET status = 'merged', updated_at = ?1 WHERE id = ?2").run(now, batch.id);
    if (batch.goalId != null) {
      try {
        addEvent(db, { goal: batch.goalId, kind: 'note', data: `merged batch #${batch.id} into ${base || 'base'}`, now });
      } catch {
        // goal_events is optional in older DBs.
      }
    }
    const updated = getBatch(db, batch.id);
    return { ok: true, batch: updated };
  }

  /** The remote to push to: `origin` when present, else the only remote, else ''. */
  async function pushRemote(repo) {
    const remotes = ((await gitTry(repo, ['remote']))?.stdout ?? '').split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
    if (remotes.includes('origin')) return 'origin';
    return remotes.length === 1 ? remotes[0] : '';
  }

  /** Resolves `{ remote, remoteUrl, provider }` from `repo`'s push remote via `pr-provider.mjs`. */
  async function resolveRemoteAndProvider(repo) {
    if (!repo || !existsSync(repo)) return { remote: '', remoteUrl: '', provider: null };
    const remote = await pushRemote(repo);
    if (!remote) return { remote: '', remoteUrl: '', provider: null };
    const fetchUrl = (await gitTry(repo, ['remote', 'get-url', remote]))?.stdout ?? '';
    const pushUrl = (await gitTry(repo, ['remote', 'get-url', '--push', remote]))?.stdout ?? '';
    const detectedFetch = detectProviderFn(fetchUrl);
    if (detectedFetch) return { remote, remoteUrl: fetchUrl, provider: detectedFetch };
    const detectedPush = detectProviderFn(pushUrl);
    if (detectedPush) return { remote, remoteUrl: pushUrl, provider: detectedPush };
    return { remote, remoteUrl: fetchUrl || pushUrl, provider: null };
  }

  async function pushBranch(repo, remote, branch) {
    try {
      await execFileAsync('git', ['push', '-u', remote, `${branch}:${branch}`], {
        cwd: repo,
        windowsHide: false,
        maxBuffer: 10 * 1024 * 1024,
        timeout: 180_000,
        // Fail fast instead of hanging on a credential prompt nobody can answer.
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch (err) {
      throw new RelieApiError(`Pushing ${branch} to ${remote} failed: ${gitErrorText(err)}`, 409);
    }
  }

  /** Short text for a failed `gh` or provider call, with a hint when gh itself is missing. */
  function ghErrorText(err) {
    if (err?.code === 'ENOENT') return 'GitHub CLI (gh) was not found on PATH — install it and run `gh auth login`';
    return gitErrorText(err);
  }

  function pullRequestBody(batch) {
    const lines = [`Batch #${batch.id}: ${batch.title}`];
    if (batch.expectedResult) lines.push('', `Expected result: ${batch.expectedResult}`);
    const work = (batch.tasks ?? []).filter((t) => taskKind(t) === 'work' && t.status === 'done');
    if (work.length > 0) {
      lines.push('', 'Tasks:', ...work.map((t) => `- [W${t.wave}] ${t.title}`));
    }
    return lines.join('\n');
  }

  function stackedPullRequestBody(batch, currentLayer, layers) {
    const lines = [`Batch #${batch.id}: ${batch.title} (Wave ${currentLayer.wave})`];
    if (batch.expectedResult) lines.push('', `Expected result: ${batch.expectedResult}`);
    const layerWaves = Array.isArray(currentLayer.waves) && currentLayer.waves.length > 0
      ? currentLayer.waves
      : [currentLayer.wave];
    const waveTasks = (batch.tasks ?? []).filter(
      (t) => taskKind(t) === 'work' && t.status === 'done' && layerWaves.includes(Number(t.wave) || 1),
    );
    if (waveTasks.length > 0) {
      lines.push('', 'Tasks:', ...waveTasks.map((t) => `- [W${t.wave}] ${t.title}`));
    }
    if (layers.length > 0) {
      lines.push('', '### Stack');
      for (const layer of layers) {
        const isCurrent = layer.branch === currentLayer.branch && layer.wave === currentLayer.wave;
        const prRef = layer.prUrl
          ? (layer.prNumber ? `#${layer.prNumber} (${layer.prUrl})` : layer.prUrl)
          : 'pending';
        const marker = isCurrent ? ' ← **this PR**' : '';
        lines.push(`- Wave ${layer.wave}: \`${layer.branch}\` → \`${layer.base}\` — ${prRef}${marker}`);
      }
    }
    return lines.join('\n');
  }

  /**
   * After a PR is opened: removes the task worktrees and the integration worktree (non-forcing, so
   * uncommitted files keep theirs), deletes task branches whose commits are already on the integration
   * branch, and keeps the integration branch itself — it is the PR's head.
   */
  async function cleanupAfterPullRequest(batch) {
    const repo = batch.repoRoot;
    const paths = new Set((batch.tasks ?? []).map((t) => t.worktreePath).filter(Boolean));
    if (batch.integrationWorktree) paths.add(batch.integrationWorktree);
    for (const p of paths) {
      if (existsSync(p)) await gitTry(repo, ['worktree', 'remove', p]);
    }
    await gitTry(repo, ['worktree', 'prune']);
    for (const t of batch.tasks ?? []) {
      if (!t.branchName || t.branchName === batch.integrationBranch) continue;
      if (await gitTry(repo, ['merge-base', '--is-ancestor', t.branchName, batch.integrationBranch])) {
        await gitTry(repo, ['branch', '-D', t.branchName]);
      }
    }
    if (!batch.integrationWorktree || !existsSync(batch.integrationWorktree)) {
      db.prepare("UPDATE batches SET integration_worktree = '' WHERE id = ?1").run(batch.id);
    }
  }

  async function openStackedPullRequests(batch) {
    const repo = batch.repoRoot;
    const base = batch.baseBranch;
    const intBranch = batch.integrationBranch;
    const { remote, remoteUrl, provider } = await resolveRemoteAndProvider(repo);
    if (!remote) {
      throw new RelieApiError(`${repo} has no git remote to push stacked branches to — add one (git remote add origin …)`, 409);
    }
    if (!provider) {
      throw new RelieApiError(`${repo} remote "${remoteUrl}" does not match a supported PR provider (GitHub or Azure DevOps)`, 409);
    }

    const layers = resolveBatchLayers(batch);
    if (layers.length === 0) {
      throw new RelieApiError(`Batch #${batch.id} has no stacked wave layers to open PRs for`, 409);
    }

    const { repo: prRepo, ticket } = checkGoalPrAllowed(batch, { stackKey: intBranch });

    for (const layer of layers) {
      const refExists = Boolean(await gitTry(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${layer.branch}`]));
      if (!refExists) {
        await gitRun(repo, ['branch', '-f', layer.branch, intBranch]);
      }
    }

    for (const layer of layers) {
      await pushBranch(repo, remote, layer.branch);
    }

    const patValue = resolvePat();
    const state = layers.map((l) => ({ ...l, prNumber: null }));
    for (const layer of state) {
      try {
        const existing = await findOpenPrFn({
          provider,
          repoRoot: repo,
          remoteUrl,
          head: layer.branch,
          gh,
          fetch: fetchFnForProvider(),
          pat: patValue,
        });
        if (existing?.url) {
          layer.prUrl = existing.url;
          layer.prNumber = existing.number ?? null;
          layer.prState = 'OPEN';
        }
      } catch (err) {
        throw new RelieApiError(`Pushed ${layer.branch}, but checking existing PR failed: ${ghErrorText(err)}`, 409);
      }
    }

    const batchTitle = oneLine(batch.title) || `Batch #${batch.id}`;
    for (let idx = 0; idx < state.length; idx += 1) {
      const layer = state[idx];
      const layerIndex = layer.index ?? (idx + 1);
      const layerName = layer.name || `Wave ${layer.wave}`;
      if (!layer.prUrl) {
        checkGoalPrAllowed(batch, { branch: layer.branch, stackKey: intBranch });
        const title = state.length > 1 ? `${batchTitle} (${layerIndex}/${state.length}): ${layerName}` : batchTitle;
        const body = stackedPullRequestBody(batch, layer, state);
        try {
          const created = await createPrFn({
            provider,
            repoRoot: repo,
            remoteUrl,
            head: layer.branch,
            base: layer.base,
            title,
            body,
            gh,
            fetch: fetchFnForProvider(),
            pat: patValue,
          });
          layer.prUrl = String(created?.url ?? '');
          layer.prNumber = created?.number ?? null;
          layer.prState = 'OPEN';
        } catch (err) {
          throw new RelieApiError(`Pushed ${layer.branch}, but creating the PR failed: ${ghErrorText(err)}`, 409);
        }
      }
      if (batch.goalId != null && layer.prUrl) {
        upsertGoalPr(
          db,
          batch.goalId,
          {
            repo: prRepo,
            ticket,
            branch: layer.branch,
            base: layer.base,
            number: layer.prNumber,
            url: layer.prUrl,
            stackKey: intBranch,
            layerIndex,
            layerCount: state.length,
            layerName,
            state: 'open',
          },
          nowFn(),
        );
      }
    }

    await cleanupAfterPullRequest(batch);
    const now = nowFn();
    const savedLayers = state.map(({ index: layerIdx, name: layerName, waves: layerWaves, wave, branch, base: layerBase, prUrl, prState }) => ({
      ...(layerIdx != null ? { index: layerIdx } : {}),
      ...(layerName ? { name: layerName } : {}),
      ...(Array.isArray(layerWaves) && layerWaves.length > 0 ? { waves: layerWaves } : {}),
      wave,
      branch,
      base: layerBase,
      prUrl,
      prState,
    }));
    const prUrl = savedLayers[0]?.prUrl || '';
    setBatchLayers(db, batch.id, savedLayers, now);
    setBatchPrUrl(db, batch.id, prUrl, now);
    db.prepare(
      "UPDATE batch_tasks SET status = 'done', error = NULL, updated_at = ?1 WHERE batch_id = ?2 AND status = 'conflict' AND title LIKE ?3",
    ).run(now, batch.id, `${MERGE_PREFIX}%`);
    db.prepare('UPDATE batches SET status = ?1, updated_at = ?2 WHERE id = ?3').run(PR_OPEN_STATUS, now, batch.id);
    goalNote(batch, `opened ${savedLayers.length} stacked PR(s) for batch #${batch.id} (${intBranch} → ${base})${prUrl ? `: ${prUrl}` : ''}`);
    const updated = getBatch(db, batch.id);
    return { ok: true, batch: updated, prUrl, layers: updated.layers };
  }

  function fetchFnForProvider() {
    return fetch;
  }

  /**
   * The other way to land a batch: pushes the integration branch (or stacked wave branches when
   * `finish === 'stack'`) to the remote and opens pull request(s) via `pr-provider.mjs` (GitHub or
   * Azure DevOps, reusing already-open PRs). The batch then ends as `pr_open`.
   */
  async function openPullRequest(id) {
    const batch = requireBatch(id);
    await assertReadyToLand(batch, 'opening a PR');
    const repo = batch.repoRoot;
    const base = batch.baseBranch;
    const intBranch = batch.integrationBranch;
    if (!repo || !intBranch || !base || !existsSync(repo)) {
      throw new RelieApiError(`Batch #${batch.id} has no git integration branch, so there is nothing to push`, 409);
    }
    const ahead = Number((await gitTry(repo, ['rev-list', '--count', `${base}..${intBranch}`]))?.stdout ?? 0);
    if (!(ahead > 0)) {
      throw new RelieApiError(`${intBranch} has no commits ahead of ${base} — nothing to open a PR for`, 409);
    }

    if (isStackedBatch(batch)) {
      return openStackedPullRequests(batch);
    }

    const { repo: prRepo, ticket } = checkGoalPrAllowed(batch, { branch: intBranch, stackKey: intBranch });

    const { remote, remoteUrl, provider } = await resolveRemoteAndProvider(repo);
    if (!remote) {
      throw new RelieApiError(`${repo} has no git remote to push ${intBranch} to — add one (git remote add origin …)`, 409);
    }

    await pushBranch(repo, remote, intBranch);

    const effectiveProvider = provider || 'github';
    const patValue = resolvePat();
    let prUrl = '';
    let prNumber = null;
    try {
      const existing = await findOpenPrFn({
        provider: effectiveProvider,
        repoRoot: repo,
        remoteUrl,
        head: intBranch,
        gh,
        fetch: fetchFnForProvider(),
        pat: patValue,
      });
      if (existing?.url) {
        prUrl = String(existing.url);
        prNumber = existing.number ?? null;
      }
    } catch (err) {
      throw new RelieApiError(`Pushed ${intBranch}, but checking existing PR failed: ${ghErrorText(err)}`, 409);
    }
    if (!prUrl) {
      try {
        const created = await createPrFn({
          provider: effectiveProvider,
          repoRoot: repo,
          remoteUrl,
          head: intBranch,
          base,
          title: oneLine(batch.title) || `Batch #${batch.id}`,
          body: pullRequestBody(batch),
          gh,
          fetch: fetchFnForProvider(),
          pat: patValue,
        });
        prUrl = String(created?.url ?? '');
        prNumber = created?.number ?? null;
      } catch (err) {
        throw new RelieApiError(`Pushed ${intBranch}, but creating the PR failed: ${ghErrorText(err)}`, 409);
      }
    }

    await cleanupAfterPullRequest(batch);
    const now = nowFn();
    setBatchPrUrl(db, batch.id, prUrl, now);
    if (batch.goalId != null && prUrl) {
      upsertGoalPr(
        db,
        batch.goalId,
        {
          repo: prRepo,
          ticket,
          branch: intBranch,
          base,
          number: prNumber,
          url: prUrl,
          stackKey: '',
          layerIndex: 0,
          layerCount: 1,
          layerName: '',
          state: 'open',
        },
        now,
      );
    }
    db.prepare(
      "UPDATE batch_tasks SET status = 'done', error = NULL, updated_at = ?1 WHERE batch_id = ?2 AND status = 'conflict' AND title LIKE ?3",
    ).run(now, batch.id, `${MERGE_PREFIX}%`);
    db.prepare('UPDATE batches SET status = ?1, updated_at = ?2 WHERE id = ?3').run(PR_OPEN_STATUS, now, batch.id);
    goalNote(batch, `opened PR for batch #${batch.id} (${intBranch} → ${base})${prUrl ? `: ${prUrl}` : ''}`);
    const updated = getBatch(db, batch.id);
    return { ok: true, batch: updated, prUrl };
  }

  /**
   * Lands a completed batch the way it is set to finish: merges it (`merge`), opens its PR (`pr`),
   * or lands stacked layers (`stack`: opens stacked PRs when a provider is detected, else merges
   * w1..wN into base in order).
   */
  async function landBatch(id) {
    const batch = requireBatch(id);
    const finishMode = normalizeFinish(batch.finish);
    if (finishMode === 'merge') return mergeBatch(batch.id);
    if (finishMode === 'stack') {
      const { remote, provider } = await resolveRemoteAndProvider(batch.repoRoot);
      if (!remote || !provider) return mergeBatch(batch.id);
    }
    const { repoRoot: repo, baseBranch: base, integrationBranch: intBranch } = batch;
    if (repo && base && intBranch && existsSync(repo)) {
      const ahead = await gitTry(repo, ['rev-list', '--count', `${base}..${intBranch}`]);
      if (ahead && Number(ahead.stdout) === 0) {
        await assertReadyToLand(batch, 'landing');
        const now = nowFn();
        db.prepare("UPDATE batches SET status = 'merged', updated_at = ?1 WHERE id = ?2").run(now, batch.id);
        goalNote(batch, `batch #${batch.id} is already in ${base}; recorded as merged`);
        return { ok: true, batch: getBatch(db, batch.id) };
      }
    }
    return openPullRequest(batch.id);
  }

  /** Switches how a batch lands: `merge`, `pr`, or `stack`. */
  async function setFinish(id, finish) {
    const batch = requireBatch(id);
    const raw = String(finish ?? '').trim().toLowerCase();
    const mode = normalizeFinish(finish);
    if (raw !== mode && !(raw === 'stacked' && mode === 'stack')) {
      throw new RelieApiError(`Unknown finish "${finish}" (use merge, pr, or stack)`, 400);
    }
    if (FINAL_BATCH_STATUSES.has(batch.status)) {
      throw new RelieApiError(`Batch #${batch.id} is ${batch.status}`, 409);
    }
    if (mode !== batch.finish && !setBatchFinish(db, batch.id, mode, nowFn())) {
      throw new RelieApiError('This database cannot store a batch finish mode', 500);
    }
    const updated = getBatch(db, batch.id);
    if (updated.autonomy === 'auto' && updated.status === 'completed') settle(updated, 'completed');
    return { ok: true, batch: updated };
  }

  async function startReview(id, { profile = 'two-stage', wait = false } = {}) {
    const batch = requireBatch(id);
    const snapshot = batch.preflight?.acceptance;
    if (snapshot && batch.integrationBranch && !existsSync(batch.integrationWorktree || '')) {
      throw new Error('Integration worktree missing for acceptance review');
    }
    const now = nowFn();
    const reviewedHead = snapshot && profile === 'acceptance' ? await reviewHead(batch) : null;
    const round = (batch.reviews ?? []).reduce((m, r) => Math.max(m, Number(r.round) || 0), 0) + 1;
    const sessionId = `sess-${randomUUID()}`;
    const engine = batch.tasks?.find((t) => t.engine)?.engine || 'claude';
    const model = batch.tasks?.find((t) => t.model)?.model || null;

    createSessionDb(db, {
      id: sessionId,
      title: `Review #${round}: ${batch.title}`,
      engine,
      project: batch.project ?? null,
      goalId: batch.goalId ?? null,
      now,
    });
    recordSessionOrigin(db, {
      sessionId,
      origin: 'batch_review',
      batchId: batch.id,
      now,
    });
    if (model) {
      db.prepare('UPDATE sessions SET model = ?1 WHERE id = ?2').run(model, sessionId);
    }

    const res = db
      .prepare(
        `INSERT INTO batch_reviews (
           batch_id, round, profile, session_id, status, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, 'running', ?5, ?5)`,
      )
      .run(batch.id, round, profile, sessionId, now);
    const reviewId = Number(res.lastInsertRowid);

    const cwd =
      batch.integrationWorktree && existsSync(batch.integrationWorktree)
        ? batch.integrationWorktree
        : (batch.repoRoot && existsSync(batch.repoRoot) ? batch.repoRoot : workspace);
    const prompt = [
      `Review batch #${batch.id} (${batch.title}) across its completed tasks and verify tests/changes.`,
      snapshot ? `Compare ${batch.baseBranch || 'base'}...HEAD in the integration worktree.` : '',
      snapshot ? reviewInstructions(snapshot, batch.tasks.map(t => ({
        title: t.title, prompt: t.prompt, status: t.status,
        report: t.sessionId ? getTurns(db, t.sessionId).filter(x => x.role === 'assistant').at(-1)?.text?.slice(-1800) : '',
      }))) : '',
      REVIEW_RESULT_RULE,
    ].join('\n');

    const brain = prepareBrainDelivery(db, { sessionId, prompt, goalId: batch.goalId });
    const completion = Promise.resolve()
      .then(() => runner.send(sessionId, prompt, { note: brain.block ? '\n\n' + brain.block : '', onPromptDelivered: brain.onPromptDelivered, ...(cwd ? { cwd } : {}), ...(model ? { model } : {}), author: 'system' }))
      .then(async (runRes) => {
        if (reviewedHead && await reviewHead(batch) !== reviewedHead) throw new Error('Integration changed during acceptance');
        const turns = getTurns(db, sessionId);
        const summary = turns.filter((t) => t.role === 'assistant').pop()?.text ?? '';
        if (runRes?.status !== 'idle' || runRes.stopped) throw new Error('Review did not finish');
        const passed = snapshot ? evidencePasses(snapshot, summary) : parseReviewResult(summary).pass;
        const verdict = passed ? 'pass' : 'needs_fix';
        const doneAt = nowFn();
        db.prepare(
          "UPDATE batch_reviews SET status = 'completed', verdict = ?1, summary = ?2, updated_at = ?3, result_json = ?5 WHERE id = ?4",
        ).run(verdict, snapshot ? summary : summary.slice(0, 1000), doneAt, reviewId, reviewedHead ? JSON.stringify({ head: reviewedHead }) : null);
        const latestBatch = getBatch(db, batch.id);
        attributeReviewEvidence(db, {
          batch: latestBatch,
          review: latestBatch?.reviews?.find((r) => r.id === reviewId) ?? { id: reviewId, verdict },
          snapshot,
          summary,
          now: doneAt,
        });
      })
      .catch((err) => {
        db.prepare(
          "UPDATE batch_reviews SET status = 'failed', verdict = 'needs_fix', summary = ?1, updated_at = ?2 WHERE id = ?3",
        ).run(String(err?.message ?? err).slice(0, 500), nowFn(), reviewId);
      });

    if (wait) await completion;
    const updated = getBatch(db, batch.id);
    return { ok: true, review: updated.reviews.find((r) => r.id === reviewId) ?? null, batch: updated };
  }

  async function fixWave(id, { reviewId = null, engine: engineOverride = null, model: modelOverride = null } = {}) {
    const batch = requireBatch(id);
    const now = nowFn();
    const maxWave = (batch.tasks ?? []).reduce((m, t) => Math.max(m, Number(t.wave) || 1), 1);
    const maxOrd = (batch.tasks ?? []).reduce((m, t) => Math.max(m, Number(t.ord) || 0), -1);
    const review = reviewId != null
      ? (batch.reviews ?? []).find((r) => r.id === Number(reviewId))
      : (batch.reviews ?? []).slice(-1)[0];
    const summary = review?.summary ? `\n\nReview findings:\n${review.summary}` : '';
    const source = batch.preflight?.acceptance ? `\n\nAcceptance requirements (reference only)\n${JSON.stringify(batch.preflight.acceptance)}` : '';
    const pickedEngine = cleanOverride(engineOverride);
    const engine = pickedEngine || batch.tasks?.find((t) => t.engine)?.engine || null;
    const model = cleanOverride(modelOverride) || (pickedEngine ? null : batch.tasks?.find((t) => t.model)?.model || null);
    const intWt = await ensureIntegrationWorktree(batch);
    const workDirNote = intWt
      ? `\n\nWork inside the integration worktree \`${intWt}\` on branch \`${batch.integrationBranch}\`.`
      : '';

    db.prepare(
      `INSERT INTO batch_tasks (
         batch_id, ord, wave, title, prompt, extra_context, engine, model,
         status, worktree_path, branch_name, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, '', ?6, ?7, 'queued', ?8, ?9, ?10, ?10)`,
    ).run(
      batch.id,
      maxOrd + 1,
      maxWave + 1,
      'Fix review findings',
      `Fix the issues reported in the batch review.${workDirNote}${summary}${source}`,
      engine,
      model,
      intWt,
      intWt ? (batch.integrationBranch || '') : '',
      now,
    );
    db.prepare("UPDATE batches SET status = 'running', updated_at = ?1 WHERE id = ?2").run(now, batch.id);
    scheduleNext(batch.id);
    const updated = getBatch(db, batch.id);
    return { ok: true, batch: updated };
  }

  /** True while this process is scheduling a batch or merging a task into its integration branch. */
  /**
   * Switches a batch between `manual` and `auto`. Turning `auto` on for a batch that is already
   * waiting on you (completed or blocked) starts its resolve/merge right away.
   */
  async function setAutonomy(id, autonomy) {
    const batch = requireBatch(id);
    const mode = normalizeAutonomy(autonomy);
    if (String(autonomy ?? '').trim().toLowerCase() !== mode) {
      throw new RelieApiError(`Unknown autonomy "${autonomy}" (use manual or auto)`, 400);
    }
    if (FINAL_BATCH_STATUSES.has(batch.status)) {
      throw new RelieApiError(`Batch #${batch.id} is ${batch.status}`, 409);
    }
    if (mode !== batch.autonomy && !setBatchAutonomy(db, batch.id, mode, nowFn())) {
      throw new RelieApiError('This database cannot store batch autonomy', 500);
    }
    const updated = getBatch(db, batch.id);
    if (mode === 'auto' && (updated.status === 'completed' || updated.status === 'blocked')) {
      settle(updated, updated.status);
    }
    return { ok: true, batch: updated };
  }

  function busy() {
    return activeBatches.size > 0 || integrationLocks.size > 0 || autoInFlight.size > 0;
  }

  function recoverBatches() {
    const activeSessionIds = typeof runner?.sessionIds === 'function' ? runner.sessionIds() : [];
    const batchIds = reconcileOrphanedBatches(db, { activeSessionIds, now: nowFn() });
    for (const bid of batchIds) {
      scheduleNext(bid);
    }
    return batchIds;
  }

  function resumeWaitingTasks(nowMs = Date.now()) {
    const now = new Date(nowMs).toISOString();
    const touched = new Set();
    const result = recoverWaitingTasks(db, {
      nowMs,
      now,
      workerId: 'batch-runner',
      onClaim: (claim) => {
        const taskId = claim.checkpoint?.taskId;
        const batchId = claim.checkpoint?.batchId;
        if (!taskId || !batchId) return;
        const row = db.prepare('SELECT status FROM batch_tasks WHERE id = ?1').get(taskId);
        if (!row || row.status !== 'waiting_reset') return;
        db.prepare("UPDATE batch_tasks SET status = 'queued', error = NULL, updated_at = ?1 WHERE id = ?2").run(now, taskId);
        db.prepare("UPDATE batches SET status = 'running', updated_at = ?1 WHERE id = ?2 AND status = 'waiting_reset'").run(now, batchId);
        touched.add(batchId);
      },
    });
    for (const bid of touched) {
      scheduleNext(bid);
    }
    return { ...result, resumedBatches: [...touched] };
  }

  return {
    busy,
    recoverBatches,
    resumeWaitingTasks,
    startBatch,
    previewBatchRepo,
    cancelBatch,
    resolveBatch,
    retryTasks,
    restackBatch,
    mergeBatch,
    openPullRequest,
    landBatch,
    acceptanceGate: (id) => acceptanceGate(requireBatch(id)),
    setAutonomy,
    setFinish,
    startReview,
    fixWave,
  };
}

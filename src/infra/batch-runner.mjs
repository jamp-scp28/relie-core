/**
 * Standalone batch wave runner for `relie-core` (no desktop app required).
 * Manages wave scheduling, concurrency, optional git worktree isolation,
 * cancel/resolve/merge, and batch reviews/fix waves backed by `relie.db`.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { RelieApiError } from './api.mjs';
import { getBatch } from './db/batches.mjs';
import { createSession as createSessionDb, getTurns } from './db/sessions.mjs';

const execFileAsync = promisify(execFile);

async function gitRun(cwd, args) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    windowsHide: false,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function detectGitRepo(candidateDirs, hintText = '') {
  const hint = String(hintText ?? '').toLowerCase();
  const found = [];
  const seen = new Set();
  for (const dir of candidateDirs) {
    if (!dir || !existsSync(dir)) continue;
    try {
      const { stdout: root } = await gitRun(dir, ['rev-parse', '--show-toplevel']);
      if (!root || seen.has(root)) continue;
      seen.add(root);
      const { stdout: branch } = await gitRun(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
      let baseBranch = branch && branch !== 'HEAD' ? branch : '';
      if (!baseBranch) {
        const { stdout: sha } = await gitRun(root, ['rev-parse', '--short', 'HEAD']);
        baseBranch = sha || 'main';
      }
      const name = basename(root).toLowerCase();
      const score = name && hint.includes(name) ? 1 : 0;
      found.push({ repoRoot: root, baseBranch, score });
    } catch {
      // Not a git repo; try next candidate.
    }
  }
  if (found.length === 0) return { repoRoot: '', baseBranch: '' };
  found.sort((a, b) => b.score - a.score);
  return { repoRoot: found[0].repoRoot, baseBranch: found[0].baseBranch };
}

function worktreeRootFor(repoRoot, workspace) {
  if (repoRoot) return join(dirname(repoRoot), '.relie-worktrees');
  if (workspace) return join(workspace, '.relie-worktrees');
  return '';
}

async function setupTaskWorktree(repoRoot, integrationBranch, wtPath, branchName) {
  mkdirSync(dirname(wtPath), { recursive: true });
  await gitRun(repoRoot, ['worktree', 'add', '-b', branchName, wtPath, integrationBranch]);
}

async function commitAndMergeTask(repoRoot, integrationBranch, task) {
  if (!repoRoot || !task.worktreePath || !task.branchName || !integrationBranch) return;
  if (!existsSync(task.worktreePath)) return;

  const { stdout: dirty } = await gitRun(task.worktreePath, ['status', '--porcelain']);
  if (dirty) {
    await gitRun(task.worktreePath, ['add', '-A']);
    await gitRun(task.worktreePath, ['commit', '-m', `relie(batch): ${task.title}`]);
  }

  const { stdout: ahead } = await gitRun(repoRoot, [
    'rev-list',
    '--count',
    `${integrationBranch}..${task.branchName}`,
  ]);
  if (Number(ahead) > 0) {
    // Merge task branch into integration worktree or via fast-forward/temp merge.
    const intWt = task.integrationWorktree;
    if (intWt && existsSync(intWt)) {
      await gitRun(intWt, ['merge', '--no-edit', task.branchName]);
    }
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
export function createBatchRunner({ db, runner, workspace = null, nowFn = () => new Date().toISOString() }) {
  const activeBatches = new Set();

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
    if (task.worktreePath) dirs.push(task.worktreePath);
    if (batch.repoRoot && !dirs.includes(batch.repoRoot)) dirs.push(batch.repoRoot);
    if (workspace && !dirs.includes(workspace)) dirs.push(workspace);
    return dirs;
  }

  function launchTask(batch, task) {
    const now = nowFn();
    const sessionId = `sess-${randomUUID()}`;
    const engine = task.engine || 'claude';
    const dirs = resolveSessionDirs(batch, task);

    createSessionDb(db, {
      id: sessionId,
      title: task.title || `Batch #${batch.id} task #${task.id}`,
      engine,
      project: batch.project ?? null,
      goalId: batch.goalId ?? null,
      now,
    });
    if (task.model) {
      db.prepare('UPDATE sessions SET model = ?1 WHERE id = ?2').run(task.model, sessionId);
    }
    if (dirs.length > 0) {
      db.prepare('UPDATE sessions SET dirs = ?1 WHERE id = ?2').run(JSON.stringify(dirs), sessionId);
    }

    db.prepare(
      "UPDATE batch_tasks SET status = 'running', session_id = ?1, error = NULL, updated_at = ?2 WHERE id = ?3",
    ).run(sessionId, now, task.id);

    const cwd = task.worktreePath && existsSync(task.worktreePath)
      ? task.worktreePath
      : (batch.repoRoot && existsSync(batch.repoRoot) ? batch.repoRoot : workspace);

    const prompt = task.extraContext ? `${task.prompt}\n\n${task.extraContext}` : task.prompt;

    runner
      .send(sessionId, prompt, {
        ...(cwd ? { cwd } : {}),
        ...(task.model ? { model: task.model } : {}),
        dirs,
      })
      .then(async (res) => {
        const doneAt = nowFn();
        const current = db.prepare('SELECT status FROM batch_tasks WHERE id = ?1').get(task.id);
        if (!current || current.status === 'cancelled') return;

        if (res?.stopped) {
          db.prepare("UPDATE batch_tasks SET status = 'cancelled', updated_at = ?1 WHERE id = ?2").run(doneAt, task.id);
        } else if (res?.status === 'idle') {
          try {
            const batchRow = db
              .prepare('SELECT repo_root, integration_branch, integration_worktree FROM batches WHERE id = ?1')
              .get(batch.id);
            await commitAndMergeTask(batchRow?.repo_root, batchRow?.integration_branch, {
              ...task,
              integrationWorktree: batchRow?.integration_worktree,
            });
            db.prepare("UPDATE batch_tasks SET status = 'done', updated_at = ?1 WHERE id = ?2").run(doneAt, task.id);
          } catch (mergeErr) {
            db.prepare(
              "UPDATE batch_tasks SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3",
            ).run(`Merge into integration branch failed: ${mergeErr?.message ?? mergeErr}`, doneAt, task.id);
          }
        } else {
          const turns = getTurns(db, sessionId);
          const lastErr = turns.filter((t) => t.role === 'assistant').pop()?.text ?? 'Task exited with error';
          db.prepare(
            "UPDATE batch_tasks SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3",
          ).run(lastErr.slice(0, 500), doneAt, task.id);
        }
      })
      .catch((err) => {
        const doneAt = nowFn();
        const current = db.prepare('SELECT status FROM batch_tasks WHERE id = ?1').get(task.id);
        if (!current || current.status === 'cancelled') return;
        db.prepare(
          "UPDATE batch_tasks SET status = 'failed', error = ?1, updated_at = ?2 WHERE id = ?3",
        ).run(String(err?.message ?? err).slice(0, 500), doneAt, task.id);
      })
      .finally(() => {
        scheduleNext(batch.id);
      });
  }

  function scheduleNext(batchId) {
    if (activeBatches.has(batchId)) return;
    activeBatches.add(batchId);
    try {
      const batch = getBatch(db, batchId);
      if (!batch || batch.status === 'cancelled' || batch.status === 'merged') return;

      const tasks = batch.tasks ?? [];
      const running = tasks.filter((t) => t.status === 'running');
      const queued = tasks.filter((t) => t.status === 'queued');
      const failed = tasks.filter((t) => t.status === 'failed' || t.status === 'blocked');

      if (queued.length === 0 && running.length === 0) {
        const nextStatus = failed.length > 0 ? 'blocked' : 'completed';
        db.prepare('UPDATE batches SET status = ?1, updated_at = ?2 WHERE id = ?3').run(
          nextStatus,
          nowFn(),
          batchId,
        );
        return;
      }

      if (failed.length > 0 && running.length === 0) {
        db.prepare("UPDATE batches SET status = 'blocked', updated_at = ?1 WHERE id = ?2").run(
          nowFn(),
          batchId,
        );
        return;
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

  async function startBatch(body = {}) {
    const tasksInput = Array.isArray(body?.tasks) ? body.tasks : [];
    if (tasksInput.length === 0) {
      throw new RelieApiError('Batch requires at least one task', 400);
    }

    const now = nowFn();
    const goalId = body.goalId ?? null;
    const sourceSessionId = body.sourceSessionId ?? 'standalone';
    const maxConcurrency = Math.max(1, Number(body.maxConcurrency) || 3);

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
    const candidateDirs = resolveCandidateDirs(body);
    const hintText = [title, ...tasksInput.map((t) => `${t?.title ?? ''} ${t?.prompt ?? ''}`)].join('\n');
    const { repoRoot, baseBranch } = await detectGitRepo(candidateDirs, hintText);

    const res = db
      .prepare(
        `INSERT INTO batches (
           goal_id, source_session_id, title, project, repo_root, base_branch,
           integration_branch, integration_worktree, status, max_concurrency, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, '', '', 'running', ?7, ?8, ?8)`,
      )
      .run(goalId, sourceSessionId, title, project, repoRoot, baseBranch, maxConcurrency, now);

    const batchId = Number(res.lastInsertRowid);
    const wtBase = worktreeRootFor(repoRoot, workspace);
    let integrationBranch = '';
    let integrationWorktree = '';

    if (repoRoot && baseBranch && wtBase) {
      integrationBranch = `relie/batch-${batchId}`;
      integrationWorktree = join(wtBase, `batch-${batchId}-int`);
      try {
        await setupTaskWorktree(repoRoot, baseBranch, integrationWorktree, integrationBranch);
        db.prepare(
          'UPDATE batches SET integration_branch = ?1, integration_worktree = ?2 WHERE id = ?3',
        ).run(integrationBranch, integrationWorktree, batchId);
      } catch {
        // Fallback to running without worktree isolation if worktree creation fails.
        integrationBranch = '';
        integrationWorktree = '';
      }
    }

    const insertTask = db.prepare(
      `INSERT INTO batch_tasks (
         batch_id, ord, wave, title, prompt, extra_context, engine, model,
         status, worktree_path, branch_name, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, '', ?6, ?7, 'queued', ?8, ?9, ?10, ?10)`,
    );

    for (let i = 0; i < tasksInput.length; i += 1) {
      const t = tasksInput[i];
      const wave = Math.max(1, Number(t?.wave) || 1);
      const taskTitle = String(t?.title ?? `Task ${i + 1}`).trim() || `Task ${i + 1}`;
      const prompt = String(t?.prompt ?? taskTitle);
      const engine = typeof t?.engine === 'string' && t.engine ? t.engine : null;
      const model = typeof t?.model === 'string' && t.model ? t.model : null;

      let worktreePath = '';
      let branchName = '';
      if (repoRoot && integrationBranch && wtBase) {
        branchName = `relie/batch-${batchId}-t${i + 1}`;
        worktreePath = join(wtBase, `batch-${batchId}-t${i + 1}`);
        try {
          await setupTaskWorktree(repoRoot, integrationBranch, worktreePath, branchName);
        } catch {
          worktreePath = '';
          branchName = '';
        }
      }

      insertTask.run(batchId, i, wave, taskTitle, prompt, engine, model, worktreePath, branchName, now);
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

  async function resolveBatch(id) {
    const batch = requireBatch(id);
    const now = nowFn();
    db.prepare(
      "UPDATE batch_tasks SET status = 'queued', error = NULL, updated_at = ?1 WHERE batch_id = ?2 AND status IN ('failed', 'blocked')",
    ).run(now, batch.id);
    db.prepare("UPDATE batches SET status = 'running', updated_at = ?1 WHERE id = ?2").run(now, batch.id);
    scheduleNext(batch.id);
    const updated = getBatch(db, batch.id);
    return { ok: true, batch: updated };
  }

  async function mergeBatch(id) {
    const batch = requireBatch(id);
    const now = nowFn();
    if (batch.repoRoot && batch.integrationBranch && batch.baseBranch && existsSync(batch.repoRoot)) {
      try {
        await gitRun(batch.repoRoot, ['merge', '--no-edit', batch.integrationBranch]);
      } catch (err) {
        throw new RelieApiError(`Merge failed: ${err?.message ?? err}`, 409);
      }
    }
    db.prepare("UPDATE batches SET status = 'merged', updated_at = ?1 WHERE id = ?2").run(now, batch.id);
    const updated = getBatch(db, batch.id);
    return { ok: true, batch: updated };
  }

  async function startReview(id, { profile = 'two-stage' } = {}) {
    const batch = requireBatch(id);
    const now = nowFn();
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

    const cwd = batch.repoRoot && existsSync(batch.repoRoot) ? batch.repoRoot : workspace;
    const prompt = `Review batch #${batch.id} (${batch.title}) across its completed tasks and verify tests/changes.`;

    runner
      .send(sessionId, prompt, { ...(cwd ? { cwd } : {}), ...(model ? { model } : {}) })
      .then((runRes) => {
        const turns = getTurns(db, sessionId);
        const summary = turns.filter((t) => t.role === 'assistant').pop()?.text ?? '';
        const verdict = runRes?.status === 'idle' ? 'pass' : 'needs_fix';
        db.prepare(
          "UPDATE batch_reviews SET status = 'completed', verdict = ?1, summary = ?2, updated_at = ?3 WHERE id = ?4",
        ).run(verdict, summary.slice(0, 1000), nowFn(), reviewId);
      })
      .catch((err) => {
        db.prepare(
          "UPDATE batch_reviews SET status = 'failed', verdict = 'needs_fix', summary = ?1, updated_at = ?2 WHERE id = ?3",
        ).run(String(err?.message ?? err).slice(0, 500), nowFn(), reviewId);
      });

    const updated = getBatch(db, batch.id);
    return { ok: true, review: updated.reviews.find((r) => r.id === reviewId) ?? null, batch: updated };
  }

  async function fixWave(id, { reviewId = null } = {}) {
    const batch = requireBatch(id);
    const now = nowFn();
    const maxWave = (batch.tasks ?? []).reduce((m, t) => Math.max(m, Number(t.wave) || 1), 1);
    const maxOrd = (batch.tasks ?? []).reduce((m, t) => Math.max(m, Number(t.ord) || 0), -1);
    const review = reviewId != null
      ? (batch.reviews ?? []).find((r) => r.id === Number(reviewId))
      : (batch.reviews ?? []).slice(-1)[0];
    const summary = review?.summary ? `\n\nReview findings:\n${review.summary}` : '';
    const engine = batch.tasks?.find((t) => t.engine)?.engine || null;
    const model = batch.tasks?.find((t) => t.model)?.model || null;

    db.prepare(
      `INSERT INTO batch_tasks (
         batch_id, ord, wave, title, prompt, extra_context, engine, model,
         status, worktree_path, branch_name, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, '', ?6, ?7, 'queued', '', '', ?8, ?8)`,
    ).run(
      batch.id,
      maxOrd + 1,
      maxWave + 1,
      'Fix review findings',
      `Fix the issues reported in the batch review.${summary}`,
      engine,
      model,
      now,
    );
    db.prepare("UPDATE batches SET status = 'running', updated_at = ?1 WHERE id = ?2").run(now, batch.id);
    scheduleNext(batch.id);
    const updated = getBatch(db, batch.id);
    return { ok: true, batch: updated };
  }

  return {
    startBatch,
    cancelBatch,
    resolveBatch,
    mergeBatch,
    startReview,
    fixWave,
  };
}

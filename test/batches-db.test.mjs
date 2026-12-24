import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFixture, SCHEMA_SQL, SCHEMA_VERSION } from './fixtures/schema.mjs';
import {
  BATCH_FINISH,
  createBatchRecord,
  ensureBatchBudgetColumn,
  ensureBatchLayersColumn,
  getBatch,
  listBatches,
  normalizeFinish,
  setBatchBudget,
  setBatchFinish,
  setBatchLayers,
} from '../src/infra/db/batches.mjs';

function insertBatch(db, overrides = {}) {
  const {
    goalId = null,
    sourceSessionId = 'sess-1',
    title = 'Batch 1',
    project = 'Engineering',
    repoRoot = 'C:/repo',
    baseBranch = 'main',
    integrationBranch = 'relie/goal-1-b1',
    integrationWorktree = 'C:/wt/b1',
    status = 'running',
    maxConcurrency = 3,
    expectedResult = null,
    preflightJson = null,
    riskTier = null,
    createdAt = '2026-12-01T00:00:00Z',
    updatedAt = '2026-12-01T00:00:00Z',
  } = overrides;

  const info = db
    .prepare(
      `INSERT INTO batches (
         goal_id, source_session_id, title, project, repo_root, base_branch,
         integration_branch, integration_worktree, status, max_concurrency,
         expected_result, preflight_json, risk_tier, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      goalId,
      sourceSessionId,
      title,
      project,
      repoRoot,
      baseBranch,
      integrationBranch,
      integrationWorktree,
      status,
      maxConcurrency,
      expectedResult,
      preflightJson,
      riskTier,
      createdAt,
      updatedAt,
    );
  return Number(info.lastInsertRowid);
}

function insertTask(db, batchId, overrides = {}) {
  const {
    ord = 0,
    wave = 1,
    title = 'Task',
    prompt = 'Do work',
    extraContext = '',
    engine = 'claude',
    model = 'sonnet',
    status = 'queued',
    sessionId = null,
    worktreePath = '',
    branchName = '',
    error = null,
    ownedFiles = '[]',
    expectedOutcome = '',
    createdAt = '2026-12-01T00:00:00Z',
    updatedAt = '2026-12-01T00:00:00Z',
  } = overrides;

  const info = db
    .prepare(
      `INSERT INTO batch_tasks (
         batch_id, ord, wave, title, prompt, extra_context, engine, model,
         status, session_id, worktree_path, branch_name, error,
         owned_files, expected_outcome, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      batchId,
      ord,
      wave,
      title,
      prompt,
      extraContext,
      engine,
      model,
      status,
      sessionId,
      worktreePath,
      branchName,
      error,
      ownedFiles,
      expectedOutcome,
      createdAt,
      updatedAt,
    );
  return Number(info.lastInsertRowid);
}

function insertReview(db, batchId, overrides = {}) {
  const {
    round = 1,
    profile = 'two-stage',
    sessionId = 'rev-1',
    status = 'done',
    verdict = 'pass',
    summary = 'Looks good',
    resultJson = '{"issues":[]}',
    createdAt = '2026-12-01T00:01:00Z',
    updatedAt = '2026-12-01T00:02:00Z',
  } = overrides;

  const info = db
    .prepare(
      `INSERT INTO batch_reviews (
         batch_id, round, profile, session_id, status, verdict,
         summary, result_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      batchId,
      round,
      profile,
      sessionId,
      status,
      verdict,
      summary,
      resultJson,
      createdAt,
      updatedAt,
    );
  return Number(info.lastInsertRowid);
}

describe('infra/db/batches', () => {
  it('getBatch returns null for missing id', () => {
    const db = createFixture();
    try {
      assert.equal(getBatch(db, 999), null);
    } finally {
      db.close();
    }
  });

  it('getBatch returns camelCase batch with parsed preflight, ordered tasks, and reviews', () => {
    const db = createFixture();
    try {
      const batchId = insertBatch(db, {
        goalId: 108,
        sourceSessionId: 'sess-src',
        title: 'Wire batches',
        project: 'Engineering',
        repoRoot: 'C:/repos/relie-core',
        baseBranch: 'main',
        integrationBranch: 'relie/goal-108-b42',
        status: 'waiting_approval',
        maxConcurrency: 0,
        expectedResult: 'All tests pass',
        preflightJson: JSON.stringify({ riskTier: 'medium', filesChanged: 4 }),
        riskTier: 'medium',
      });

      const tWave2 = insertTask(db, batchId, {
        ord: 0,
        wave: 2,
        title: 'Wave 2 task',
        ownedFiles: JSON.stringify(['src/b.mjs']),
        expectedOutcome: 'b.mjs done',
      });
      const tWave1B = insertTask(db, batchId, {
        ord: 2,
        wave: 1,
        title: 'Wave 1 second',
        ownedFiles: 'not-valid-json',
        expectedOutcome: 'fallback ownedFiles',
      });
      const tWave1A = insertTask(db, batchId, {
        ord: 1,
        wave: 1,
        title: 'Wave 1 first',
        extraContext: 'ctx',
        status: 'done',
        sessionId: 'sess-w1',
        worktreePath: 'C:/wt/w1',
        branchName: 'relie/b42-t1',
        ownedFiles: JSON.stringify(['src/a.mjs', 'test/a.test.mjs']),
        expectedOutcome: 'a.mjs done',
      });

      const r2 = insertReview(db, batchId, { round: 2, verdict: 'pass', summary: 'Round 2 ok' });
      const r1 = insertReview(db, batchId, { round: 1, verdict: 'fail', summary: 'Round 1 issue' });

      const batch = getBatch(db, batchId);
      assert.deepEqual(batch, {
        id: batchId,
        goalId: 108,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
        sourceSessionId: 'sess-src',
        title: 'Wire batches',
        project: 'Engineering',
        repoRoot: 'C:/repos/relie-core',
        baseBranch: 'main',
        integrationBranch: 'relie/goal-108-b42',
        integrationWorktree: 'C:/wt/b1',
        status: 'waiting_approval',
        maxConcurrency: 1,
        expectedResult: 'All tests pass',
        riskTier: 'medium',
        autonomy: 'manual',
        finish: 'merge',
        prUrl: '',
        layers: [],
        budget: null,
        preflight: { riskTier: 'medium', filesChanged: 4 },
        reviews: [
          {
            id: r1,
            batchId,
            round: 1,
            profile: 'two-stage',
            sessionId: 'rev-1',
            status: 'done',
            verdict: 'fail',
            summary: 'Round 1 issue',
            resultJson: '{"issues":[]}',
            createdAt: '2026-12-01T00:01:00Z',
            updatedAt: '2026-12-01T00:02:00Z',
          },
          {
            id: r2,
            batchId,
            round: 2,
            profile: 'two-stage',
            sessionId: 'rev-1',
            status: 'done',
            verdict: 'pass',
            summary: 'Round 2 ok',
            resultJson: '{"issues":[]}',
            createdAt: '2026-12-01T00:01:00Z',
            updatedAt: '2026-12-01T00:02:00Z',
          },
        ],
        tasks: [
          {
            id: tWave1A,
            updatedAt: '2026-12-01T00:00:00Z',
            batchId,
            ord: 1,
            wave: 1,
            title: 'Wave 1 first',
            prompt: 'Do work',
            extraContext: 'ctx',
            engine: 'claude',
            model: 'sonnet',
            role: null,
            difficulty: null,
            effort: null,
            enginePin: false,
            modelPin: false,
            allowFallback: true,
            limits: null,
            budget: null,
            status: 'done',
            sessionId: 'sess-w1',
            worktreePath: 'C:/wt/w1',
            branchName: 'relie/b42-t1',
            error: null,
            ownedFiles: ['src/a.mjs', 'test/a.test.mjs'],
            expectedOutcome: 'a.mjs done',
          },
          {
            id: tWave1B,
            updatedAt: '2026-12-01T00:00:00Z',
            batchId,
            ord: 2,
            wave: 1,
            title: 'Wave 1 second',
            prompt: 'Do work',
            extraContext: '',
            engine: 'claude',
            model: 'sonnet',
            role: null,
            difficulty: null,
            effort: null,
            enginePin: false,
            modelPin: false,
            allowFallback: true,
            limits: null,
            budget: null,
            status: 'queued',
            sessionId: null,
            worktreePath: '',
            branchName: '',
            error: null,
            ownedFiles: [],
            expectedOutcome: 'fallback ownedFiles',
          },
          {
            id: tWave2,
            updatedAt: '2026-12-01T00:00:00Z',
            batchId,
            ord: 0,
            wave: 2,
            title: 'Wave 2 task',
            prompt: 'Do work',
            extraContext: '',
            engine: 'claude',
            model: 'sonnet',
            role: null,
            difficulty: null,
            effort: null,
            enginePin: false,
            modelPin: false,
            allowFallback: true,
            limits: null,
            budget: null,
            status: 'queued',
            sessionId: null,
            worktreePath: '',
            branchName: '',
            error: null,
            ownedFiles: ['src/b.mjs'],
            expectedOutcome: 'b.mjs done',
          },
        ],
      });
    } finally {
      db.close();
    }
  });

  it('getBatch sets preflight to null when preflight_json is invalid JSON', () => {
    const db = createFixture();
    try {
      const batchId = insertBatch(db, { preflightJson: '{bad json' });
      const batch = getBatch(db, batchId);
      assert.equal(batch.preflight, null);
    } finally {
      db.close();
    }
  });

  it('listBatches orders DESC, limits to 30, and filters by goalId when provided', () => {
    const db = createFixture();
    try {
      const g1Ids = [];
      for (let i = 0; i < 32; i++) {
        const id = insertBatch(db, {
          goalId: i % 2 === 0 ? 10 : 20,
          title: `Batch ${i}`,
        });
        if (i % 2 === 0) g1Ids.push(id);
      }

      const all = listBatches(db);
      assert.equal(all.length, 30);
      assert.equal(all[0].id > all[1].id, true);
      assert.equal(all[0].title, 'Batch 31');

      const goal10 = listBatches(db, 10);
      assert.equal(goal10.length, g1Ids.length);
      assert.deepEqual(
        goal10.map((b) => b.id),
        [...g1Ids].reverse(),
      );
      assert.equal(goal10.every((b) => b.goalId === 10), true);

      assert.deepEqual(listBatches(db, 9999), []);
    } finally {
      db.close();
    }
  });

  it('BATCH_FINISH and normalizeFinish support merge, pr, and stack', () => {
    assert.deepEqual(BATCH_FINISH, ['merge', 'pr', 'stack']);
    assert.equal(normalizeFinish('merge'), 'merge');
    assert.equal(normalizeFinish('pr'), 'pr');
    assert.equal(normalizeFinish('PR'), 'pr');
    assert.equal(normalizeFinish('stack'), 'stack');
    assert.equal(normalizeFinish('stacked'), 'stack');
    assert.equal(normalizeFinish('  STACKED '), 'stack');
    assert.equal(normalizeFinish('unknown'), 'merge');
    assert.equal(normalizeFinish(null), 'merge');
  });

  it('setBatchLayers stores and exposes normalized layers via ALTER-if-missing', () => {
    const db = createFixture();
    try {
      const id = createBatchRecord(db, { title: 'Stacked batch', finish: 'stack', baseBranch: 'main' });
      assert.equal(getBatch(db, id).finish, 'stack');
      assert.deepEqual(getBatch(db, id).layers, []);

      const ok = setBatchLayers(
        db,
        id,
        [
          { wave: 1, branch: 'feature/x-w1', base: 'main', prUrl: 'https://github.com/acme/repo/pull/10', prState: 'OPEN' },
          { wave: 2, branch: 'feature/x-w2', base: 'feature/x-w1' },
        ],
        '2026-12-10T12:00:00Z',
      );
      assert.equal(ok, true);
      assert.deepEqual(getBatch(db, id).layers, [
        { wave: 1, branch: 'feature/x-w1', base: 'main', prUrl: 'https://github.com/acme/repo/pull/10', prState: 'OPEN' },
        { wave: 2, branch: 'feature/x-w2', base: 'feature/x-w1', prUrl: '', prState: '' },
      ]);

      assert.equal(setBatchLayers(db, 9999, [{ wave: 1, branch: 'b', base: 'main' }]), false);
      assert.equal(setBatchFinish(db, id, 'pr'), true);
      assert.equal(getBatch(db, id).finish, 'pr');
    } finally {
      db.close();
    }
  });

  it('falls back to empty layers on a read-only database missing layers_json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-batches-ro-'));
    const dbPath = join(dir, 'test.db');
    let rw;
    let ro;
    try {
      rw = new DatabaseSync(dbPath);
      rw.exec(SCHEMA_SQL);
      rw.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      const id = insertBatch(rw, { title: 'RO batch' });
      rw.close();
      rw = null;

      ro = new DatabaseSync(dbPath, { readOnly: true });
      assert.equal(ensureBatchLayersColumn(ro), false);
      assert.equal(ensureBatchBudgetColumn(ro), false);
      assert.deepEqual(getBatch(ro, id).layers, []);
      assert.equal(getBatch(ro, id).budget, null);
      assert.equal(setBatchLayers(ro, id, [{ wave: 1, branch: 'a', base: 'main' }]), false);
      assert.equal(setBatchBudget(ro, id, { files: 5, lines: 100 }), false);
    } finally {
      ro?.close();
      rw?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('saves declared layers (names, wave groups) and budget_json via createBatchRecord/setBatchBudget', () => {
    const db = createFixture();
    try {
      const declaredLayers = [
        { index: 1, name: 'Core', waves: [1] },
        { index: 2, name: 'UI', waves: [2, 3] },
      ];
      const budget = { files: 10, lines: 300, generated: ['*.lock'] };
      const id = createBatchRecord(db, {
        title: 'Planned batch',
        finish: 'stack',
        baseBranch: 'main',
        layers: declaredLayers,
        budget,
      });
      const batch = getBatch(db, id);
      assert.deepEqual(batch.layers, [
        { index: 1, name: 'Core', waves: [1], wave: 1, branch: '', base: '', prUrl: '', prState: '' },
        { index: 2, name: 'UI', waves: [2, 3], wave: 2, branch: '', base: '', prUrl: '', prState: '' },
      ]);
      assert.deepEqual(batch.budget, budget);
    } finally {
      db.close();
    }
  });
});

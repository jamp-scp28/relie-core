import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  pickExecutionPolicy,
  validateExecutionPolicy,
  validateTaskPolicies,
} from '../src/domain/execution-policy.mjs';
import { applyPlanToTasks, extractWavePlan } from '../src/domain/batch-plan.mjs';
import { applyRunOptions } from '../src/domain/batches.mjs';
import { listBatchPlans, openBatchDraft } from '../src/app/batch-draft.mjs';
import { batchLaunchRequest } from '../src/app/batch-launch.mjs';
import { saveTurnProposals } from '../src/infra/db/board.mjs';
import {
  createBatchRecord,
  ensureTaskExecutionPolicyColumns,
  getBatch,
  insertBatchTask,
} from '../src/infra/db/batches.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

function seedGoalSession(db, { id = 'ep-1', plan }) {
  if (!db.prepare('SELECT 1 FROM goals WHERE id = 9').get()) {
    db.prepare("INSERT INTO goals (id, project, title, status, created_at) VALUES (9, 'core', 'Policy', 'open', 'now')").run();
  }
  createSession(db, { id, title: 'Planner', engine: 'claude', project: 'core', goalId: 9 });
  addTurn(db, { session: id, role: 'user', text: '/batch-plan with execution policy' });
  addTurn(db, { session: id, role: 'assistant', text: plan });
  saveTurnProposals(db, {
    sessionId: id,
    steps: [`[W1] Implement policy core for ${id}`, `[W2] Wire policy tests for ${id}`],
  });
}

describe('execution-policy validation', () => {
  it('accepts legacy/empty tasks and valid full policies', () => {
    assert.deepEqual(validateExecutionPolicy({}), { ok: true, errors: [] });
    assert.deepEqual(validateExecutionPolicy({ title: 'Legacy', engine: 'claude' }), { ok: true, errors: [] });
    assert.deepEqual(
      validateExecutionPolicy({
        title: 'Full',
        engine: 'claude',
        model: 'opus',
        role: 'review',
        difficulty: 'high',
        effort: 'max',
        enginePin: true,
        modelPin: true,
        allowFallback: false,
        limits: { maxRetries: 2, maxTurns: 10, maxDurationMs: 60000, maxTokens: 50000 },
        budget: { maxTokens: 50000, maxCostUsd: 1.5, files: 10, lines: 400, generated: ['dist/**'] },
      }),
      { ok: true, errors: [] },
    );
  });

  it('normalizes complexity and reasoningEffort aliases in pickExecutionPolicy', () => {
    const policy = pickExecutionPolicy({
      role: 'Heavy',
      complexity: 'XHigh',
      reasoningEffort: 'High',
      pins: { engine: true, model: false },
      fallback: false,
      limits: { maxRetries: 1 },
      budget: { maxCostUsd: 0.75 },
    });
    assert.deepEqual(policy, {
      role: 'heavy',
      difficulty: 'xhigh',
      effort: 'high',
      enginePin: true,
      modelPin: false,
      allowFallback: false,
      limits: { maxRetries: 1 },
      budget: { maxCostUsd: 0.75 },
    });
  });

  it('validates effort per engine', () => {
    assert.equal(validateExecutionPolicy({ engine: 'claude', effort: 'max' }).ok, true);
    const codexMax = validateExecutionPolicy({ title: 'T', engine: 'codex', effort: 'max' });
    assert.equal(codexMax.ok, false);
    assert.ok(codexMax.errors.some((e) => /effort "max"/i.test(e) && /codex/i.test(e)));
    const dsXhigh = validateExecutionPolicy({ title: 'T', engine: 'deepseek', effort: 'xhigh' });
    assert.equal(dsXhigh.ok, false);
  });

  it('rejects invalid difficulty, pins without targets, bad fallback, and invalid limits/budgets', () => {
    const res = validateTaskPolicies([
      { title: 'A', difficulty: 'impossible' },
      { title: 'B', enginePin: true },
      { title: 'C', modelPin: true },
      { title: 'D', allowFallback: 'nope' },
      { title: 'E', limits: { maxRetries: -1, bogus: 5 } },
      { title: 'F', budget: { maxTokens: 1.5, maxCostUsd: -2, generated: 'not-array' } },
    ]);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /difficulty/i.test(e)));
    assert.ok(res.errors.some((e) => /enginePin=true without specifying an engine/i.test(e)));
    assert.ok(res.errors.some((e) => /modelPin=true without specifying a model/i.test(e)));
    assert.ok(res.errors.some((e) => /allowFallback must be a boolean/i.test(e)));
    assert.ok(res.errors.some((e) => /maxRetries/i.test(e)));
    assert.ok(res.errors.some((e) => /unknown limit "bogus"/i.test(e)));
    assert.ok(res.errors.some((e) => /maxTokens/i.test(e)));
    assert.ok(res.errors.some((e) => /maxCostUsd/i.test(e)));
    assert.ok(res.errors.some((e) => /generated/i.test(e)));
  });
});

describe('extractWavePlan and applyPlanToTasks preserve execution policy', () => {
  it('extracts policy fields from <wave-plan> JSON', () => {
    const plan = [
      '<wave-plan>',
      JSON.stringify({
        tasks: [
          {
            wave: 1,
            task: 'Implement policy core',
            ownedFiles: ['src/domain/execution-policy.mjs'],
            expectedOutcome: 'Policy validated',
            verification: 'node --test test/execution-policy.test.mjs',
            role: 'heavy',
            complexity: 'high',
            effort: 'xhigh',
            engine: 'codex',
            model: 'gpt-5-codex',
            pins: { engine: true, model: true },
            allowFallback: false,
            limits: { maxRetries: 2, maxTurns: 12 },
            budget: { maxTokens: 40000, maxCostUsd: 2.0 },
          },
        ],
      }),
      '</wave-plan>',
    ].join('\n');

    const rows = extractWavePlan(plan);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].role, 'heavy');
    assert.equal(rows[0].difficulty, 'high');
    assert.equal(rows[0].effort, 'xhigh');
    assert.equal(rows[0].engine, 'codex');
    assert.equal(rows[0].model, 'gpt-5-codex');
    assert.equal(rows[0].enginePin, true);
    assert.equal(rows[0].modelPin, true);
    assert.equal(rows[0].allowFallback, false);
    assert.deepEqual(rows[0].limits, { maxRetries: 2, maxTurns: 12 });
    assert.deepEqual(rows[0].budget, { maxTokens: 40000, maxCostUsd: 2.0 });
  });

  it('extracts policy columns from Markdown wave tables', () => {
    const table = [
      '| Wave | Task | Owned Files | Role | Complexity | Effort | Engine | Model | Engine Pin | Model Pin | Fallback |',
      '|---|---|---|---|---|---|---|---|---|---|---|',
      '| 1 | Core | `a.mjs` | review | high | max | claude | opus | yes | yes | no |',
    ].join('\n');

    const rows = extractWavePlan(table);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].role, 'review');
    assert.equal(rows[0].difficulty, 'high');
    assert.equal(rows[0].effort, 'max');
    assert.equal(rows[0].engine, 'claude');
    assert.equal(rows[0].model, 'opus');
    assert.equal(rows[0].enginePin, true);
    assert.equal(rows[0].modelPin, true);
    assert.equal(rows[0].allowFallback, false);
  });

  it('applies row policy fields to tasks without clobbering explicit task values, except pinned row engine/model', () => {
    const rows = extractWavePlan([
      '<wave-plan>',
      JSON.stringify({
        tasks: [
          {
            wave: 1,
            task: 'Core',
            ownedFiles: ['a.mjs'],
            role: 'heavy',
            difficulty: 'high',
            effort: 'high',
            engine: 'codex',
            model: 'gpt-5-codex',
            enginePin: true,
            modelPin: true,
            allowFallback: false,
            limits: { maxRetries: 3 },
            budget: { maxTokens: 10000 },
          },
        ],
      }),
      '</wave-plan>',
    ].join('\n'));

    const [merged] = applyPlanToTasks(
      [{ wave: 1, title: 'Core', prompt: 'Work on a.mjs', engine: 'claude', difficulty: 'medium' }],
      rows,
    );
    assert.equal(merged.engine, 'codex');
    assert.equal(merged.model, 'gpt-5-codex');
    assert.equal(merged.enginePin, true);
    assert.equal(merged.modelPin, true);
    assert.equal(merged.role, 'heavy');
    assert.equal(merged.difficulty, 'medium');
    assert.equal(merged.effort, 'high');
    assert.equal(merged.allowFallback, false);
    assert.deepEqual(merged.limits, { maxRetries: 3 });
    assert.deepEqual(merged.budget, { maxTokens: 10000 });
  });
});

describe('applyRunOptions respects pins and preserves policy fields', () => {
  it('locks pinned engine/model and drops unpinned model when engine changes', () => {
    const out = applyRunOptions(
      [
        { title: 'Pinned both', engine: 'codex', model: 'o3', enginePin: true, modelPin: true, role: 'heavy', effort: 'high', allowFallback: false },
        { title: 'Pinned model only', engine: 'claude', model: 'opus', modelPin: true, difficulty: 'high' },
        { title: 'Unpinned', engine: 'claude', model: 'sonnet', role: 'execute' },
      ],
      { engine: 'agy', model: 'gemini-pro' },
    );

    assert.equal(out[0].engine, 'codex');
    assert.equal(out[0].model, 'o3');
    assert.equal(out[0].enginePin, true);
    assert.equal(out[0].modelPin, true);
    assert.equal(out[0].role, 'heavy');
    assert.equal(out[0].effort, 'high');
    assert.equal(out[0].allowFallback, false);

    assert.equal(out[1].engine, 'agy');
    assert.equal(out[1].model, 'gemini-pro');
    assert.equal(out[1].difficulty, 'high');

    assert.equal(out[2].engine, 'agy');
    assert.equal(out[2].model, 'gemini-pro');
    assert.equal(out[2].role, 'execute');

    const sameEngineModelPin = applyRunOptions(
      [{ title: 'Same engine', engine: 'claude', model: 'opus', modelPin: true }],
      { engine: 'claude', model: 'haiku' },
    );
    assert.equal(sameEngineModelPin[0].engine, 'claude');
    assert.equal(sameEngineModelPin[0].model, 'opus');
  });
});

describe('end-to-end plan -> draft -> launchRequest -> DB persistence', () => {
  it('preserves every policy field through draft, launch request, and SQLite', () => {
    const db = createFixture();
    try {
      const planText = [
        '<wave-plan>',
        JSON.stringify({
          tasks: [
            {
              wave: 1,
              task: 'Implement policy core',
              ownedFiles: ['src/domain/execution-policy.mjs'],
              expectedOutcome: 'Validated policy',
              verification: 'node --test test/execution-policy.test.mjs',
              role: 'heavy',
              difficulty: 'xhigh',
              effort: 'high',
              engine: 'codex',
              model: 'gpt-5-codex',
              enginePin: true,
              modelPin: true,
              allowFallback: false,
              limits: { maxRetries: 2, maxTurns: 15, maxDurationMs: 120000 },
              budget: { maxTokens: 80000, maxCostUsd: 1.25 },
            },
            {
              wave: 2,
              task: 'Wire policy tests',
              ownedFiles: ['test/execution-policy.test.mjs'],
              expectedOutcome: 'Tests pass',
              verification: 'node --test',
            },
          ],
        }),
        '</wave-plan>',
      ].join('\n');

      seedGoalSession(db, { id: 'ep-full', plan: planText });
      const plan = listBatchPlans(db).find((p) => p.sessionId === 'ep-full');
      assert.ok(plan);

      const draft = openBatchDraft(db, { id: 9, title: 'Policy' }, plan.steps);
      const req = batchLaunchRequest({ ...draft, engine: 'claude', model: 'sonnet' });

      const t0 = req.tasks[0];
      assert.equal(t0.engine, 'codex');
      assert.equal(t0.model, 'gpt-5-codex');
      assert.equal(t0.role, 'heavy');
      assert.equal(t0.difficulty, 'xhigh');
      assert.equal(t0.effort, 'high');
      assert.equal(t0.enginePin, true);
      assert.equal(t0.modelPin, true);
      assert.equal(t0.allowFallback, false);
      assert.deepEqual(t0.limits, { maxRetries: 2, maxTurns: 15, maxDurationMs: 120000 });
      assert.deepEqual(t0.budget, { maxTokens: 80000, maxCostUsd: 1.25 });

      const t1 = req.tasks[1];
      assert.equal(t1.engine, 'claude');
      assert.equal(t1.model, 'sonnet');
      assert.equal(t1.role, undefined);

      const batchId = createBatchRecord(db, { title: req.title });
      req.tasks.forEach((task, i) => {
        insertBatchTask(db, { batchId, ord: i, ...task });
      });

      const saved = getBatch(db, batchId);
      assert.equal(saved.tasks.length, 2);
      assert.equal(saved.tasks[0].role, 'heavy');
      assert.equal(saved.tasks[0].difficulty, 'xhigh');
      assert.equal(saved.tasks[0].effort, 'high');
      assert.equal(saved.tasks[0].engine, 'codex');
      assert.equal(saved.tasks[0].model, 'gpt-5-codex');
      assert.equal(saved.tasks[0].enginePin, true);
      assert.equal(saved.tasks[0].modelPin, true);
      assert.equal(saved.tasks[0].allowFallback, false);
      assert.deepEqual(saved.tasks[0].limits, { maxRetries: 2, maxTurns: 15, maxDurationMs: 120000 });
      assert.deepEqual(saved.tasks[0].budget, { maxTokens: 80000, maxCostUsd: 1.25 });

      assert.equal(saved.tasks[1].role, null);
      assert.equal(saved.tasks[1].difficulty, null);
      assert.equal(saved.tasks[1].effort, null);
      assert.equal(saved.tasks[1].enginePin, false);
      assert.equal(saved.tasks[1].modelPin, false);
      assert.equal(saved.tasks[1].allowFallback, true);
      assert.equal(saved.tasks[1].limits, null);
      assert.equal(saved.tasks[1].budget, null);
    } finally {
      db.close();
    }
  });

  it('rejects invalid execution policies in draft, launch request, and insertBatchTask', () => {
    const db = createFixture();
    try {
      const badPlan = [
        '<wave-plan>',
        JSON.stringify({
          tasks: [
            { wave: 1, task: 'Implement policy core', ownedFiles: ['a.mjs'], engine: 'codex', effort: 'max' },
          ],
        }),
        '</wave-plan>',
      ].join('\n');
      seedGoalSession(db, { id: 'ep-bad', plan: badPlan });
      const plan = listBatchPlans(db).find((p) => p.sessionId === 'ep-bad');
      assert.throws(() => openBatchDraft(db, { id: 9, title: 'Policy' }, plan.steps), /Invalid execution policy/i);

      assert.throws(
        () => batchLaunchRequest({ title: 'Bad', tasks: [{ title: 'T', prompt: 'P', wave: 1, difficulty: 'extreme' }] }),
        /Invalid execution policy/i,
      );

      const batchId = createBatchRecord(db, { title: 'Bad DB' });
      assert.throws(
        () => insertBatchTask(db, { batchId, title: 'T', prompt: 'P', engine: 'codex', effort: 'max' }),
        /Invalid execution policy/i,
      );
    } finally {
      db.close();
    }
  });

  it('keeps existing read-only databases valid when policy columns are missing', () => {
    const ro = new DatabaseSync(':memory:');
    try {
      ro.exec(`
        CREATE TABLE batches (
          id INTEGER PRIMARY KEY, source_session_id TEXT, title TEXT, project TEXT,
          repo_root TEXT, base_branch TEXT, integration_branch TEXT, integration_worktree TEXT,
          status TEXT, max_concurrency INTEGER, expected_result TEXT, preflight_json TEXT,
          risk_tier TEXT, goal_id INTEGER, created_at TEXT, updated_at TEXT
        );
        CREATE TABLE batch_tasks (
          id INTEGER PRIMARY KEY, batch_id INTEGER, ord INTEGER, wave INTEGER, title TEXT,
          prompt TEXT, extra_context TEXT, engine TEXT, model TEXT, status TEXT,
          session_id TEXT, worktree_path TEXT, branch_name TEXT, error TEXT,
          owned_files TEXT, expected_outcome TEXT, created_at TEXT, updated_at TEXT
        );
        CREATE TABLE batch_reviews (
          id INTEGER, batch_id INTEGER, round INTEGER, profile TEXT, session_id TEXT,
          status TEXT, verdict TEXT, summary TEXT, result_json TEXT, created_at TEXT, updated_at TEXT
        );
        INSERT INTO batches (id, source_session_id, title, status, max_concurrency) VALUES (1, 's', 'Old', 'merged', 1);
        INSERT INTO batch_tasks (id, batch_id, ord, wave, title, prompt, extra_context, engine, model, status, worktree_path, branch_name, owned_files, expected_outcome)
        VALUES (1, 1, 0, 1, 'Legacy', 'Do it', '', 'claude', 'sonnet', 'done', '', '', '[]', '');
      `);
      ro.exec('PRAGMA query_only = ON');

      assert.equal(ensureTaskExecutionPolicyColumns(ro), false);
      const batch = getBatch(ro, 1);
      assert.equal(batch.tasks[0].role, null);
      assert.equal(batch.tasks[0].difficulty, null);
      assert.equal(batch.tasks[0].effort, null);
      assert.equal(batch.tasks[0].enginePin, false);
      assert.equal(batch.tasks[0].modelPin, false);
      assert.equal(batch.tasks[0].allowFallback, true);
      assert.equal(batch.tasks[0].limits, null);
      assert.equal(batch.tasks[0].budget, null);

      assert.throws(
        () => insertBatchTask(ro, { batchId: 1, title: 'T', prompt: 'P', role: 'heavy' }),
        /batch_tasks policy columns are missing/i,
      );
    } finally {
      ro.close();
    }
  });
});

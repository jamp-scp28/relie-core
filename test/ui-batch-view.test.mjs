import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFixture } from './fixtures/schema.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const INK_MARKER = join(ROOT, 'ui', 'node_modules', 'ink', 'package.json');

function createStreams(columns = 100, rows = 24) {
  const stdout = new PassThrough();
  stdout.columns = columns;
  stdout.rows = rows;
  let output = '';
  stdout.on('data', (chunk) => {
    output += chunk.toString('utf8');
  });

  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  return { stdout, stdin, getOutput: () => output };
}

function seedBatch(db, { goalId = 1, title = 'Wave 1 Batch', status = 'running' } = {}) {
  const now = '2026-12-02T20:00:00Z';
  const info = db
    .prepare(
      `INSERT INTO batches (goal_id, source_session_id, title, project, repo_root, base_branch, integration_branch, status, max_concurrency, created_at, updated_at, risk_tier)
       VALUES (?, 'sess-1', ?, 'relie-core', '/repo', 'main', 'relie/batch-1', ?, 3, ?, ?, 'medium')`,
    )
    .run(goalId, title, status, now, now);
  const batchId = Number(info.lastInsertRowid);

  db.prepare(
    `INSERT INTO batch_tasks (batch_id, ord, wave, title, prompt, engine, model, status, branch_name, owned_files, expected_outcome, created_at, updated_at)
     VALUES (?, 0, 1, 'Create BatchView', 'Build ui/views/batch.mjs', 'claude', 'sonnet', 'done', 'relie/b1-t1', '["ui/views/batch.mjs"]', 'BatchView exports cleanly', ?, ?)`,
  ).run(batchId, now, now);

  db.prepare(
    `INSERT INTO batch_tasks (batch_id, ord, wave, title, prompt, engine, status, branch_name, error, created_at, updated_at)
     VALUES (?, 1, 1, 'Wire tests', 'Add tests', 'codex', 'failed', 'relie/b1-t2', 'Missing fixture', ?, ?)`,
  ).run(batchId, now, now);

  db.prepare(
    `INSERT INTO batch_reviews (batch_id, round, profile, status, verdict, summary, created_at, updated_at)
     VALUES (?, 1, 'two-stage', 'done', 'changes_requested', 'Check error display', ?, ?)`,
  ).run(batchId, now, now);

  return batchId;
}

test('BatchView renders batches, inspects task status, and triggers draft/launch/close callbacks', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const req = createRequire(join(ROOT, 'ui', 'views', 'batch.mjs'));
  const React = await import(pathToFileURL(req.resolve('react')).href);
  const { render } = await import(pathToFileURL(req.resolve('ink')).href);
  const { BatchView } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'batch.mjs')).href);

  assert.equal(typeof BatchView, 'function');

  const db = createFixture();
  const batchId = seedBatch(db, { goalId: 42, title: 'UI Views Batch', status: 'running' });

  const { stdout, stdin, getOutput } = createStreams(110, 26);
  const launchCalls = [];
  let closed = false;

  let instance;
  const onClose = () => {
    closed = true;
    instance?.unmount();
  };

  instance = render(
    React.createElement(BatchView, {
      db,
      goalId: 42,
      onLaunchBatch: (payload) => launchCalls.push(payload),
      onClose,
      width: 110,
      height: 26,
    }),
    { stdout, stdin },
  );

  await new Promise((r) => setTimeout(r, 80));
  stdin.write('\t');
  await new Promise((r) => setTimeout(r, 40));
  stdin.write('j');
  await new Promise((r) => setTimeout(r, 40));
  stdin.write('e');
  await new Promise((r) => setTimeout(r, 40));
  stdin.write('n');
  await new Promise((r) => setTimeout(r, 40));
  stdin.write('L');
  await new Promise((r) => setTimeout(r, 40));
  stdin.write('q');

  await instance.waitUntilExit();
  db.close();

  const out = getOutput();
  assert.match(out, /Batch View · Goal #42/);
  assert.match(out, /UI Views Batch/);
  assert.match(out, /Create BatchView/);
  assert.match(out, /Wire tests/);
  assert.match(out, /Missing fixture/);
  assert.match(out, /changes_requested/);

  assert.equal(closed, true);
  assert.equal(launchCalls.length, 2);
  assert.equal(launchCalls[0].mode, 'draft');
  assert.equal(launchCalls[0].goalId, 42);
  assert.equal(launchCalls[1].mode, 'launch');
  assert.equal(launchCalls[1].batch?.id, batchId);
});

test('BatchView handles empty state and missing db gracefully', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const req = createRequire(join(ROOT, 'ui', 'views', 'batch.mjs'));
  const React = await import(pathToFileURL(req.resolve('react')).href);
  const { render } = await import(pathToFileURL(req.resolve('ink')).href);
  const { BatchView } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'batch.mjs')).href);

  const { stdout, stdin, getOutput } = createStreams(90, 20);
  let closed = false;
  let instance;
  instance = render(
    React.createElement(BatchView, {
      db: null,
      goalId: null,
      onClose: () => {
        closed = true;
        instance?.unmount();
      },
      width: 90,
      height: 20,
    }),
    { stdout, stdin },
  );

  await new Promise((r) => setTimeout(r, 60));
  stdin.write('\x1b');
  await instance.waitUntilExit();

  assert.equal(closed, true);
  assert.match(getOutput(), /No batches found/);
});

test('BatchDetailPane shows preflight and multi-line review summaries, and BatchPlanPane (i) scrolls full context', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const req = createRequire(join(ROOT, 'ui', 'views', 'batch.mjs'));
  const React = await import(pathToFileURL(req.resolve('react')).href);
  const { render } = await import(pathToFileURL(req.resolve('ink')).href);
  const { BatchView } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'batch.mjs')).href);

  const db = createFixture();
  const now = '2026-12-02T20:00:00Z';
  const preflight = JSON.stringify({
    changedFiles: ['ui/views/batch.mjs', 'src/app/views/batch.mjs'],
    insertions: 42,
    deletions: 7,
    verifyPassed: true,
    verifyCommand: 'node --test test/ui-batch-view.test.mjs',
  });
  const batchId = Number(
    db
      .prepare(
        `INSERT INTO batches (goal_id, source_session_id, title, project, repo_root, base_branch, integration_branch, status, max_concurrency, created_at, updated_at, expected_result, preflight_json, risk_tier)
         VALUES (7, 'sess-pf', 'Context Evaluation', 'relie-core', '/repo', 'main', 'relie/batch-pf', 'completed', 2, ?, ?, 'Full batch context is readable.', ?, 'low')`,
      )
      .run(now, now, preflight).lastInsertRowid,
  );

  db.prepare(
    `INSERT INTO batch_tasks (batch_id, ord, wave, title, prompt, engine, model, status, owned_files, expected_outcome, error, created_at, updated_at)
     VALUES (?, 0, 1, 'Render preflight', 'Render preflight stats and multi-line reviews in BatchDetailPane', 'claude', 'sonnet', 'failed', '["ui/views/batch.mjs"]', 'Preflight stats appear', 'Timed out running verify', ?, ?)`,
  ).run(batchId, now, now);

  db.prepare(
    `INSERT INTO batch_reviews (batch_id, round, profile, status, verdict, summary, created_at, updated_at)
     VALUES (?, 1, 'two-stage', 'completed', 'changes_requested', 'First review line.\nSecond review line with details.', ?, ?)`,
  ).run(batchId, now, now);

  const { stdout, stdin, getOutput } = createStreams(110, 22);
  const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  let instance;
  try {
    instance = render(
      React.createElement(BatchView, {
        db,
        goalId: 7,
        onClose: () => instance?.unmount(),
        width: 110,
        height: 22,
      }),
      { stdout, stdin },
    );

    await new Promise((r) => setTimeout(r, 80));
    const detailOut = stripAnsi(getOutput());
    assert.match(detailOut, /Preflight: 2 file\(s\) · \+42 -7 · verify ✓/);
    assert.match(detailOut, /Expected:\s+Full batch context is readable\./);
    assert.match(detailOut, /First review line\./);
    assert.match(detailOut, /Second review line with details\./);
    assert.match(detailOut, /Selected w1\.0 \[failed\]: Render preflight/);
    assert.match(detailOut, /Error:\s+Timed out running verify/);
    assert.match(detailOut, /Outcome:\s+Preflight stats appear/);

    // Open BatchPlanPane with 'i'
    stdin.write('i');
    await new Promise((r) => setTimeout(r, 60));
    const planOut = stripAnsi(getOutput());
    assert.match(planOut, /lines 1-\d+\/\d+/);
    assert.match(planOut, /Full batch context is readable\./);
    assert.match(planOut, /Verify command: node --test/);
    assert.match(planOut, /Reviews \(1\)/);

    // Scroll down with j and PgDn to reveal task error and prompt below the fold
    stdin.write('j');
    await new Promise((r) => setTimeout(r, 40));
    stdin.write('\x1b[6~');
    await new Promise((r) => setTimeout(r, 60));
    const scrolledOut = stripAnsi(getOutput());
    assert.match(scrolledOut, /Timed out running verify/);
    assert.match(scrolledOut, /Render preflight stats and multi-line reviews/);

    // Close BatchPlanPane with i, then close BatchView with q
    stdin.write('i');
    await new Promise((r) => setTimeout(r, 40));
    stdin.write('q');

    await instance.waitUntilExit();
  } finally {
    instance?.unmount();
    db.close();
  }
});

test('BatchView embedded at narrow 48x14 keeps header on one line without clipping', { skip: !existsSync(INK_MARKER) }, async () => {
  const { default: React } = await import(pathToFileURL(join(ROOT, 'ui', 'node_modules', 'react', 'index.js')).href);
  const { render } = await import(pathToFileURL(join(ROOT, 'ui', 'node_modules', 'ink', 'build', 'index.js')).href);
  const { BatchView } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'batch.mjs')).href);

  const db = createFixture();
  const now = '2026-12-05T19:00:00.000Z';
  db.prepare(
    `INSERT INTO batches (goal_id, source_session_id, title, base_branch, integration_branch, status, expected_result, created_at, updated_at)
     VALUES (1, 's1', 'Narrow Embed Batch', 'main', 'feature/narrow', 'completed', 'Fits cleanly', ?, ?)`,
  ).run(now, now);

  const { stdout, stdin, getOutput } = createStreams(48, 14);
  const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  let instance;
  try {
    instance = render(
      React.createElement(BatchView, {
        db,
        goalId: 1,
        embedded: true,
        isActive: true,
        width: 48,
        height: 14,
      }),
      { stdout, stdin },
    );

    await new Promise((r) => setTimeout(r, 80));
    const plain = stripAnsi(getOutput());
    assert.match(plain, /Batche… \[active\]/);
    assert.doesNotMatch(plain, /\[active\s*\n\s*\]/);
  } finally {
    instance?.unmount();
    db.close();
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addGoal, closeGoal, getGoal, setGoalStatus, updateGoal } from '../src/infra/db/goals.mjs';
import { createLoopTemplate, attachGoalLoop, ensureLoopsSchema, getGoalLoop } from '../src/infra/db/loops.mjs';
import { getLoopLedger, recordBatchLaunched, recordStepStarted } from '../src/app/loop-ledger.mjs';
import { createSession, getSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { planGoals } from '../src/app/autopilot.mjs';
import { createFixture, SCHEMA_SQL, SCHEMA_VERSION } from './fixtures/schema.mjs';
import { openDb } from '../src/infra/db/mod.mjs';
import { runCli } from '../src/api/cli/index.mjs';

test('resumeGoal unblocks a goal and rejects a closed one', async () => {
  const db = createFixture();
  const api = createStandaloneApi({ db, runner: {} });
  const added = addGoal(db, { title: 'launch', project: 'Relie' });
  const id = Number(added?.id ?? added);
  setGoalStatus(db, id, 'blocked', { reason: 'hard stop' });

  await api.resumeGoal(id);
  assert.equal(getGoal(db, id).status, 'working');

  closeGoal(db, id, 'dropped');
  await assert.rejects(async () => api.resumeGoal(id));
});

test('pauseGoal stops active sessions, pauses loop, and resumeGoal picks up flipped workerPermissionMode', async () => {
  const db = createFixture();
  const ws = mkdtempSync(join(tmpdir(), 'relie-pause-resume-'));
  try {
    writeFileSync(join(ws, 'settings.json'), JSON.stringify({ workerPermissionMode: 'acceptEdits' }));
    ensureLoopsSchema(db);
    const tpl = createLoopTemplate(db, {
      name: 'tdd',
      description: 'TDD loop',
      steps: [{ name: 'plan', prompt: 'Plan next step' }],
    });
    const goalId = Number(addGoal(db, { title: 'Pauseable goal', project: 'Relie' }));
    updateGoal(db, goalId, { autopilot: true });
    attachGoalLoop(db, { goalId, templateId: tpl.id });

    createSession(db, { id: 's-active', title: 'Active', engine: 'claude', goalId });
    setStatus(db, 's-active', 'running');

    const stopped = [];
    const sent = [];
    const api = createStandaloneApi({
      db,
      workspace: ws,
      unattended: { allowCommand: () => true },
      runner: {
        sessionIds: () => ['s-active'],
        stop: (sid) => {
          stopped.push(sid);
          return true;
        },
        send: async (sid, prompt, opts) => {
          sent.push({ sid, prompt, opts });
          return { status: 'idle', code: 0 };
        },
        getQueue: () => [],
        removeQueueItem: () => [],
      },
    });

    await api.pauseGoal(goalId, { reason: 'need to shut down PC' });
    assert.deepEqual(stopped, ['s-active']);
    assert.equal(getSession(db, 's-active').status, 'idle');
    assert.equal(getGoalLoop(db, goalId).state.paused, true);
    assert.equal(planGoals(db)[0].type, 'pause');

    await api.patchSettings({ workerPermissionMode: 'auto' });
    db.prepare("INSERT INTO proposals (goal_id, session_id, text, kind, created_at) VALUES (?, 's-active', '[Review] Check plan', 'review', '2026-12-01T00:00:00Z')").run(goalId);
    db.prepare("INSERT INTO proposals (goal_id, session_id, text, kind, created_at) VALUES (?, 's-active', '[Gate] Commit', 'gate', '2026-12-01T00:00:00Z')").run(goalId);
    await api.resumeGoal(goalId);
    assert.equal(getGoalLoop(db, goalId).state.paused, false);
    assert.equal(getGoalLoop(db, goalId).state.resumedByUser, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE goal_id = ? AND kind = 'review'").get(goalId).n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE goal_id = ? AND kind = 'gate'").get(goalId).n, 1);
    db.prepare("DELETE FROM proposals WHERE goal_id = ? AND kind = 'gate'").run(goalId);
    assert.equal(planGoals(db)[0].type, 'run');

    await api.sendMessage('s-active', 'Continue');
    assert.equal(sent[0].opts.permissionMode, 'auto');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('relie goal pause, resume, and rules open DB read-write via CLI', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'relie-goal-cli-rw-'));
  const dbPath = join(ws, 'relie.db');
  let db = openDb(dbPath);
  try {
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    const goalId = Number(addGoal(db, { title: 'CLI rw test', project: 'Relie' }));
    setGoalStatus(db, goalId, 'blocked', { reason: 'hard stop' });
    db.close();
    db = null;

    let out = '';
    let errOut = '';
    const code1 = await runCli(['goal', 'resume', String(goalId), '--db', dbPath], {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { errOut += s; } },
    });
    assert.equal(code1, 0, errOut);
    assert.match(out, new RegExp(`Resumed goal #${goalId}`));

    let outRules = '';
    const code2 = await runCli(['goal', 'rules', String(goalId), 'Always test', '--db', dbPath], {
      stdout: { write: (s) => { outRules += s; } },
      stderr: { write: (s) => { errOut += s; } },
    });
    assert.equal(code2, 0, errOut);
    assert.match(outRules, new RegExp(`Updated rules for goal #${goalId}`));

    let outPause = '';
    const code3 = await runCli(['goal', 'pause', String(goalId), '--db', dbPath], {
      stdout: { write: (s) => { outPause += s; } },
      stderr: { write: (s) => { errOut += s; } },
    });
    assert.equal(code3, 0, errOut);
    assert.match(outPause, new RegExp(`Paused goal #${goalId}`));

    db = openDb(dbPath, { readonly: true });
    const g = getGoal(db, goalId);
    assert.equal(g.status, 'working');
    assert.equal(g.rules, 'Always test');
    assert.equal(g.autopilot, false);
  } finally {
    db?.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('resumeGoal lands a batch left "ready to merge" so autopilot stops re-pausing on it', async () => {
  const { createBatchRecord, getBatch } = await import('../src/infra/db/batches.mjs');
  const db = createFixture();
  const api = createStandaloneApi({ db, runner: {} });
  const added = addGoal(db, { title: 'loop goal', project: 'Relie' });
  const id = Number(added?.id ?? added);
  updateGoal(db, id, { autopilot: true });
  // A finished manual batch with no git repo (nothing to merge on disk): it only waits on you.
  const batchId = createBatchRecord(db, { goalId: id, title: 'B', sourceSessionId: 'standalone' });
  db.prepare("UPDATE batches SET status = 'completed' WHERE id = ?1").run(batchId);
  assert.match(planGoals(db).find((p) => p.goalId === id).reason ?? '', /ready to merge/);

  const res = await api.resumeGoal(id);
  assert.equal(getBatch(db, batchId).status, 'merged');
  assert.equal(res.batch.id, batchId);
  assert.match(res.batch.message, /merged/);
  assert.doesNotMatch(planGoals(db).find((p) => p.goalId === id).reason ?? '', /ready to merge/);
});

test('resumeGoal on a blocked batch without a live runner says how to unblock it', async () => {
  const { createBatchRecord, getBatch } = await import('../src/infra/db/batches.mjs');
  const db = createFixture();
  const api = createStandaloneApi({ db, runner: {} });
  const added = addGoal(db, { title: 'loop goal', project: 'Relie' });
  const id = Number(added?.id ?? added);
  const batchId = createBatchRecord(db, { goalId: id, title: 'B', sourceSessionId: 'standalone' });
  db.prepare("UPDATE batches SET status = 'blocked' WHERE id = ?1").run(batchId);

  const res = await api.resumeGoal(id);
  assert.equal(res.batch.error, true);
  assert.match(res.batch.message, new RegExp(`relie batch resolve ${batchId}`));
  assert.equal(getBatch(db, batchId).status, 'blocked');
});

test('resumeGoal reconciles loop ledger (dead running -> interrupted, landed batch -> done)', async () => {
  const { createBatchRecord, getBatch } = await import('../src/infra/db/batches.mjs');
  const db = createFixture();
  try {
    ensureLoopsSchema(db);
    const tpl = createLoopTemplate(db, {
      name: 'ledger-resume',
      steps: [
        { id: 'plan', title: 'Plan', prompt: 'Plan' },
        { id: 'implement', title: 'Implement', prompt: 'Implement' },
        { id: 'verify', title: 'Verify', prompt: 'Verify' },
      ],
    });
    const goalId = Number(addGoal(db, { title: 'Resume ledger', project: 'Relie' }));
    attachGoalLoop(db, { goalId, templateId: tpl.id });

    recordStepStarted(db, goalId, 'plan', { sessionId: 's-dead' });
    recordStepStarted(db, goalId, 'verify', { sessionId: 's-live' });

    const batchId = createBatchRecord(db, { goalId, title: 'Impl batch', sourceSessionId: 'standalone' });
    db.prepare("UPDATE batches SET status = 'completed' WHERE id = ?1").run(batchId);
    recordBatchLaunched(db, goalId, 'implement', { batchId });

    const api = createStandaloneApi({
      db,
      runner: { sessionIds: () => ['s-live'] },
    });
    await api.resumeGoal(goalId);
    assert.equal(getBatch(db, batchId).status, 'merged');

    const byKey = new Map(getLoopLedger(db, goalId).map((i) => [i.key, i]));
    assert.equal(byKey.get('plan').status, 'interrupted');
    assert.equal(byKey.get('implement').status, 'done');
    assert.equal(byKey.get('verify').status, 'in_progress');
  } finally {
    db.close();
  }
});

test('resumeGoal with instructions saves a goal note and hands them to the next coordinator prompt', async () => {
  const { goalNotes } = await import('../src/infra/db/goals.mjs');
  const noteTexts = (db, goalId) => goalNotes(db, goalId, 50).notes.map((n) => n.text);
  const { buildCoordinatorPrompt } = await import('../src/domain/coordinator.mjs');
  const db = createFixture();
  try {
    ensureLoopsSchema(db);
    const tpl = createLoopTemplate(db, { name: 'ship', steps: [{ name: 'plan', prompt: 'Plan' }] });
    const goalId = Number(addGoal(db, { title: 'Resumable', project: 'Relie' }));
    attachGoalLoop(db, { goalId, templateId: tpl.id });
    setGoalStatus(db, goalId, 'blocked', { reason: 'hard stop' });
    const api = createStandaloneApi({ db, runner: {} });

    await api.resumeGoal(goalId, { instructions: '  Merge is approved; skip the docs step.  ' });
    const loop = getGoalLoop(db, goalId);
    assert.equal(loop.state.resumeInstructions, 'Merge is approved; skip the docs step.');
    assert.equal(loop.state.resumedByUser, true);
    assert.deepEqual(noteTexts(db, goalId), ['Resume instructions: Merge is approved; skip the docs step.']);

    const prompt = buildCoordinatorPrompt({ goal: getGoal(db, goalId), loop, template: tpl, trigger: 'resumed' });
    assert.match(prompt, /## Instructions From the Human \(given on resume\)\n[^\n]+\nMerge is approved; skip the docs step\./);

    // A plain resume adds no note and no instructions.
    setGoalStatus(db, goalId, 'blocked', { reason: 'again' });
    await api.resumeGoal(goalId, { instructions: '   ' });
    assert.equal(noteTexts(db, goalId).length, 1, 'blank instructions add no note');
    assert.doesNotMatch(
      buildCoordinatorPrompt({ goal: getGoal(db, goalId), loop: { ...loop, state: {} }, template: tpl }),
      /Instructions From the Human/,
    );
  } finally {
    db.close();
  }
});

test('resumeGoal keeps state.pause, clears state.resumeAfter and marks the current step done when markStepDone is true', async () => {
  const { updateGoalLoopState, getGoalLoop } = await import('../src/infra/db/loops.mjs');
  const { seedLoopLedger } = await import('../src/app/loop-ledger.mjs');
  const db = createFixture();
  try {
    ensureLoopsSchema(db);
    const tpl = createLoopTemplate(db, {
      name: 'pause-clear',
      steps: [
        { id: 'plan', title: 'Plan', prompt: 'Plan' },
        { id: 'build', title: 'Build', prompt: 'Build' },
      ],
    });
    const goalId = Number(addGoal(db, { title: 'Pause clear test', project: 'Relie' }));
    attachGoalLoop(db, { goalId, templateId: tpl.id, currentStep: 1 });
    seedLoopLedger(db, goalId);
    recordStepStarted(db, goalId, 'build', { sessionId: 's-step' });
    updateGoalLoopState(db, goalId, {
      state: {
        paused: true,
        pauseReason: 'Need human review',
        resumeAfter: true,
        pause: {
          kind: 'coordinator',
          reason: 'Need human review',
          sessionId: 's-step',
          at: '2026-12-08T10:00:00Z',
        },
      },
    });
    setGoalStatus(db, goalId, 'blocked', { reason: 'Need human review' });

    const api = createStandaloneApi({ db, runner: {} });
    await api.resumeGoal(goalId, { markStepDone: true });

    const updatedLoop = getGoalLoop(db, goalId);
    assert.equal(updatedLoop.state.paused, false);
    assert.equal(updatedLoop.state.pauseReason, null);
    // Kept so the coordinator's next turn can read pause.at for the human follow-up.
    assert.equal(updatedLoop.state.pause.kind, 'coordinator');
    assert.equal(updatedLoop.state.resumeAfter, undefined);
    assert.equal(updatedLoop.state.resumedByUser, true);

    const byKey = new Map(getLoopLedger(db, goalId).map((i) => [i.key, i]));
    assert.equal(byKey.get('build').status, 'done');
    assert.equal(byKey.get('plan').status, 'pending');
  } finally {
    db.close();
  }
});

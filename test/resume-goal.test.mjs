import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addGoal, closeGoal, getGoal, setGoalStatus, updateGoal } from '../src/infra/db/goals.mjs';
import { createLoopTemplate, attachGoalLoop, ensureLoopsSchema, getGoalLoop } from '../src/infra/db/loops.mjs';
import { createSession, getSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { planGoals } from '../src/app/autopilot.mjs';
import { createFixture } from './fixtures/schema.mjs';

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

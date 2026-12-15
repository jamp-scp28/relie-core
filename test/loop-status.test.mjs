import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loopStatus, readWorkerStatus } from '../src/app/loop-status.mjs';
import { createFixture } from './fixtures/schema.mjs';
import { addGoal, getGoal, updateGoal } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema } from '../src/infra/db/loops.mjs';

const NOW = Date.parse('2026-12-09T02:00:00Z');

describe('readWorkerStatus', () => {
  it('returns active goals, prefers state.active over legacy current, and always returns nextTickAt', () => {
    const ws = mkdtempSync(join(tmpdir(), 'worker-status-'));
    try {
      assert.equal(readWorkerStatus(null), null);
      assert.deepEqual(readWorkerStatus(ws, { now: NOW, isAlive: () => true }), {
        alive: false,
        current: null,
        phase: null,
        phaseSessionId: null,
        phaseSince: null,
        active: [],
        nextTickAt: null,
      });

      const dir = join(ws, '.relie-core');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'worker.lock'), JSON.stringify({ pid: 42, heartbeatMs: NOW }));

      // Legacy single-goal state synthesizes active and still keeps nextTickAt.
      writeFileSync(
        join(dir, 'worker-state.json'),
        JSON.stringify({
          pid: 42,
          current: 7,
          phase: 'coordinator',
          phaseSessionId: 's7',
          phaseSince: '2026-12-09T01:59:58Z',
          nextTickAt: '2026-12-09T02:00:30Z',
        }),
      );
      assert.deepEqual(readWorkerStatus(ws, { now: NOW, isAlive: () => true }), {
        alive: true,
        current: 7,
        phase: 'coordinator',
        phaseSessionId: 's7',
        phaseSince: '2026-12-09T01:59:58Z',
        active: [{ goalId: 7, phase: 'coordinator', phaseSessionId: 's7', phaseSince: '2026-12-09T01:59:58Z' }],
        nextTickAt: '2026-12-09T02:00:30Z',
      });

      // Multi-goal active list takes precedence over stale legacy current and preserves nextTickAt.
      writeFileSync(
        join(dir, 'worker-state.json'),
        JSON.stringify({
          pid: 42,
          current: 99,
          phase: 'coordinator',
          active: [
            { goalId: 10, phase: 'step', phaseSessionId: 's10', phaseSince: '2026-12-09T01:59:50Z' },
            { goalId: 11, phase: 'batch', phaseSince: '2026-12-09T01:59:55Z' },
          ],
          nextTickAt: '2026-12-09T02:00:15Z',
        }),
      );
      assert.deepEqual(readWorkerStatus(ws, { now: NOW, isAlive: () => true }), {
        alive: true,
        current: 10,
        phase: 'step',
        phaseSessionId: 's10',
        phaseSince: '2026-12-09T01:59:50Z',
        active: [
          { goalId: 10, phase: 'step', phaseSessionId: 's10', phaseSince: '2026-12-09T01:59:50Z' },
          { goalId: 11, phase: 'batch', phaseSessionId: null, phaseSince: '2026-12-09T01:59:55Z' },
        ],
        nextTickAt: '2026-12-09T02:00:15Z',
      });

      // Worker-published active entries (`sessionId`, `since`) also normalize cleanly.
      writeFileSync(
        join(dir, 'worker-state.json'),
        JSON.stringify({
          pid: 42,
          current: 12,
          active: [
            { goalId: 12, phase: 'coordinator', sessionId: 's12', since: '2026-12-09T01:59:59Z' },
          ],
          nextTickAt: '2026-12-09T02:00:20Z',
        }),
      );
      assert.deepEqual(readWorkerStatus(ws, { now: NOW, isAlive: () => true }), {
        alive: true,
        current: 12,
        phase: 'coordinator',
        phaseSessionId: 's12',
        phaseSince: '2026-12-09T01:59:59Z',
        active: [
          { goalId: 12, phase: 'coordinator', phaseSessionId: 's12', phaseSince: '2026-12-09T01:59:59Z' },
        ],
        nextTickAt: '2026-12-09T02:00:20Z',
      });

      // Explicit empty active array overrides stale legacy current.
      writeFileSync(
        join(dir, 'worker-state.json'),
        JSON.stringify({
          pid: 42,
          current: 10,
          phase: 'step',
          active: [],
          nextTickAt: '2026-12-09T02:00:45Z',
        }),
      );
      assert.deepEqual(readWorkerStatus(ws, { now: NOW, isAlive: () => true }), {
        alive: true,
        current: null,
        phase: null,
        phaseSessionId: null,
        phaseSince: null,
        active: [],
        nextTickAt: '2026-12-09T02:00:45Z',
      });
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('loopStatus', () => {
  it('explains a missing worker and a goal with nothing to launch', () => {
    const ws = mkdtempSync(join(tmpdir(), 'loop-status-'));
    const db = createFixture();
    ensureLoopsSchema(db);
    try {
      const id = addGoal(db, { title: 'g' });
      updateGoal(db, id, { autopilot: true });
      const check = () => loopStatus({ db, workspace: ws, goal: getGoal(db, id), isAlive: () => true });

      assert.match(check().text, /no worker/);

      mkdirSync(join(ws, '.relie-core'), { recursive: true });
      writeFileSync(join(ws, '.relie-core', 'worker.lock'), JSON.stringify({ pid: 1, heartbeatMs: Date.now() }));
      assert.match(check().text, /no loop attached/);

      writeFileSync(join(ws, '.relie-core', 'worker-state.json'), JSON.stringify({ pid: 1, desktop: true }));
      assert.match(check().text, /Desktop is open/);

      db.prepare("INSERT INTO sessions (id, title, engine, status, created_at, updated_at, goal_id) VALUES ('s1','t','claude','idle','n','n',?1)").run(id);
      db.prepare("INSERT INTO proposals (session_id, text, kind, goal_id, created_at) VALUES ('s1','[Wave 1] do it','step',?1,'n')").run(id);
      // Wave steps alone aren't a batch plan: the session must also have written the plan table.
      assert.doesNotMatch(check().text, /batch plan/);
      db.prepare("INSERT INTO turns (session_id, role, text, created_at) VALUES ('s1','assistant',?1,'n')").run(
        '| Wave | Task | Owned Files | Expected Outcome | Verification |\n|---|---|---|---|---|\n| 1 | do it | `a.mjs` | done | node --test |',
      );
      assert.match(check().text, /press w to review the batch plan \(1 tasks\)/);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('matches active goals by active list and formats queued behind one or many goals', () => {
    const ws = mkdtempSync(join(tmpdir(), 'loop-status-multi-'));
    const db = createFixture();
    ensureLoopsSchema(db);
    try {
      const tpl = createLoopTemplate(db, {
        name: 'loop-multi',
        steps: [{ id: 'one', prompt: 'One' }],
        doneWhen: 'Done',
        hardStops: [],
      });
      const goalA = Number(addGoal(db, { title: 'goal a' }));
      const goalB = Number(addGoal(db, { title: 'goal b' }));
      const goalC = Number(addGoal(db, { title: 'goal c' }));
      for (const id of [goalA, goalB, goalC]) {
        updateGoal(db, id, { autopilot: true });
        attachGoalLoop(db, { goalId: id, templateId: tpl.id, currentStep: 0 });
      }

      const dir = join(ws, '.relie-core');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'worker.lock'), JSON.stringify({ pid: 7, heartbeatMs: NOW }));
      const check = (id) => loopStatus({ db, workspace: ws, goal: getGoal(db, id), now: NOW, isAlive: () => true });

      // Two active goals: each matches its own phase, third goal is queued behind both.
      writeFileSync(
        join(dir, 'worker-state.json'),
        JSON.stringify({
          pid: 7,
          current: goalA,
          phase: 'coordinator',
          active: [
            { goalId: goalA, phase: 'coordinator' },
            { goalId: goalB, phase: 'step' },
          ],
        }),
      );
      assert.deepEqual(check(goalA), { state: 'running', text: 'Running: coordinator is choosing the next step' });
      assert.deepEqual(check(goalB), { state: 'running', text: 'Running: starting the next loop step' });
      assert.deepEqual(check(goalC), {
        state: 'queued',
        text: `Queued behind goals #${goalA}, #${goalB}: starts on a worker tick`,
      });

      // Single active goal with batch phase and error on queued goal.
      writeFileSync(
        join(dir, 'worker-state.json'),
        JSON.stringify({
          pid: 7,
          active: [{ goalId: goalB, phase: 'batch' }],
          errors: { [goalC]: 'boom' },
        }),
      );
      assert.deepEqual(check(goalB), { state: 'running', text: 'Running: launching the batch' });
      assert.deepEqual(check(goalC), {
        state: 'queued',
        text: `Queued behind goal #${goalB}: starts on a worker tick · last error: boom`,
      });

      // Explicit empty active list beats stale legacy current.
      writeFileSync(
        join(dir, 'worker-state.json'),
        JSON.stringify({
          pid: 7,
          current: goalA,
          phase: 'step',
          active: [],
        }),
      );
      assert.deepEqual(check(goalA), { state: 'queued', text: 'Queued: starts on a worker tick' });

      // Legacy fallback without active still works.
      writeFileSync(
        join(dir, 'worker-state.json'),
        JSON.stringify({
          pid: 7,
          current: goalA,
          phase: 'batch',
        }),
      );
      assert.deepEqual(check(goalA), { state: 'running', text: 'Running: launching the batch' });
      assert.deepEqual(check(goalC), {
        state: 'queued',
        text: `Queued behind goal #${goalA}: starts on a worker tick`,
      });
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

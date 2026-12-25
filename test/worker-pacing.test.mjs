import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFixture } from './fixtures/schema.mjs';
import { runWorker } from '../src/app/worker.mjs';
import { readWorkerStatus } from '../src/app/loop-status.mjs';
import { touchWorkerWake, workerWakePath } from '../src/infra/worker-wake.mjs';
import { addGoal, updateGoal } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema } from '../src/infra/db/loops.mjs';
import { ensurePostmortemsSchema } from '../src/infra/db/postmortems.mjs';
import { addTurn } from '../src/infra/db/sessions.mjs';

const LONG_TICK_MS = 60_000;

function makeRunner(onSend) {
  let inFlight = 0;
  return {
    busy: () => inFlight > 0,
    stop: () => true,
    getQueue: () => [],
    removeQueueItem: () => [],
    send: async (id, prompt, opts = {}) => {
      inFlight += 1;
      try {
        await new Promise((r) => setTimeout(r, 5));
        await onSend({ id, prompt, opts });
        return { status: 'idle', code: 0 };
      } finally {
        inFlight -= 1;
      }
    },
  };
}

function seedLoopGoal(db, { autopilot = true } = {}) {
  ensureLoopsSchema(db);
  ensurePostmortemsSchema(db);
  const template = createLoopTemplate(db, {
    name: `pace-${Math.random().toString(36).slice(2, 8)}`,
    steps: [{ id: 'one', prompt: 'One' }, { id: 'two', prompt: 'Two' }],
    doneWhen: 'Both done',
    hardStops: [],
  });
  const goalId = Number(addGoal(db, { project: 'relie', title: 'Pacing goal' }));
  if (autopilot) updateGoal(db, goalId, { autopilot: true });
  attachGoalLoop(db, { goalId, templateId: template.id, currentStep: 0 });
  return goalId;
}

const decision = (step, stepKey) =>
  `<loop-decision>{"action":"continue","step":${step},"stepKey":"${stepKey}","effects":["read"],"nextPrompt":"Run ${stepKey}","reason":"go"}</loop-decision>`;

describe('worker pacing between loop steps', () => {
  it('runs the next coordinator turn right after a busy tick instead of sleeping a full tick', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-pace-'));
    const ctrl = new AbortController();
    try {
      seedLoopGoal(db);
      let coordinatorTurns = 0;
      const phases = [];
      const runner = makeRunner(async ({ id, prompt }) => {
        if (prompt.includes('You are the goal loop coordinator')) {
          coordinatorTurns += 1;
          const state = JSON.parse(readFileSync(join(ws, '.relie-core', 'worker-state.json'), 'utf8'));
          phases.push(state.phase);
          addTurn(db, { session: id, role: 'assistant', text: decision(coordinatorTurns - 1, coordinatorTurns === 1 ? 'one' : 'two') });
          if (coordinatorTurns >= 2) setTimeout(() => ctrl.abort(), 0);
        } else {
          addTurn(db, { session: id, role: 'assistant', text: 'step done' });
        }
      });

      const started = Date.now();
      await runWorker({
        db,
        workspace: ws,
        runner,
        signal: ctrl.signal,
        tickMs: LONG_TICK_MS,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      assert.equal(coordinatorTurns, 2, 'both loop steps ran');
      assert.ok(Date.now() - started < 15_000, `second step followed quickly (took ${Date.now() - started}ms, tick is ${LONG_TICK_MS}ms)`);
      assert.deepEqual(phases, ['coordinator', 'coordinator'], 'worker publishes the coordinator phase while it decides');
    } finally {
      ctrl.abort();
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('wakes from an idle sleep when the wake file is touched (e.g. a resume)', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-wake-'));
    const ctrl = new AbortController();
    try {
      // No autopilot yet: the first tick finds nothing and the worker sleeps a long tick.
      const goalId = seedLoopGoal(db, { autopilot: false });
      let coordinatorTurns = 0;
      const runner = makeRunner(async ({ id, prompt }) => {
        if (prompt.includes('You are the goal loop coordinator')) {
          coordinatorTurns += 1;
          addTurn(db, { session: id, role: 'assistant', text: '<loop-decision>{"action":"pause","step":0,"reason":"stop here"}</loop-decision>' });
          setTimeout(() => ctrl.abort(), 0);
        }
      });

      const started = Date.now();
      const run = runWorker({
        db,
        workspace: ws,
        runner,
        signal: ctrl.signal,
        tickMs: LONG_TICK_MS,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });
      await new Promise((r) => setTimeout(r, 300));
      updateGoal(db, goalId, { autopilot: true });
      touchWorkerWake(ws);
      const guard = setTimeout(() => ctrl.abort(), 10_000);
      await run;
      clearTimeout(guard);

      assert.equal(coordinatorTurns, 1, 'the touched wake file started a tick');
      assert.ok(Date.now() - started < 10_000, 'woke well before the 60s tick');
    } finally {
      ctrl.abort();
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('readWorkerStatus', () => {
  it('reports the phase while on a goal, the next tick when idle, and alive:false without a fresh lock', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-wstatus-'));
    try {
      const dir = join(ws, '.relie-core');
      touchWorkerWake(ws);
      assert.ok(readFileSync(workerWakePath(ws), 'utf8'));
      assert.equal(readWorkerStatus(ws, { isAlive: () => true }).alive, false, 'no lock -> not alive');

      const now = Date.parse('2026-12-09T02:00:00Z');
      writeFileSync(join(dir, 'worker.lock'), JSON.stringify({ pid: 42, heartbeatMs: now }));
      writeFileSync(join(dir, 'worker-state.json'), JSON.stringify({ pid: 42, current: 7, phase: 'coordinator', phaseSince: '2026-12-09T01:59:58Z' }));
      assert.deepEqual(readWorkerStatus(ws, { now, isAlive: () => true }), {
        alive: true,
        current: 7,
        phase: 'coordinator',
        phaseSessionId: null,
        phaseSince: '2026-12-09T01:59:58Z',
        active: [
          {
            goalId: 7,
            phase: 'coordinator',
            phaseSessionId: null,
            phaseSince: '2026-12-09T01:59:58Z',
          },
        ],
        nextTickAt: null,
      });

      writeFileSync(join(dir, 'worker-state.json'), JSON.stringify({ pid: 42, current: null, phase: 'coordinator', nextTickAt: '2026-12-09T02:00:30Z' }));
      const idle = readWorkerStatus(ws, { now, isAlive: () => true });
      assert.equal(idle.phase, null, 'a stale phase is not reported when the worker is between goals');
      assert.equal(idle.nextTickAt, '2026-12-09T02:00:30Z');

      assert.equal(readWorkerStatus(ws, { now: now + 120_000, isAlive: () => true }).alive, false, 'stale heartbeat -> not alive');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

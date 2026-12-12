import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import { DEFAULT_HARD_STOPS } from '../src/domain/coordinator.mjs';
import { runRetroAutomation } from '../src/app/retro-auto.mjs';
import { collectRetro } from '../src/app/retro.mjs';
import { addEvent, addGoal, closeGoal, goalEvents } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema, getLoopTemplate } from '../src/infra/db/loops.mjs';
import { listRetros, getRetro } from '../src/infra/db/retros.mjs';
import { listRetroAutoApplies } from '../src/infra/db/retro-auto-applies.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';

const addNote = (db, goal, data, now) => addEvent(db, { goal, kind: 'override', data, now });
const STOPS = DEFAULT_HARD_STOPS.map((s) => s.label);

function setup(db) {
  ensureLoopsSchema(db);
  const tpl = createLoopTemplate(db, {
    name: 'auto-loop',
    steps: [{ id: 'plan', prompt: 'Original plan' }],
    hardStops: [...STOPS],
    now: '2026-12-01T00:00:00Z',
  });
  let seq = 0;
  const sent = [];
  const api = {
    createSession: async () => {
      seq += 1;
      const id = `retro-s${seq}`;
      createSession(db, { id, title: 'Retro', engine: 'claude', project: 'p' });
      return { id, project: 'p' };
    },
    sendMessage: async (sessionId, prompt) => sent.push({ sessionId, prompt }),
  };
  const newGoal = (at) => {
    const goalId = addGoal(db, { project: 'p', title: `g@${at}`, now: at });
    attachGoalLoop(db, { goalId, templateId: tpl.id, now: at });
    return goalId;
  };
  return { tpl, api, sent, newGoal };
}

const SETTINGS = { retroAutoOnClose: true, retroSteeringThreshold: 3, retroAutoApply: true };

describe('app/retro-auto runRetroAutomation', () => {
  it('starts a retro when a goal closes, and not again while it is in flight', async () => {
    const db = createFixture();
    try {
      const { tpl, api, newGoal } = setup(db);
      const goalId = newGoal('2026-12-02T00:00:00Z');
      let r = await runRetroAutomation(db, api, SETTINGS, '2026-12-02T01:00:00Z');
      assert.deepEqual(r.started, [], 'open goal does not start a retro');

      closeGoal(db, goalId, 'done', '2026-12-03T00:00:00Z');
      r = await runRetroAutomation(db, api, SETTINGS, '2026-12-03T01:00:00Z');
      assert.equal(r.started.length, 1);
      assert.equal(r.started[0].reason, 'goal_closed');
      assert.equal(listRetros(db, { loopId: tpl.id }).length, 1);

      r = await runRetroAutomation(db, api, SETTINGS, '2026-12-03T02:00:00Z');
      assert.equal(r.started.length, 0);
      assert.equal(listRetros(db, { loopId: tpl.id }).length, 1);
    } finally {
      db.close();
    }
  });

  it('respects retroAutoOnClose=false and starts on the steering threshold instead', async () => {
    const db = createFixture();
    try {
      const { tpl, api, newGoal } = setup(db);
      const goalId = newGoal('2026-12-02T00:00:00Z');
      closeGoal(db, goalId, 'done', '2026-12-03T00:00:00Z');
      const off = { ...SETTINGS, retroAutoOnClose: false };
      let r = await runRetroAutomation(db, api, off, '2026-12-03T01:00:00Z');
      assert.equal(r.started.length, 0);

      const g2 = newGoal('2026-12-04T00:00:00Z');
      for (let i = 0; i < 3; i += 1) {
        addNote(db, g2, `Please also handle case ${i}, use a different approach`, `2026-12-04T0${i}:30:00Z`);
      }
      r = await runRetroAutomation(db, api, off, '2026-12-04T09:00:00Z');
      assert.equal(r.started.length, 1);
      assert.equal(r.started[0].reason, 'steering');
      assert.equal(listRetros(db, { loopId: tpl.id }).length, 1);
    } finally {
      db.close();
    }
  });

  it('repairs retros that need repair', async () => {
    const db = createFixture();
    try {
      const { tpl, api, sent, newGoal } = setup(db);
      closeGoal(db, newGoal('2026-12-02T00:00:00Z'), 'done', '2026-12-03T00:00:00Z');
      await runRetroAutomation(db, api, SETTINGS, '2026-12-03T01:00:00Z');
      const retro = listRetros(db, { loopId: tpl.id })[0];
      addTurn(db, {
        session: retro.sessionId,
        role: 'assistant',
        text: `<loop-revision>${JSON.stringify({ summary: 'Bad', hardStops: ['only-one'] })}</loop-revision>`,
      });
      collectRetro(db, retro.id);
      assert.equal(getRetro(db, retro.id).status, 'needs_repair');

      const r = await runRetroAutomation(db, api, SETTINGS, '2026-12-03T02:00:00Z');
      assert.deepEqual(r.repaired, [retro.id]);
      assert.equal(sent.length, 1);
      assert.equal(getRetro(db, retro.id).status, 'running');
    } finally {
      db.close();
    }
  });

  it('auto-applies a ready retro, keeps hard-stop changes pending with a note, then reverts when the next goal needs more steering', async () => {
    const db = createFixture();
    try {
      const { tpl, api, newGoal } = setup(db);
      const g1 = newGoal('2026-12-02T00:00:00Z');
      addNote(db, g1, 'Actually use a different approach for this', '2026-12-02T01:00:00Z');
      closeGoal(db, g1, 'done', '2026-12-03T00:00:00Z');
      await runRetroAutomation(db, api, SETTINGS, '2026-12-03T01:00:00Z');
      const retro = listRetros(db, { loopId: tpl.id })[0];
      addTurn(db, {
        session: retro.sessionId,
        role: 'assistant',
        text: `<loop-revision>${JSON.stringify({
          summary: 'Tighten plan',
          steps: [{ id: 'plan', prompt: 'Updated plan' }],
          hardStops: [...STOPS, 'extra-stop'],
        })}</loop-revision>`,
      });
      collectRetro(db, retro.id);
      assert.equal(getRetro(db, retro.id).status, 'ready');

      const r = await runRetroAutomation(db, api, SETTINGS, '2026-12-03T02:00:00Z');
      assert.deepEqual(r.applied, [retro.id]);
      assert.deepEqual(r.pending, [{ retroId: retro.id, changes: ['hard stops'] }]);
      const tplAfter = getLoopTemplate(db, tpl.id);
      assert.equal(tplAfter.steps[0].prompt, 'Updated plan');
      assert.deepEqual(tplAfter.hardStops, STOPS);
      const [apply] = listRetroAutoApplies(db, { retroId: retro.id });
      assert.equal(apply.baseline.steering, 1);
      const notes = goalEvents(db, g1, { limit: 50 }).filter((e) => e.kind === 'note');
      assert.ok(notes.some((n) => /hard stops/.test(n.data)), 'goal note about pending change');

      // Next goal closes with more steering than the baseline -> reverted.
      const g2 = newGoal('2026-12-04T00:00:00Z');
      for (let i = 0; i < 3; i += 1) {
        addNote(db, g2, `Instead, switch to approach ${i} and rewrite it`, `2026-12-04T0${i}:30:00Z`);
      }
      closeGoal(db, g2, 'done', '2026-12-05T00:00:00Z');
      const r2 = await runRetroAutomation(db, api, { ...SETTINGS, retroAutoOnClose: false }, '2026-12-05T01:00:00Z');
      assert.equal(r2.evaluated.length, 1);
      assert.equal(r2.evaluated[0].reason, 'steering_plus_friction_increased');
      assert.equal(getLoopTemplate(db, tpl.id).steps[0].prompt, 'Original plan');
      assert.equal(listRetroAutoApplies(db, { retroId: retro.id })[0].status, 'reverted');

      const r3 = await runRetroAutomation(db, api, { ...SETTINGS, retroAutoOnClose: false }, '2026-12-05T02:00:00Z');
      assert.equal(r3.evaluated.length, 0);
    } finally {
      db.close();
    }
  });

  it('leaves a ready retro alone when retroAutoApply is off', async () => {
    const db = createFixture();
    try {
      const { tpl, api, newGoal } = setup(db);
      closeGoal(db, newGoal('2026-12-02T00:00:00Z'), 'done', '2026-12-03T00:00:00Z');
      await runRetroAutomation(db, api, SETTINGS, '2026-12-03T01:00:00Z');
      const retro = listRetros(db, { loopId: tpl.id })[0];
      addTurn(db, {
        session: retro.sessionId,
        role: 'assistant',
        text: `<loop-revision>${JSON.stringify({ summary: 'Ok', steps: [{ id: 'plan', prompt: 'New' }] })}</loop-revision>`,
      });
      collectRetro(db, retro.id);
      const r = await runRetroAutomation(db, api, { ...SETTINGS, retroAutoApply: false }, '2026-12-03T02:00:00Z');
      assert.deepEqual(r.applied, []);
      assert.equal(getRetro(db, retro.id).status, 'ready');
    } finally {
      db.close();
    }
  });
});

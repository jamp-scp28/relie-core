import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFixture } from './fixtures/schema.mjs';
import { DEFAULT_HARD_STOPS } from '../src/domain/coordinator.mjs';
import { runRetroAutomation } from '../src/app/retro-auto.mjs';
import { collectRetro, retroWindow, startRetro } from '../src/app/retro.mjs';
import { addEvent, addGoal, closeGoal, goalEvents } from '../src/infra/db/goals.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema, getLoopTemplate } from '../src/infra/db/loops.mjs';
import { listRetros, getRetro, updateRetro } from '../src/infra/db/retros.mjs';
import { listRetroAutoApplies } from '../src/infra/db/retro-auto-applies.mjs';
import { loadGoalEvidence } from '../src/infra/db/retro-evidence.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
import { recordSuggestionOutcome, relabelSuggestionOutcome } from '../src/infra/db/suggestions.mjs';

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

  it('counts suggestion redirects (and relabels to redirect) as steering by default, ignores neutral outcomes, and respects countSuggestionRedirects=false', async () => {
    const db = createFixture();
    try {
      const { tpl, api, newGoal } = setup(db);
      const off = { ...SETTINGS, retroAutoOnClose: false };
      const g1 = newGoal('2026-12-04T00:00:00Z');

      // Non-redirect outcomes and neutral outcomes must never count as steering.
      recordSuggestionOutcome(db, { sessionId: 's1', goalId: g1, artifactId: 'a1', rev: 1, outcome: 'accepted', now: '2026-12-04T01:00:00Z' });
      recordSuggestionOutcome(db, { sessionId: 's1', goalId: g1, artifactId: 'a2', rev: 1, outcome: 'other_choice', now: '2026-12-04T01:01:00Z' });
      recordSuggestionOutcome(db, { sessionId: 's1', goalId: g1, artifactId: 'a3', rev: 1, outcome: 'answered_in_chat', now: '2026-12-04T01:02:00Z' });
      recordSuggestionOutcome(db, { sessionId: 's1', goalId: g1, artifactId: 'a4', rev: 1, outcome: 'changed_mind', now: '2026-12-04T01:03:00Z' });
      const unclearRow = recordSuggestionOutcome(db, { sessionId: 's1', goalId: g1, artifactId: 'a5', rev: 1, outcome: 'unclear', now: '2026-12-04T01:04:00Z' });

      // Redirects count; a redirect relabeled to changed_mind does not.
      recordSuggestionOutcome(db, { sessionId: 's1', goalId: g1, artifactId: 'r1', rev: 1, outcome: 'redirect', option: 'custom', reasons: ['alternative_proposal'], now: '2026-12-04T01:05:00Z' });
      recordSuggestionOutcome(db, { sessionId: 's1', goalId: g1, artifactId: 'r2', rev: 1, outcome: 'redirect', now: '2026-12-04T01:06:00Z' });
      const r3 = recordSuggestionOutcome(db, { sessionId: 's1', goalId: g1, artifactId: 'r3', rev: 1, outcome: 'redirect', now: '2026-12-04T01:07:00Z' });
      relabelSuggestionOutcome(db, r3.id, 'changed_mind');

      // Only 2 effective redirects (threshold is 3) -> does not trigger yet.
      let ev = loadGoalEvidence(db, g1, { includeRelated: false, until: '2026-12-04T02:00:00Z' });
      assert.equal(ev.events.filter((e) => e.kind === 'suggestion_redirect').length, 2);
      assert.equal(ev.events.filter((e) => e.kind === 'suggestion_redirect').every((e) => e.sessionId === 's1'), true);
      let res = await runRetroAutomation(db, api, off, '2026-12-04T02:00:00Z');
      assert.equal(res.started.length, 0);

      // Relabeling unclear -> redirect brings effective redirects to 3.
      relabelSuggestionOutcome(db, unclearRow.id, 'redirect');

      // Disabled flat or nested setting ignores redirects.
      res = await runRetroAutomation(db, api, { ...off, countSuggestionRedirects: false }, '2026-12-04T02:00:00Z');
      assert.equal(res.started.length, 0);
      res = await runRetroAutomation(db, api, { ...off, retro: { countSuggestionRedirects: false } }, '2026-12-04T02:00:00Z');
      assert.equal(res.started.length, 0);

      // On by default -> triggers steering retro.
      res = await runRetroAutomation(db, api, off, '2026-12-04T02:00:00Z');
      assert.equal(res.started.length, 1);
      assert.equal(res.started[0].reason, 'steering');
      assert.equal(listRetros(db, { loopId: tpl.id }).length, 1);
    } finally {
      db.close();
    }
  });

  it('reverts an auto-applied retro when the next goal has more suggestion redirects than baseline, unless disabled', async () => {
    const db = createFixture();
    try {
      const { tpl, api, newGoal } = setup(db);
      const g1 = newGoal('2026-12-02T00:00:00Z');
      closeGoal(db, g1, 'done', '2026-12-03T00:00:00Z');
      await runRetroAutomation(db, api, SETTINGS, '2026-12-03T01:00:00Z');
      const retro = listRetros(db, { loopId: tpl.id })[0];
      addTurn(db, {
        session: retro.sessionId,
        role: 'assistant',
        text: `<loop-revision>${JSON.stringify({
          summary: 'Update plan',
          steps: [{ id: 'plan', prompt: 'Updated plan' }],
        })}</loop-revision>`,
      });
      collectRetro(db, retro.id);
      await runRetroAutomation(db, api, SETTINGS, '2026-12-03T02:00:00Z');
      assert.equal(getLoopTemplate(db, tpl.id).steps[0].prompt, 'Updated plan');

      // Next goal closes with 0 goal_events steering, 2 redirect outcomes (using Z without .000Z).
      const g2 = newGoal('2026-12-04T00:00:00Z');
      recordSuggestionOutcome(db, { sessionId: 's2', goalId: g2, artifactId: 'r1', rev: 1, outcome: 'redirect', now: '2026-12-04T01:00:00Z' });
      recordSuggestionOutcome(db, { sessionId: 's2', goalId: g2, artifactId: 'r2', rev: 1, outcome: 'redirect', now: '2026-12-04T02:00:00Z' });
      recordSuggestionOutcome(db, { sessionId: 's2', goalId: g2, artifactId: 'n1', rev: 1, outcome: 'changed_mind', now: '2026-12-04T02:30:00Z' });
      closeGoal(db, g2, 'done', '2026-12-04T03:00:00Z');

      // When countSuggestionRedirects is off on evaluation, it keeps the apply? Check with loadGoalEvidence directly first.
      assert.equal(
        loadGoalEvidence(db, g2, { includeRelated: false, until: '2026-12-04T02:00:00.000Z', countSuggestionRedirects: true })
          .events.filter((e) => e.kind === 'suggestion_redirect').length,
        2,
        'mixed Z vs .000Z timestamps at the exact same second still match',
      );
      assert.equal(
        loadGoalEvidence(db, g2, { includeRelated: false, until: '2026-12-04T03:00:00.000Z', countSuggestionRedirects: false })
          .events.filter((e) => e.kind === 'suggestion_redirect').length,
        0,
      );

      // Default (on) reverts because steering rose from 0 to 2.
      const evalRes = await runRetroAutomation(db, api, { ...SETTINGS, retroAutoOnClose: false }, '2026-12-04T04:00:00.000Z');
      assert.equal(evalRes.evaluated.length, 1);
      assert.equal(evalRes.evaluated[0].reason, 'steering_plus_friction_increased');
      assert.equal(getLoopTemplate(db, tpl.id).steps[0].prompt, 'Original plan');
      assert.equal(listRetroAutoApplies(db, { retroId: retro.id })[0].status, 'reverted');
    } finally {
      db.close();
    }
  });

  it('retroWindow advances updatedAt for newer suggestion redirects and ignores neutral outcomes', async () => {
    const db = createFixture();
    try {
      const { tpl, api, newGoal } = setup(db);
      const g1 = newGoal('2026-12-01T00:00:00Z');
      closeGoal(db, g1, 'done', '2026-12-02T00:00:00Z');

      // Initial retro completes at 2026-12-02T01:00:00Z; goal is now already reviewed.
      await runRetroAutomation(db, api, SETTINGS, '2026-12-02T01:00:00Z');
      const firstRetro = listRetros(db, { loopId: tpl.id })[0];
      updateRetro(db, firstRetro.id, { status: 'applied' }, '2026-12-02T01:05:00Z');
      const since = firstRetro.createdAt;
      assert.equal(retroWindow(db, { loopId: tpl.id, reviewedUntil: since }).goalIds.length, 0);

      // Neutral outcomes do not advance updatedAt.
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: g1,
        artifactId: 'n1',
        rev: 1,
        outcome: 'changed_mind',
        now: '2026-12-02T02:00:00Z',
      });
      assert.equal(retroWindow(db, { loopId: tpl.id, reviewedUntil: since }).goalIds.length, 0);

      // A newer redirect advances updatedAt and triggers steering retro with threshold=1.
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: g1,
        artifactId: 'r1',
        rev: 1,
        outcome: 'redirect',
        option: 'custom',
        now: '2026-12-02T03:00:00Z',
      });
      const win = retroWindow(db, { loopId: tpl.id, reviewedUntil: since });
      assert.deepEqual(win.goalIds, [g1]);
      assert.equal(win.goals[0].updatedAt, '2026-12-02T03:00:00Z');

      const res = await runRetroAutomation(
        db,
        api,
        { ...SETTINGS, retroAutoOnClose: false, retroSteeringThreshold: 1 },
        '2026-12-02T04:00:00Z',
      );
      assert.equal(res.started.length, 1);
      assert.equal(res.started[0].reason, 'steering');
    } finally {
      db.close();
    }
  });

  it('startRetro passes countSuggestionRedirects from workspace settings to loadGoalEvidence', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-retro-ws-'));
    try {
      const { tpl, newGoal } = setup(db);
      const g1 = newGoal('2026-12-04T00:00:00Z');
      recordSuggestionOutcome(db, {
        sessionId: 's1',
        goalId: g1,
        artifactId: 'r-set',
        rev: 1,
        outcome: 'redirect',
        option: 'custom',
        reasons: ['alternative_proposal'],
        now: '2026-12-04T01:00:00Z',
      });

      const prompts = [];
      let seq = 0;
      const api = {
        createSession: async ({ prompt }) => {
          seq += 1;
          prompts.push(prompt);
          const id = `retro-ws-${seq}`;
          createSession(db, { id, title: 'Retro', engine: 'claude', project: 'p' });
          return { id, project: 'p' };
        },
      };

      writeFileSync(
        join(ws, 'settings.json'),
        JSON.stringify({ retro: { countSuggestionRedirects: false } }),
      );
      await startRetro({ db, api, target: { loopId: tpl.id }, workspace: ws, now: '2026-12-04T02:00:00Z' });
      assert.doesNotMatch(prompts[0], /suggestion_redirect|suggestion redirect \(r-set/i);

      writeFileSync(
        join(ws, 'settings.json'),
        JSON.stringify({ retro: { countSuggestionRedirects: true } }),
      );
      await startRetro({ db, api, target: { loopId: tpl.id }, workspace: ws, now: '2026-12-04T02:00:00Z' });
      assert.match(prompts[1], /suggestion redirect \(r-set/i);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });
});

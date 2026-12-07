import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFixture } from './fixtures/schema.mjs';
import { addGoal, setGoalStatus, updateGoal } from '../src/infra/db/goals.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { saveTurnProposals } from '../src/infra/db/board.mjs';
import { planGoal, planGoals } from '../src/app/autopilot.mjs';
import { attachGoalLoop, createLoopTemplate, ensureLoopsSchema, updateLoopTemplate } from '../src/infra/db/loops.mjs';

function seedGoalWithSteps(db, steps, { engine = 'claude', autopilot = true, sessionId = 's1', now = '2026-01-01T00:00:00Z' } = {}) {
  const goalId = addGoal(db, { project: 'relie', title: 'Ship autopilot', doneWhen: 'tests pass', now });
  if (autopilot) {
    updateGoal(db, goalId, { autopilot: true });
  }
  createSession(db, { id: sessionId, title: 'Worker', engine, project: 'relie', goalId, now });
  // Plain steps are no longer saved from replies; rows that exist (older replies) still drive autopilot.
  for (const text of steps) insertProposal(db, { sessionId, goalId, text, now });
  return goalId;
}

const PLAN_REPLY = [
  '**What You Are Approving (Expected Result):**',
  '- Both tasks land',
  '',
  '| Wave | Task | Owned Files | Expected Outcome | Verification |',
  '|---|---|---|---|---|',
  '| 1 | Task A | `a.mjs` | A works | node --test |',
  '| 2 | Task B | `b.mjs` | B works | node --test |',
].join('\n');

function insertProposal(db, { sessionId, goalId, kind = 'step', text, now = '2026-01-01T00:00:00Z' }) {
  const info = db
    .prepare('INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES (?1, ?2, ?3, ?4, ?5)')
    .run(sessionId, text, now, goalId, kind);
  return Number(info.lastInsertRowid);
}

describe('app/autopilot', () => {
  it('picks the first open step for autopilot-enabled open goals', () => {
    const db = createFixture();
    const g1 = seedGoalWithSteps(db, ['[Immediate] Write the tick loop', '[Next] Add pause tests'], { sessionId: 's1' });
    const gOff = seedGoalWithSteps(db, ['[Next] Should be skipped'], { autopilot: false, sessionId: 's2' });
    const gDone = seedGoalWithSteps(db, ['[Next] Done goal'], { sessionId: 's3' });
    setGoalStatus(db, gDone, 'done');

    // Group with autopilot=1 should also be ignored
    db.prepare(
      "INSERT INTO goals (project, kind, title, status, created_at, autopilot) VALUES ('relie', 'group', 'Bucket', 'open', 'now', 1)",
    ).run();

    const firstProposal = db.prepare('SELECT id FROM proposals WHERE goal_id = ?1 ORDER BY id LIMIT 1').get(g1);
    const plans = planGoals(db);
    assert.deepEqual(plans, [
      { goalId: g1, type: 'run', proposalId: firstProposal.id, reason: null },
    ]);
    assert.equal(plans.some((p) => p.goalId === gOff || p.goalId === gDone), false);
  });

  it('pauses on blocked goal and waiting session, idles on running session or running batch', () => {
    const db = createFixture();
    const g = seedGoalWithSteps(db, ['[Next] Run step']);

    assert.equal(planGoal(db, g, 'blocked').type, 'pause');
    assert.match(planGoal(db, g, 'blocked').reason, /blocked/);

    const waitingPlan = planGoal(db, g, 'open', { waiting: (sid) => sid === 's1' });
    assert.equal(waitingPlan.type, 'pause');
    assert.match(waitingPlan.reason, /waiting on your answer/);

    assert.deepEqual(planGoal(db, g, 'open', { live: (sid) => sid === 's1' }), {
      goalId: g,
      type: 'idle',
      proposalId: null,
      reason: null,
    });

    setStatus(db, 's1', 'running');
    assert.deepEqual(planGoals(db), [{ goalId: g, type: 'idle', proposalId: null, reason: null }]);

    setStatus(db, 's1', 'idle');
    db.prepare(
      `INSERT INTO batches (goal_id, source_session_id, title, project, repo_root, base_branch, integration_branch, status, max_concurrency, created_at, updated_at)
       VALUES (?1, 's1', 'Batch #1', 'relie', '', 'main', 'relie/b1', 'running', 3, 'now', 'now')`,
    ).run(g);
    assert.deepEqual(planGoals(db), [{ goalId: g, type: 'idle', proposalId: null, reason: null }]);
  });

  it('pauses on gate, done, and review by kind or text, including on closed sessions', () => {
    const db = createFixture();
    const g = seedGoalWithSteps(db, ['[Next] Plain step']);
    setStatus(db, 's1', 'closed');

    // Plain step on closed session is ignored -> idle
    assert.deepEqual(planGoals(db), [{ goalId: g, type: 'idle', proposalId: null, reason: null }]);

    insertProposal(db, { sessionId: 's1', goalId: g, kind: 'review', text: '[Review] Continue?' });
    assert.match(planGoals(db)[0].reason, /step budget/);

    insertProposal(db, { sessionId: 's1', goalId: g, kind: 'done', text: '[Done] Goal met' });
    assert.match(planGoals(db)[0].reason, /goal is met/);

    insertProposal(db, { sessionId: 's1', goalId: g, kind: 'gate', text: '[Gate] Commit 2 files' });
    assert.match(planGoals(db)[0].reason, /^gate waiting for you/);

    // Also test [Gate], [Done], [Review] text stored as kind='step' on an open session
    const g2 = seedGoalWithSteps(db, ['[Review] Check budget'], { sessionId: 's2' });
    assert.equal(planGoal(db, g2, 'open').type, 'pause');
    assert.match(planGoal(db, g2, 'open').reason, /step budget/);

    saveTurnProposals(db, { sessionId: 's2', steps: ['[Done] All requirements satisfied'] });
    assert.equal(planGoal(db, g2, 'open').type, 'pause');
    assert.match(planGoal(db, g2, 'open').reason, /goal is met/);

    saveTurnProposals(db, { sessionId: 's2', steps: ['[Gate] Push to origin'] });
    assert.equal(planGoal(db, g2, 'open').type, 'pause');
    assert.match(planGoal(db, g2, 'open').reason, /^gate waiting for you/);
  });

  it('ignores wave-tagged steps that come without a written plan', () => {
    const db = createFixture();
    const g = seedGoalWithSteps(db, ['[Wave 1] Task A', '[W2] Task B']);
    assert.deepEqual(planGoal(db, g, 'open'), { goalId: g, type: 'idle', proposalId: null, reason: null });
  });

  it('pauses on a written batch plan, or launches it as a batch on a loop goal', () => {
    const db = createFixture();
    const g = seedGoalWithSteps(db, ['[Wave 1] Task A', '[W2] Task B']);
    addTurn(db, { session: 's1', role: 'assistant', text: PLAN_REPLY });

    const paused = planGoal(db, g, 'open');
    assert.equal(paused.type, 'pause');
    assert.match(paused.reason, /Batches tab/);

    ensureLoopsSchema(db);
    const tpl = createLoopTemplate(db, { name: 'ship', steps: ['plan:/batch-plan --auto the feature'] });
    attachGoalLoop(db, { goalId: g, templateId: tpl.id });
    assert.deepEqual(planGoal(db, g, 'open'), { goalId: g, type: 'batch', proposalId: null, reason: null, planSessionId: 's1' });

    // A read-only / review-first loop leaves the plan as a draft and keeps running its coordinator.
    updateLoopTemplate(db, tpl.id, { hardStops: ['merge', 'launch-batch'] });
    assert.deepEqual(planGoal(db, g, 'open'), { goalId: g, type: 'run', proposalId: null, reason: null });
  });

  it('pauses while the newest batch waits on you (completed or blocked), not once it is merged', () => {
    const db = createFixture();
    const g = seedGoalWithSteps(db, ['[Next] Run step']);
    const addBatch = (status) =>
      db.prepare(
        `INSERT INTO batches (goal_id, source_session_id, title, project, repo_root, base_branch, integration_branch, status, max_concurrency, created_at, updated_at)
         VALUES (?1, 's1', 'B', 'relie', '', 'main', 'feature/b', ?2, 3, 'now', 'now')`,
      ).run(g, status).lastInsertRowid;

    const done = addBatch('completed');
    assert.match(planGoal(db, g, 'open').reason, new RegExp(`batch #${done} is ready to merge`));
    db.prepare("UPDATE batches SET status = 'blocked' WHERE id = ?1").run(done);
    assert.match(planGoal(db, g, 'open').reason, /is blocked/);
    db.prepare("UPDATE batches SET status = 'merged' WHERE id = ?1").run(done);
    assert.equal(planGoal(db, g, 'open').type, 'run');
  });

  it('pauses on non-claude engines', () => {
    const db = createFixture();
    const g = seedGoalWithSteps(db, ['[Next] Run codex step'], { engine: 'codex' });

    const plan = planGoals(db)[0];
    assert.equal(plan.goalId, g);
    assert.equal(plan.type, 'pause');
    assert.equal(plan.proposalId, null);
    assert.match(plan.reason, /codex/i);
  });

  it('pauses if the goal latest session has status error', () => {
    const db = createFixture();
    const g = seedGoalWithSteps(db, ['[Next] Retry step'], { sessionId: 's1', now: '2026-01-01T00:00:00Z' });
    setStatus(db, 's1', 'error', '2026-01-01T00:01:00Z');

    const errored = planGoals(db)[0];
    assert.equal(errored.goalId, g);
    assert.equal(errored.type, 'pause');
    assert.equal(errored.proposalId, null);
    assert.match(errored.reason, /error/);

    // A newer idle session supersedes the older errored session
    createSession(db, {
      id: 's2',
      title: 'Recovery',
      engine: 'claude',
      project: 'relie',
      goalId: g,
      now: '2026-01-01T00:02:00Z',
    });
    insertProposal(db, { sessionId: 's2', goalId: g, text: '[Next] Continue', now: '2026-01-01T00:02:00Z' });
    const recovered = planGoals(db)[0];
    assert.equal(recovered.type, 'run');
  });
});

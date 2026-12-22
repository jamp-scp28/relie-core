import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFixture } from './fixtures/schema.mjs';
import { buildTurnNote } from '../src/app/turn-note.mjs';
import { planGoal, planGoals } from '../src/app/autopilot.mjs';
import { runWorker } from '../src/app/worker.mjs';
import {
  matchesHardStop,
  matchesOutcomeStop,
  parseLoopDecision,
  parseLoopOutcomes,
} from '../src/domain/coordinator.mjs';
import { isDisallowedByEffects } from '../src/domain/command-policy.mjs';
import { addGoal, addNote, getGoal, setGoalStatus, updateGoal } from '../src/infra/db/goals.mjs';
import {
  attachGoalLoop,
  createLoopTemplate,
  ensureLoopsSchema,
  getGoalLoop,
  updateGoalLoopState,
} from '../src/infra/db/loops.mjs';
import {
  addEntry as addPlaybookEntry,
  ensurePlaybookSchema,
  listEntries as listPlaybookEntries,
} from '../src/infra/db/playbook.mjs';
import {
  createPostmortem,
  ensurePostmortemsSchema,
  listPostmortems,
} from '../src/infra/db/postmortems.mjs';
import { addTurn, createSession, getSession } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';

function makeTempWorkspace(prefix = 'relie-coord-rt-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeRunner({ delayMs = 5, onSend = null } = {}) {
  let inFlight = 0;
  const sent = [];

  return {
    sent,
    busy: () => inFlight > 0,
    stop: () => true,
    getQueue: () => [],
    removeQueueItem: () => [],
    send: async (id, prompt, opts = {}) => {
      inFlight += 1;
      sent.push({ id, prompt, opts });
      try {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (onSend) {
          return (await onSend({ id, prompt, opts })) ?? { status: 'idle', code: 0 };
        }
        return { status: 'idle', code: 0 };
      } finally {
        inFlight -= 1;
      }
    },
  };
}

function seedLoopGoal(
  db,
  {
    title = 'Ship coordinator runtime',
    project = 'relie',
    steps = [{ id: 'plan', prompt: 'Plan next step' }, { id: 'verify', prompt: 'Run tests' }],
    hardStops = ['--force'],
    autopilot = true,
  } = {},
) {
  ensureLoopsSchema(db);
  ensurePostmortemsSchema(db);

  const template = createLoopTemplate(db, {
    name: `tpl-${Math.random().toString(36).slice(2, 8)}`,
    description: 'Standard delivery loop',
    steps,
    doneWhen: 'All checks pass',
    hardStops,
  });

  const goalId = addGoal(db, {
    project,
    title,
    doneWhen: 'All checks pass',
  });
  if (autopilot) {
    updateGoal(db, goalId, { autopilot: true });
  }
  const loop = attachGoalLoop(db, {
    goalId,
    templateId: template.id,
    currentStep: 0,
  });
  return { goalId, template, loop };
}

describe('coordinator runtime wiring', () => {
  it('buildTurnNote renders loop context and brainBlock when provided', () => {
    const note = buildTurnNote({
      goal: { id: 7, status: 'working', title: 'Stabilize worker' },
      loop: {
        goalId: 7,
        templateId: 1,
        coordinatorSessionId: 'sess-coord-1',
        currentStep: 1,
        consecutiveFailures: 1,
        state: { attempt: 2 },
      },
      loopTemplate: {
        id: 1,
        name: 'triage-loop',
        description: 'Triage and fix',
        steps: [{ id: 'scan' }, { id: 'fix', prompt: 'Apply minimal fix' }],
        doneWhen: 'Green suite',
      },
      brainBlock: '## Playbook & Brain context\n- [B#1] (gotcha) Flaky lock: Reclaim stale lock',
    });

    assert.match(note, /Loop context:/);
    assert.match(note, /Template: triage-loop — Triage and fix/);
    assert.match(note, /Current step: 1 \(fix\)/);
    assert.match(note, /Consecutive failures: 1/);
    assert.match(note, /Loop done when: Green suite/);
    assert.match(note, /Coordinator session: sess-coord-1/);
    assert.match(note, /Loop state: \{"attempt":2\}/);
    assert.match(note, /## Playbook & Brain context\n- \[B#1\] \(gotcha\) Flaky lock: Reclaim stale lock/);
  });

  it('standalone-api migrates postmortems at startup, injects Playbook into goal turns, and records postmortem on reopenGoal', async () => {
    const db = createFixture();
    const runner = makeFakeRunner();
    try {
      const { goalId, template } = seedLoopGoal(db, { project: 'Engineering' });
      ensurePlaybookSchema(db);
      db.prepare('INSERT INTO links (name, path, created_at) VALUES (?1, ?2, ?3)').run(
        'relie-core',
        'C:\\repos\\relie-core',
        '2026-12-10T00:00:00Z',
      );
      createPostmortem(db, {
        goalId,
        loopId: template.id,
        project: 'Engineering',
        kind: 'gotcha',
        title: 'Watch out for stale locks',
        summary: 'Always check worker.lock age',
        status: 'active',
      });
      addPlaybookEntry(db, {
        repo: 'relie-core',
        kind: 'rule',
        title: 'Timeout rule',
        body: 'Pass --test-timeout=300000',
      });
      addPlaybookEntry(db, {
        loopId: template.id,
        stepKey: 'plan',
        kind: 'pitfall',
        title: 'Plan step note',
        body: 'Check dependencies first',
      });
      addPlaybookEntry(db, {
        loopId: template.id,
        stepKey: 'verify',
        kind: 'pitfall',
        title: 'Verify step only',
        body: 'Should not appear on plan step',
      });

      const api = createStandaloneApi({ db, runner });
      // Postmortems migrated at API startup
      assert.ok(
        listPlaybookEntries(db, { goalId }).some((e) => e.title === 'Watch out for stale locks'),
      );

      await api.startForGoal(goalId, { prompt: 'Run verification step on @relie-core' });

      assert.equal(runner.sent.length, 1);
      const sentNote = runner.sent[0].opts.note;
      assert.match(sentNote, /Loop context:/);
      assert.match(sentNote, /Current step: 0 \(plan\)/);
      assert.match(sentNote, /## Playbook/);
      assert.doesNotMatch(sentNote, /## Postmortems/);
      assert.match(sentNote, /Watch out for stale locks: Always check worker\.lock age/);
      assert.match(sentNote, /Timeout rule: Pass --test-timeout=300000/);
      assert.match(sentNote, /Plan step note: Check dependencies first/);
      assert.doesNotMatch(sentNote, /Verify step only/);

      // Close and reopen the goal -> should record a postmortem in DB
      await api.updateGoal(goalId, { status: 'done' });
      const reopened = await api.reopenGoal(goalId, 'Regression in worker lock');
      assert.equal(reopened.ok, true);
      assert.equal(reopened.goal.status, 'reopened');
      assert.ok(reopened.postmortem);

      const postmortems = listPostmortems(db, { goalId });
      assert.equal(postmortems.length, 2);
      assert.equal(postmortems[0].kind, 'postmortem');
      assert.match(postmortems[0].title, /Goal #\d+ reopened/);
      assert.equal(postmortems[0].summary, 'Regression in worker lock');
      assert.equal(postmortems[0].loopId, template.id);
    } finally {
      db.close();
    }
  });

  it('autopilot pauses on hard stops and consecutiveFailures >= 2, and schedules coordinator when no steps exist', () => {
    const db = createFixture();
    try {
      const { goalId } = seedLoopGoal(db, { hardStops: ['--force'] });

      // No proposals yet on a loop-attached goal -> schedule coordinator run (proposalId: null)
      let plan = planGoal(db, goalId, 'open');
      assert.deepEqual(plan, { goalId, type: 'run', proposalId: null, reason: null });

      // Hard stop on step proposal -> pause
      createSession(db, { id: 's-step', title: 'Step', engine: 'claude', project: 'relie', goalId });
      db.prepare("INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES ('s-step', ?1, 'now', ?2, 'step')")
        .run('[Next] git push --force origin main', goalId);
      plan = planGoal(db, goalId, 'open');
      assert.equal(plan.type, 'pause');
      assert.match(plan.reason, /hard stop matched/);

      // Clear proposals and set consecutiveFailures >= 2 -> pause
      db.prepare('DELETE FROM proposals WHERE goal_id = ?1').run(goalId);
      updateGoalLoopState(db, goalId, { consecutiveFailures: 2 });
      plan = planGoal(db, goalId, 'open');
      assert.equal(plan.type, 'pause');
      assert.match(plan.reason, /2 consecutive failures/);
    } finally {
      db.close();
    }
  });

  it('worker reuses lasting coordinator_session_id across turns and injects loop + playbook context into spawned goal turn', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId, template } = seedLoopGoal(db, { project: 'relie' });
      createPostmortem(db, {
        goalId,
        project: 'relie',
        kind: 'lesson',
        title: 'Keep tests deterministic',
        summary: 'Use in-memory fixture',
        status: 'active',
      });
      ensurePlaybookSchema(db);
      addPlaybookEntry(db, {
        loopId: template.id,
        kind: 'rule',
        title: 'Loop entry',
        body: 'Always inspect ledger first',
      });
      addPlaybookEntry(db, {
        loopId: template.id,
        stepKey: 'plan',
        kind: 'pitfall',
        title: 'Plan step entry',
        body: 'Do not skip plan scope',
      });
      addPlaybookEntry(db, {
        loopId: template.id,
        stepKey: 'verify',
        kind: 'pitfall',
        title: 'Verify step entry',
        body: 'Run full test command',
      });

      let turnCount = 0;
      const runner = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt.includes('You are the goal loop coordinator')) {
            turnCount += 1;
            const decision =
              turnCount === 1
                ? { action: 'continue', step: 1, nextPrompt: 'Run unit tests', reason: 'Step 1 ready' }
                : { action: 'continue', step: 1, nextPrompt: '', reason: 'Waiting on verification' };
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: `<loop-decision>${JSON.stringify(decision)}</loop-decision>`,
            });
          } else {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: 'Unit tests passed.',
            });
          }
          return { status: 'idle', code: 0 };
        },
      });

      // Tick 1: creates coordinator session, persists coordinator_session_id, spawns worker goal turn
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      const loopAfterTick1 = getGoalLoop(db, goalId);
      assert.ok(loopAfterTick1.coordinatorSessionId);
      assert.equal(loopAfterTick1.currentStep, 1);
      assert.equal(loopAfterTick1.consecutiveFailures, 0);
      assert.equal(runner.sent.length, 2);
      assert.equal(runner.sent[0].id, loopAfterTick1.coordinatorSessionId);
      assert.doesNotMatch(runner.sent[0].prompt, /## Playbook/);
      assert.doesNotMatch(runner.sent[0].prompt, /## Postmortems/);
      assert.doesNotMatch(runner.sent[0].prompt, /## Memories/);
      assert.match(runner.sent[0].opts.note, /## Playbook & Brain context/);
      assert.match(runner.sent[0].opts.note, /Keep tests deterministic: Use in-memory fixture/);
      assert.match(runner.sent[0].opts.note, /Loop entry: Always inspect ledger first/);
      assert.match(runner.sent[0].opts.note, /Plan step entry: Do not skip plan scope/);
      assert.doesNotMatch(runner.sent[0].opts.note, /Verify step entry/);
      assert.doesNotMatch(runner.sent[0].opts.note, /Loop context:/);
      assert.equal(runner.sent[1].prompt, 'Run unit tests');
      assert.match(runner.sent[1].opts.note, /Loop context:/);
      assert.match(runner.sent[1].opts.note, /Coordinator session:/);
      assert.match(runner.sent[1].opts.note, /## Playbook & Brain context/);
      assert.match(runner.sent[1].opts.note, /Keep tests deterministic: Use in-memory fixture/);
      assert.match(runner.sent[1].opts.note, /Verify step entry: Run full test command/);
      assert.doesNotMatch(runner.sent[1].opts.note, /Plan step entry/);

      // Tick 2: reuses the exact same coordinator_session_id via sendMessage
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      const loopAfterTick2 = getGoalLoop(db, goalId);
      assert.equal(loopAfterTick2.coordinatorSessionId, loopAfterTick1.coordinatorSessionId);
      assert.equal(runner.sent.length, 3);
      assert.equal(runner.sent[2].id, loopAfterTick1.coordinatorSessionId);
      assert.doesNotMatch(runner.sent[2].prompt, /## Playbook/);
      assert.match(runner.sent[2].opts.note, /Verify step entry: Run full test command/);
      assert.doesNotMatch(runner.sent[2].opts.note, /Plan step entry/);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('worker pauses goal on hard stop decision from coordinator', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      const runner = makeFakeRunner({
        onSend: async ({ id }) => {
          addTurn(db, {
            session: id,
            role: 'assistant',
            text: '<loop-decision>{"action":"continue","step":1,"nextPrompt":"git merge feature-branch","reason":"Ready to merge"}</loop-decision>',
          });
          return { status: 'idle', code: 0 };
        },
      });

      const logs = [];
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: (s) => logs.push(s) },
      });

      // Only the coordinator ran; the merge prompt was NOT dispatched
      assert.equal(runner.sent.length, 1);
      const loop = getGoalLoop(db, goalId);
      assert.equal(loop.state.paused, true);
      assert.match(loop.state.pauseReason, /hard stop matched/);
      assert.equal(getGoal(db, goalId).status, 'blocked');
      assert.equal(planGoals(db)[0].type, 'pause');
      assert.ok(logs.some((l) => l.includes('paused')));
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('a coordinator "done" verdict leaves the goal waiting for you to confirm, not blocked', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      const runner = makeFakeRunner({
        onSend: async ({ id }) => {
          addTurn(db, {
            session: id,
            role: 'assistant',
            text: '<loop-decision>{"action":"done","step":2,"effects":["read"],"reason":"Every ticket is covered"}</loop-decision>',
          });
          return { status: 'idle', code: 0 };
        },
      });
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });
      const loop = getGoalLoop(db, goalId);
      assert.equal(loop.state.paused, true);
      assert.equal(loop.state.lastDecision, 'done');
      assert.equal(getGoal(db, goalId).status, 'waiting');
      assert.equal(planGoals(db)[0].type, 'pause');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('worker pauses goal after consecutiveFailures >= 2', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      const runner = makeFakeRunner({
        onSend: async ({ id }) => {
          addTurn(db, {
            session: id,
            role: 'assistant',
            text: '<loop-decision>{"action":"retry","step":0,"reason":"Transient flake"}</loop-decision>',
          });
          return { status: 'idle', code: 0 };
        },
      });

      // First failure: consecutiveFailures becomes 1, goal stays open
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });
      let loop = getGoalLoop(db, goalId);
      assert.equal(loop.consecutiveFailures, 1);
      assert.notEqual(getGoal(db, goalId).status, 'blocked');

      // Second consecutive failure: consecutiveFailures becomes 2 -> pauses & blocks
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });
      loop = getGoalLoop(db, goalId);
      assert.equal(loop.consecutiveFailures, 2);
      assert.equal(loop.state.paused, true);
      assert.match(loop.state.pauseReason, /2 consecutive failures/);
      assert.equal(getGoal(db, goalId).status, 'blocked');
      assert.equal(planGoals(db)[0].type, 'pause');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('createSession triggers startAutoWorker for goal prompts unless unattended', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, {
        name: 'smoke',
        steps: ['inspect'],
        doneWhen: 'done',
      });
      const started = [];
      const runner = makeFakeRunner();
      const api = createStandaloneApi({
        db,
        workspace: ws,
        runner,
        startAutoWorkerImpl: (_db, opts) => {
          started.push(opts.goalId);
          return true;
        },
      });

      await api.createSession({ prompt: 'just a chat' });
      assert.deepEqual(started, []);

      const createdGoal = await api.createSession({
        prompt: 'goal: test loop\nrun it',
        loopId: tpl.id,
      });
      assert.equal(started.length, 1);
      assert.equal(started[0], createdGoal.raw.goalId);
      assert.equal(getGoalLoop(db, createdGoal.raw.goalId)?.templateId, tpl.id);

      const unattendedApi = createStandaloneApi({
        db,
        workspace: ws,
        runner,
        unattended: { allowCommand: () => true },
        startAutoWorkerImpl: (_db, opts) => {
          started.push(opts.goalId);
          return true;
        },
      });
      await unattendedApi.createSession({ prompt: 'goal: unattended goal' });
      assert.equal(started.length, 1);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('worker uses agy for coordinator and step sessions when engine is agy and agyUnattended is true', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ engine: 'agy', agyUnattended: true }));
      const { goalId } = seedLoopGoal(db);
      const runner = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt.includes('You are the goal loop coordinator')) {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<loop-decision>{"action":"continue","step":1,"nextPrompt":"Run agy step","reason":"Go"}</loop-decision>',
            });
          } else {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: 'Step done.',
            });
          }
          return { status: 'idle', code: 0 };
        },
      });

      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      const loop = getGoalLoop(db, goalId);
      assert.equal(getSession(db, loop.coordinatorSessionId)?.engine, 'agy');
      assert.equal(runner.sent.length, 2);
      assert.equal(getSession(db, runner.sent[1].id)?.engine, 'agy');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('injects per-goal rules and user notes into both coordinator prompt and spawned goal turn notes', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      updateGoal(db, goalId, { rules: 'Never modify auth/; always run unit tests.' });
      addNote(db, goalId, 'Focus on mobile layout first');
      addNote(db, goalId, 'autopilot started: internal noise');

      const runner = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt.includes('You are the goal loop coordinator')) {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<loop-decision>{"action":"continue","step":1,"nextPrompt":"Execute step 1","reason":"Proceed"}</loop-decision>',
            });
          } else {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: 'Step done.',
            });
          }
          return { status: 'idle', code: 0 };
        },
      });

      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      assert.equal(runner.sent.length, 2);
      const coordPrompt = runner.sent[0].prompt;
      assert.match(coordPrompt, /## Task Rules \(MUST ENFORCE\)\nNever modify auth\/; always run unit tests\./);
      assert.match(coordPrompt, /## Task Notes & Context\n- Focus on mobile layout first/);
      assert.doesNotMatch(coordPrompt, /internal noise/);

      const stepNote = runner.sent[1].opts.note;
      assert.match(stepNote, /Rules \(MUST ENFORCE\): Never modify auth\/; always run unit tests\./);
      assert.match(stepNote, /Task notes & context:\n- Focus on mobile layout first\n\nState of/);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('passes resumed trigger and recent session arrangements to coordinator after pause + human resume', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      createSession(db, { id: 's-plan', title: 'Plan session', engine: 'claude', project: 'relie', goalId });
      addTurn(db, { session: 's-plan', role: 'assistant', text: 'Agreed plan: use CSS vars and modularize footer' });
      updateGoalLoopState(db, goalId, {
        currentStep: 0,
        state: { paused: true, pauseReason: 'Waiting for human plan review', lastDecision: 'pause' },
      });

      const api = createStandaloneApi({ db, workspace: ws, runner: {} });
      await api.resumeGoal(goalId);
      assert.equal(getGoalLoop(db, goalId).state.resumedByUser, true);

      const runner = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt.includes('You are the goal loop coordinator')) {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<loop-decision>{"action":"continue","step":1,"nextPrompt":"Implement agreed plan","reason":"Human approved"}</loop-decision>',
            });
          } else {
            addTurn(db, { session: id, role: 'assistant', text: 'Implemented.' });
          }
          return { status: 'idle', code: 0 };
        },
      });

      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      assert.equal(runner.sent.length, 2);
      const coordPrompt = runner.sent[0].prompt;
      assert.match(coordPrompt, /## Trigger\n- resumed by human after review\/pause/);
      assert.match(coordPrompt, /## Recent Goal Sessions\n- \[idle\] Plan session: Agreed plan: use CSS vars and modularize footer/);
      assert.equal(getGoalLoop(db, goalId).state.resumedByUser, false);
      assert.equal(getGoalLoop(db, goalId).currentStep, 1);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('uses declared effects for hard stops, skips guardrail text, enforces read-only permissions, and pauses on reported outcomes', async () => {
    // 1. Declared effects: ['read'] ignores guardrail text ("no commit", "ticket mismatch", etc.)
    const readDecision = parseLoopDecision(
      '<loop-decision>{"action":"continue","step":0,"effects":["read"],"nextPrompt":"Read-only impact analysis. Do no commit; stop if ticket mismatch or blocking finding.","reason":"Inspect"}</loop-decision>',
    );
    assert.deepEqual(readDecision.effects, ['read']);
    assert.equal(
      matchesHardStop(
        { effects: readDecision.effects, nextPrompt: readDecision.nextPrompt, reason: readDecision.reason },
        ['commit', 'git push', 'merge', 'promote to prod', 'write', 'ticket mismatch'],
      ),
      false,
    );

    // 2. Declared effects: ['commit'] triggers hard stop
    assert.equal(
      matchesHardStop(
        { effects: ['commit'], nextPrompt: 'Save work', reason: 'Ready' },
        ['commit', 'git push'],
      ),
      true,
    );

    // 3. Fallback (no effects field): "no commit" is negated, "commit changes" triggers
    assert.equal(matchesHardStop({ nextPrompt: 'Inspect only, no commit' }, ['commit']), false);
    assert.equal(matchesHardStop({ nextPrompt: 'Please commit the changes' }, ['commit']), true);

    // 4. Tool permissions back up declared effects
    assert.match(
      isDisallowedByEffects({ toolName: 'Bash', command: 'git commit -m "x"', effects: ['read'], workspace: '/ws' }),
      /commit/,
    );
    assert.match(
      isDisallowedByEffects({ toolName: 'Bash', command: 'git push', effects: ['read'], workspace: '/ws' }),
      /push/,
    );
    assert.match(
      isDisallowedByEffects({ toolName: 'Write', input: { file_path: '/ws/src/foo.mjs' }, effects: ['read'], workspace: '/ws' }),
      /library\//,
    );
    assert.equal(
      isDisallowedByEffects({ toolName: 'Write', input: { file_path: '/ws/library/Engineering/plan.md' }, effects: ['read'], workspace: '/ws' }),
      null,
    );

    // 5. Outcomes reported by a step session pause the loop after the step finishes
    const parsedOutcomes = parseLoopOutcomes(
      'Checked repo.\n<loop-outcome>{"outcome":"ticket_mismatch","reason":"Wrong repo"}</loop-outcome>',
    );
    assert.deepEqual(parsedOutcomes, ['ticket_mismatch']);
    assert.equal(matchesOutcomeStop(parsedOutcomes, ['ticket mismatch']), 'ticket_mismatch');

    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const { goalId } = seedLoopGoal(db);
      const runner = makeFakeRunner({
        onSend: async ({ id, prompt }) => {
          if (prompt.includes('You are the goal loop coordinator')) {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: '<loop-decision>{"action":"continue","step":0,"effects":["read"],"nextPrompt":"Inspect impact, no commit, stop if ticket mismatch","reason":"Read first"}</loop-decision>',
            });
          } else {
            addTurn(db, {
              session: id,
              role: 'assistant',
              text: 'Found mismatch.\n<loop-outcome>{"outcome":"ticket_mismatch"}</loop-outcome>',
            });
          }
          return { status: 'idle', code: 0 };
        },
      });

      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { pollMs: 5, settleMs: 10 },
        stdout: { write: () => {} },
      });

      const loop = getGoalLoop(db, goalId);
      assert.equal(runner.sent.length, 2);
      assert.equal(loop.state.paused, true);
      assert.match(loop.state.pauseReason, /ticket_mismatch/);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import {
  DEFAULT_CYCLE_MAX_ROUNDS,
  DEFAULT_GOAL_CAP,
  evaluateRoundEnd,
  normalizeCycles,
  parseRoundOutcome,
  validateCycles,
} from '../src/domain/loop-cycles.mjs';
import {
  clearLoopRounds,
  countLoopRounds,
  ensureLoopRoundsSchema,
  latestLoopRound,
  listLoopRounds,
  recordLoopRound,
} from '../src/infra/db/loop-rounds.mjs';
import { cycleStatus, onStepTransition } from '../src/app/loop-cycles.mjs';

const STEPS = [
  { id: 'plan', prompt: 'Plan' },
  { id: 'review', prompt: 'Review' },
  { id: 'fix', prompt: 'Fix' },
  { id: 'verify', prompt: 'Verify' },
  { id: 'ship', prompt: 'Ship' },
];

const REVIEW_CYCLE = {
  id: 'review-cycle',
  body: ['review', 'fix', 'verify'],
  maxRounds: 3,
  exit: 'no_new_important',
};

function outcomeText({ important = 1, next = 1, nits = 0, passed = false, head = 'fix', cycle = 'review-cycle' } = {}) {
  return `<loop-outcome>${JSON.stringify({ cycle, findings: { important, new: next, nits }, passed, head })}</loop-outcome>`;
}

describe('domain/loop-cycles normalizeCycles', () => {
  it('defaults missing fields and accepts arrays, JSON strings, and single objects', () => {
    assert.deepEqual(normalizeCycles(null), []);
    assert.deepEqual(normalizeCycles(undefined), []);
    assert.deepEqual(normalizeCycles(''), []);
    assert.deepEqual(normalizeCycles('not json'), []);
    assert.deepEqual(normalizeCycles(42), []);

    assert.deepEqual(normalizeCycles([{ body: ['a'] }]), [
      { id: 'cycle-0', body: ['a'], maxRounds: DEFAULT_CYCLE_MAX_ROUNDS, exit: 'no_new_important' },
    ]);

    assert.deepEqual(normalizeCycles('{"cycles":[{"id":"c","body":["a"],"maxRounds":4,"exit":"passed"}]}'), [
      { id: 'c', body: ['a'], maxRounds: 4, exit: 'passed' },
    ]);

    assert.deepEqual(normalizeCycles({ body: ['a'] }), [
      { id: 'cycle-0', body: ['a'], maxRounds: DEFAULT_CYCLE_MAX_ROUNDS, exit: 'no_new_important' },
    ]);

    // Aliases are coerced.
    assert.deepEqual(
      normalizeCycles([{ id: 'c', steps: [{ id: 'a' }, 'b'], max_rounds: '2', exit: 'no new important' }]),
      [{ id: 'c', body: ['a', 'b'], maxRounds: 2, exit: 'no_new_important' }],
    );

    // Invalid entries are skipped.
    assert.deepEqual(normalizeCycles(['nope', null, { body: ['a'] }]), [
      { id: 'cycle-0', body: ['a'], maxRounds: DEFAULT_CYCLE_MAX_ROUNDS, exit: 'no_new_important' },
    ]);
  });
});

describe('domain/loop-cycles validateCycles', () => {
  it('accepts contiguous step runs and returns normalized cycles', () => {
    const cycles = validateCycles([REVIEW_CYCLE], STEPS);
    assert.deepEqual(cycles, [REVIEW_CYCLE]);
    assert.deepEqual(validateCycles([], STEPS), []);
  });

  it('requires every body key to be a known step', () => {
    assert.throws(() => validateCycles([{ body: ['missing'] }], STEPS), /unknown step "missing"/);
  });

  it('requires the body to be a contiguous run of template steps', () => {
    assert.throws(() => validateCycles([{ body: ['review', 'verify'] }], STEPS), /contiguous/);
    assert.throws(() => validateCycles([{ body: ['fix', 'review'] }], STEPS), /contiguous/);
  });

  it('requires a non-empty body', () => {
    assert.throws(() => validateCycles([{ body: [] }], STEPS), /at least one step/);
  });

  it('enforces maxRounds 1..5 and exit vocabulary', () => {
    assert.throws(() => validateCycles([{ body: ['review'], maxRounds: 0 }], STEPS), /maxRounds/);
    assert.throws(() => validateCycles([{ body: ['review'], maxRounds: 6 }], STEPS), /maxRounds/);
    assert.throws(() => validateCycles([{ body: ['review'], maxRounds: 2.5 }], STEPS), /maxRounds/);
    assert.throws(() => validateCycles([{ body: ['review'], exit: 'never' }], STEPS), /exit/);
  });

  it('rejects nesting and overlap between cycles', () => {
    assert.throws(
      () => validateCycles([{ body: ['review', 'fix'] }, { body: ['fix', 'verify'] }], STEPS),
      /overlaps/,
    );
    assert.throws(
      () => validateCycles([{ body: ['review', 'fix', 'verify'] }, { body: ['fix'] }], STEPS),
      /overlaps/,
    );
  });

  it('allows adjacent, non-overlapping cycles', () => {
    const cycles = validateCycles(
      [{ id: 'a', body: ['review', 'fix'] }, { id: 'b', body: ['verify'] }],
      STEPS,
    );
    assert.deepEqual(cycles.map((c) => c.id), ['a', 'b']);
  });
});

describe('domain/loop-cycles parseRoundOutcome', () => {
  it('parses a full round outcome', () => {
    const parsed = parseRoundOutcome(outcomeText({ important: 2, next: 1, nits: 3, passed: false, head: 'fix' }));
    assert.deepEqual(parsed, {
      cycle: 'review-cycle',
      findings: { important: 2, new: 1, nits: 3 },
      passed: false,
      head: 'fix',
    });
  });

  it('tolerates code fences and uses the last block', () => {
    const text = [
      '<loop-outcome>{"cycle":"old","findings":{"important":9,"new":9,"nits":9},"passed":false,"head":"fix"}</loop-outcome>',
      '```json',
      '<loop-outcome>{"cycle":"review-cycle","findings":{"important":1,"new":0,"nits":2},"passed":true,"head":"review"}</loop-outcome>',
      '```',
    ].join('\n');
    assert.deepEqual(parseRoundOutcome(text), {
      cycle: 'review-cycle',
      findings: { important: 1, new: 0, nits: 2 },
      passed: true,
      head: 'review',
    });
  });

  it('defaults missing fields and accepts a numeric cycle', () => {
    assert.deepEqual(parseRoundOutcome('<loop-outcome>{"cycle":2,"findings":{}}</loop-outcome>'), {
      cycle: '2',
      findings: { important: 0, new: 0, nits: 0 },
      passed: false,
      head: null,
    });
  });

  it('returns null for missing/invalid blocks and non-round outcomes', () => {
    assert.equal(parseRoundOutcome(null), null);
    assert.equal(parseRoundOutcome(''), null);
    assert.equal(parseRoundOutcome('no block here'), null);
    assert.equal(parseRoundOutcome('<loop-outcome>not json</loop-outcome>'), null);
    assert.equal(parseRoundOutcome('<loop-outcome>[1,2]</loop-outcome>'), null);
    // Coordinator stop outcomes use a different shape and are not round outcomes.
    assert.equal(parseRoundOutcome('<loop-outcome>{"outcome":"ticket_mismatch"}</loop-outcome>'), null);
  });
});

describe('domain/loop-cycles evaluateRoundEnd', () => {
  const cycle = REVIEW_CYCLE;
  const outcome = (overrides = {}) => ({
    cycle: 'review-cycle',
    findings: { important: 2, new: 1, nits: 0 },
    passed: false,
    head: 'fix',
    ...overrides,
  });

  it('continues when not in a cycle', () => {
    assert.deepEqual(evaluateRoundEnd({}), {
      action: 'continue',
      kind: null,
      reason: 'not in a review cycle',
    });
  });

  it('pauses on a missing outcome', () => {
    const result = evaluateRoundEnd({ cycle, round: 1, outcome: null });
    assert.equal(result.action, 'pause');
    assert.equal(result.kind, 'missing_outcome');
  });

  it('exits on passed when the exit is passed', () => {
    const result = evaluateRoundEnd({ cycle: { ...cycle, exit: 'passed' }, round: 1, outcome: outcome({ passed: true }) });
    assert.deepEqual(result, { action: 'continue', kind: 'exit', reason: 'cycle passed' });
  });

  it('exits on no_new_important when new findings are zero', () => {
    const result = evaluateRoundEnd({
      cycle,
      round: 1,
      outcome: outcome({ findings: { important: 2, new: 0, nits: 1 } }),
    });
    assert.deepEqual(result, { action: 'continue', kind: 'exit', reason: 'no new important findings' });
  });

  it('pauses with round_cap when the round reaches maxRounds', () => {
    const result = evaluateRoundEnd({ cycle: { ...cycle, maxRounds: 2 }, round: 2, outcome: outcome() });
    assert.equal(result.action, 'pause');
    assert.equal(result.kind, 'round_cap');
  });

  it('pauses on an unchanged head', () => {
    const result = evaluateRoundEnd({
      cycle,
      round: 2,
      outcome: outcome({ head: 'fix', findings: { important: 1, new: 1, nits: 0 } }),
      previous: outcome({ head: 'fix', findings: { important: 3, new: 1, nits: 0 } }),
    });
    assert.equal(result.action, 'pause');
    assert.equal(result.kind, 'same_head');
  });

  it('pauses when important findings stop decreasing', () => {
    const result = evaluateRoundEnd({
      cycle,
      round: 2,
      outcome: outcome({ head: 'verify', findings: { important: 4, new: 1, nits: 0 } }),
      previous: outcome({ head: 'fix', findings: { important: 3, new: 1, nits: 0 } }),
    });
    assert.equal(result.action, 'pause');
    assert.equal(result.kind, 'findings_not_going_down');
  });

  it('pauses on time budget then goal cap, in that order', () => {
    const timeResult = evaluateRoundEnd({
      cycle,
      round: 1,
      outcome: outcome(),
      timeBudget: { elapsedMs: 1000, budgetMs: 500 },
    });
    assert.equal(timeResult.kind, 'time_budget');

    const goalResult = evaluateRoundEnd({
      cycle,
      round: 1,
      outcome: outcome(),
      goalRounds: DEFAULT_GOAL_CAP,
    });
    assert.equal(goalResult.kind, 'goal_cap');
  });

  it('continues otherwise', () => {
    const result = evaluateRoundEnd({ cycle, round: 1, outcome: outcome() });
    assert.deepEqual(result, { action: 'continue', kind: 'continue', reason: 'continue reviewing' });
  });

  it('checks exit before cap', () => {
    const result = evaluateRoundEnd({
      cycle: { ...cycle, maxRounds: 1 },
      round: 1,
      outcome: outcome({ findings: { important: 0, new: 0, nits: 0 } }),
    });
    assert.equal(result.action, 'continue');
    assert.equal(result.kind, 'exit');
  });
});

describe('infra/db/loop-rounds', () => {
  it('records, lists, counts, and clears one row per round', () => {
    const db = createFixture();
    try {
      ensureLoopRoundsSchema(db);
      ensureLoopRoundsSchema(db);

      const r1 = recordLoopRound(db, {
        goalId: 42,
        cycleId: 'review-cycle',
        round: 1,
        stepKey: 'review',
        outcome: { cycle: 'review-cycle', findings: { important: 3, new: 1, nits: 2 }, passed: false, head: 'fix' },
        now: '2026-12-03T10:00:00Z',
      });
      assert.equal(r1.round, 1);
      assert.equal(r1.goalId, 42);
      assert.deepEqual(r1.outcome.findings, { important: 3, new: 1, nits: 2 });

      // Upsert replaces the same (goalId, cycleId, round).
      recordLoopRound(db, {
        goalId: 42,
        cycleId: 'review-cycle',
        round: 1,
        stepKey: 'review',
        outcome: null,
        now: '2026-12-03T10:01:00Z',
      });
      assert.equal(countLoopRounds(db, 42, { cycleId: 'review-cycle' }), 1);
      assert.equal(latestLoopRound(db, 42, 'review-cycle').outcome, null);

      recordLoopRound(db, {
        goalId: 42,
        cycleId: 'review-cycle',
        round: 2,
        stepKey: 'fix',
        now: '2026-12-03T10:02:00Z',
      });

      assert.equal(countLoopRounds(db, 42), 2);
      assert.equal(countLoopRounds(db, 42, { cycleId: 'review-cycle' }), 2);
      assert.deepEqual(listLoopRounds(db, 42).map((r) => r.round), [1, 2]);
      assert.deepEqual(listLoopRounds(db, 42, { cycleId: 'review-cycle' }).map((r) => r.round), [1, 2]);
      assert.deepEqual(listLoopRounds(db, 42, { cycleId: 'other' }), []);
      assert.equal(latestLoopRound(db, 42, 'review-cycle').round, 2);
      assert.equal(latestLoopRound(db, 42, 'other'), null);

      assert.equal(clearLoopRounds(db, 42), 2);
      assert.equal(countLoopRounds(db, 42), 0);
    } finally {
      db.close();
    }
  });
});

describe('app/loop-cycles onStepTransition', () => {
  it('continues on a non-boundary transition (including going backward)', () => {
    const db = createFixture();
    try {
      const result = onStepTransition(db, 42, {
        cycles: [REVIEW_CYCLE],
        steps: STEPS,
        fromKey: 'ship',
        toKey: 'plan',
      });
      assert.deepEqual(result, {
        action: 'continue',
        kind: null,
        reason: 'not a cycle round boundary',
        cycle: null,
        round: null,
      });
      assert.equal(countLoopRounds(db, 42), 0);

      // Backward within the body but not a wrap is not a failure.
      assert.equal(
        onStepTransition(db, 42, { cycles: [REVIEW_CYCLE], steps: STEPS, fromKey: 'verify', toKey: 'fix' }).action,
        'continue',
      );
    } finally {
      db.close();
    }
  });

  it('exits a cycle when the step passes', () => {
    const db = createFixture();
    try {
      const result = onStepTransition(db, 42, {
        cycles: [{ ...REVIEW_CYCLE, exit: 'passed' }],
        steps: STEPS,
        fromKey: 'verify',
        toKey: 'review',
        outcomeText: outcomeText({ passed: true, head: 'review' }),
      });
      assert.equal(result.action, 'continue');
      assert.equal(result.kind, 'exit');
      assert.equal(result.cycle, 'review-cycle');
      assert.equal(result.round, 1);
      assert.equal(countLoopRounds(db, 42, { cycleId: 'review-cycle' }), 1);
    } finally {
      db.close();
    }
  });

  it('exits a cycle when no new important findings are reported', () => {
    const db = createFixture();
    try {
      const result = onStepTransition(db, 42, {
        cycles: [REVIEW_CYCLE],
        steps: STEPS,
        fromKey: 'verify',
        toKey: 'review',
        outcomeText: outcomeText({ important: 3, next: 0 }),
      });
      assert.equal(result.action, 'continue');
      assert.equal(result.kind, 'exit');
    } finally {
      db.close();
    }
  });

  it('pauses with missing_outcome when the step reported nothing', () => {
    const db = createFixture();
    try {
      const result = onStepTransition(db, 42, {
        cycles: [REVIEW_CYCLE],
        steps: STEPS,
        fromKey: 'verify',
        toKey: 'review',
        outcomeText: 'no <loop-outcome> here',
      });
      assert.equal(result.action, 'pause');
      assert.equal(result.kind, 'missing_outcome');
      assert.equal(result.cycle, 'review-cycle');
      assert.equal(result.round, 1);
      assert.equal(countLoopRounds(db, 42, { cycleId: 'review-cycle' }), 1);
    } finally {
      db.close();
    }
  });

  it('pauses with round_cap once maxRounds is reached', () => {
    const db = createFixture();
    try {
      const result = onStepTransition(db, 42, {
        cycles: [{ ...REVIEW_CYCLE, maxRounds: 1 }],
        steps: STEPS,
        fromKey: 'verify',
        toKey: 'review',
        outcomeText: outcomeText({ important: 3, next: 1 }),
      });
      assert.equal(result.action, 'pause');
      assert.equal(result.kind, 'round_cap');
      assert.equal(result.round, 1);
    } finally {
      db.close();
    }
  });

  it('pauses on an unchanged head across rounds', () => {
    const db = createFixture();
    try {
      const cycle = { ...REVIEW_CYCLE, maxRounds: 5 };
      const args = (overrides = {}) => ({
        cycles: [cycle],
        steps: STEPS,
        fromKey: 'verify',
        toKey: 'review',
        ...overrides,
      });

      assert.equal(onStepTransition(db, 42, args({ outcomeText: outcomeText({ important: 3, next: 1, head: 'fix' }) })).action, 'continue');
      const result = onStepTransition(db, 42, args({ outcomeText: outcomeText({ important: 2, next: 1, head: 'fix' }) }));
      assert.equal(result.action, 'pause');
      assert.equal(result.kind, 'same_head');
      assert.equal(result.round, 2);
    } finally {
      db.close();
    }
  });

  it('pauses when important findings stop decreasing', () => {
    const db = createFixture();
    try {
      const cycle = { ...REVIEW_CYCLE, maxRounds: 5 };
      const args = (overrides = {}) => ({
        cycles: [cycle],
        steps: STEPS,
        fromKey: 'verify',
        toKey: 'review',
        ...overrides,
      });

      assert.equal(onStepTransition(db, 42, args({ outcomeText: outcomeText({ important: 3, next: 1, head: 'fix' }) })).action, 'continue');
      const result = onStepTransition(db, 42, args({ outcomeText: outcomeText({ important: 4, next: 1, head: 'verify' }) }));
      assert.equal(result.action, 'pause');
      assert.equal(result.kind, 'findings_not_going_down');
    } finally {
      db.close();
    }
  });

  it('pauses on time budget and goal cap', () => {
    const db = createFixture();
    try {
      const timeResult = onStepTransition(db, 42, {
        cycles: [REVIEW_CYCLE],
        steps: STEPS,
        fromKey: 'verify',
        toKey: 'review',
        outcomeText: outcomeText({ important: 3, next: 1 }),
        facts: { startedAt: '2026-12-03T10:00:00Z', budgetMs: 1000 },
        now: '2026-12-03T10:00:05Z',
      });
      assert.equal(timeResult.action, 'pause');
      assert.equal(timeResult.kind, 'time_budget');

      // A prior round on another cycle counts toward the goal cap.
      recordLoopRound(db, { goalId: 7, cycleId: 'other', round: 1, now: '2026-12-03T10:00:00Z' });
      const goalResult = onStepTransition(db, 7, {
        cycles: [REVIEW_CYCLE],
        steps: STEPS,
        fromKey: 'verify',
        toKey: 'review',
        outcomeText: outcomeText({ important: 3, next: 1 }),
        facts: { goalCap: 1 },
      });
      assert.equal(goalResult.action, 'pause');
      assert.equal(goalResult.kind, 'goal_cap');
    } finally {
      db.close();
    }
  });

  it('treats invalid cycles as absent instead of crashing', () => {
    const db = createFixture();
    try {
      const result = onStepTransition(db, 42, {
        cycles: [{ body: ['missing'] }],
        steps: STEPS,
        fromKey: 'verify',
        toKey: 'review',
        outcomeText: outcomeText(),
      });
      assert.deepEqual(result, {
        action: 'continue',
        kind: null,
        reason: 'not a cycle round boundary',
        cycle: null,
        round: null,
      });
    } finally {
      db.close();
    }
  });
});

describe('app/loop-cycles cycleStatus', () => {
  it('summarizes each cycle', () => {
    const db = createFixture();
    try {
      recordLoopRound(db, {
        goalId: 42,
        cycleId: 'review-cycle',
        round: 1,
        stepKey: 'review',
        outcome: { cycle: 'review-cycle', findings: { important: 3, new: 1, nits: 2 }, passed: false, head: 'fix' },
        now: '2026-12-03T10:00:00Z',
      });

      const status = cycleStatus(db, 42, { cycles: [REVIEW_CYCLE], steps: STEPS });
      assert.equal(status.length, 1);
      assert.deepEqual(status[0], {
        cycle: 'review-cycle',
        exit: 'no_new_important',
        maxRounds: 3,
        round: 1,
        remaining: 2,
        head: 'fix',
        lastOutcome: { cycle: 'review-cycle', findings: { important: 3, new: 1, nits: 2 }, passed: false, head: 'fix' },
        state: 'running',
      });
    } finally {
      db.close();
    }
  });
});

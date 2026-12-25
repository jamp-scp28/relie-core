import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildGoalDigest, countInterventions, formatDigest } from '../src/domain/retro-digest.mjs';

describe('domain/retro-digest', () => {
  it('handles empty or omitted inputs safely', () => {
    const digest = buildGoalDigest();
    assert.equal(digest.goal, null);
    assert.equal(digest.launches.sessions, 0);
    assert.equal(digest.launches.batches, 0);
    assert.equal(digest.launches.stepAttempts, 0);
    assert.deepEqual(digest.humanInterventions, []);
    assert.deepEqual(digest.resumeNotes, []);
    assert.deepEqual(digest.errors, []);
    assert.equal(digest.retries.total, 0);
    assert.deepEqual(digest.conflicts, []);
    assert.equal(digest.omittedSessions, 0);

    const text = formatDigest(digest);
    assert.match(text, /# Goal Digest/);
    assert.match(text, /Launches: sessions=0, batches=0, stepAttempts=0/);
  });

  it('extracts launches, human interventions, resume notes, errors, retries, and conflicts', () => {
    const digest = buildGoalDigest({
      goal: {
        id: 42,
        title: 'Ship retro digest',
        status: 'working',
        project: 'relie-core',
        doneWhen: 'All tests pass',
        reopenCount: 1,
      },
      events: [
        { id: 1, at: '2026-12-11T10:00:00Z', kind: 'session', sessionId: 's-1', data: 'launched coordinator' },
        { id: 2, at: '2026-12-11T10:05:00Z', kind: 'note', data: 'autopilot started: loop' },
        { id: 3, at: '2026-12-11T10:10:00Z', kind: 'note', data: 'Resume instructions: please keep backward compat' },
        { id: 7, at: '2026-12-11T10:30:00Z', kind: 'note', data: 'merged batch #5 into main' },
        { id: 4, at: '2026-12-11T10:15:00Z', kind: 'resume', sessionId: 's-2', data: 'resumed after fixing lint' },
        { id: 5, at: '2026-12-11T10:20:00Z', kind: 'retry', sessionId: 's-3', data: 'retrying flaky test' },
        { id: 6, at: '2026-12-11T10:25:00Z', kind: 'conflict', sessionId: 's-4', data: 'merge conflict in src/app.mjs' },
      ],
      progress: [
        {
          stepKey: 'implement',
          title: 'Implement feature',
          status: 'done',
          attempts: 3,
          refs: { notes: ['resume note: continue from step 2'] },
        },
        {
          stepKey: 'verify',
          title: 'Verify build',
          status: 'failed',
          attempts: 1,
          lastError: 'TypeError: cannot read properties of undefined',
        },
      ],
      batches: [
        {
          id: 9,
          title: 'Wave 1',
          status: 'failed',
          tasks: [
            { id: 101, title: 'Task A', status: 'conflict', error: 'CONFLICT (content): Merge conflict in foo.mjs' },
            { id: 102, title: 'Task B', status: 'done', retries: 2 },
          ],
          reviews: [
            { id: 201, round: 2, profile: 'code', status: 'done', verdict: 'changes_requested', summary: 'Missing edge case test' },
          ],
        },
      ],
      sessions: [
        {
          id: 's-coord',
          title: 'Coordinator',
          origin: 'coordinator',
          engine: 'claude',
          status: 'done',
          turns: [
            { id: 1, author: 'coordinator', role: 'user', text: 'Run step implement' },
            { id: 2, author: 'assistant', role: 'assistant', text: 'Working on it' },
            { id: 3, author: 'human', role: 'user', text: 'Wait, check settings.mjs too' },
          ],
        },
        {
          id: 's-worker',
          title: 'Worker',
          origin: 'worker',
          engine: 'agy',
          status: 'failed',
          error: 'exit code 1',
          turns: [
            { id: 10, author: 'agent', role: 'assistant', text: 'Error: test suite failed' },
          ],
        },
      ],
      related: [{ id: 41, kind: 'goal', title: 'Prior retro work', status: 'done', relation: 'predecessor' }],
    });

    assert.equal(digest.launches.sessions, 2);
    assert.equal(digest.launches.batches, 1);
    assert.equal(digest.launches.stepAttempts, 4);
    assert.equal(digest.launches.events, 1);
    assert.deepEqual(digest.launches.byOrigin, { coordinator: 1, worker: 1 });

    // Human interventions: resume-instructions note #3 and turn #3 only; batch bookkeeping notes are not the human
    assert.ok(digest.humanInterventions.some((h) => h.text.includes('please keep backward compat')));
    assert.ok(digest.humanInterventions.some((h) => h.text.includes('Wait, check settings.mjs too')));
    assert.equal(digest.humanInterventions.some((h) => h.text.includes('merged batch')), false);
    assert.equal(
      digest.humanInterventions.some((h) => h.text.includes('autopilot started')),
      false,
    );
    assert.equal(
      digest.humanInterventions.some((h) => h.text.includes('Run step implement')),
      false,
    );

    // Resume notes
    assert.ok(digest.resumeNotes.some((r) => r.text.includes('resumed after fixing lint')));
    assert.ok(digest.resumeNotes.some((r) => r.text.includes('continue from step 2')));

    // Errors
    assert.ok(digest.errors.some((e) => e.text.includes('TypeError: cannot read properties of undefined')));
    assert.ok(digest.errors.some((e) => e.text.includes('Missing edge case test')));
    assert.ok(digest.errors.some((e) => e.text.includes('exit code 1')));

    // Retries: goal reopen (1) + event retry (1) + progress attempts 3->2 + task retries (2) + review round 2->1 = 7
    assert.equal(digest.retries.total, 7);

    // Conflicts
    assert.ok(digest.conflicts.some((c) => c.text.includes('merge conflict in src/app.mjs')));
    assert.ok(digest.conflicts.some((c) => c.text.includes('CONFLICT (content)')));

    // Related
    assert.equal(digest.related.length, 1);
    assert.equal(digest.related[0].id, 41);
  });

  it('orders high-signal sessions first and counts omitted sessions', () => {
    const sessions = [
      { id: 's-quiet-1', origin: 'worker', status: 'done', turns: [{ id: 1, author: 'agent', role: 'assistant', text: 'ok' }] },
      { id: 's-quiet-2', origin: 'worker', status: 'done', turns: [] },
      {
        id: 's-human',
        origin: 'worker',
        status: 'done',
        turns: [{ id: 2, author: 'human', role: 'user', text: 'Override: skip step 2' }],
      },
      {
        id: 's-err',
        origin: 'worker',
        status: 'failed',
        error: 'Unhandled rejection',
        turns: [{ id: 3, author: 'agent', role: 'assistant', text: 'Error: crash' }],
      },
    ];

    const digest = buildGoalDigest({ goal: { id: 7, title: 'Signal test' }, sessions }, { maxSessions: 2 });
    assert.equal(digest.counts.sessions, 4);
    assert.equal(digest.counts.keptSessions, 2);
    assert.equal(digest.omittedSessions, 2);
    assert.deepEqual(
      digest.sessions.map((s) => s.id),
      ['s-err', 's-human'],
    );

    const formatted = formatDigest(digest);
    assert.match(formatted, /kept=2, omitted=2/);
    assert.match(formatted, /\.\.\. 2 omitted session\(s\)/);
  });

  it('enforces maxChars budget in formatDigest', () => {
    const sessions = Array.from({ length: 10 }, (_, i) => ({
      id: `s-${i}`,
      origin: 'worker',
      status: 'failed',
      error: `Detailed failure message ${i} `.repeat(10),
      turns: [{ id: i, author: 'human', role: 'user', text: 'Long human note '.repeat(20) }],
    }));

    const digest = buildGoalDigest(
      { goal: { id: 99, title: 'Budget test' }, sessions },
      { maxSessions: 10, maxChars: 600 },
    );

    const outDefault = formatDigest(digest);
    assert.ok(outDefault.length <= 600, `Expected <= 600 chars, got ${outDefault.length}`);
    assert.match(outDefault, /# Goal #99: Budget test/);

    const outOverride = formatDigest(digest, { maxChars: 120 });
    assert.ok(outOverride.length <= 120, `Expected <= 120 chars, got ${outOverride.length}`);

    assert.equal(formatDigest(digest, { maxChars: 0 }), '');
  });

  it('splits interventions into gate, steering, and friction and exports countInterventions', () => {
    const digest = buildGoalDigest({
      goal: { id: 12, title: 'Intervention taxonomy', status: 'working' },
      events: [
        // Gate: plan approval + merge, promote, deploy stops
        { id: 1, kind: 'plan_approval', data: 'Approved implementation plan' },
        { id: 2, kind: 'pause', data: 'hard stop: merge into main' },
        { id: 3, kind: 'stop', data: 'promote to prod' },
        { id: 4, kind: 'pause', data: 'deploy to staging' },
        // Steering: resume/note with new instructions
        { id: 5, kind: 'note', data: 'Resume instructions: also update the docs' },
        { id: 6, kind: 'resume', data: 'focus on edge cases only' },
        // Friction: resume/re-approval with no new instructions + wait, job_approval, round_cap, plan_deviation pauses
        { id: 7, kind: 'status', data: 'from: blocked to: working reason: resumed by user' },
        { id: 8, kind: 're_approval', data: 're-approval with no new instructions' },
        { id: 9, kind: 'pause', data: 'wait' },
        { id: 10, kind: 'job_approval', data: 'job_approval required' },
        { id: 11, kind: 'pause', data: 'round_cap reached' },
        { id: 12, kind: 'pause', data: 'plan_deviation detected' },
      ],
    });

    assert.equal(digest.interventions.gate.length, 4);
    assert.equal(digest.interventions.steering.length, 2);
    assert.equal(digest.interventions.friction.length, 6);

    const counts = countInterventions(digest);
    assert.deepEqual(counts, {
      gate: 4,
      steering: 2,
      friction: 6,
      total: 12,
    });
    assert.deepEqual(countInterventions(digest.humanInterventions), counts);
  });

  it('always classifies suggestion_redirect events as steering even when data mentions gate or friction terms', () => {
    const digest = buildGoalDigest({
      goal: { id: 13, title: 'Redirect taxonomy', status: 'working' },
      events: [
        {
          id: 'suggestion_redirect:1',
          kind: 'suggestion_redirect',
          sessionId: 's1',
          data: 'suggestion redirect (plan_approval r2) — option: merge wait re-approval',
        },
        {
          id: 'suggestion_redirect:2',
          kind: 'suggestion_redirect',
          sessionId: 's2',
          data: 'suggestion redirect (next_step r1) — reasons: alternative_proposal',
        },
      ],
    });

    assert.equal(digest.interventions.steering.length, 2);
    assert.equal(digest.interventions.gate.length, 0);
    assert.equal(digest.interventions.friction.length, 0);
    assert.deepEqual(countInterventions(digest), {
      gate: 0,
      steering: 2,
      friction: 0,
      total: 2,
    });
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import {
  jobsToArchive,
  parseGoalSignal,
  waitSatisfied,
} from '../src/domain/goal-jobs.mjs';
import { listGoalFacts } from '../src/infra/db/goal-facts.mjs';
import { listGoalPrs } from '../src/infra/db/goal-prs.mjs';
import { addGoal, closeGoal } from '../src/infra/db/goals.mjs';
import { dueRunnableJobs, getJob, listGoalJobs } from '../src/infra/db/jobs.mjs';
import {
  applyJobSignal,
  approvePendingJobs,
  reconcileGoalJobs,
} from '../src/app/goal-jobs.mjs';

const DAY = 24 * 60 * 60;
const WEEK = 7 * DAY;

describe('domain/goal-jobs', () => {
  describe('parseGoalSignal', () => {
    it('parses events, facts, met, and prs from a <goal-signal> block', () => {
      const signal = parseGoalSignal(
        'Step done.\n<goal-signal>{"events":[{"kind":"job","text":"run checks"}],"facts":{"repo":"relie-core"},"met":["repo","tests"],"prs":[{"repo":"r","branch":"b","number":4,"state":"open"}]}</goal-signal>',
      );
      assert.deepEqual(signal, {
        events: [{ kind: 'job', text: 'run checks' }],
        facts: { repo: 'relie-core' },
        met: ['repo', 'tests'],
        prs: [{ repo: 'r', branch: 'b', number: 4, state: 'open' }],
      });
    });

    it('returns null for bad JSON, a missing block, and non-string input', () => {
      assert.equal(parseGoalSignal('x <goal-signal>{bad json}</goal-signal>'), null);
      assert.equal(parseGoalSignal('no block here'), null);
      assert.equal(parseGoalSignal(''), null);
      assert.equal(parseGoalSignal(null), null);
      assert.equal(parseGoalSignal('<goal-signal>[]</goal-signal>'), null);
    });

    it('uses the last block when several are present and ignores fenced JSON', () => {
      const signal = parseGoalSignal(
        '<goal-signal>{"met":["first"]}</goal-signal>\n<goal-signal>```json\n{"met":["second"]}\n```</goal-signal>',
      );
      assert.deepEqual(signal.met, ['second']);
    });
  });

  describe('jobsToArchive', () => {
    it('archives every non-archived job when the goal is closed (suite case: close)', () => {
      const jobs = [
        { name: 'a', stepIndex: 0 },
        { name: 'b', stepIndex: 1, archivedAt: 'already' },
      ];
      assert.deepEqual(jobsToArchive(jobs, 1, 'done', 1000).map((j) => j.name), ['a']);
    });

    it('archives jobs past the current step index but keeps the step you went back to (suite case: step-back)', () => {
      const jobs = [
        { name: 'step-2-job', stepIndex: 2 },
        { name: 'step-3-job', stepIndex: 3 },
      ];
      // At step 3 nothing is past it.
      assert.deepEqual(jobsToArchive(jobs, 3, 'working', 1000), []);
      // Going back to step 2 keeps step-2's job and archives only step 3.
      assert.deepEqual(
        jobsToArchive(jobs, 2, 'working', 1000).map((j) => j.name),
        ['step-3-job'],
      );
    });

    it('archives expired jobs and skips already-archived ones', () => {
      const jobs = [
        { name: 'expired', expiresAt: 500, stepIndex: 0 },
        { name: 'live', expiresAt: 2000, stepIndex: 0 },
        { name: 'no-expiry', stepIndex: 0 },
      ];
      assert.deepEqual(jobsToArchive(jobs, 0, 'working', 1000).map((j) => j.name), ['expired']);
    });
  });

  describe('waitSatisfied', () => {
    it('satisfies single labels, label arrays, and empty waits', () => {
      const met = ['repo', 'tests'];
      assert.equal(waitSatisfied('repo', met), true);
      assert.equal(waitSatisfied(['repo', 'tests'], met), true);
      assert.equal(waitSatisfied(['repo', 'prs'], met), false);
      assert.equal(waitSatisfied(null, met), true);
      assert.equal(waitSatisfied('', met), true);
      assert.equal(waitSatisfied([], met), true);
      assert.equal(waitSatisfied('prs', met), false);
    });
  });
});

describe('app/goal-jobs', () => {
  it('reconcileGoalJobs names jobs goal-<id>-<step>-<job>, approves template jobs, and returns coordinator jobs pending', () => {
    const db = createFixture();
    try {
      const goalId = addGoal(db, { title: 'Goal jobs' });
      const result = reconcileGoalJobs(db, goalId, {
        steps: [
          { id: 'plan', prompt: 'Plan', jobs: [{ name: 'watch', prompt: 'Watch plan' }] },
          { id: 'build', prompt: 'Build', jobs: [{ name: 'sync', prompt: 'Sync build', source: 'coordinator' }] },
        ],
        now: 1000,
      });

      const byName = new Map(result.jobs.map((j) => [j.name, j]));
      const watch = byName.get(`goal-${goalId}-plan-watch`);
      const sync = byName.get(`goal-${goalId}-build-sync`);

      assert.ok(watch, 'template job created');
      assert.equal(watch.source, 'template');
      assert.equal(watch.approved, true);
      assert.equal(watch.enabled, true);
      assert.equal(watch.expiresAt, 1000 + WEEK);

      assert.ok(sync, 'coordinator job created');
      assert.equal(sync.source, 'coordinator');
      assert.equal(sync.approved, false);
      assert.equal(sync.enabled, false);

      assert.deepEqual(result.pending.map((j) => j.name), [`goal-${goalId}-build-sync`]);
    } finally {
      db.close();
    }
  });

  it('re-creating a job updates it instead of duplicating, and waitFor gates enabling', () => {
    const db = createFixture();
    try {
      const goalId = addGoal(db, { title: 'Recreate' });
      reconcileGoalJobs(db, goalId, {
        steps: [{ id: 'plan', prompt: 'Plan', jobs: [{ name: 'watch', prompt: 'v1' }] }],
        now: 1000,
      });
      reconcileGoalJobs(db, goalId, {
        steps: [{ id: 'plan', prompt: 'Plan', jobs: [{ name: 'watch', prompt: 'v2' }] }],
        now: 1000,
      });

      const jobs = listGoalJobs(db, goalId);
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].prompt, 'v2');

      // A waiting template job stays disabled until its labels are met.
      reconcileGoalJobs(db, goalId, {
        steps: [{ id: 'plan', prompt: 'Plan', jobs: [{ name: 'gated', prompt: 'wait', waitFor: 'repo' }] }],
        now: 1000,
      });
      const gated = listGoalJobs(db, goalId).find((j) => j.name.endsWith('-gated'));
      assert.equal(gated.enabled, false);

      reconcileGoalJobs(db, goalId, {
        steps: [{ id: 'plan', prompt: 'Plan', jobs: [{ name: 'gated', prompt: 'wait', waitFor: 'repo' }] }],
        met: ['repo'],
        now: 1000,
      });
      const enabled = listGoalJobs(db, goalId).find((j) => j.name.endsWith('-gated'));
      assert.equal(enabled.enabled, true);
    } finally {
      db.close();
    }
  });

  it('approvePendingJobs turns pending coordinator jobs on', () => {
    const db = createFixture();
    try {
      const goalId = addGoal(db, { title: 'Approve' });
      reconcileGoalJobs(db, goalId, {
        steps: [{ id: 'build', prompt: 'Build', jobs: [{ name: 'sync', prompt: 'Sync', source: 'coordinator' }] }],
        now: 1000,
      });

      const name = `goal-${goalId}-build-sync`;
      assert.deepEqual(approvePendingJobs(db, goalId), [name]);

      const job = getJob(db, name);
      assert.equal(job.approved, true);
      assert.equal(job.enabled, true);
      assert.deepEqual(
        dueRunnableJobs(db, 1000).filter((j) => j.name === name).map((j) => j.name),
        [name],
      );
    } finally {
      db.close();
    }
  });

  it('applyJobSignal stores facts, syncs PRs (superseding closed ones), records the signal, and archives on close', () => {
    const db = createFixture();
    try {
      const goalId = addGoal(db, { title: 'Signal' });
      const jobName = `goal-${goalId}-plan-watch`;
      reconcileGoalJobs(db, goalId, {
        steps: [{ id: 'plan', prompt: 'Plan', jobs: [{ name: 'watch', prompt: 'Watch' }] }],
        now: 1000,
      });

      const applied = applyJobSignal(
        db,
        goalId,
        {
          events: [],
          facts: { repo: 'relie-core' },
          met: ['repo'],
          prs: [
            { repo: 'r', ticket: 'T-1', branch: 'b1', number: 10, state: 'open' },
            { repo: 'r', ticket: 'T-1', branch: 'b0', number: 9, state: 'closed' },
          ],
        },
        { jobName, now: 2000 },
      );

      assert.deepEqual(applied.facts, { repo: 'relie-core' });
      assert.deepEqual(listGoalFacts(db, goalId)[jobName], { repo: 'relie-core' });

      const prs = listGoalPrs(db, goalId);
      assert.equal(prs.find((p) => p.branch === 'b1').state, 'open');
      assert.equal(prs.find((p) => p.branch === 'b0').state, 'superseded');

      const recorded = listGoalJobs(db, goalId).find((j) => j.name === jobName);
      assert.equal(recorded.signalApplied, true);
      assert.deepEqual(recorded.lastSignal.facts, { repo: 'relie-core' });

      // Closing the goal archives every goal job on the next signal.
      closeGoal(db, goalId, 'done', '2026-12-11T00:00:00Z');
      const closed = applyJobSignal(db, goalId, { events: [], facts: {}, met: [], prs: [] }, { now: 3000 });
      assert.deepEqual(closed.archived, [jobName]);
    } finally {
      db.close();
    }
  });
});

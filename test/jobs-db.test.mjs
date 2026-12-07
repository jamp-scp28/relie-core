import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import {
  addJob,
  claimJob,
  deleteJob,
  dueAgentJobs,
  finishJob,
  getJob,
  listJobs,
  updateJob,
} from '../src/infra/db/jobs.mjs';

describe('infra/db/jobs', () => {
  it('addJob always sets approved=0 and enabled=1, and getJob looks up by id or case-insensitive name', () => {
    const db = createFixture();
    try {
      const id = addJob(db, {
        name: 'Daily-Digest',
        project: 'APP',
        kind: 'agent',
        prompt: 'Summarize recent commits',
        everyMin: 60,
        outDir: 'APP/daily-digest',
        approved: true, // must be ignored: addJob always inserts approved=0
        createdBy: 'agent',
        nextRunAt: 1000,
        now: '2026-12-01T00:00:00Z',
      });
      assert.ok(id > 0);

      const byId = getJob(db, id);
      const byIdStr = getJob(db, String(id));
      const byName = getJob(db, 'daily-digest');

      assert.deepEqual(byId, {
        id,
        name: 'Daily-Digest',
        project: 'APP',
        kind: 'agent',
        tool: null,
        args: [],
        prompt: 'Summarize recent commits',
        everyMin: 60,
        outDir: 'APP/daily-digest',
        enabled: true,
        approved: false,
        createdBy: 'agent',
        lastRunAt: null,
        nextRunAt: 1000,
        lastStatus: null,
        lastOutput: null,
        lastSession: null,
        createdAt: '2026-12-01T00:00:00Z',
      });
      assert.deepEqual(byIdStr, byId);
      assert.deepEqual(byName, byId);
      assert.equal(getJob(db, 'missing'), null);
      assert.equal(getJob(db, 9999), null);
    } finally {
      db.close();
    }
  });

  it('listJobs orders by project COLLATE NOCASE then name COLLATE NOCASE', () => {
    const db = createFixture();
    try {
      addJob(db, { name: 'z-job', project: 'beta', kind: 'agent', prompt: 'p', everyMin: 5 });
      addJob(db, { name: 'b-job', project: 'Alpha', kind: 'tool', tool: 't.ps1', args: ['--a'], everyMin: 10 });
      addJob(db, { name: 'a-job', project: 'alpha', kind: 'agent', prompt: 'p', everyMin: 15 });

      const jobs = listJobs(db);
      assert.deepEqual(
        jobs.map((j) => [j.project, j.name]),
        [
          ['alpha', 'a-job'],
          ['Alpha', 'b-job'],
          ['beta', 'z-job'],
        ],
      );
      assert.deepEqual(jobs[1].args, ['--a']);
    } finally {
      db.close();
    }
  });

  it('updateJob patches fields and returns false for missing id', () => {
    const db = createFixture();
    try {
      const id = addJob(db, {
        name: 'sync',
        project: 'APP',
        kind: 'tool',
        tool: 'jira.ps1',
        args: ['pull'],
        everyMin: 5,
        nextRunAt: 100,
      });

      assert.equal(updateJob(db, 9999, { enabled: false }), false);
      assert.equal(updateJob(db, id, {}), true);

      const ok = updateJob(db, id, {
        enabled: false,
        approved: true,
        everyMin: 30,
        args: ['push', 'APP'],
        prompt: 'updated',
        outDir: null,
        project: 'CORE',
        tool: 'jira-v2.ps1',
        nextRunAt: 500,
      });
      assert.equal(ok, true);

      const job = getJob(db, id);
      assert.equal(job.enabled, false);
      assert.equal(job.approved, true);
      assert.equal(job.everyMin, 30);
      assert.deepEqual(job.args, ['push', 'APP']);
      assert.equal(job.prompt, 'updated');
      assert.equal(job.outDir, null);
      assert.equal(job.project, 'CORE');
      assert.equal(job.tool, 'jira-v2.ps1');
      assert.equal(job.nextRunAt, 500);
    } finally {
      db.close();
    }
  });

  it('dueAgentJobs returns only enabled, approved, kind=agent jobs due at or before nowSec', () => {
    const db = createFixture();
    try {
      const dueAgent = addJob(db, { name: 'due-agent', kind: 'agent', prompt: 'go', everyMin: 5, nextRunAt: 1000 });
      const nullNextAgent = addJob(db, { name: 'null-next', kind: 'agent', prompt: 'go', everyMin: 5, nextRunAt: null });
      const futureAgent = addJob(db, { name: 'future-agent', kind: 'agent', prompt: 'go', everyMin: 5, nextRunAt: 2000 });
      const unapprovedAgent = addJob(db, { name: 'unapproved', kind: 'agent', prompt: 'go', everyMin: 5, nextRunAt: 500 });
      const disabledAgent = addJob(db, { name: 'disabled', kind: 'agent', prompt: 'go', everyMin: 5, nextRunAt: 500 });
      const toolJob = addJob(db, { name: 'tool-job', kind: 'tool', tool: 'run.ps1', everyMin: 5, nextRunAt: 500 });

      updateJob(db, dueAgent, { approved: true });
      updateJob(db, nullNextAgent, { approved: true });
      updateJob(db, futureAgent, { approved: true });
      updateJob(db, disabledAgent, { approved: true, enabled: false });
      updateJob(db, toolJob, { approved: true });
      // unapprovedAgent stays approved=false

      const due = dueAgentJobs(db, 1000);
      assert.deepEqual(
        due.map((j) => j.id),
        [nullNextAgent, dueAgent],
      );
      assert.equal(unapprovedAgent > 0, true);
    } finally {
      db.close();
    }
  });

  it('claimJob atomically claims using next_run_at and finishJob records status/output/session', () => {
    const db = createFixture();
    try {
      const id = addJob(db, {
        name: 'worker-job',
        kind: 'agent',
        prompt: 'check',
        everyMin: 5,
        nextRunAt: 1000,
      });

      // Wrong expected nextRunAt fails
      assert.equal(claimJob(db, id, 999, 1300, '2026-12-01T00:05:00Z'), false);
      // Matching expected nextRunAt succeeds
      assert.equal(claimJob(db, id, 1000, 1300, '2026-12-01T00:05:00Z'), true);
      // Second concurrent claim with stale expected nextRunAt fails
      assert.equal(claimJob(db, id, 1000, 1300, '2026-12-01T00:05:01Z'), false);
      // Claiming an already-running job even with matching nextRunAt fails (no overlapping runs)
      assert.equal(claimJob(db, id, 1300, 1600, '2026-12-01T00:05:02Z'), false);
      assert.equal(dueAgentJobs(db, 2000).some((j) => j.id === id), false);

      const running = getJob(db, id);
      assert.equal(running.nextRunAt, 1300);
      assert.equal(running.lastRunAt, '2026-12-01T00:05:00Z');
      assert.equal(running.lastStatus, 'running');

      assert.equal(finishJob(db, id, 'ok', 'Done 1', 'sess-1'), true);
      assert.equal(finishJob(db, id, 'ok', 'Done 2', null), true);
      assert.equal(finishJob(db, 9999, 'ok', 'missing'), false);

      const done = getJob(db, id);
      assert.equal(done.lastStatus, 'ok');
      assert.equal(done.lastOutput, 'Done 2');
      assert.equal(done.lastSession, 'sess-1');

      // Also test claiming when nextRunAt is null
      updateJob(db, id, { nextRunAt: null });
      assert.equal(claimJob(db, id, null, 1600, '2026-12-01T00:10:00Z'), true);
      assert.equal(claimJob(db, id, null, 1600, '2026-12-01T00:10:01Z'), false);
    } finally {
      db.close();
    }
  });

  it('deleteJob removes the job and returns boolean', () => {
    const db = createFixture();
    try {
      const id = addJob(db, { name: 'temp', kind: 'agent', prompt: 'x', everyMin: 1 });
      assert.equal(deleteJob(db, id), true);
      assert.equal(deleteJob(db, id), false);
      assert.equal(getJob(db, id), null);
    } finally {
      db.close();
    }
  });
});

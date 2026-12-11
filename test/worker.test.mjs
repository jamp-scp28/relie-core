import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFixture } from './fixtures/schema.mjs';
import { addGoal, updateGoal } from '../src/infra/db/goals.mjs';
import { addJob, getJob, updateJob } from '../src/infra/db/jobs.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { runWorker } from '../src/app/worker.mjs';

function makeTempWorkspace(prefix = 'relie-worker-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeRunner({ delayMs = 15, onSend = null } = {}) {
  let inFlight = 0;
  let maxConcurrent = 0;
  const sent = [];

  return {
    sent,
    get maxConcurrent() {
      return maxConcurrent;
    },
    busy: () => inFlight > 0,
    stop: () => true,
    getQueue: () => [],
    removeQueueItem: () => [],
    send: async (id, prompt, opts = {}) => {
      inFlight += 1;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      sent.push({ id, prompt, opts });
      try {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (onSend) {
          await onSend({ id, prompt, opts });
        }
        return { status: 'idle', code: 0 };
      } finally {
        inFlight -= 1;
      }
    },
  };
}

/** Inserts open step proposals for a session's goal (as older replies or the desktop would have left them). */
function seedSteps(db, { sessionId, steps }) {
  const row = db.prepare('SELECT goal_id FROM sessions WHERE id = ?1').get(sessionId);
  db.prepare("DELETE FROM proposals WHERE session_id = ?1 AND kind = 'step'").run(sessionId);
  const add = db.prepare("INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES (?1, ?2, ?3, ?4, 'step')");
  for (const text of steps) add.run(sessionId, text, new Date().toISOString(), row?.goal_id ?? null);
  return steps;
}

function seedAutopilotGoal(db, steps, { title = 'Ship feature', sessionId = 's-seed' } = {}) {
  const goalId = addGoal(db, { project: 'relie', title, doneWhen: 'tests pass' });
  updateGoal(db, goalId, { autopilot: true });
  createSession(db, { id: sessionId, title: 'Seed', engine: 'claude', project: 'relie', goalId });
  seedSteps(db, { sessionId, steps });
  return goalId;
}

describe('app/worker', () => {
  it('runs one goal step in once mode, awaits whenIdle, uses unattended isRoutineCommand, and releases lock', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      seedAutopilotGoal(db, ['[Next] Run tests']);
      let lockSeenDuringRun = false;
      let allowCheckResult = null;
      let denyCheckResult = null;

      const runner = makeFakeRunner({
        delayMs: 30,
        onSend: async ({ id, opts }) => {
          lockSeenDuringRun = existsSync(join(ws, '.relie-core', 'worker.lock'));
          assert.equal(opts.permissionMode, 'auto');
          allowCheckResult = await opts.onPermissionRequest({
            sessionId: id,
            requestId: 'req-1',
            toolName: 'Bash',
            input: { command: 'git status' },
          });
          // Non-routine command should not be auto-allowed; use short approval timeout via env
          const deniedPromise = opts.onPermissionRequest({
            sessionId: id,
            requestId: 'req-2',
            toolName: 'Bash',
            input: { command: 'rm -rf /tmp/something' },
          });
          denyCheckResult = await deniedPromise;
        },
      });

      const logs = [];
      const res = await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        env: { RELIE_APPROVAL_TIMEOUT_MS: '30' },
        whenIdleOpts: { pollMs: 5, settleMs: 15 },
        stdout: { write: (s) => logs.push(s) },
      });

      assert.equal(res.acquired, true);
      assert.equal(runner.sent.length, 1);
      assert.equal(lockSeenDuringRun, true);
      assert.equal(existsSync(join(ws, '.relie-core', 'worker.lock')), false);
      assert.equal(allowCheckResult.behavior, 'allow');
      assert.equal(denyCheckResult.behavior, 'deny');
      assert.ok(logs.some((l) => l.includes('running goal #1')));
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('runs one session at a time and caps each goal at 10 steps per run', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    const ctrl = new AbortController();
    try {
      const g1 = seedAutopilotGoal(db, ['[Next] Step 1'], { title: 'Goal 1', sessionId: 's-g1' });
      const g2 = seedAutopilotGoal(db, ['[Next] Other goal step'], { title: 'Goal 2', sessionId: 's-g2' });

      let totalTurns = 0;
      const runner = makeFakeRunner({
        delayMs: 5,
        onSend: async ({ id }) => {
          totalTurns += 1;
          setStatus(db, id, 'idle');
          // Keep feeding new steps for Goal 1 so it would loop forever without the 10-step cap
          if (totalTurns <= 11) {
            seedSteps(db, { sessionId: id, steps: [`[Next] Followup ${totalTurns + 1}`] });
          }
          if (totalTurns >= 11) {
            ctrl.abort();
          }
        },
      });

      const res = await runWorker({
        db,
        workspace: ws,
        once: false,
        signal: ctrl.signal,
        runner,
        tickMs: 5,
        whenIdleOpts: { pollMs: 2, settleMs: 5 },
        stdout: { write: () => {} },
      });

      assert.equal(res.acquired, true);
      assert.equal(runner.maxConcurrent, 1);
      assert.equal(res.stepsByGoal.get(g1), 10);
      assert.equal(res.stepsByGoal.get(g2), 1);
      assert.equal(runner.sent.length, 11);
      assert.equal(existsSync(join(ws, '.relie-core', 'worker.lock')), false);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('claims and runs due approved agent jobs and records finishJob', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const dueId = addJob(db, {
        name: 'nightly-audit',
        project: 'relie',
        kind: 'agent',
        prompt: 'Audit repo status',
        everyMin: 15,
        nextRunAt: 1000,
      });
      updateJob(db, dueId, { approved: true });

      addJob(db, {
        name: 'unapproved-job',
        project: 'relie',
        kind: 'agent',
        prompt: 'Should not run',
        everyMin: 15,
        nextRunAt: 500,
      });

      const runner = makeFakeRunner({
        delayMs: 5,
        onSend: async ({ id }) => {
          addTurn(db, { session: id, role: 'assistant', text: 'Audit complete: all green' });
          setStatus(db, id, 'idle');
        },
      });

      const res = await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        now: () => 2000 * 1000,
        whenIdleOpts: { pollMs: 2, settleMs: 10 },
        stdout: { write: () => {} },
      });

      assert.equal(res.jobsRun, 1);
      assert.equal(runner.sent.length, 1);
      assert.equal(runner.sent[0].prompt, 'Audit repo status');

      const job = getJob(db, dueId);
      assert.equal(job.lastStatus, 'ok');
      assert.equal(job.lastOutput, 'Audit complete: all green');
      assert.ok(job.lastSession);
      assert.equal(job.nextRunAt, 2000 + 15 * 60);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('opens Claude in Chrome only for approved jobs whose prompt mentions it', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      for (const [name, prompt, nextRunAt] of [
        ['browse', 'Use claude-in-chrome to list apartments', 500],
        ['plain', 'Audit repo status', 600],
      ]) {
        const id = addJob(db, { name, kind: 'agent', prompt, everyMin: 15, nextRunAt });
        updateJob(db, id, { approved: true });
      }
      const runner = makeFakeRunner({ onSend: async ({ id }) => setStatus(db, id, 'idle') });

      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        now: () => 2000 * 1000,
        whenIdleOpts: { pollMs: 2, settleMs: 10 },
        stdout: { write: () => {} },
      });

      assert.deepEqual(
        runner.sent.map((s) => s.opts.chrome === true),
        [true, false],
      );
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('claims and runs due approved .mjs tool jobs via injected runner and records finishJob without a session', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const okToolId = addJob(db, {
        name: 'sync-tool',
        project: 'relie',
        kind: 'tool',
        tool: 'sample/sync.mjs',
        args: ['--flag', 'val'],
        everyMin: 15,
        nextRunAt: 1000,
      });
      const failToolId = addJob(db, {
        name: 'fail-tool',
        project: 'relie',
        kind: 'tool',
        tool: 'sample/fail.mjs',
        args: ['--strict'],
        everyMin: 10,
        nextRunAt: 1100,
      });
      const throwToolId = addJob(db, {
        name: 'throw-tool',
        project: 'relie',
        kind: 'tool',
        tool: 'sample/missing.mjs',
        everyMin: 10,
        nextRunAt: 1200,
      });
      const unapprovedToolId = addJob(db, {
        name: 'unapproved-tool',
        project: 'relie',
        kind: 'tool',
        tool: 'sample/unapproved.mjs',
        everyMin: 10,
        nextRunAt: 500,
      });
      const desktopToolId = addJob(db, {
        name: 'desktop-tool',
        project: 'relie',
        kind: 'tool',
        tool: 'brief/brief.ps1',
        everyMin: 10,
        nextRunAt: 500,
      });
      updateJob(db, okToolId, { approved: true });
      updateJob(db, failToolId, { approved: true });
      updateJob(db, throwToolId, { approved: true });
      updateJob(db, desktopToolId, { approved: true });

      const toolCalls = [];
      const runner = makeFakeRunner();
      const res = await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        now: () => 2000 * 1000,
        whenIdleOpts: { pollMs: 2, settleMs: 10 },
        stdout: { write: () => {} },
        runPluginToolImpl: async ({ workspace, ref, args }) => {
          toolCalls.push({ workspace, ref, args });
          if (ref === 'sample/fail.mjs') {
            return { ok: false, code: 1, output: 'tool failed output' };
          }
          if (ref === 'sample/missing.mjs') {
            throw new Error('tool missing');
          }
          return { ok: true, code: 0, output: 'synced 3 items' };
        },
      });

      assert.equal(res.acquired, true);
      assert.equal(res.jobsRun, 3);
      assert.equal(runner.sent.length, 0);
      assert.deepEqual(toolCalls, [
        { workspace: ws, ref: 'sample/sync.mjs', args: ['--flag', 'val'] },
        { workspace: ws, ref: 'sample/fail.mjs', args: ['--strict'] },
        { workspace: ws, ref: 'sample/missing.mjs', args: [] },
      ]);

      const okJob = getJob(db, okToolId);
      assert.equal(okJob.lastStatus, 'ok');
      assert.equal(okJob.lastOutput, 'synced 3 items');
      assert.equal(okJob.lastSession, null);
      assert.equal(okJob.nextRunAt, 2000 + 15 * 60);

      const failJob = getJob(db, failToolId);
      assert.equal(failJob.lastStatus, 'error');
      assert.equal(failJob.lastOutput, 'tool failed output');
      assert.equal(failJob.lastSession, null);
      assert.equal(failJob.nextRunAt, 2000 + 10 * 60);

      const throwJob = getJob(db, throwToolId);
      assert.equal(throwJob.lastStatus, 'error');
      assert.equal(throwJob.lastOutput, 'tool missing');
      assert.equal(throwJob.lastSession, null);

      assert.equal(getJob(db, unapprovedToolId).lastStatus, null);
      assert.equal(getJob(db, desktopToolId).lastStatus, null);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('skips tick when Desktop is reachable()', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      seedAutopilotGoal(db, ['[Next] Should be skipped']);
      const jobId = addJob(db, {
        name: 'skipped-job',
        kind: 'agent',
        prompt: 'Should be skipped',
        everyMin: 5,
        nextRunAt: 100,
      });
      updateJob(db, jobId, { approved: true });

      const runner = makeFakeRunner();
      const res = await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        createApiImpl: () => ({ reachable: async () => true }),
        whenIdleOpts: { pollMs: 2, settleMs: 5 },
        stdout: { write: () => {} },
      });

      assert.equal(res.acquired, true);
      assert.equal(runner.sent.length, 0);
      assert.equal(res.stepsByGoal.size, 0);
      assert.equal(res.jobsRun, 0);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('respects fresh .relie-core/worker.lock and reclaims stale locks', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      seedAutopilotGoal(db, ['[Next] Work']);
      const lockPath = join(ws, '.relie-core', 'worker.lock');
      mkdirSync(join(ws, '.relie-core'), { recursive: true });

      // Fresh lock held by current process -> second worker exits without running
      const nowMs = Date.now();
      writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          token: 'other-worker',
          startedAt: new Date(nowMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
          heartbeatMs: nowMs,
        }),
      );

      const runner1 = makeFakeRunner();
      const blocked = await runWorker({
        db,
        workspace: ws,
        once: true,
        runner: runner1,
        whenIdleOpts: { pollMs: 2, settleMs: 5 },
        stdout: { write: () => {} },
      });
      assert.equal(blocked.acquired, false);
      assert.equal(runner1.sent.length, 0);
      assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, 'other-worker');

      // Stale lock (old heartbeat) -> reclaimed and released after run
      const staleMs = nowMs - 200_000;
      writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          token: 'stale-worker',
          startedAt: new Date(staleMs).toISOString(),
          updatedAt: new Date(staleMs).toISOString(),
          heartbeatMs: staleMs,
        }),
      );

      const runner2 = makeFakeRunner();
      const reclaimed = await runWorker({
        db,
        workspace: ws,
        once: true,
        runner: runner2,
        whenIdleOpts: { pollMs: 2, settleMs: 5 },
        stdout: { write: () => {} },
      });
      assert.equal(reclaimed.acquired, true);
      assert.equal(runner2.sent.length, 1);
      assert.equal(existsSync(lockPath), false);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('recovers interrupted running sessions to idle on startup and resumes with current permissionMode', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ workerPermissionMode: 'auto' }));
      const goalId = seedAutopilotGoal(db, ['[Next] Resume after reboot']);
      db.prepare("UPDATE sessions SET status = 'running' WHERE goal_id = ?1").run(goalId);

      const runner = makeFakeRunner();
      const res = await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        whenIdleOpts: { pollMs: 2, settleMs: 5 },
        stdout: { write: () => {} },
      });

      assert.equal(res.acquired, true);
      assert.equal(runner.sent.length, 1);
      assert.equal(runner.sent[0].opts.permissionMode, 'auto');
      assert.equal(db.prepare("SELECT status FROM sessions WHERE id = 's-seed'").get().status, 'idle');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('reserves a slot for due jobs after a goal step and alternates so neither starves the other', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    const ctrl = new AbortController();
    try {
      const goalId = seedAutopilotGoal(db, ['[Next] Goal step 1'], { title: 'Continuous Goal', sessionId: 's-goal' });
      const j1 = addJob(db, {
        name: 'due-job-1',
        kind: 'agent',
        prompt: 'Job prompt 1',
        everyMin: 15,
        nextRunAt: 100,
      });
      const j2 = addJob(db, {
        name: 'due-job-2',
        kind: 'agent',
        prompt: 'Job prompt 2',
        everyMin: 15,
        nextRunAt: 100,
      });
      const toolId = addJob(db, {
        name: 'desktop-tool-job',
        kind: 'tool',
        tool: 'jira.ps1',
        everyMin: 5,
        nextRunAt: 100,
      });
      updateJob(db, j1, { approved: true });
      updateJob(db, j2, { approved: true });
      updateJob(db, toolId, { approved: true });

      let turns = 0;
      const runner = makeFakeRunner({
        delayMs: 5,
        onSend: async ({ id, prompt }) => {
          turns += 1;
          setStatus(db, id, 'idle');
          if (prompt.includes('Goal step 1')) {
            seedSteps(db, { sessionId: id, steps: ['[Next] Goal step 2'] });
          }
          // Run 3 ticks: Goal step 1 -> all due jobs (Job 1, Job 2) -> Goal step 2
          if (turns >= 4) {
            ctrl.abort();
          }
        },
      });

      const res = await runWorker({
        db,
        workspace: ws,
        once: false,
        signal: ctrl.signal,
        runner,
        tickMs: 5,
        now: () => 2000 * 1000,
        whenIdleOpts: { pollMs: 2, settleMs: 5 },
        stdout: { write: () => {} },
      });

      assert.equal(res.acquired, true);
      assert.equal(res.jobsRun, 2);
      assert.equal(res.stepsByGoal.get(goalId), 2);
      assert.equal(runner.sent.length, 4);
      assert.match(runner.sent[0].prompt, /Goal step 1/);
      assert.equal(runner.sent[1].prompt, 'Job prompt 1');
      assert.equal(runner.sent[2].prompt, 'Job prompt 2');
      assert.match(runner.sent[3].prompt, /Goal step 2/);
      // Tool job must remain untouched
      assert.equal(getJob(db, toolId).lastStatus, null);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('continues running due jobs while active goals are capped or waiting', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    const ctrl = new AbortController();
    try {
      const cappedGoalId = seedAutopilotGoal(db, ['[Next] Capped goal step 1'], {
        title: 'Capped Goal',
        sessionId: 's-capped',
      });
      const waitingGoalId = seedAutopilotGoal(db, ['[Next] Waiting goal step'], {
        title: 'Waiting Goal',
        sessionId: 's-waiting',
      });
      // Simulate waitingGoalId having a pending approval on its session
      mkdirSync(join(ws, '.relie-core', 'approvals', 's-waiting'), { recursive: true });
      writeFileSync(
        join(ws, '.relie-core', 'approvals', 's-waiting', 'req-wait.json'),
        JSON.stringify({ id: 'req-wait', sessionId: 's-waiting', toolName: 'Bash', input: { command: 'echo hi' } }),
      );

      const j1 = addJob(db, {
        name: 'job-while-active-1',
        kind: 'agent',
        prompt: 'Due job 1',
        everyMin: 15,
        nextRunAt: 100,
      });
      const j2 = addJob(db, {
        name: 'job-while-active-2',
        kind: 'agent',
        prompt: 'Due job 2',
        everyMin: 15,
        nextRunAt: 100,
      });
      updateJob(db, j1, { approved: true });
      updateJob(db, j2, { approved: true });

      let turns = 0;
      const runner = makeFakeRunner({
        delayMs: 5,
        onSend: async ({ id, prompt }) => {
          turns += 1;
          addTurn(db, { session: id, role: 'assistant', text: `done ${turns}` });
          setStatus(db, id, 'idle');
          if (prompt.includes('Capped goal step 1')) {
            // Feed another step that will not run because maxStepsPerGoal is 1
            seedSteps(db, { sessionId: id, steps: ['[Next] Capped goal step 2'] });
          }
        },
      });

      const res = await runWorker({
        db,
        workspace: ws,
        once: false,
        signal: ctrl.signal,
        runner,
        maxStepsPerGoal: 1,
        tickMs: 5,
        now: () => 2000 * 1000,
        createApiImpl: () => ({
          reachable: async () => {
            if (turns >= 3) {
              ctrl.abort();
              return true;
            }
            return false;
          },
        }),
        whenIdleOpts: { pollMs: 2, settleMs: 5 },
        stdout: { write: () => {} },
      });

      assert.equal(res.acquired, true);
      assert.equal(res.stepsByGoal.get(cappedGoalId), 1);
      assert.equal(res.stepsByGoal.get(waitingGoalId), undefined);
      assert.equal(res.jobsRun, 2);
      assert.equal(runner.sent.length, 3);
      assert.match(runner.sent[0].prompt, /Capped goal step 1/);
      assert.equal(runner.sent[1].prompt, 'Due job 1');
      assert.equal(runner.sent[2].prompt, 'Due job 2');
      assert.equal(getJob(db, j1).lastStatus, 'ok');
      assert.equal(getJob(db, j2).lastStatus, 'ok');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('runs all due jobs in a single tick without overlapping and continues when one job fails', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const emptyPromptId = addJob(db, {
        name: 'job-1-empty',
        kind: 'agent',
        prompt: '   ',
        everyMin: 10,
        nextRunAt: 100,
      });
      const throwId = addJob(db, {
        name: 'job-2-throw',
        kind: 'agent',
        prompt: 'Explode on start',
        everyMin: 10,
        nextRunAt: 200,
      });
      const errorSessionId = addJob(db, {
        name: 'job-3-session-error',
        kind: 'agent',
        prompt: 'Session errors',
        everyMin: 10,
        nextRunAt: 300,
      });
      const okId = addJob(db, {
        name: 'job-4-ok',
        kind: 'agent',
        prompt: 'Finish cleanly',
        everyMin: 10,
        nextRunAt: 400,
      });
      for (const id of [emptyPromptId, throwId, errorSessionId, okId]) {
        updateJob(db, id, { approved: true });
      }

      const runner = makeFakeRunner({
        delayMs: 5,
        onSend: async ({ id, prompt }) => {
          if (prompt === 'Session errors') {
            addTurn(db, { session: id, role: 'assistant', text: 'partial failure' });
            setStatus(db, id, 'error');
            return;
          }
          addTurn(db, { session: id, role: 'assistant', text: 'all good' });
          setStatus(db, id, 'idle');
        },
      });

      const baseStandalone = (await import('../src/infra/standalone-api.mjs')).createStandaloneApi;
      const res = await runWorker({
        db,
        workspace: ws,
        once: true,
        runner,
        now: () => 2000 * 1000,
        whenIdleOpts: { pollMs: 2, settleMs: 10 },
        stdout: { write: () => {} },
        createStandaloneApiImpl: (opts) => {
          const inner = baseStandalone(opts);
          return {
            ...inner,
            createSession: async (args) => {
              if (args.prompt === 'Explode on start') {
                throw new Error('boom on createSession');
              }
              return inner.createSession(args);
            },
          };
        },
      });

      assert.equal(res.acquired, true);
      assert.equal(res.jobsRun, 4);
      assert.equal(runner.maxConcurrent, 1);
      assert.deepEqual(
        runner.sent.map((s) => s.prompt),
        ['Session errors', 'Finish cleanly'],
      );

      assert.equal(getJob(db, emptyPromptId).lastStatus, 'error');
      assert.equal(getJob(db, emptyPromptId).lastOutput, 'Job prompt is empty');
      assert.equal(getJob(db, throwId).lastStatus, 'error');
      assert.equal(getJob(db, throwId).lastOutput, 'boom on createSession');
      assert.equal(getJob(db, errorSessionId).lastStatus, 'error');
      assert.equal(getJob(db, okId).lastStatus, 'ok');
      assert.equal(getJob(db, okId).lastOutput, 'all good');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('does not overlap a long job run that exceeds its interval and runs it again on the next tick', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    const ctrl = new AbortController();
    try {
      let nowMs = 1000 * 1000;
      const jobId = addJob(db, {
        name: 'long-interval-job',
        kind: 'agent',
        prompt: 'Long job',
        everyMin: 1,
        nextRunAt: 1000,
      });
      updateJob(db, jobId, { approved: true });

      let runs = 0;
      let statusDuringFirstRun = null;
      let nextRunAtDuringFirstRun = null;

      const runner = makeFakeRunner({
        delayMs: 35,
        onSend: async ({ id }) => {
          runs += 1;
          if (runs === 1) {
            const during = getJob(db, jobId);
            statusDuringFirstRun = during.lastStatus;
            nextRunAtDuringFirstRun = during.nextRunAt;
            // Simulate the run taking 90s (> 60s everyMin interval)
            nowMs += 90 * 1000;
          } else {
            nowMs += 10 * 1000;
          }
          addTurn(db, { session: id, role: 'assistant', text: `run ${runs} ok` });
          setStatus(db, id, 'idle');
        },
      });

      const res = await runWorker({
        db,
        workspace: ws,
        once: false,
        signal: ctrl.signal,
        runner,
        tickMs: 5,
        now: () => nowMs,
        createApiImpl: () => ({
          reachable: async () => {
            if (runs >= 2) {
              ctrl.abort();
              return true;
            }
            return false;
          },
        }),
        whenIdleOpts: { pollMs: 2, settleMs: 5 },
        stdout: { write: () => {} },
      });

      assert.equal(res.acquired, true);
      assert.equal(runner.maxConcurrent, 1);
      assert.equal(res.jobsRun, 2);
      assert.equal(statusDuringFirstRun, 'running');
      assert.equal(nextRunAtDuringFirstRun, 1060);

      const finalJob = getJob(db, jobId);
      assert.equal(finalJob.lastStatus, 'ok');
      assert.equal(finalJob.lastOutput, 'run 2 ok');
      assert.equal(finalJob.nextRunAt, 1090 + 60);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('skips tick when runner is busy and recovers interrupted running jobs on startup', async () => {
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const stuckId = addJob(db, {
        name: 'stuck-job',
        kind: 'agent',
        prompt: 'Recovered job',
        everyMin: 5,
        nextRunAt: 100,
      });
      updateJob(db, stuckId, { approved: true });
      db.prepare("UPDATE jobs SET last_status = 'running' WHERE id = ?1").run(stuckId);

      // Busy runner -> skips tick without running or recovering
      let busyChecks = 0;
      const busyRunner = { ...makeFakeRunner(), busy: () => ++busyChecks === 1 };
      const skipped = await runWorker({
        db,
        workspace: ws,
        once: true,
        runner: busyRunner,
        now: () => 2000 * 1000,
        whenIdleOpts: { pollMs: 2, settleMs: 5 },
        stdout: { write: () => {} },
      });
      assert.equal(skipped.jobsRun, 0);
      assert.equal(busyRunner.sent.length, 0);
      assert.equal(getJob(db, stuckId).lastStatus, 'running');

      // Idle runner -> recovers interrupted running job on startup and runs it since it is due
      const idleRunner = makeFakeRunner({
        delayMs: 5,
        onSend: async ({ id }) => {
          addTurn(db, { session: id, role: 'assistant', text: 'recovered ok' });
          setStatus(db, id, 'idle');
        },
      });
      const recovered = await runWorker({
        db,
        workspace: ws,
        once: true,
        runner: idleRunner,
        now: () => 2000 * 1000,
        whenIdleOpts: { pollMs: 2, settleMs: 10 },
        stdout: { write: () => {} },
      });
      assert.equal(recovered.jobsRun, 1);
      assert.equal(getJob(db, stuckId).lastStatus, 'ok');
      assert.equal(getJob(db, stuckId).lastOutput, 'recovered ok');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('app/worker loop batches', () => {
  it('launches a loop goal\'s written batch plan as a batch, auto when asked with /batch-plan --auto', async () => {
    const { attachGoalLoop, createLoopTemplate, ensureLoopsSchema } = await import('../src/infra/db/loops.mjs');
    const { getBatch, listBatches } = await import('../src/infra/db/batches.mjs');
    const db = createFixture();
    const ws = makeTempWorkspace();
    try {
      const goalId = addGoal(db, { project: 'relie', title: 'Ship loop batch', doneWhen: 'merged' });
      updateGoal(db, goalId, { autopilot: true });
      ensureLoopsSchema(db);
      const tpl = createLoopTemplate(db, { name: 'ship', steps: ['plan:/batch-plan --auto the feature'] });
      attachGoalLoop(db, { goalId, templateId: tpl.id });
      createSession(db, { id: 's-plan', title: 'Planner', engine: 'claude', project: 'relie', goalId });
      addTurn(db, { session: 's-plan', role: 'user', text: '/batch-plan --auto the feature' });
      addTurn(db, {
        session: 's-plan',
        role: 'assistant',
        text: '| Wave | Task | Owned Files | Expected Outcome | Verification |\n|---|---|---|---|---|\n| 1 | Build a.mjs | `a.mjs` | a | node --test |',
      });
      seedSteps(db, { sessionId: 's-plan', steps: ['[W1] Build a.mjs'] });

      const logs = [];
      await runWorker({
        db,
        workspace: ws,
        once: true,
        runner: makeFakeRunner({ delayMs: 5 }),
        whenIdleOpts: { pollMs: 5, settleMs: 15 },
        stdout: { write: (s) => logs.push(s) },
      });

      const [batch] = listBatches(db, goalId);
      assert.ok(batch, 'a batch was launched');
      assert.equal(batch.autonomy, 'auto');
      assert.equal(batch.sourceSessionId, 's-plan');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE session_id = 's-plan'").get().n, 0);
      assert.ok(logs.some((l) => l.includes(`launched batch #${batch.id}`) && l.includes('auto')));
      // With no git repo the auto batch finishes by marking itself merged.
      for (let i = 0; i < 200 && getBatch(db, batch.id).status !== 'merged'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(getBatch(db, batch.id).status, 'merged');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

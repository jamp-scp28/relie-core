import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFixture } from './fixtures/schema.mjs';
import { RelieApiError } from '../src/infra/api.mjs';
import { createSession as createSessionDb } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';

function makeFakeRunner() {
  const sent = [];
  const runner = {
    sent,
    send: async (id, prompt, opts = {}) => {
      sent.push({ id, prompt, opts });
      return { status: 'idle', code: 0 };
    },
    stop: () => true,
    busy: () => false,
    getQueue: () => [],
    removeQueueItem: () => [],
  };
  return runner;
}

describe('Claude in Chrome', () => {
  it('is enabled only for attended messages that mention claude-in-chrome', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-chrome-'));
    try {
      for (const unattended of [null, { allowCommand: () => false }]) {
        const runner = makeFakeRunner();
        const api = createStandaloneApi({
          db: createFixture(),
          workspace: ws,
          runner,
          unattended,
          buildTurnNoteImpl: () => ' Earlier session: @claude-in-chrome',
        });
        const { id } = await api.createSession({ prompt: 'Hello' });
        await api.sendMessage(id, 'Edit the doc with @claude-in-chrome');
        await api.sendMessage(id, 'Thanks');
        assert.deepEqual(
          runner.sent.map((s) => s.opts.chrome === true),
          [false, unattended === null, false],
        );
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('createStandaloneApi unattended mode', () => {
  it('clamps bypassPermissions to auto by default and honors workerPermissionMode across settings and dispatched turns, passing allowBypass: false to runner', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-unattended-mode-'));
    try {
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ permissionMode: 'bypassPermissions' }));

      let capturedRunnerOpts = null;
      const fakeRunner = makeFakeRunner();
      const api = createStandaloneApi({
        db,
        workspace: ws,
        unattended: { allowCommand: () => false },
        createRunnerImpl: (opts) => {
          capturedRunnerOpts = opts;
          return fakeRunner;
        },
      });

      assert.equal(capturedRunnerOpts.allowBypass, false);

      const settings = await api.getSettings();
      assert.equal(settings.permissionMode, 'auto');
      assert.equal(settings.effectiveClaudePermissionMode, 'auto');
      assert.equal(settings.effectiveWorkerPermissionMode, 'auto');

      const patched = await api.patchSettings({ permissionMode: 'bypassPermissions', claudeModel: 'sonnet' });
      assert.equal(patched.settings.permissionMode, 'auto');
      assert.equal(patched.settings.claudeModel, 'sonnet');

      const created = await api.createSession({ prompt: 'Hello' });
      assert.equal(fakeRunner.sent[0].id, created.id);
      assert.equal(fakeRunner.sent[0].opts.permissionMode, 'auto');

      await api.patchSettings({ workerPermissionMode: 'acceptEdits' });
      await api.sendMessage(created.id, 'Follow up');
      assert.equal(fakeRunner.sent[1].opts.permissionMode, 'acceptEdits');

      await assert.rejects(
        () => api.patchSettings({ workerPermissionMode: 'bypassPermissions' }),
        (err) => err instanceof RelieApiError && err.status === 400,
      );

      await api.patchSettings({ workerPermissionMode: 'inherit' });
      db.prepare("INSERT INTO goals (id, project, title, status, created_at) VALUES (1, 'p', 'Goal', 'open', '2026-12-01T00:00:00Z')").run();
      await api.startForGoal(1, { prompt: 'Work on goal' });
      assert.equal(fakeRunner.sent[2].opts.permissionMode, 'auto');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('rejects non-claude engines in createSession, startForGoal, sendMessage, approveProposal, and startBatch', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-unattended-engine-'));
    try {
      const fakeRunner = makeFakeRunner();
      const api = createStandaloneApi({
        db,
        workspace: ws,
        runner: fakeRunner,
        unattended: { allowCommand: () => true },
      });

      await assert.rejects(
        () => api.createSession({ prompt: 'Hi', engine: 'agy' }),
        (err) => err instanceof RelieApiError && err.status === 400,
      );

      db.prepare("INSERT INTO goals (id, project, title, status, created_at) VALUES (1, 'p', 'Goal', 'open', '2026-12-01T00:00:00Z')").run();
      await assert.rejects(
        () => api.startForGoal(1, { prompt: 'Work', engine: 'agy' }),
        (err) => err instanceof RelieApiError && err.status === 400,
      );

      createSessionDb(db, { id: 's-agy-existing', title: 'Existing agy', engine: 'agy' });
      await assert.rejects(
        () => api.sendMessage('s-agy-existing', 'Continue'),
        (err) => err instanceof RelieApiError && err.status === 400,
      );

      db.prepare("INSERT INTO proposals (id, goal_id, session_id, text, created_at) VALUES (10, 1, 's-agy-existing', 'Next step', '2026-12-01T00:00:00Z')").run();
      await assert.rejects(
        () => api.approveProposal(10, { engine: 'agy' }),
        (err) => err instanceof RelieApiError && err.status === 400,
      );

      await assert.rejects(
        async () => api.startBatch({ tasks: [{ title: 'T1', prompt: 'Do thing', engine: 'agy' }] }),
        (err) => err instanceof RelieApiError && err.status === 400,
      );

      assert.equal(fakeRunner.sent.length, 0);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('auto-allows only shell requests passing allowCommand(command); all else stays a pending approval', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-unattended-approvals-'));
    try {
      let capturedOnPermissionRequest = null;
      const seenCommands = [];
      const api = createStandaloneApi({
        db,
        workspace: ws,
        env: { RELIE_APPROVAL_TIMEOUT_MS: '500' },
        unattended: {
          allowCommand: (cmd) => {
            seenCommands.push(cmd);
            return cmd === 'git status' || cmd === 'npm test';
          },
        },
        createRunnerImpl: (opts) => {
          capturedOnPermissionRequest = opts.onPermissionRequest;
          return makeFakeRunner();
        },
      });

      createSessionDb(db, { id: 's-1', title: 'Unattended', engine: 'claude' });

      // 1) Allowed shell command -> auto-allowed without pending approval
      const allowRes = await capturedOnPermissionRequest({
        sessionId: 's-1',
        requestId: 'req-allow-bash',
        toolName: 'Bash',
        input: { command: 'git status' },
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git status' } },
      });
      assert.deepEqual(allowRes, {
        behavior: 'allow',
        updatedInput: { command: 'git status' },
      });
      assert.deepEqual(await api.listApprovals(), []);
      assert.deepEqual(seenCommands, ['git status']);

      // 2) Disallowed shell command -> stays pending until answered
      const denyPromise = capturedOnPermissionRequest({
        sessionId: 's-1',
        requestId: 'req-deny-bash',
        toolName: 'Bash',
        input: { command: 'rm -rf /' },
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /' } },
      });
      await new Promise((r) => setImmediate(r));
      const pendingBash = await api.listApprovals();
      assert.equal(pendingBash.length, 1);
      assert.equal(pendingBash[0].id, 'req-deny-bash');
      await api.answerApproval('req-deny-bash', { allow: false, message: 'Too dangerous' });
      const denyRes = await denyPromise;
      assert.deepEqual(denyRes, { behavior: 'deny', message: 'Too dangerous' });

      // 3) Non-shell tool (e.g. Write / WebFetch / AskUserQuestion) -> never passed to allowCommand, stays pending
      const writePromise = capturedOnPermissionRequest({
        sessionId: 's-1',
        requestId: 'req-write',
        toolName: 'Write',
        input: { file_path: 'foo.txt', content: 'hi' },
        request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'foo.txt', content: 'hi' } },
      });
      await new Promise((r) => setImmediate(r));
      const pendingWrite = await api.listApprovals();
      assert.equal(pendingWrite.length, 1);
      assert.equal(pendingWrite[0].id, 'req-write');
      assert.deepEqual(seenCommands, ['git status', 'rm -rf /']);

      await api.answerApproval('req-write', { allow: true });
      const writeRes = await writePromise;
      assert.deepEqual(writeRes, {
        behavior: 'allow',
        updatedInput: { file_path: 'foo.txt', content: 'hi' },
      });
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

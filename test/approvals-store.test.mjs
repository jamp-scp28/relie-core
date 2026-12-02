import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  clearSessionApprovals,
  listPendingApprovals,
  readApprovalAnswer,
  writeApprovalAnswer,
  writePendingApproval,
} from '../src/infra/approvals-store.mjs';

describe('approvals-store', () => {
  it('writes pending approvals to <workspace>/.relie-core/approvals/<sessionId>/<id>.json and lists them oldest first', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-approvals-'));
    try {
      assert.deepEqual(listPendingApprovals(ws), []);
      assert.equal(writePendingApproval(ws, null), false);
      assert.equal(writePendingApproval(ws, { id: 'a1' }), false);

      const item2 = {
        id: 'apr-2',
        sessionId: 'sess-1',
        tool: 'AskUserQuestion',
        input: { questions: [{ header: 'Mode', question: 'Which mode?' }] },
        summary: 'Which mode?',
        questions: [{ header: 'Mode', question: 'Which mode?' }],
        createdAt: '2026-12-01T00:00:02.000Z',
      };
      const item1 = {
        id: 'apr-1',
        sessionId: 'sess-1',
        tool: 'Bash',
        input: { command: 'rm -rf dist' },
        summary: 'Run rm -rf dist',
        suggestions: [{ type: 'allow_prefix', prefix: 'rm' }],
        createdAt: '2026-12-01T00:00:01.000Z',
      };
      const item3 = {
        id: 'apr-3',
        sessionId: 'sess-2',
        tool: 'Edit',
        input: { file_path: 'src/index.mjs' },
        summary: 'Edit src/index.mjs',
        createdAt: '2026-12-01T00:00:03.000Z',
      };

      assert.equal(writePendingApproval(ws, item2), true);
      assert.equal(writePendingApproval(ws, item1), true);
      assert.equal(writePendingApproval(ws, item3), true);

      const expectedFile = join(ws, '.relie-core', 'approvals', 'sess-1', 'apr-1.json');
      assert.equal(existsSync(expectedFile), true);
      assert.deepEqual(JSON.parse(readFileSync(expectedFile, 'utf8')), item1);

      const all = listPendingApprovals(ws);
      assert.deepEqual(
        all.map((x) => x.id),
        ['apr-1', 'apr-2', 'apr-3'],
      );

      const s1Only = listPendingApprovals(ws, 'sess-1');
      assert.deepEqual(
        s1Only.map((x) => x.id),
        ['apr-1', 'apr-2'],
      );

      assert.deepEqual(listPendingApprovals(ws, 'missing-session'), []);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('defaults createdAt when omitted and ignores corrupt JSON files', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-approvals-'));
    try {
      assert.equal(
        writePendingApproval(ws, {
          id: 'apr-auto',
          sessionId: 'sess-1',
          tool: 'Write',
          input: { file_path: 'a.txt' },
          summary: 'Write a.txt',
        }),
        true,
      );

      const corruptDir = join(ws, '.relie-core', 'approvals', 'sess-1');
      mkdirSync(corruptDir, { recursive: true });
      writeFileSync(join(corruptDir, 'broken.json'), '{not json', 'utf8');

      const items = listPendingApprovals(ws, 'sess-1');
      assert.equal(items.length, 1);
      assert.equal(items[0].id, 'apr-auto');
      assert.ok(typeof items[0].createdAt === 'string' && !Number.isNaN(Date.parse(items[0].createdAt)));
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('writes and reads approval answers and removes answered item from pending list', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-approvals-'));
    try {
      assert.equal(readApprovalAnswer(ws, 'apr-1'), null);

      writePendingApproval(ws, {
        id: 'apr-1',
        sessionId: 'sess-1',
        tool: 'AskUserQuestion',
        input: {},
        summary: 'Pick one',
        questions: [{ question: 'Pick one' }],
        createdAt: '2026-12-01T00:00:01.000Z',
      });
      writePendingApproval(ws, {
        id: 'apr-2',
        sessionId: 'sess-1',
        tool: 'Bash',
        input: { command: 'npm test' },
        summary: 'Run npm test',
        createdAt: '2026-12-01T00:00:02.000Z',
      });

      assert.equal(
        writeApprovalAnswer(ws, 'apr-1', {
          allow: true,
          message: 'Go ahead',
          answers: { 'Pick one': 'Option A' },
          always: false,
        }),
        true,
      );

      const ans = readApprovalAnswer(ws, 'apr-1');
      assert.equal(ans.allow, true);
      assert.equal(ans.message, 'Go ahead');
      assert.deepEqual(ans.answers, { 'Pick one': 'Option A' });
      assert.equal(ans.always, false);
      assert.ok(typeof ans.answeredAt === 'string' && !Number.isNaN(Date.parse(ans.answeredAt)));

      assert.deepEqual(
        listPendingApprovals(ws).map((x) => x.id),
        ['apr-2'],
      );

      // Answering an id with no pending file still persists via fallback without polluting listPendingApprovals
      assert.equal(writeApprovalAnswer(ws, 'apr-orphan', { allow: false, message: 'Denied', always: true }), true);
      const orphanAns = readApprovalAnswer(ws, 'apr-orphan');
      assert.equal(orphanAns.allow, false);
      assert.equal(orphanAns.message, 'Denied');
      assert.equal(orphanAns.always, true);
      assert.deepEqual(
        listPendingApprovals(ws).map((x) => x.id),
        ['apr-2'],
      );
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('clears all pending approvals and answers for a session without touching other sessions', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-approvals-'));
    try {
      writePendingApproval(ws, {
        id: 'apr-1',
        sessionId: 'sess-1',
        tool: 'Bash',
        input: {},
        summary: 'One',
      });
      writePendingApproval(ws, {
        id: 'apr-2',
        sessionId: 'sess-1',
        tool: 'Bash',
        input: {},
        summary: 'Two',
      });
      writePendingApproval(ws, {
        id: 'apr-3',
        sessionId: 'sess-2',
        tool: 'Bash',
        input: {},
        summary: 'Three',
      });

      writeApprovalAnswer(ws, 'apr-1', { allow: true });
      assert.ok(readApprovalAnswer(ws, 'apr-1'));

      assert.equal(clearSessionApprovals(ws, 'sess-1'), true);
      assert.equal(readApprovalAnswer(ws, 'apr-1'), null);
      assert.deepEqual(listPendingApprovals(ws, 'sess-1'), []);
      assert.deepEqual(
        listPendingApprovals(ws).map((x) => x.id),
        ['apr-3'],
      );
      assert.equal(clearSessionApprovals(ws, ''), false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

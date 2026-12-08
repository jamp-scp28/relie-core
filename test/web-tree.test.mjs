import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture } from './fixtures/schema.mjs';
import { addTurn, createSession, setStatus } from '../src/infra/db/sessions.mjs';
import { createBatchRecord, insertBatchTask, updateBatchStatus, updateTaskStatus } from '../src/infra/db/batches.mjs';
import { buildTree, loadTree } from '../web/server/tree.mjs';

describe('web/server/tree buildTree', () => {
  it('returns null when trunk is missing', () => {
    assert.equal(buildTree({ trunk: null, sessions: [], batches: [] }), null);
    assert.equal(buildTree(), null);
  });

  it('builds trunk and nested session + task branches with normalized statuses', () => {
    const trunk = {
      id: 's-trunk',
      title: 'Main trunk session',
      shortTitle: 'Trunk',
      status: 'idle',
    };

    const sessions = [
      {
        id: 's-child-1',
        parentId: 's-trunk',
        title: 'Child session',
        engine: 'claude',
        model: 'sonnet',
        status: 'running',
        createdAt: '2026-12-01T10:00:00Z',
        updatedAt: '2026-12-01T10:05:00Z',
        last: 'Still working',
      },
      {
        id: 's-grandchild',
        parentId: 's-child-1',
        title: 'Grandchild session',
        engine: 'codex',
        model: null,
        status: 'error',
        createdAt: '2026-12-01T10:02:00Z',
        updatedAt: '2026-12-01T10:03:00Z',
        last: 'Boom',
      },
      {
        id: 's-task-1',
        parentId: 's-trunk', // Also linked via batch_tasks.sessionId; should not duplicate
        title: 'Task 1 session',
        engine: 'claude',
        model: 'opus',
        status: 'idle',
        createdAt: '2026-12-01T10:01:00Z',
        updatedAt: '2026-12-01T10:04:00Z',
        last: 'Implemented feature A',
      },
    ];

    const batches = [
      {
        id: 1,
        sourceSessionId: 's-trunk',
        status: 'running',
        tasks: [
          {
            id: 10,
            title: 'Task A',
            status: 'done',
            sessionId: 's-task-1',
            branchName: 'relie/t1',
            engine: 'claude',
            model: 'opus',
          },
          {
            id: 11,
            title: 'Task B',
            status: 'cancelled',
            sessionId: null,
            branchName: '',
            engine: 'codex',
            model: null,
            createdAt: '2026-12-01T10:01:00Z',
            updatedAt: '2026-12-01T10:02:00Z',
          },
        ],
      },
    ];

    const tree = buildTree({ trunk, sessions, batches });
    assert.deepEqual(tree.trunk, {
      id: 's-trunk',
      title: 'Trunk',
      status: 'idle',
    });

    assert.equal(tree.branches.length, 3);

    const [childSession, taskA, taskB] = tree.branches;
    assert.equal(childSession.id, 's-child-1');
    assert.equal(childSession.kind, 'session');
    assert.equal(childSession.sessionId, 's-child-1');
    assert.equal(childSession.label, 'Child session');
    assert.equal(childSession.status, 'running');
    assert.equal(childSession.startedAt, '2026-12-01T10:00:00Z');
    assert.equal(childSession.endedAt, null);
    assert.deepEqual(childSession.returned, {
      summary: 'Still working',
      branch: null,
      engine: 'claude',
      model: 'sonnet',
    });
    assert.equal(childSession.children.length, 1);
    assert.equal(childSession.children[0].status, 'failed');
    assert.equal(childSession.children[0].endedAt, '2026-12-01T10:03:00Z');

    assert.equal(taskA.id, 'task-10');
    assert.equal(taskA.kind, 'task');
    assert.equal(taskA.sessionId, 's-task-1');
    assert.equal(taskA.label, 'Task A');
    assert.equal(taskA.status, 'done');
    assert.equal(taskA.startedAt, '2026-12-01T10:01:00Z');
    assert.equal(taskA.endedAt, '2026-12-01T10:04:00Z');
    assert.deepEqual(taskA.returned, {
      summary: 'Implemented feature A',
      branch: 'relie/t1',
      engine: 'claude',
      model: 'opus',
    });

    assert.equal(taskB.id, 'task-11');
    assert.equal(taskB.kind, 'task');
    assert.equal(taskB.sessionId, null);
    assert.equal(taskB.status, 'pruned');
    assert.equal(taskB.returned.branch, null);
  });

  it('guards against parentId cycles and marks queued tasks in cancelled batches as pruned', () => {
    const trunk = { id: 's-0', title: 'Root', status: 'idle' };
    const sessions = [
      { id: 's-1', parentId: 's-0', title: 'One', status: 'closed', engine: 'claude' },
      { id: 's-2', parentId: 's-1', title: 'Two', status: 'idle', engine: 'claude' },
      { id: 's-1', parentId: 's-2', title: 'Cycle', status: 'idle', engine: 'claude' },
    ];
    const batches = [
      {
        id: 2,
        sourceSessionId: 's-0',
        status: 'cancelled',
        tasks: [{ id: 20, title: 'Queued in cancelled', status: 'queued', sessionId: null }],
      },
    ];

    const tree = buildTree({ trunk, sessions, batches });
    assert.equal(tree.branches.length, 2);
    assert.equal(tree.branches[0].status, 'done');
    assert.equal(tree.branches[1].status, 'pruned');
  });
});

describe('web/server/tree loadTree', () => {
  it('returns null when session does not exist', () => {
    const db = createFixture();
    try {
      assert.equal(loadTree(db, 'missing-session'), null);
    } finally {
      db.close();
    }
  });

  it('loads sessions, batches, tasks, turns, and nested children from SQLite', () => {
    const db = createFixture();
    try {
      createSession(db, {
        id: 's-root',
        title: 'Root Plan',
        engine: 'claude',
        now: '2026-12-01T09:00:00Z',
      });
      db.prepare(
        `INSERT INTO titles (kind, ref_id, short, src_hash, updated_at)
         VALUES ('session', 's-root', 'Short Root', 'h1', '2026-12-01T09:00:00Z')`,
      ).run();

      createSession(db, {
        id: 's-sub',
        title: 'Sub research',
        engine: 'codex',
        now: '2026-12-01T09:05:00Z',
      });
      db.prepare("UPDATE sessions SET parent_id = 's-root', model = 'gpt-5' WHERE id = 's-sub'").run();
      addTurn(db, {
        session: 's-sub',
        role: 'assistant',
        text: 'Research findings ready',
        now: '2026-12-01T09:10:00Z',
      });

      const batchId = createBatchRecord(db, {
        sourceSessionId: 's-root',
        title: 'Wave Batch',
        now: '2026-12-01T09:15:00Z',
      });
      insertBatchTask(db, {
        batchId,
        ord: 0,
        wave: 1,
        title: 'Build API',
        prompt: 'Build API',
        engine: 'claude',
        model: 'sonnet',
        branchName: 'relie/api',
        now: '2026-12-01T09:15:00Z',
      });
      insertBatchTask(db, {
        batchId,
        ord: 1,
        wave: 1,
        title: 'Build UI',
        prompt: 'Build UI',
        engine: 'deepseek',
        branchName: 'relie/ui',
        now: '2026-12-01T09:15:00Z',
      });

      const tasks = db.prepare('SELECT id FROM batch_tasks WHERE batch_id = ? ORDER BY ord ASC').all(batchId);
      const task1Id = tasks[0].id;
      const task2Id = tasks[1].id;

      createSession(db, {
        id: 's-t1',
        title: 'Build API',
        engine: 'claude',
        now: '2026-12-01T09:16:00Z',
      });
      addTurn(db, {
        session: 's-t1',
        role: 'assistant',
        text: 'API endpoints implemented',
        now: '2026-12-01T09:20:00Z',
      });
      updateTaskStatus(db, task1Id, 'done', {
        sessionId: 's-t1',
        now: '2026-12-01T09:20:00Z',
      });

      // Task 1's session itself spawned a child session
      createSession(db, {
        id: 's-t1-child',
        title: 'API follow-up',
        engine: 'claude',
        now: '2026-12-01T09:21:00Z',
      });
      db.prepare("UPDATE sessions SET parent_id = 's-t1' WHERE id = 's-t1-child'").run();
      setStatus(db, 's-t1-child', 'running', '2026-12-01T09:21:00Z');

      // Task 2 failed with error and no assistant turns
      updateTaskStatus(db, task2Id, 'failed', {
        error: 'Tests failed',
        now: '2026-12-01T09:18:00Z',
      });
      updateBatchStatus(db, batchId, 'blocked', '2026-12-01T09:20:00Z');

      const tree = loadTree(db, 's-root');
      assert.deepEqual(tree.trunk, {
        id: 's-root',
        title: 'Short Root',
        status: 'idle',
      });

      assert.equal(tree.branches.length, 3);

      const subNode = tree.branches.find((b) => b.id === 's-sub');
      assert.equal(subNode.kind, 'session');
      assert.equal(subNode.status, 'done');
      assert.equal(subNode.returned.summary, 'Research findings ready');
      assert.equal(subNode.returned.model, 'gpt-5');

      const t1Node = tree.branches.find((b) => b.id === `task-${task1Id}`);
      assert.equal(t1Node.kind, 'task');
      assert.equal(t1Node.sessionId, 's-t1');
      assert.equal(t1Node.status, 'done');
      assert.equal(t1Node.returned.summary, 'API endpoints implemented');
      assert.equal(t1Node.returned.branch, 'relie/api');
      assert.equal(t1Node.returned.engine, 'claude');
      assert.equal(t1Node.returned.model, 'sonnet');
      assert.equal(t1Node.children.length, 1);
      assert.equal(t1Node.children[0].id, 's-t1-child');
      assert.equal(t1Node.children[0].status, 'running');
      assert.equal(t1Node.children[0].endedAt, null);

      const t2Node = tree.branches.find((b) => b.id === `task-${task2Id}`);
      assert.equal(t2Node.kind, 'task');
      assert.equal(t2Node.sessionId, null);
      assert.equal(t2Node.status, 'failed');
      assert.equal(t2Node.returned.summary, 'Tests failed');
      assert.equal(t2Node.returned.branch, 'relie/ui');
    } finally {
      db.close();
    }
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFixture } from './fixtures/schema.mjs';
import {
  createSession,
  getSession,
  listSessions,
  getTurns,
  addTurn,
  setStatus,
  setCliId,
  setSessionProject,
  setSessionGoal,
  counts,
} from '../src/infra/db/sessions.mjs';
import {
  listProjects,
  listProjectMeta,
  projectActivity,
  projectTree,
  projectItemsOf,
  tagProjectItem,
} from '../src/infra/db/projects.mjs';

describe('sessions', () => {
  it('creates, fetches, and lists open/closed sessions with search and limit', () => {
    const db = createFixture();
    assert.equal(getSession(db, 'missing'), null);

    createSession(db, {
      id: 's1',
      title: 'Fix auth bug',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });
    createSession(db, {
      id: 's2',
      title: 'Write docs',
      engine: 'codex',
      project: null,
      now: '2026-01-01T11:00:00Z',
    });
    createSession(db, {
      id: 's3',
      title: 'Old closed task',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T09:00:00Z',
    });
    setStatus(db, 's3', 'closed', '2026-01-01T09:30:00Z');

    const s1 = getSession(db, 's1');
    assert.equal(s1.id, 's1');
    assert.equal(s1.title, 'Fix auth bug');
    assert.equal(s1.engine, 'claude');
    assert.equal(s1.status, 'idle');
    assert.equal(s1.project, 'Relie');
    assert.equal(s1.cliId, null);
    assert.equal(s1.last, null);

    const open = listSessions(db, { open: true });
    assert.deepEqual(open.map((s) => s.id), ['s2', 's1']);

    const filtered = listSessions(db, { open: true, q: 'auth' });
    assert.deepEqual(filtered.map((s) => s.id), ['s1']);

    const limited = listSessions(db, { open: true, limit: 1 });
    assert.deepEqual(limited.map((s) => s.id), ['s2']);

    const closed = listSessions(db, { open: false });
    assert.deepEqual(closed.map((s) => s.id), ['s3']);
  });

  it('adds turns, indexes into turns_fts, updates updatedAt, and sets last non-user turn', () => {
    const db = createFixture();
    createSession(db, {
      id: 's1',
      title: 'Chat',
      engine: 'claude',
      now: '2026-01-01T10:00:00Z',
    });

    addTurn(db, { session: 's1', role: 'user', text: 'hello world', now: '2026-01-01T10:01:00Z' });
    assert.equal(getSession(db, 's1').last, null);

    addTurn(db, { session: 's1', role: 'assistant', text: 'hi there!', now: '2026-01-01T10:02:00Z' });
    addTurn(db, { session: 's1', role: 'assistant', text: '   ', now: '2026-01-01T10:03:00Z' });

    const turns = getTurns(db, 's1');
    assert.equal(turns.length, 3);
    assert.deepEqual(
      turns.map((t) => ({ role: t.role, text: t.text, createdAt: t.createdAt })),
      [
        { role: 'user', text: 'hello world', createdAt: '2026-01-01T10:01:00Z' },
        { role: 'assistant', text: 'hi there!', createdAt: '2026-01-01T10:02:00Z' },
        { role: 'assistant', text: '   ', createdAt: '2026-01-01T10:03:00Z' },
      ]
    );

    const s1 = getSession(db, 's1');
    assert.equal(s1.updatedAt, '2026-01-01T10:03:00Z');
    assert.equal(s1.last, '   ');

    // Verify FTS5 index has non-empty turns only
    const ftsRows = db.prepare('SELECT turn_id, text FROM turns_fts ORDER BY turn_id').all();
    assert.equal(ftsRows.length, 2);
  });

  it('enforces closed status guard and updates cliId, project, and counts', () => {
    const db = createFixture();
    createSession(db, { id: 's1', title: 'One', engine: 'claude', now: '2026-01-01T10:00:00Z' });

    setStatus(db, 's1', 'closed', '2026-01-01T10:01:00Z');
    assert.equal(getSession(db, 's1').status, 'closed');

    // idle/error must not override closed
    setStatus(db, 's1', 'idle', '2026-01-01T10:02:00Z');
    assert.equal(getSession(db, 's1').status, 'closed');
    setStatus(db, 's1', 'error', '2026-01-01T10:03:00Z');
    assert.equal(getSession(db, 's1').status, 'closed');

    // running reopens closed
    setStatus(db, 's1', 'running', '2026-01-01T10:04:00Z');
    assert.equal(getSession(db, 's1').status, 'running');

    setCliId(db, 's1', 'cli-abc-123');
    assert.equal(getSession(db, 's1').cliId, 'cli-abc-123');

    assert.equal(setSessionProject(db, 's1', 'Alpha'), true);
    assert.equal(getSession(db, 's1').project, 'Alpha');
    assert.equal(setSessionProject(db, 's1', null), true);
    assert.equal(getSession(db, 's1').project, null);
    assert.equal(setSessionProject(db, 'nope', 'Alpha'), false);

    assert.equal(setSessionGoal(db, 's1', 42), true);
    assert.equal(getSession(db, 's1').goalId, 42);
    assert.equal(setSessionGoal(db, 's1', null), true);
    assert.equal(getSession(db, 's1').goalId, null);
    assert.equal(setSessionGoal(db, 'nope', 42), false);

    db.prepare(
      "INSERT INTO documents (path, name, category, size, modified) VALUES ('a.md', 'a', 'cat', 10, '2026-01-01T00:00:00Z')"
    ).run();
    assert.deepEqual(counts(db), { open: 1, closed: 0, documents: 1 });
  });
});

describe('projects', () => {
  it('lists projects, metadata, activity, and projectTree with Uncategorized fallback', () => {
    const db = createFixture();

    db.prepare(
      "INSERT INTO projects (name, category, archived, updated_at, tools, deleted) VALUES ('Relie', 'Core', 0, '2026-01-02T00:00:00Z', '[\"jira\"]', 0)"
    ).run();
    db.prepare(
      "INSERT INTO projects (name, category, archived, updated_at, tools, deleted) VALUES ('OldProj', '', 1, '2026-01-01T00:00:00Z', '[]', 0)"
    ).run();
    db.prepare(
      "INSERT INTO projects (name, category, archived, updated_at, tools, deleted) VALUES ('TrashProj', 'Core', 0, '2026-01-03T00:00:00Z', '[]', 1)"
    ).run();

    createSession(db, {
      id: 's1',
      title: 'Work on Relie',
      engine: 'claude',
      project: 'relie',
      now: '2026-01-01T12:00:00Z',
    });
    createSession(db, {
      id: 's2',
      title: 'Ad-hoc project',
      engine: 'claude',
      project: 'AdHoc',
      now: '2026-01-03T12:00:00Z',
    });
    createSession(db, {
      id: 's3',
      title: 'Deleted project session',
      engine: 'claude',
      project: 'TrashProj',
      now: '2026-01-04T12:00:00Z',
    });
    createSession(db, {
      id: 's4',
      title: 'Closed Relie session',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T08:00:00Z',
    });
    setStatus(db, 's4', 'closed', '2026-01-01T08:30:00Z');

    const names = listProjects(db);
    assert.ok(names.includes('Relie'));
    assert.ok(names.includes('OldProj'));
    assert.ok(names.includes('AdHoc'));
    assert.ok(!names.includes('TrashProj'));

    const meta = listProjectMeta(db);
    assert.equal(meta.length, 2);
    assert.deepEqual(meta[0], {
      name: 'OldProj',
      category: '',
      archived: true,
      tools: [],
      updatedAt: '2026-01-01T00:00:00Z',
    });
    assert.deepEqual(meta[1], {
      name: 'Relie',
      category: 'Core',
      archived: false,
      tools: ['jira'],
      updatedAt: '2026-01-02T00:00:00Z',
    });

    const activity = projectActivity(db);
    assert.equal(activity.relie, '2026-01-02T00:00:00Z');
    assert.equal(activity.adhoc, '2026-01-03T12:00:00Z');

    const tree = projectTree(db);
    assert.equal(tree.length, 2);
    assert.equal(tree[0].category, 'Core');
    assert.equal(tree[0].projects.length, 1);
    assert.equal(tree[0].projects[0].name, 'Relie');
    assert.equal(tree[0].projects[0].archived, false);
    assert.deepEqual(tree[0].projects[0].sessions.map((s) => s.id), ['s1']);

    assert.equal(tree[1].category, 'Uncategorized');
    assert.deepEqual(
      tree[1].projects.map((p) => ({ name: p.name, archived: p.archived, sessions: p.sessions.map((s) => s.id) })),
      [
        { name: 'AdHoc', archived: false, sessions: ['s2'] },
        { name: 'OldProj', archived: true, sessions: [] },
      ]
    );
  });

  it('tags, lists, and untags project items', () => {
    const db = createFixture();

    tagProjectItem(db, { kind: 'link', ref: 'relie-repo', project: 'Relie' });
    tagProjectItem(db, { kind: 'library', ref: 'Relie', project: 'Relie' });
    assert.deepEqual(projectItemsOf(db, 'relie'), [
      { kind: 'library', ref: 'Relie' },
      { kind: 'link', ref: 'relie-repo' },
    ]);

    // Re-tagging a non-project item moves it from the old project
    tagProjectItem(db, { kind: 'link', ref: 'relie-repo', project: 'Other' });
    assert.deepEqual(projectItemsOf(db, 'Relie'), [{ kind: 'library', ref: 'Relie' }]);
    assert.deepEqual(projectItemsOf(db, 'Other'), [{ kind: 'link', ref: 'relie-repo' }]);

    // Untagging with null removes the item
    tagProjectItem(db, { kind: 'link', ref: 'relie-repo', project: null });
    assert.deepEqual(projectItemsOf(db, 'Other'), []);
  });
});

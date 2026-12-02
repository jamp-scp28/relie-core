import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFixture } from './fixtures/schema.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import {
  listProjects,
  listProjectMeta,
  setProjectMeta,
  renameProject,
  deleteProject,
  tagProjectItem,
  listProjectItems,
  untagProjectItem,
  projectItemsOf,
} from '../src/infra/db/projects.mjs';

describe('projects CRUD', () => {
  it('setProjectMeta upserts metadata, preserves omitted fields, and restores deleted projects', () => {
    const db = createFixture();

    setProjectMeta(db, {
      name: 'Alpha',
      category: 'Work',
      archived: false,
      now: '2026-01-01T10:00:00Z',
    });
    assert.deepEqual(listProjectMeta(db), [
      { name: 'Alpha', category: 'Work', archived: false, tools: [], updatedAt: '2026-01-01T10:00:00Z' },
    ]);

    // Omitting category preserves 'Work'; setting archived=true updates only archived & updatedAt
    setProjectMeta(db, {
      name: 'alpha',
      archived: true,
      now: '2026-01-02T10:00:00Z',
    });
    assert.deepEqual(listProjectMeta(db), [
      { name: 'Alpha', category: 'Work', archived: true, tools: [], updatedAt: '2026-01-02T10:00:00Z' },
    ]);

    // Omitting archived preserves true; updating category changes only category & updatedAt
    setProjectMeta(db, {
      name: 'Alpha',
      category: 'Personal',
      now: '2026-01-03T10:00:00Z',
    });
    assert.deepEqual(listProjectMeta(db), [
      { name: 'Alpha', category: 'Personal', archived: true, tools: [], updatedAt: '2026-01-03T10:00:00Z' },
    ]);

    // Soft-delete then restore with archived omitted -> archived resets to false
    deleteProject(db, 'Alpha', '2026-01-04T10:00:00Z');
    assert.deepEqual(listProjectMeta(db), []);

    setProjectMeta(db, { name: 'Alpha', now: '2026-01-05T10:00:00Z' });
    assert.deepEqual(listProjectMeta(db), [
      { name: 'Alpha', category: 'Personal', archived: false, tools: [], updatedAt: '2026-01-05T10:00:00Z' },
    ]);
  });

  it('deleteProject soft-deletes both tracked and ad-hoc projects while preserving linked data', () => {
    const db = createFixture();

    createSession(db, {
      id: 's1',
      title: 'AdHoc work',
      engine: 'claude',
      project: 'AdHoc',
      now: '2026-01-01T10:00:00Z',
    });
    tagProjectItem(db, { kind: 'link', ref: 'repo', project: 'AdHoc' });
    assert.ok(listProjects(db).includes('AdHoc'));

    deleteProject(db, 'AdHoc', '2026-01-02T10:00:00Z');
    assert.ok(!listProjects(db).includes('AdHoc'));
    assert.deepEqual(listProjectMeta(db), []);

    // Linked session and project item are preserved for relinking
    assert.equal(db.prepare('SELECT project FROM sessions WHERE id = ?1').get('s1').project, 'AdHoc');
    assert.deepEqual(projectItemsOf(db, 'AdHoc'), [{ kind: 'link', ref: 'repo' }]);
  });

  it('renameProject updates projects and all referencing tables', () => {
    const db = createFixture();

    setProjectMeta(db, { name: 'OldProj', category: 'Core', archived: false, now: '2026-01-01T00:00:00Z' });
    createSession(db, { id: 's1', title: 'S1', engine: 'claude', project: 'oldproj', now: '2026-01-01T00:00:00Z' });
    tagProjectItem(db, { kind: 'link', ref: 'repo-a', project: 'OldProj' });
    tagProjectItem(db, { kind: 'project', ref: 'OldProj', project: 'ParentProj' });
    db.prepare("INSERT INTO goals (project, title, created_at) VALUES ('OldProj', 'Ship it', '2026-01-01T00:00:00Z')").run();
    db.prepare("INSERT INTO tasks (title, created_at, project) VALUES ('Do it', '2026-01-01T00:00:00Z', 'oldproj')").run();
    db.prepare("INSERT INTO jobs (name, project, kind, every_min, created_at) VALUES ('j1', 'OldProj', 'prompt', 60, '2026-01-01T00:00:00Z')").run();
    db.prepare("INSERT INTO parked (project, session_id, text, created_at) VALUES ('OldProj', 's1', 'later', '2026-01-01T00:00:00Z')").run();
    db.prepare("INSERT INTO declined (project, text, created_at) VALUES ('OldProj', 'nope', '2026-01-01T00:00:00Z')").run();

    renameProject(db, 'OldProj', 'NewProj', '2026-01-02T00:00:00Z');

    assert.deepEqual(listProjectMeta(db), [
      { name: 'NewProj', category: 'Core', archived: false, tools: [], updatedAt: '2026-01-02T00:00:00Z' },
    ]);
    assert.equal(db.prepare('SELECT project FROM sessions WHERE id = ?1').get('s1').project, 'NewProj');
    assert.deepEqual(listProjectItems(db), [
      { kind: 'link', ref: 'repo-a', project: 'NewProj' },
      { kind: 'project', ref: 'NewProj', project: 'ParentProj' },
    ]);
    assert.equal(db.prepare('SELECT project FROM goals').get().project, 'NewProj');
    assert.equal(db.prepare('SELECT project FROM tasks').get().project, 'NewProj');
    assert.equal(db.prepare('SELECT project FROM jobs').get().project, 'NewProj');
    assert.equal(db.prepare('SELECT project FROM parked').get().project, 'NewProj');
    assert.equal(db.prepare('SELECT project FROM declined').get().project, 'NewProj');
  });

  it('renameProject handles case-only renames, merges, deleted targets, and ad-hoc projects', () => {
    const db = createFixture();

    // Case-only rename preserves row and project_items
    setProjectMeta(db, { name: 'alpha', category: 'Dev', archived: false, now: '2026-01-01T00:00:00Z' });
    tagProjectItem(db, { kind: 'link', ref: 'r1', project: 'alpha' });
    renameProject(db, 'alpha', 'Alpha', '2026-01-02T00:00:00Z');
    assert.equal(listProjectMeta(db)[0].name, 'Alpha');
    assert.deepEqual(projectItemsOf(db, 'Alpha'), [{ kind: 'link', ref: 'r1' }]);

    // Merging into an existing live project keeps target's metadata and deduplicates project_items
    setProjectMeta(db, { name: 'Beta', category: 'KeepMe', archived: true, now: '2026-01-01T00:00:00Z' });
    tagProjectItem(db, { kind: 'link', ref: 'r1', project: 'Beta' });
    renameProject(db, 'Alpha', 'Beta', '2026-01-03T00:00:00Z');
    assert.deepEqual(listProjectMeta(db), [
      { name: 'Beta', category: 'KeepMe', archived: true, tools: [], updatedAt: '2026-01-01T00:00:00Z' },
    ]);
    assert.deepEqual(projectItemsOf(db, 'Beta'), [{ kind: 'link', ref: 'r1' }]);

    // Renaming into a previously soft-deleted project clears the deleted target
    deleteProject(db, 'Gamma', '2026-01-01T00:00:00Z');
    renameProject(db, 'Beta', 'Gamma', '2026-01-04T00:00:00Z');
    assert.deepEqual(listProjectMeta(db), [
      { name: 'Gamma', category: 'KeepMe', archived: true, tools: [], updatedAt: '2026-01-04T00:00:00Z' },
    ]);

    // Renaming an ad-hoc project creates a live projects row
    createSession(db, { id: 's-adhoc', title: 'Adhoc', engine: 'claude', project: 'Scratch', now: '2026-01-01T00:00:00Z' });
    renameProject(db, 'Scratch', 'Promoted', '2026-01-05T00:00:00Z');
    assert.ok(listProjects(db).includes('Promoted'));
    assert.equal(db.prepare('SELECT project FROM sessions WHERE id = ?1').get('s-adhoc').project, 'Promoted');
  });

  it('listProjectItems and untagProjectItem list sorted items and remove only the targeted project tag', () => {
    const db = createFixture();

    tagProjectItem(db, { kind: 'link', ref: 'docs', project: 'Beta' });
    tagProjectItem(db, { kind: 'library', ref: 'guide', project: 'Alpha' });
    tagProjectItem(db, { kind: 'project', ref: 'Shared', project: 'Alpha' });
    tagProjectItem(db, { kind: 'project', ref: 'Shared', project: 'Beta' });

    assert.deepEqual(listProjectItems(db), [
      { kind: 'library', ref: 'guide', project: 'Alpha' },
      { kind: 'project', ref: 'Shared', project: 'Alpha' },
      { kind: 'link', ref: 'docs', project: 'Beta' },
      { kind: 'project', ref: 'Shared', project: 'Beta' },
    ]);

    // Case-insensitive project match removes only Alpha's tag for Shared
    untagProjectItem(db, { kind: 'project', ref: 'Shared', project: 'alpha' });
    assert.deepEqual(listProjectItems(db), [
      { kind: 'library', ref: 'guide', project: 'Alpha' },
      { kind: 'link', ref: 'docs', project: 'Beta' },
      { kind: 'project', ref: 'Shared', project: 'Beta' },
    ]);
  });
});

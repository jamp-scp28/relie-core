import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fieldsFor, saveItem, deleteItem } from '../src/app/config-actions.mjs';
import { listNotes } from '../src/infra/db/notes.mjs';
import { getJob, listJobs } from '../src/infra/db/jobs.mjs';
import { listProjectMeta } from '../src/infra/db/projects.mjs';
import { listTasks } from '../src/infra/db/tasks.mjs';
import { getConfigurableSettings } from '../src/infra/settings.mjs';

function createTestDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE links (
      name TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE projects (
      name TEXT PRIMARY KEY COLLATE NOCASE,
      category TEXT NOT NULL DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT '',
      tools TEXT NOT NULL DEFAULT '[]',
      deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE project_items (
      kind TEXT NOT NULL,
      ref TEXT NOT NULL,
      project TEXT NOT NULL,
      PRIMARY KEY (kind, ref, project)
    );
    CREATE TABLE notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      due TEXT,
      priority INTEGER NOT NULL DEFAULT 2,
      done_at TEXT,
      session_id TEXT,
      created_at TEXT NOT NULL,
      due_time TEXT,
      reminded_at TEXT,
      project TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      goal_id INTEGER
    );
    CREATE TABLE jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      project TEXT,
      kind TEXT NOT NULL,
      tool TEXT,
      args TEXT NOT NULL DEFAULT '[]',
      prompt TEXT,
      every_min INTEGER NOT NULL,
      out_dir TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      approved INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT 'user',
      last_run_at TEXT,
      next_run_at INTEGER,
      last_status TEXT,
      last_output TEXT,
      last_session TEXT,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

function readLinks(db) {
  const rows = db.prepare('SELECT name, path FROM links ORDER BY name COLLATE NOCASE').all();
  const items = db.prepare("SELECT ref, project FROM project_items WHERE kind = 'link'").all();
  const byRef = new Map(items.map((r) => [String(r.ref).toLowerCase(), r.project]));
  return rows.map((r) => ({
    name: r.name,
    path: r.path,
    project: byRef.get(String(r.name).toLowerCase()) ?? null,
  }));
}

describe('src/app/config-actions', () => {
  let db;
  let workspace;

  beforeEach(() => {
    db = createTestDb();
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'relie-config-actions-'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  describe('fieldsFor', () => {
    it('returns empty fields for new items in links, projects, notes, and reminders', () => {
      assert.deepStrictEqual(fieldsFor('links', null), [
        { key: 'name', label: 'Name', value: '' },
        { key: 'path', label: 'Path', value: '' },
        { key: 'project', label: 'Project', value: '' },
      ]);

      assert.deepStrictEqual(fieldsFor('projects', null), [
        { key: 'name', label: 'Name', value: '' },
        { key: 'category', label: 'Category', value: '' },
        { key: 'tools', label: 'Tools', value: '' },
      ]);

      assert.deepStrictEqual(fieldsFor('notes', null), [
        { key: 'text', label: 'Text', value: '' },
      ]);

      assert.deepStrictEqual(fieldsFor('reminders', null), [
        { key: 'title', label: 'Title', value: '' },
        { key: 'due', label: 'Due', value: '' },
        { key: 'dueTime', label: 'Due time', value: '' },
        { key: 'priority', label: 'Priority', value: '2' },
        { key: 'project', label: 'Project', value: '' },
      ]);

      assert.deepStrictEqual(fieldsFor('jobs', null), [
        { key: 'name', label: 'Name', value: '' },
        { key: 'project', label: 'Project', value: '' },
        { key: 'kind', label: 'Kind', value: 'agent' },
        { key: 'prompt', label: 'Prompt', value: '' },
        { key: 'tool', label: 'Tool ref', value: '' },
        { key: 'args', label: 'Args', value: '' },
        { key: 'everyMin', label: 'Every (min)', value: '' },
        { key: 'outDir', label: 'Output dir', value: '' },
        { key: 'enabled', label: 'Enabled', value: 'true' },
        { key: 'approved', label: 'Approved', value: 'false' },
      ]);
    });

    it('populates values from existing items across all sections', () => {
      assert.deepStrictEqual(
        fieldsFor('links', { name: 'relie', path: '/repos/relie', project: 'core' }),
        [
          { key: 'name', label: 'Name', value: 'relie' },
          { key: 'path', label: 'Path', value: '/repos/relie' },
          { key: 'project', label: 'Project', value: 'core' },
        ],
      );

      assert.deepStrictEqual(
        fieldsFor('projects', { name: 'core', category: 'Work', tools: ['git', 'node'] }),
        [
          { key: 'name', label: 'Name', value: 'core' },
          { key: 'category', label: 'Category', value: 'Work' },
          { key: 'tools', label: 'Tools', value: 'git, node' },
        ],
      );

      assert.deepStrictEqual(fieldsFor('notes', { id: 1, text: 'hello\nworld' }), [
        { key: 'text', label: 'Text', value: 'hello\nworld' },
      ]);

      assert.deepStrictEqual(
        fieldsFor('reminders', {
          id: 5,
          title: 'Standup',
          due: '2026-12-04',
          dueTime: '09:30',
          priority: 1,
          project: 'core',
        }),
        [
          { key: 'title', label: 'Title', value: 'Standup' },
          { key: 'due', label: 'Due', value: '2026-12-04' },
          { key: 'dueTime', label: 'Due time', value: '09:30' },
          { key: 'priority', label: 'Priority', value: '1' },
          { key: 'project', label: 'Project', value: 'core' },
        ],
      );

      assert.deepStrictEqual(
        fieldsFor('settings', { key: 'permissionMode', label: 'Permission mode', value: 'auto' }),
        [{ key: 'permissionMode', label: 'Permission mode', value: 'auto' }],
      );

      assert.deepStrictEqual(
        fieldsFor('jobs', {
          id: 4,
          name: 'sync-tool',
          project: 'relie',
          kind: 'tool',
          prompt: null,
          tool: 'plugins/sync.mjs',
          args: ['--dry-run', '--limit=10'],
          everyMin: 30,
          outDir: '/tmp/out',
          enabled: false,
          approved: true,
        }),
        [
          { key: 'name', label: 'Name', value: 'sync-tool' },
          { key: 'project', label: 'Project', value: 'relie' },
          { key: 'kind', label: 'Kind', value: 'tool' },
          { key: 'prompt', label: 'Prompt', value: '' },
          { key: 'tool', label: 'Tool ref', value: 'plugins/sync.mjs' },
          { key: 'args', label: 'Args', value: '--dry-run, --limit=10' },
          { key: 'everyMin', label: 'Every (min)', value: '30' },
          { key: 'outDir', label: 'Output dir', value: '/tmp/out' },
          { key: 'enabled', label: 'Enabled', value: 'false' },
          { key: 'approved', label: 'Approved', value: 'true' },
        ],
      );
    });

    it('throws on bad section, non-object item, or missing/unknown setting', () => {
      assert.throws(() => fieldsFor('unknown', null), /Unknown config section/);
      assert.throws(() => fieldsFor('links', 'bad'), /object or null/);
      assert.throws(() => fieldsFor('settings', null), /Setting item/);
      assert.throws(() => fieldsFor('settings', { key: 'bogus', value: '1' }), /Unknown setting/);
    });
  });

  describe('links CRUD', () => {
    it('adds, edits, renames, clears project, and deletes a link', () => {
      saveItem({ db, workspace }, 'links', null, {
        name: '@docs',
        path: 'docs-dir',
        project: 'core',
      });

      let links = readLinks(db);
      assert.equal(links.length, 1);
      assert.equal(links[0].name, 'docs');
      assert.equal(links[0].path, path.resolve(workspace, 'docs-dir'));
      assert.equal(links[0].project, 'core');

      saveItem({ db, workspace }, 'links', links[0], {
        name: 'handbook',
        path: 'handbook-dir',
        project: '',
      });

      links = readLinks(db);
      assert.equal(links.length, 1);
      assert.equal(links[0].name, 'handbook');
      assert.equal(links[0].path, path.resolve(workspace, 'handbook-dir'));
      assert.equal(links[0].project, null);

      deleteItem({ db }, 'links', links[0]);
      assert.equal(readLinks(db).length, 0);
    });

    it('throws on invalid link inputs', () => {
      assert.throws(
        () => saveItem({ db, workspace }, 'links', null, { name: '', path: '/tmp/x' }),
        /empty/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'links', null, { name: 'x', path: '   ' }),
        /empty/,
      );
      assert.throws(
        () => deleteItem({ db }, 'links', { name: 'missing' }),
        /not found/,
      );
    });
  });

  describe('projects CRUD', () => {
    it('adds, edits, renames, and deletes a project', () => {
      saveItem({ db, workspace }, 'projects', null, {
        name: 'alpha',
        category: 'Work',
        tools: 'git, node',
      });

      let projects = listProjectMeta(db);
      assert.equal(projects.length, 1);
      assert.equal(projects[0].name, 'alpha');
      assert.equal(projects[0].category, 'Work');
      assert.deepStrictEqual(projects[0].tools, ['git', 'node']);

      saveItem({ db, workspace }, 'projects', projects[0], {
        name: 'beta',
        category: 'Personal',
        tools: ['pnpm'],
        archived: true,
      });

      projects = listProjectMeta(db);
      assert.equal(projects.length, 1);
      assert.equal(projects[0].name, 'beta');
      assert.equal(projects[0].category, 'Personal');
      assert.deepStrictEqual(projects[0].tools, ['pnpm']);
      assert.equal(projects[0].archived, true);

      deleteItem({ db }, 'projects', projects[0]);
      assert.equal(listProjectMeta(db).length, 0);
    });

    it('throws on invalid project inputs', () => {
      assert.throws(
        () => saveItem({ db, workspace }, 'projects', null, { name: '  ' }),
        /empty/,
      );
      assert.throws(
        () => deleteItem({ db }, 'projects', { name: 'missing' }),
        /not found/,
      );
    });
  });

  describe('notes CRUD', () => {
    it('adds, edits, and deletes a note', () => {
      saveItem({ db, workspace }, 'notes', null, { text: 'first line\nsecond line' });

      let notes = listNotes(db);
      assert.equal(notes.length, 1);
      assert.equal(notes[0].text, 'first line\nsecond line');

      saveItem({ db, workspace }, 'notes', notes[0], { text: 'updated note' });
      notes = listNotes(db);
      assert.equal(notes[0].text, 'updated note');

      deleteItem({ db }, 'notes', notes[0]);
      assert.equal(listNotes(db).length, 0);
    });

    it('throws on empty note text or missing note id', () => {
      assert.throws(() => saveItem({ db, workspace }, 'notes', null, { text: '   ' }), /text/);
      assert.throws(() => saveItem({ db, workspace }, 'notes', {}, { text: 'ok' }), /id/);
      assert.throws(() => deleteItem({ db }, 'notes', { id: 999 }), /not found/);
    });
  });

  describe('reminders CRUD', () => {
    it('adds, updates, clears optional fields, and deletes a reminder via tasks.mjs', () => {
      const created = saveItem({ db, workspace }, 'reminders', null, {
        title: 'Standup',
        due: '2026-12-04',
        dueTime: '09:30',
        priority: '1',
        project: 'core',
      });
      assert.ok(Number.isInteger(created.id));

      let tasks = listTasks(db);
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0].title, 'Standup');
      assert.equal(tasks[0].due, '2026-12-04');
      assert.equal(tasks[0].dueTime, '09:30');
      assert.equal(tasks[0].priority, 1);
      assert.equal(tasks[0].project, 'core');

      saveItem({ db, workspace }, 'reminders', tasks[0], {
        title: 'Team Standup',
        due: '',
        dueTime: '',
        priority: 3,
        project: '',
      });

      tasks = listTasks(db);
      assert.equal(tasks[0].title, 'Team Standup');
      assert.equal(tasks[0].due, null);
      assert.equal(tasks[0].dueTime, null);
      assert.equal(tasks[0].priority, 3);
      assert.equal(tasks[0].project, null);

      deleteItem({ db }, 'reminders', tasks[0]);
      assert.equal(listTasks(db).length, 0);
    });

    it('throws on invalid reminder inputs or missing task', () => {
      assert.throws(
        () => saveItem({ db, workspace }, 'reminders', null, { title: '  ' }),
        /empty/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'reminders', null, { title: 'Ok', priority: 'high' }),
        /Invalid priority/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'reminders', { id: 999 }, { title: 'Nope' }),
        /not found/,
      );
      assert.throws(() => deleteItem({ db }, 'reminders', { id: 999 }), /not found/);
    });
  });

  describe('jobs CRUD', () => {
    it('adds, updates (including approved/enabled/name/kind), clears optional fields, and deletes a job', () => {
      const created = saveItem({ db, workspace }, 'jobs', null, {
        name: 'nightly-audit',
        project: 'relie-core',
        kind: 'agent',
        prompt: 'Check repo health',
        args: '--fast, --json',
        everyMin: '60',
        outDir: 'reports/audit',
      });
      assert.ok(Number.isInteger(created.id));
      assert.equal(created.name, 'nightly-audit');
      assert.equal(created.project, 'relie-core');
      assert.equal(created.kind, 'agent');
      assert.equal(created.prompt, 'Check repo health');
      assert.deepStrictEqual(created.args, ['--fast', '--json']);
      assert.equal(created.everyMin, 60);
      assert.equal(created.outDir, 'reports/audit');
      assert.equal(created.enabled, true);
      assert.equal(created.approved, false);

      // Creating with explicit approved=true and enabled=false applies both via updateJob
      const preApproved = saveItem({ db, workspace }, 'jobs', null, {
        name: 'sync-script',
        kind: 'tool',
        tool: 'plugins/sync.mjs',
        args: '["--dry-run"]',
        everyMin: 15,
        enabled: false,
        approved: true,
      });
      assert.equal(preApproved.kind, 'tool');
      assert.equal(preApproved.tool, 'plugins/sync.mjs');
      assert.deepStrictEqual(preApproved.args, ['--dry-run']);
      assert.equal(preApproved.enabled, false);
      assert.equal(preApproved.approved, true);

      // Update including approved, enabled, name rename, kind, and clearing optional fields
      const updated = saveItem({ db, workspace }, 'jobs', created, {
        name: 'nightly-audit-v2',
        project: '',
        kind: 'tool',
        prompt: '',
        tool: 'plugins/audit.mjs',
        args: ['--strict'],
        everyMin: 120,
        outDir: '',
        enabled: false,
        approved: true,
      });
      assert.equal(updated.id, created.id);
      assert.equal(updated.name, 'nightly-audit-v2');
      assert.equal(updated.project, null);
      assert.equal(updated.kind, 'tool');
      assert.equal(updated.prompt, null);
      assert.equal(updated.tool, 'plugins/audit.mjs');
      assert.deepStrictEqual(updated.args, ['--strict']);
      assert.equal(updated.everyMin, 120);
      assert.equal(updated.outDir, null);
      assert.equal(updated.enabled, false);
      assert.equal(updated.approved, true);

      // Partial toggle back to enabled=true preserves other fields
      const reEnabled = saveItem({ db, workspace }, 'jobs', updated, { enabled: true });
      assert.equal(reEnabled.enabled, true);
      assert.equal(reEnabled.approved, true);
      assert.equal(reEnabled.everyMin, 120);

      assert.deepStrictEqual(deleteItem({ db }, 'jobs', reEnabled), { id: created.id });
      assert.equal(getJob(db, created.id), null);
      assert.equal(listJobs(db).length, 1);
    });

    it('throws on invalid job inputs, duplicate name, or missing job', () => {
      saveItem({ db, workspace }, 'jobs', null, { name: 'existing', everyMin: 10, prompt: 'hi' });
      const second = saveItem({ db, workspace }, 'jobs', null, { name: 'other', everyMin: 10, prompt: 'hi' });

      assert.throws(
        () => saveItem({ db, workspace }, 'jobs', null, { name: '  ', everyMin: 5 }),
        /Job name is required/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'jobs', null, { name: 'EXISTING', everyMin: 5 }),
        /already exists/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'jobs', second, { name: 'existing' }),
        /already exists/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'jobs', second, { name: '  ' }),
        /empty/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'jobs', null, { name: 'x', everyMin: '' }),
        /everyMin.*required/i,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'jobs', null, { name: 'x', everyMin: 0 }),
        /Invalid job interval/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'jobs', second, { everyMin: 'abc' }),
        /Invalid job interval/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'jobs', null, { name: 'x', everyMin: 5, kind: 'cron' }),
        /Invalid job kind/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'jobs', second, { approved: 'maybe' }),
        /Invalid boolean/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'jobs', {}, { everyMin: 5 }),
        /must have an id/,
      );
      assert.throws(
        () => saveItem({ db, workspace }, 'jobs', { id: 999 }, { everyMin: 5 }),
        /not found/,
      );
      assert.throws(() => deleteItem({ db }, 'jobs', {}), /must have an id/);
      assert.throws(() => deleteItem({ db }, 'jobs', { id: 999 }), /not found/);
    });
  });

  describe('settings (edit-only)', () => {
    it('updates settings using item key or generic value', () => {
      saveItem(
        { db, workspace },
        'settings',
        { key: 'permissionMode', label: 'Permission mode', value: 'auto' },
        { permissionMode: 'plan' },
      );
      saveItem(
        { db, workspace },
        'settings',
        { key: 'claudeModel', label: 'Claude model', value: '' },
        { value: 'opus' },
      );

      const current = getConfigurableSettings(workspace);
      assert.equal(current.permissionMode, 'plan');
      assert.equal(current.claudeModel, 'opus');
    });

    it('throws on create, delete, invalid mode, or missing workspace', () => {
      assert.throws(
        () => saveItem({ db, workspace }, 'settings', null, { permissionMode: 'plan' }),
        /edit-only/,
      );
      assert.throws(
        () => deleteItem({ db }, 'settings', { key: 'permissionMode' }),
        /edit-only/,
      );
      assert.throws(
        () =>
          saveItem(
            { db, workspace },
            'settings',
            { key: 'permissionMode' },
            { permissionMode: 'invalid-mode' },
          ),
        /Invalid permission mode/,
      );
      assert.throws(
        () => saveItem({ db }, 'settings', { key: 'claudeModel' }, { claudeModel: 'opus' }),
        /Workspace/,
      );
    });
  });

  describe('general bad input handling', () => {
    it('throws on unknown section, missing db, or invalid values/ctx', () => {
      assert.throws(() => saveItem({ db, workspace }, 'bogus', null, {}), /Unknown config section/);
      assert.throws(() => saveItem({ workspace }, 'links', null, { name: 'a', path: 'b' }), /Database/);
      assert.throws(() => saveItem({ db, workspace }, 'links', null, null), /Values/);
      assert.throws(() => deleteItem({ db }, 'bogus', { id: 1 }), /Unknown config section/);
      assert.throws(() => deleteItem({}, 'links', { name: 'a' }), /Database/);
      assert.throws(() => deleteItem({ db }, 'links', null), /Item/);
    });
  });
});

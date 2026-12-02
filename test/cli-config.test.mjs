import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs, formatHelp, HELP_TEXT, CLI_COMMANDS } from '../src/api/cli/args.mjs';
import {
  formatJson,
  formatLinks,
  formatProjects,
  formatNotes,
  formatReminders,
  formatResult,
} from '../src/api/cli/format.mjs';
import { runCli, executeCommand } from '../src/api/cli/commands.mjs';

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
  `);
  return db;
}

describe('cli-config args and help', () => {
  it('defines expected subcommands for link, project, note, and reminder', () => {
    assert.deepStrictEqual(CLI_COMMANDS.link, ['list', 'add', 'add-each', 'set', 'rm']);
    assert.deepStrictEqual(CLI_COMMANDS.project, [
      'list',
      'add',
      'set',
      'rename',
      'rm',
      'link',
      'unlink',
    ]);
    assert.deepStrictEqual(CLI_COMMANDS.note, ['list', 'add', 'edit', 'rm']);
    assert.deepStrictEqual(CLI_COMMANDS.reminder, ['list', 'add', 'done', 'rm']);
  });

  it('includes all command groups in HELP_TEXT and per-command help', () => {
    for (const cmd of ['link', 'project', 'note', 'reminder']) {
      assert.match(HELP_TEXT, new RegExp(`\\b${cmd}\\b`));
      const subHelp = formatHelp(cmd);
      assert.match(subHelp, new RegExp(`Usage: relie ${cmd}`));
    }
    assert.equal(formatHelp(), HELP_TEXT);
  });

  it('parses global flags, help, and command-specific options', () => {
    const helpParsed = parseArgs([]);
    assert.equal(helpParsed.help, true);

    const cmdHelp = parseArgs(['project', '--help']);
    assert.equal(cmdHelp.help, true);
    assert.equal(cmdHelp.command, 'project');

    const linkSet = parseArgs([
      '--json',
      '-w',
      'C:\\ws',
      'link',
      'set',
      '@relie',
      '--path',
      'C:\\repos\\relie',
      '--project',
      'Core',
      '--rename',
      'relie-main',
    ]);
    assert.equal(linkSet.global.json, true);
    assert.equal(linkSet.global.workspace, 'C:\\ws');
    assert.equal(linkSet.args.name, '@relie');
    assert.equal(linkSet.options.path, 'C:\\repos\\relie');
    assert.equal(linkSet.options.project, 'Core');
    assert.equal(linkSet.options.rename, 'relie-main');

    const remAdd = parseArgs([
      'reminder',
      'add',
      'Pay',
      'rent',
      '--due=2026-12-05',
      '--time',
      '09:00',
      '--priority',
      '1',
      '-p',
      'Personal',
    ]);
    assert.equal(remAdd.args.title, 'Pay rent');
    assert.equal(remAdd.options.due, '2026-12-05');
    assert.equal(remAdd.options.dueTime, '09:00');
    assert.equal(remAdd.options.priority, 1);
    assert.equal(remAdd.options.project, 'Personal');
  });

  it('rejects invalid commands, subcommands, options, and arguments', () => {
    assert.throws(() => parseArgs(['unknown']), /Unknown command/);
    assert.throws(() => parseArgs(['link']), /Missing subcommand/);
    assert.throws(() => parseArgs(['link', 'nope']), /Unknown subcommand/);
    assert.throws(() => parseArgs(['note', 'list', '--bogus']), /Unknown option/);
    assert.throws(() => parseArgs(['link', 'set', 'a', '--project', 'x', '--no-project']), /together/);
    assert.throws(() => parseArgs(['project', 'set', 'x', '--archived', '--unarchived']), /together/);
    assert.throws(() => parseArgs(['project', 'link', 'p', 'r', '--kind', 'bad']), /Invalid --kind/);
    assert.throws(() => parseArgs(['note', 'rm', 'abc']), /Invalid note id/);
    assert.throws(() => parseArgs(['reminder', 'add', 'x', '--priority', '9']), /Invalid --priority/);
  });
});

describe('cli-config formatters', () => {
  it('formats empty lists cleanly', () => {
    assert.equal(formatLinks([]), '(no links)');
    assert.equal(formatProjects([]), '(no projects)');
    assert.equal(formatNotes([]), '(no notes)');
    assert.equal(formatReminders([]), '(no reminders)');
  });

  it('formats lists and JSON results', () => {
    assert.equal(
      formatLinks([{ name: 'relie', path: '/repos/relie', projects: ['Core'] }]),
      '@relie -> /repos/relie [Core]',
    );
    assert.equal(
      formatProjects([{ name: 'Core', category: 'Eng', archived: true, tools: ['git'] }]),
      'Core [Eng] (archived) (git)',
    );
    assert.equal(
      formatNotes([{ id: 3, text: 'first line\nsecond line', updatedAt: '2026-12-01' }]),
      '#3 first line (2026-12-01)',
    );
    assert.equal(
      formatReminders([
        { id: 7, title: 'Standup', due: '2026-12-01', dueTime: '09:30', doneAt: null, project: 'Core' },
      ]),
      '#7 [ ] Standup (2026-12-01 09:30) [Core]',
    );

    const jsonOut = formatResult({ kind: 'note:list', data: [{ id: 1 }] }, { json: true });
    assert.equal(jsonOut, formatJson([{ id: 1 }]));
  });
});

describe('cli-config commands', () => {
  let db;
  let tmpDir;
  const now = '2026-12-01T12:00:00Z';

  beforeEach(() => {
    db = createTestDb();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relie-cli-config-'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('handles link list, add, add-each, set, and rm', () => {
    const subA = path.join(tmpDir, 'alpha');
    const subB = path.join(tmpDir, 'beta');
    const hidden = path.join(tmpDir, '.git');
    fs.mkdirSync(subA);
    fs.mkdirSync(subB);
    fs.mkdirSync(hidden);

    const addRes = runCli(['link', 'add', '@manual', subA, '--project', 'Core'], { db, now, cwd: tmpDir });
    assert.match(addRes.output, /Added link @manual/);

    const batchRes = runCli(
      ['link', 'add-each', tmpDir, '--prefix', 'ws-', '--project', 'Core'],
      { db, now, cwd: tmpDir },
    );
    assert.equal(batchRes.result.data.added.length, 2);
    assert.equal(batchRes.result.data.skipped.length, 0);

    // Re-running add-each skips existing links
    const batchAgain = executeCommand(parseArgs(['link', 'add-each', tmpDir, '--prefix', 'ws-']), {
      db,
      now,
      cwd: tmpDir,
    });
    assert.equal(batchAgain.data.added.length, 0);
    assert.equal(batchAgain.data.skipped.length, 2);

    const listJson = runCli(['--json', 'link', 'list', '--project', 'core'], { db, now, cwd: tmpDir });
    const links = JSON.parse(listJson.output);
    assert.deepStrictEqual(
      links.map((l) => l.name),
      ['manual', 'ws-alpha', 'ws-beta'],
    );

    runCli(['link', 'set', 'manual', '--rename', 'renamed', '--path', subB, '--no-project'], {
      db,
      now,
      cwd: tmpDir,
    });
    const afterSet = executeCommand(parseArgs(['link', 'list']), { db, now, cwd: tmpDir }).data;
    const renamed = afterSet.find((l) => l.name === 'renamed');
    assert.equal(renamed.path, subB);
    assert.deepStrictEqual(renamed.projects, []);

    runCli(['link', 'rm', 'renamed'], { db, now, cwd: tmpDir });
    assert.throws(() => runCli(['link', 'rm', 'renamed'], { db, now, cwd: tmpDir }), /not found/);
  });

  it('handles project list, add, set, rename, rm, link, and unlink', () => {
    runCli(['project', 'add', 'Core', '--category', 'Eng', '--tools', 'git,rg'], { db, now });
    runCli(['project', 'add', 'OldProj', '--category', 'Misc'], { db, now });
    runCli(['project', 'set', 'OldProj', '--archived'], { db, now });

    const active = executeCommand(parseArgs(['project', 'list']), { db, now }).data;
    assert.deepStrictEqual(
      active.map((p) => p.name),
      ['Core'],
    );

    const archived = executeCommand(parseArgs(['project', 'list', '--archived']), { db, now }).data;
    assert.deepStrictEqual(
      archived.map((p) => p.name),
      ['OldProj'],
    );

    const all = executeCommand(parseArgs(['project', 'list', '--all']), { db, now }).data;
    assert.equal(all.length, 2);

    runCli(['project', 'link', 'Core', '@repo'], { db, now });
    runCli(['project', 'link', 'Core', 'notes/spec.md', '--kind', 'library'], { db, now });
    runCli(['reminder', 'add', 'Ship CLI', '--project', 'Core'], { db, now });

    runCli(['project', 'rename', 'Core', 'Platform'], { db, now });
    const renamedList = executeCommand(parseArgs(['project', 'list']), { db, now }).data;
    assert.ok(renamedList.some((p) => p.name === 'Platform'));
    assert.ok(!renamedList.some((p) => p.name === 'Core'));

    // Task and project_items followed the rename
    const tasks = executeCommand(parseArgs(['reminder', 'list', '--project', 'Platform']), {
      db,
      now,
    }).data;
    assert.equal(tasks.length, 1);

    runCli(['project', 'unlink', 'Platform', '@repo'], { db, now });
    assert.throws(
      () => runCli(['project', 'unlink', 'Platform', '@repo'], { db, now }),
      /No link "repo"/,
    );

    // Soft delete then restore via add
    runCli(['project', 'rm', 'Platform'], { db, now });
    assert.equal(executeCommand(parseArgs(['project', 'list', '--all']), { db, now }).data.length, 1);

    const restored = runCli(['project', 'add', 'Platform', '--category', 'CoreEng'], { db, now });
    assert.equal(restored.result.data.restored, true);

    // Hard delete
    runCli(['project', 'rm', 'Platform', '--hard'], { db, now });
    const row = db.prepare("SELECT * FROM projects WHERE name = 'Platform'").get();
    assert.equal(row, undefined);
  });

  it('handles note list, add, edit, and rm', () => {
    const n1 = runCli(['note', 'add', 'First note'], { db, now: '2026-12-01T10:00:00Z' });
    const n2 = runCli(['note', 'add', 'Second note'], { db, now: '2026-12-01T11:00:00Z' });

    const list1 = executeCommand(parseArgs(['note', 'list', '--limit', '1']), { db, now }).data;
    assert.equal(list1.length, 1);
    assert.equal(list1[0].id, n2.result.data.id);

    runCli(['note', 'edit', String(n1.result.data.id), 'Updated first'], {
      db,
      now: '2026-12-01T12:00:00Z',
    });
    const listAll = executeCommand(parseArgs(['note', 'list']), { db, now }).data;
    assert.equal(listAll[0].text, 'Updated first');

    runCli(['note', 'rm', String(n2.result.data.id)], { db, now });
    assert.throws(() => runCli(['note', 'rm', String(n2.result.data.id)], { db, now }), /not found/);
  });

  it('handles reminder list, add, done, and rm', () => {
    const r1 = runCli(
      ['reminder', 'add', 'Pay rent', '--due', '2026-12-01', '--time', '09:00', '--priority', '1'],
      { db, now },
    );
    const id = r1.result.data.id;

    const open = executeCommand(parseArgs(['reminder', 'list']), { db, now }).data;
    assert.equal(open.length, 1);
    assert.equal(open[0].title, 'Pay rent');

    runCli(['reminder', 'done', String(id)], { db, now });
    assert.equal(executeCommand(parseArgs(['reminder', 'list']), { db, now }).data.length, 0);
    assert.equal(executeCommand(parseArgs(['reminder', 'list', '--all']), { db, now }).data.length, 1);

    runCli(['reminder', 'done', String(id), '--undo'], { db, now });
    assert.equal(executeCommand(parseArgs(['reminder', 'list']), { db, now }).data.length, 1);

    runCli(['reminder', 'rm', String(id)], { db, now });
    assert.throws(() => runCli(['reminder', 'rm', String(id)], { db, now }), /not found/);
  });
});

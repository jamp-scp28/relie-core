import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { CLI_COMMANDS, HELP_TEXT, formatHelp, parseArgs } from '../src/api/cli/args.mjs';
import { HELP_TEXT as CONFIG_HELP_TEXT } from '../src/api/cli/config-args.mjs';
import { formatMemories, formatResult } from '../src/api/cli/format.mjs';
import { runCli as runConfigCli } from '../src/api/cli/config-commands.mjs';
import { runCli as runMainCli } from '../src/api/cli/index.mjs';

function createMemoryDb({ legacy = false } = {}) {
  const db = new DatabaseSync(':memory:');
  if (legacy) {
    db.exec(`
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL,
        content TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'memory',
        project TEXT,
        source_session TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX memories_scope_key
        ON memories(COALESCE(project, ''), key COLLATE NOCASE);
    `);
  }
  return db;
}

function captureStream() {
  let out = '';
  const stream = new PassThrough();
  stream.on('data', (chunk) => {
    out += chunk.toString();
  });
  return { stream, text: () => out };
}

describe('cli-memory args and help', () => {
  it('registers memory subcommands and help text', () => {
    assert.deepStrictEqual(CLI_COMMANDS.memory, ['list', 'save', 'rm']);
    assert.match(HELP_TEXT, /\bmemory list\|save\|rm\b/);
    assert.match(CONFIG_HELP_TEXT, /\bmemory\b/);
    const subHelp = formatHelp('memory');
    assert.match(subHelp, /Usage: relie memory/);
    assert.match(subHelp, /--project/);
    assert.match(subHelp, /--repo/);
    assert.match(subHelp, /--kind/);
    assert.match(subHelp, /--id/);
  });

  it('parses memory list, save, and rm arguments', () => {
    const listParsed = parseArgs([
      'memory',
      'list',
      '--project',
      'relie',
      '--repo',
      'relie-core',
      '--kind',
      'fact',
    ]);
    assert.equal(listParsed.command, 'memory');
    assert.equal(listParsed.subcommand, 'list');
    assert.deepStrictEqual(listParsed.options, {
      project: 'relie',
      repo: 'relie-core',
      kind: 'fact',
    });

    const saveParsed = parseArgs([
      'memory',
      'save',
      'test-cmd',
      'run',
      'npm',
      'test',
      '--project',
      'relie',
      '--repo',
      'relie-core',
      '--kind',
      'workflow',
    ]);
    assert.equal(saveParsed.command, 'memory');
    assert.equal(saveParsed.subcommand, 'save');
    assert.deepStrictEqual(saveParsed.args, {
      key: 'test-cmd',
      content: 'run npm test',
    });
    assert.deepStrictEqual(saveParsed.options, {
      project: 'relie',
      repo: 'relie-core',
      kind: 'workflow',
    });

    const rmKeyParsed = parseArgs([
      'memory',
      'rm',
      'test-cmd',
      '--project',
      'relie',
      '--repo',
      'relie-core',
    ]);
    assert.deepStrictEqual(rmKeyParsed.args, { id: null, key: 'test-cmd' });
    assert.deepStrictEqual(rmKeyParsed.options, {
      project: 'relie',
      repo: 'relie-core',
    });

    const rmIdParsed = parseArgs(['memory', 'rm', '--id', '12']);
    assert.deepStrictEqual(rmIdParsed.args, { id: 12, key: null });
  });

  it('rejects invalid memory arguments', () => {
    assert.throws(() => parseArgs(['memory']), /Missing subcommand/);
    assert.throws(() => parseArgs(['memory', 'bogus']), /Unknown subcommand/);
    assert.throws(() => parseArgs(['memory', 'save', 'only-key']), /Usage: relie memory save/);
    assert.throws(() => parseArgs(['memory', 'rm']), /Usage: relie memory rm/);
    assert.throws(() => parseArgs(['memory', 'rm', 'k', '--id', '1']), /Cannot use --id/);
    assert.throws(() => parseArgs(['memory', 'rm', '--id', '0']), /Invalid memory id/);
    assert.throws(() => parseArgs(['memory', 'rm', '--id', 'abc']), /Invalid memory id/);
  });
});

describe('cli-memory formatters', () => {
  it('formats empty and populated memory lists', () => {
    assert.equal(formatMemories([]), '(no memories)');
    const text = formatMemories([
      { id: 1, key: 'k1', content: 'v1', kind: 'memory', project: null, repo: null },
      { id: 2, key: 'k2', content: 'v2', kind: 'fact', project: 'relie', repo: null },
      { id: 3, key: 'k3', content: 'v3', kind: 'workflow', project: 'relie', repo: 'relie-core' },
    ]);
    assert.equal(
      text,
      [
        '#1 (global) k1: v1',
        '#2 (project:relie) [fact] k2: v2',
        '#3 (repo:relie-core) [workflow] k3: v3',
      ].join('\n'),
    );
  });

  it('formats save and rm results', () => {
    assert.equal(
      formatResult({
        kind: 'memory:save',
        data: { id: 4, key: 'k4', project: 'relie', repo: null },
      }),
      'Saved memory #4 (project:relie) k4',
    );
    assert.equal(
      formatResult({ kind: 'memory:rm', data: { id: 4 } }),
      'Removed memory #4',
    );
    assert.equal(
      formatResult({ kind: 'memory:rm', data: { key: 'k4' } }),
      'Removed memory "k4"',
    );
  });
});

describe('cli-memory execution', () => {
  it('saves, lists, updates, and removes memories across scopes', () => {
    const db = createMemoryDb();
    const now = '2026-12-02T12:00:00Z';

    const g = runConfigCli(
      ['memory', 'save', 'editor', 'neovim', '--kind', 'preference'],
      { db, now },
    );
    assert.equal(g.result.data.id, 1);
    assert.equal(g.result.data.project, null);
    assert.equal(g.result.data.repo, null);
    assert.equal(g.result.data.kind, 'preference');

    const p = runConfigCli(
      ['memory', 'save', 'db-file', 'relie.db', '--project', 'relie'],
      { db, now: '2026-12-02T12:01:00Z' },
    );
    assert.equal(p.result.data.project, 'relie');
    assert.equal(p.result.data.repo, null);

    runConfigCli(
      [
        'memory',
        'save',
        'test-cmd',
        'run',
        'npm',
        'test',
        '--project',
        'relie',
        '--repo',
        'relie-core',
        '--kind',
        'workflow',
      ],
      { db, now: '2026-12-02T12:02:00Z' },
    );

    // Other project memory should be excluded when listing for project=relie
    runConfigCli(
      ['memory', 'save', 'other', 'secret', '--project', 'other-proj'],
      { db, now: '2026-12-02T12:03:00Z' },
    );

    const listed = runConfigCli(
      ['--json', 'memory', 'list', '--project', 'relie', '--repo', 'relie-core'],
      { db },
    );
    const items = JSON.parse(listed.output);
    assert.deepStrictEqual(
      items.map((m) => m.key),
      ['test-cmd', 'db-file', 'editor'],
    );

    const filteredByKind = runConfigCli(
      ['--json', 'memory', 'list', '--project', 'relie', '--repo', 'relie-core', '--kind', 'workflow'],
      { db },
    );
    assert.deepStrictEqual(
      JSON.parse(filteredByKind.output).map((m) => m.key),
      ['test-cmd'],
    );

    // Upsert updates content in place for same scope + key
    const updated = runConfigCli(
      ['memory', 'save', 'editor', 'vscode', '--kind', 'preference'],
      { db, now: '2026-12-02T12:04:00Z' },
    );
    assert.equal(updated.result.data.id, 1);
    assert.equal(updated.result.data.content, 'vscode');

    // Remove by key + scope
    const rmKey = runConfigCli(
      ['memory', 'rm', 'test-cmd', '--project', 'relie', '--repo', 'relie-core'],
      { db },
    );
    assert.equal(rmKey.output, 'Removed memory "test-cmd"');

    // Remove by id
    const rmId = runConfigCli(['memory', 'rm', '--id', '1'], { db });
    assert.equal(rmId.output, 'Removed memory #1');

    assert.throws(
      () => runConfigCli(['memory', 'rm', '--id', '999'], { db }),
      /Memory #999 not found/,
    );
    assert.throws(
      () => runConfigCli(['memory', 'rm', 'missing'], { db }),
      /Memory "missing" not found/,
    );

    db.close();
  });

  it('migrates legacy memories table without repo column and runs through main CLI', async () => {
    const db = createMemoryDb({ legacy: true });
    const stdout = captureStream();
    const stderr = captureStream();

    const code1 = await runMainCli(
      ['memory', 'save', 'legacy-key', 'legacy', 'value', '--project', 'relie', '--repo', 'relie-core'],
      { db, stdout: stdout.stream, stderr: stderr.stream },
    );
    assert.equal(code1, 0);
    assert.equal(stderr.text(), '');
    assert.match(stdout.text(), /Saved memory #1 \(repo:relie-core\) legacy-key/);

    const stdout2 = captureStream();
    const code2 = await runMainCli(
      ['memory', 'list', '--project', 'relie', '--repo', 'relie-core'],
      { db, stdout: stdout2.stream, stderr: stderr.stream },
    );
    assert.equal(code2, 0);
    assert.match(stdout2.text(), /#1 \(repo:relie-core\) legacy-key: legacy value/);

    db.close();
  });
});

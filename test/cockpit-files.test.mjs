import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { render, runCockpit, snapshot } from '../src/app/cockpit.mjs';
import { explorerState } from '../src/app/views/explorer.mjs';
import { createFixture } from './fixtures/schema.mjs';

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

function makeTtyPair() {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.rawCalls = [];
  stdin.pauseCalls = 0;
  stdin.resumeCalls = 0;
  stdin.setRawMode = (v) => {
    stdin.rawCalls.push(v);
  };
  const origPause = stdin.pause.bind(stdin);
  stdin.pause = () => {
    stdin.pauseCalls += 1;
    return origPause();
  };
  const origResume = stdin.resume.bind(stdin);
  stdin.resume = () => {
    stdin.resumeCalls += 1;
    return origResume();
  };

  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 100;
  stdout.rows = 24;
  return { stdin, stdout };
}

function makeFakeFs(tree) {
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  const dirs = new Map();
  const files = new Map();
  for (const [rawPath, val] of Object.entries(tree)) {
    const p = norm(rawPath);
    if (Array.isArray(val)) {
      dirs.set(p, val);
    } else {
      files.set(p, String(val));
    }
  }
  return {
    readdirSync(dir, opts) {
      const entries = dirs.get(norm(dir));
      if (!entries) throw new Error(`ENOENT: ${dir}`);
      if (opts?.withFileTypes) {
        return entries.map((name) => {
          const child = `${norm(dir)}/${name}`;
          const isDir = dirs.has(child);
          return {
            name,
            isDirectory: () => isDir,
            isFile: () => !isDir,
          };
        });
      }
      return entries;
    },
    statSync(p) {
      const k = norm(p);
      if (dirs.has(k)) {
        return { isDirectory: () => true, isFile: () => false, size: 0 };
      }
      if (files.has(k)) {
        return { isDirectory: () => false, isFile: () => true, size: files.get(k).length };
      }
      throw new Error(`ENOENT: ${p}`);
    },
    readFileSync(p) {
      const k = norm(p);
      if (!files.has(k)) throw new Error(`ENOENT: ${p}`);
      return files.get(k);
    },
  };
}

function seedLinksDb() {
  const db = createFixture();
  db.exec(`
    CREATE TABLE IF NOT EXISTS links (
      name TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO links (name, path, created_at) VALUES (?1, ?2, ?3)').run(
    'docs',
    '/repo-docs',
    '2026-01-01T00:00:00Z'
  );
  return db;
}

describe('cockpit files tab', () => {
  it('renders 4: Files in renderTabs and builds roots from workspace + links.path', () => {
    const db = seedLinksDb();
    const fs = makeFakeFs({
      '/ws': ['README.md', 'src'],
      '/ws/README.md': '# Workspace\n',
      '/ws/src': ['index.mjs'],
      '/ws/src/index.mjs': 'console.log(1);\n',
      '/repo-docs': ['guide.md'],
      '/repo-docs/guide.md': '# Guide\n',
    });

    const plain = stripAnsi(snapshot({ db, tab: 'files', workspace: '/ws', fs }));
    assert.match(plain, /1: Goals\s+2: Sessions\s+3: Config\s+\[4: Files\]/);
    assert.match(plain, /Explorer/);
    assert.match(plain, /▸ ws\//);
    assert.match(plain, /▸ docs\//);
    assert.doesNotMatch(plain, /README\.md/);
    assert.doesNotMatch(plain, /guide\.md/);

    const files = explorerState({ roots: ['/ws'] });
    files.expanded.add('/ws');
    const direct = stripAnsi(
      render({
        tab: 'files',
        files,
        fs,
        width: 80,
        height: 20,
      })
    );
    assert.match(direct, /\[4: Files\]/);
    assert.match(direct, /README\.md/);
    db.close();
  });

  it('cycles goals -> sessions -> config -> files -> goals with Tab and opens files with key 4 or --tab files', async () => {
    const db = seedLinksDb();
    const fs = makeFakeFs({
      '/ws': ['alpha.txt'],
      '/ws/alpha.txt': 'hello',
      '/repo-docs': ['beta.txt'],
      '/repo-docs/beta.txt': 'world',
    });

    const { stdin, stdout } = makeTtyPair();
    let output = '';
    stdout.on('data', (c) => {
      output += c.toString('utf8');
    });

    const done = runCockpit({ db, workspace: '/ws', fs, stdin, stdout, tab: 'goals', refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 20));
    await tick();
    assert.match(stripAnsi(output), /\[1: Goals\]/);

    output = '';
    stdin.write('\t');
    await tick();
    assert.match(stripAnsi(output), /\[2: Sessions\]/);

    output = '';
    stdin.write('\t');
    await tick();
    assert.match(stripAnsi(output), /\[3: Config\]/);

    output = '';
    stdin.write('\t');
    await tick();
    assert.match(stripAnsi(output), /\[4: Files\]/);
    assert.match(stripAnsi(output), /▸ ws\//);

    output = '';
    stdin.write('\t');
    await tick();
    assert.match(stripAnsi(output), /\[1: Goals\]/);

    output = '';
    stdin.write('4');
    await tick();
    assert.match(stripAnsi(output), /\[4: Files\]/);

    stdin.write('q');
    await done;

    // --tab files initial tab
    const tty2 = makeTtyPair();
    let out2 = '';
    tty2.stdout.on('data', (c) => {
      out2 += c.toString('utf8');
    });
    const done2 = runCockpit({ db, workspace: '/ws', fs, stdin: tty2.stdin, stdout: tty2.stdout, tab: 'files', refreshMs: 0 });
    await tick();
    assert.match(stripAnsi(out2), /\[4: Files\]/);
    tty2.stdin.write('q');
    await done2;

    db.close();
  });

  it('pauses cockpit on open-editor (e) and calls runEditor(editorCommand(...)), then resumes', async () => {
    const db = seedLinksDb();
    const fs = makeFakeFs({
      '/ws': ['hello.mjs'],
      '/ws/hello.mjs': 'export const x = 1;\n',
      '/repo-docs': [],
    });

    const { stdin, stdout } = makeTtyPair();
    const spawnCalls = [];
    const spawn = (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    };

    const done = runCockpit({
      db,
      workspace: '/ws',
      fs,
      stdin,
      stdout,
      spawn,
      env: { EDITOR: 'nano' },
      platform: 'linux',
      tab: 'files',
      refreshMs: 0,
    });
    const tick = () => new Promise((r) => setTimeout(r, 25));
    await tick();

    // Expand root '/ws' with 'l', move down to '/ws/hello.mjs', then press 'e'
    stdin.write('l');
    await tick();
    stdin.write('j');
    await tick();
    stdin.write('e');
    await tick();

    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].cmd, 'nano');
    assert.deepEqual(spawnCalls[0].args, ['/ws/hello.mjs']);
    assert.equal(spawnCalls[0].opts.stdio, 'inherit');
    assert.equal(spawnCalls[0].opts.shell, false);

    // Cockpit paused (raw false -> true) and resumed
    assert.ok(stdin.rawCalls.includes(false), 'should disable raw mode while editor runs');
    assert.equal(stdin.rawCalls[stdin.rawCalls.length - 1], true, 'should restore raw mode after editor exits');
    assert.ok(stdin.pauseCalls >= 1);
    assert.ok(stdin.resumeCalls >= 1);

    stdin.write('q');
    await done;
    db.close();
  });

  it('opens composer prefilled with the selected path on new-session (n) and supports fuzzy input without quitting', async () => {
    const db = seedLinksDb();
    const fs = makeFakeFs({
      '/ws': ['quit-plan.md'],
      '/ws/quit-plan.md': '# Plan\n',
      '/repo-docs': [],
    });

    const { stdin, stdout } = makeTtyPair();
    let output = '';
    stdout.on('data', (c) => {
      output += c.toString('utf8');
    });

    const done = runCockpit({ db, workspace: '/ws', fs, stdin, stdout, tab: 'files', refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 25));
    await tick();

    // Enter fuzzy mode and type 'q' (should filter, not quit)
    stdin.write('/');
    await tick();
    stdin.write('q');
    await tick();
    assert.match(stripAnsi(output), /\[FUZZY\]/);

    // Jump to 'quit-plan.md' with Enter (exits fuzzy mode), then press 'n'
    stdin.write('\r');
    await tick();
    output = '';
    stdin.write('n');
    await tick();

    const plain = stripAnsi(output);
    assert.match(plain, /New session/i);
    assert.match(plain, /\/ws\/quit-plan\.md/);

    // Cancel composer with Esc, then quit cockpit with q
    stdin.emit('keypress', '', { name: 'escape' });
    await tick();
    stdin.write('q');
    await done;
    db.close();
  });
});

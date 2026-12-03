import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFixture } from './fixtures/schema.mjs';
import { addNote, listNotes } from '../src/infra/db/notes.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const INK_MARKER = join(ROOT, 'ui', 'node_modules', 'ink', 'package.json');

function makeInkStreams(cols = 100, rows = 26) {
  const stdout = new PassThrough();
  stdout.columns = cols;
  stdout.rows = rows;
  let output = '';
  stdout.on('data', (chunk) => {
    output += chunk.toString('utf8');
  });

  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  return {
    stdout,
    stdin,
    getOutput: () => output,
  };
}

function sendKeys(stdin, sequence, stepMs = 60) {
  let delay = 80;
  for (const ch of sequence) {
    setTimeout(() => {
      stdin.write(ch);
    }, delay);
    delay += stepMs;
  }
}

test('ConfigView CRUD: typing q or 2 in a form is text (not quit/tab), Esc cancels, and d confirms y/n', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const workspace = mkdtempSync(join(tmpdir(), 'relie-config-crud-'));
  const db = createFixture();

  try {
    // 1. Add note with 'q' and '2' in the text; verify neither quits nor switches tabs
    {
      const { stdout, stdin, getOutput } = makeInkStreams(100, 26);
      const runPromise = runInkCockpit({ db, workspace, tab: 'config', stdout, stdin });
      sendKeys(stdin, [
        'l',
        'l', // links -> projects -> notes
        'a', // open Add Note form
        'q',
        '2',
        ' ',
        'n',
        'o',
        't',
        'e',
        '\r', // submit form
        'q', // quit cockpit after form closes
      ]);
      await runPromise;

      const notes = listNotes(db);
      assert.equal(notes.length, 1);
      assert.equal(notes[0].text, 'q2 note');
      assert.match(getOutput(), /Add Note/);
    }

    // 2. Edit note and cancel with Esc (leaving text unchanged)
    {
      const { stdout, stdin } = makeInkStreams(100, 26);
      const runPromise = runInkCockpit({ db, workspace, tab: 'config', stdout, stdin });
      sendKeys(stdin, [
        'l',
        'l', // notes
        'e', // open Edit Note form
        'x',
        '\x1b', // Esc cancels
        'q', // quit
      ]);
      await runPromise;

      const notes = listNotes(db);
      assert.equal(notes.length, 1);
      assert.equal(notes[0].text, 'q2 note');
    }

    // 3. Delete confirm: 'n' keeps item, 'q'/'2' are captured, 'y' deletes selected item
    {
      addNote(db, 'keep-me');
      const { stdout, stdin } = makeInkStreams(100, 26);
      const runPromise = runInkCockpit({ db, workspace, tab: 'config', stdout, stdin });
      sendKeys(stdin, [
        'l',
        'l', // notes (newest first -> 'keep-me' is selected at index 0)
        'd', // open delete confirm for 'keep-me'
        'n', // cancel delete
        'd', // open delete confirm again
        'q', // captured (must not quit)
        '2', // captured (must not switch tabs)
        'y', // confirm delete
        'q', // quit after confirm closes
      ]);
      await runPromise;

      const notes = listNotes(db);
      assert.equal(notes.length, 1);
      assert.equal(notes[0].text, 'q2 note');
    }
  } finally {
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('ConfigView supports h/l section navigation and multi-field Tab form editing', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  const workspace = mkdtempSync(join(tmpdir(), 'relie-config-nav-'));
  const db = createFixture();

  try {
    const { stdout, stdin, getOutput } = makeInkStreams(100, 26);
    const runPromise = runInkCockpit({ db, workspace, tab: 'config', stdout, stdin });
    sendKeys(stdin, [
      'l', // links -> projects
      'a', // opens Add Project form (Name, Category, Tools)
      'p',
      '2',
      'q', // '2' and 'q' are text in Name field
      '\t', // Tab moves to Category field inside form
      'w',
      'o',
      'r',
      'k',
      '\r', // submit project
      'h', // projects -> links
      'a', // opens Add Link form
      '\x1b', // cancel
      'q',
    ]);
    await runPromise;

    const out = getOutput();
    assert.match(out, /Add Project/);
    assert.match(out, /Add Link/);
    assert.match(out, /p2q \(work\)/);
  } finally {
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

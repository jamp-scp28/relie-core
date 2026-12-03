import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFixture } from './fixtures/schema.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const BIN_UI = join(ROOT, 'bin', 'relie-ui.mjs');
const INK_MARKER = join(ROOT, 'ui', 'node_modules', 'ink', 'package.json');

test('relie-ui --help prints usage and exits 0 without requiring ui/node_modules', () => {
  const out = execFileSync(process.execPath, [BIN_UI, '--help'], { encoding: 'utf8' });
  assert.match(out, /Usage: relie-ui/);
  assert.match(out, /--no-install/);
});

test('relie-ui accepts optional cockpit subcommand and rejects unknown positionals', () => {
  const out = execFileSync(process.execPath, [BIN_UI, 'cockpit', '--help'], { encoding: 'utf8' });
  assert.match(out, /Usage: relie-ui \[cockpit\]/);

  assert.throws(
    () => execFileSync(process.execPath, [BIN_UI, 'unknown-cmd'], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => err.status === 2 && /Unexpected argument\(s\): unknown-cmd/.test(err.stderr),
  );
});

test('ui/index.mjs renders CockpitApp with real SQLite goals and exits on q', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const { runInkCockpit } = await import(pathToFileURL(join(ROOT, 'ui', 'index.mjs')).href);
  assert.equal(typeof runInkCockpit, 'function');

  const db = createFixture();
  addGoal(db, { title: 'Test Ink Goal', project: 'relie-core', doneWhen: 'Renders cleanly' });

  const stdout = new PassThrough();
  stdout.columns = 100;
  stdout.rows = 24;
  let output = '';
  stdout.on('data', (chunk) => {
    output += chunk.toString('utf8');
  });

  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  const runPromise = runInkCockpit({ db, workspace: ROOT, tab: 'goals', mode: 'standalone', stdout, stdin });
  setTimeout(() => {
    stdin.write('q');
  }, 80);

  await runPromise;
  db.close();

  assert.match(output, /relie-ui/);
  assert.match(output, /Test Ink Goal/);
  assert.match(output, /goals \(1\)/);
});

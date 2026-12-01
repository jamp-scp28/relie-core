import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createFixture } from './fixtures/schema.mjs';
import { createSession, setCliId, setStatus } from '../src/infra/db/sessions.mjs';
import { resumeCommand, runResume } from '../src/app/resume.mjs';
import { render, runCockpit, snapshotCockpit } from '../src/app/cockpit.mjs';

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function makeFakeSpawn(exitCode = 0) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    queueMicrotask(() => {
      child.emit('exit', exitCode, null);
    });
    return child;
  };
  return { spawn, calls };
}

describe('resume', () => {
  it('resumeCommand returns claude --resume args only for claude sessions with cliId', () => {
    assert.deepEqual(resumeCommand({ engine: 'claude', cliId: 'abc-123' }), {
      cmd: 'claude',
      args: ['--resume', 'abc-123'],
      cwd: null,
    });
    assert.equal(resumeCommand({ engine: 'claude', cliId: null }), null);
    assert.equal(resumeCommand({ engine: 'claude', cliId: '' }), null);
    assert.equal(resumeCommand({ engine: 'codex', cliId: 'abc-123' }), null);
    assert.equal(resumeCommand(null), null);
  });

  it('runResume spawns with stdio inherit, no shell, and no hidden window', async () => {
    const { spawn, calls } = makeFakeSpawn(0);

    const skipped = await runResume({ engine: 'codex', cliId: 'x' }, { spawn });
    assert.equal(skipped, null);
    assert.equal(calls.length, 0);

    const res = await runResume({ engine: 'claude', cliId: 'cli-99' }, { spawn });
    assert.deepEqual(res, { code: 0, signal: null });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'claude');
    assert.deepEqual(calls[0].args, ['--resume', 'cli-99']);
    assert.equal(calls[0].opts.stdio, 'inherit');
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.windowsHide, false);
  });
});

describe('cockpit render', () => {
  it('renders projectTree with running bullet, selection marker, and status message', () => {
    const tree = [
      {
        category: 'Engineering',
        projects: [
          {
            name: 'Relie',
            archived: false,
            sessions: [
              { id: 's1', title: 'Fix bug', engine: 'claude', status: 'running', cliId: 'c1' },
              { id: 's2', title: 'Write tests', engine: 'codex', status: 'idle', cliId: null },
            ],
          },
        ],
      },
      {
        category: 'Uncategorized',
        projects: [
          {
            name: 'OldProj',
            archived: true,
            sessions: [],
          },
        ],
      },
    ];

    const plain = stripAnsi(render({ tree, cursor: 0, statusMessage: 'Ready' }));
    assert.equal(
      plain,
      [
        'Relie Cockpit',
        '',
        'Engineering',
        '  Relie',
        '  > ● Fix bug [claude] (running)',
        '    ○ Write tests [codex] (idle)',
        'Uncategorized',
        '  OldProj (archived)',
        '    (no open sessions)',
        '',
        'Ready',
        '↑/↓ move · Enter resume · q quit',
      ].join('\n')
    );
  });

  it('renders empty state cleanly', () => {
    const plain = stripAnsi(render({ tree: [], cursor: -1 }));
    assert.match(plain, /\(no projects\)/);
  });
});

describe('runCockpit', () => {
  it('navigates with arrow keys, resumes on Enter with fake spawn, and quits on q', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();

    createSession(db, {
      id: 's-running',
      title: 'Running Claude',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });
    setStatus(db, 's-running', 'running', '2026-01-01T10:01:00Z');
    setCliId(db, 's-running', 'cli-42');

    createSession(db, {
      id: 's-codex',
      title: 'Idle Codex',
      engine: 'codex',
      project: 'Relie',
      now: '2026-01-01T11:00:00Z',
    });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const { spawn, calls } = makeFakeSpawn(0);
    const done = runCockpit({ db, stdin, stdout, spawn });

    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();

    // Initial render shows both sessions, first is s-codex (newest updatedAt), s-running has ●
    assert.match(stripAnsi(output), /> ○ Idle Codex \[codex\] \(idle\)/);
    assert.match(stripAnsi(output), /● Running Claude \[claude\] \(running\)/);

    // Pressing Enter on codex session does not spawn and shows message
    stdin.write('\r');
    await tick();
    assert.equal(calls.length, 0);
    assert.match(stripAnsi(output), /Cannot resume s-codex/);

    // Down arrow moves to s-running
    stdin.write('\x1b[B');
    await tick();
    assert.match(stripAnsi(output), /> ● Running Claude \[claude\] \(running\)/);

    // Up arrow wraps/moves back, Down arrow returns to s-running
    stdin.write('\x1b[A');
    await tick();
    stdin.write('\x1b[B');
    await tick();

    // Enter resumes s-running via fake spawn
    stdin.write('\r');
    await tick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'claude');
    assert.deepEqual(calls[0].args, ['--resume', 'cli-42']);
    assert.equal(calls[0].opts.stdio, 'inherit');
    assert.equal(calls[0].opts.shell, false);

    // q quits
    stdin.write('q');
    await done;
  });

  it('switches between sessions and board tabs with Tab and supports snapshot mode', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    createSession(db, {
      id: 's1',
      title: 'Session One',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });

    const snapSessions = stripAnsi(snapshotCockpit({ db, tab: 'sessions' }));
    assert.match(snapSessions, /Relie Cockpit/);
    assert.match(snapSessions, /Session One/);

    const snapBoard = stripAnsi(snapshotCockpit({ db, tab: 'board' }));
    assert.match(snapBoard, /Relie Board/);
    assert.match(snapBoard, /Goals/);

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    await runCockpit({ db, stdin, stdout, snapshot: true, tab: 'board' });
    assert.match(stripAnsi(output), /Relie Board/);

    output = '';
    const done = runCockpit({ db, stdin, stdout });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();
    assert.match(stripAnsi(output), /Relie Cockpit/);

    stdin.write('\t');
    await tick();
    assert.match(stripAnsi(output), /Relie Board/);

    stdin.write('q');
    await done;
  });
});

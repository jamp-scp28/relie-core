import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createFixture } from './fixtures/schema.mjs';
import { createSession, addTurn, setCliId, setStatus } from '../src/infra/db/sessions.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { listParked, listProposals } from '../src/infra/db/board.mjs';
import { resumeCommand, runResume } from '../src/app/resume.mjs';
import { render, runCockpit, snapshot, snapshotCockpit } from '../src/app/cockpit.mjs';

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
        'Relie Cockpit  [1: Sessions]  2: Board',
        '',
        'Engineering',
        '  Relie',
        '  > ● Fix bug [claude] (running) · no goal',
        '    ○ Write tests [codex] (idle) · no goal',
        '',
        'Ready',
        '↑/↓ move · / filter · f all · b by-goal (off) · o goal · n new · w window · Enter resume · c closed (off) · e 1 empty · ? help · q quit',
      ].join('\n')
    );

    // `e` lists empty projects again
    const withEmpty = stripAnsi(render({ tree, cursor: 0, showEmpty: true }));
    assert.match(withEmpty, /Uncategorized\n {2}OldProj \(archived\)\n {4}\(no open sessions\)/);
  });

  it('renders board tab with active tab indicator', () => {
    const plain = stripAnsi(
      render({
        tab: 'board',
        goals: [{ id: 1, title: 'Ship cockpit', status: 'working', kind: 'goal', project: 'Relie' }],
        proposals: [{ id: 10, text: 'Run tests', kind: 'next', project: 'Relie' }],
        parked: [],
        cursor: 0,
      })
    );
    assert.match(plain, /Relie Cockpit  1: Sessions  \[2: Board\]/);
    assert.match(plain, /Relie Board/);
    assert.match(plain, /#1 Ship cockpit/);
    assert.match(plain, /> #10 \[next\] Run tests/);
  });

  it('renders empty state cleanly', () => {
    const plain = stripAnsi(render({ tree: [], cursor: -1 }));
    assert.match(plain, /\(no projects\)/);
  });
});

describe('snapshot', () => {
  it('returns one rendered frame for sessions and board tabs from db', () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    createSession(db, {
      id: 's1',
      title: 'Session One',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });
    const goalId = addGoal(db, { project: 'Relie', title: 'Goal Alpha', now: '2026-01-01T10:00:00Z' });
    db.prepare(
      "INSERT INTO proposals (session_id, goal_id, kind, text, created_at) VALUES ('s1', ?, 'next', 'Verify build', '2026-01-01T10:05:00Z')"
    ).run(goalId);

    const sessionsFrame = stripAnsi(snapshot({ db, tab: 'sessions' }));
    assert.match(sessionsFrame, /\[1: Sessions\]/);
    assert.match(sessionsFrame, /> ○ Session One \[claude\] \(idle\)/);

    const boardFrame = stripAnsi(snapshot({ db, tab: 'board' }));
    assert.match(boardFrame, /\[2: Board\]/);
    assert.match(boardFrame, /#1 Goal Alpha/);
    assert.match(boardFrame, /> #1 \[next\] Verify build/);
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

  it('opens transcript with v/right and returns with Esc, toggles closed with c, and resumes with workspace', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();

    createSession(db, {
      id: 's-open',
      title: 'Open Session',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T11:00:00Z',
    });
    setCliId(db, 's-open', 'cli-open');
    addTurn(db, { session: 's-open', role: 'user', text: 'Hello cockpit', now: '2026-01-01T11:01:00Z' });
    addTurn(db, { session: 's-open', role: 'assistant', text: 'Hi there!', now: '2026-01-01T11:02:00Z' });

    createSession(db, {
      id: 's-closed',
      title: 'Closed Session',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T09:00:00Z',
    });
    setStatus(db, 's-closed', 'closed', '2026-01-01T09:05:00Z');

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const { spawn, calls } = makeFakeSpawn(0);
    const done = runCockpit({ db, workspace: 'C:\\ws\\relie', stdin, stdout, spawn, refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();

    // Closed session is hidden initially
    assert.doesNotMatch(stripAnsi(output), /Closed Session/);

    // c toggles closed sessions on
    output = '';
    stdin.write('c');
    await tick();
    assert.match(stripAnsi(output), /Closed Session \[claude\] \(closed\)/);
    assert.match(stripAnsi(output), /c closed \(on\)/);

    // c toggles closed sessions off
    output = '';
    stdin.write('c');
    await tick();
    assert.doesNotMatch(stripAnsi(output), /Closed Session/);

    // v opens transcript
    output = '';
    stdin.write('v');
    await tick();
    assert.match(stripAnsi(output), /Open Session \[claude\] \(idle\)/);
    assert.match(stripAnsi(output), /user:/);
    assert.match(stripAnsi(output), /Hello cockpit/);
    assert.match(stripAnsi(output), /assistant:/);
    assert.match(stripAnsi(output), /Hi there!/);

    // Esc returns to Sessions
    output = '';
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();
    assert.match(stripAnsi(output), /\[1: Sessions\]/);

    // Right arrow also opens transcript
    output = '';
    stdin.write('\x1b[C');
    await tick();
    assert.match(stripAnsi(output), /Hello cockpit/);
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();

    // Enter resumes with workspace as cwd
    stdin.write('\r');
    await tick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.cwd, 'C:\\ws\\relie');

    stdin.write('q');
    await done;
  });

  it('switches tabs with Tab/1/2 and runs boardKey intents through decide()', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    createSession(db, {
      id: 's1',
      title: 'Session One',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });
    const goalId = addGoal(db, { project: 'Relie', title: 'Board Goal', now: '2026-01-01T10:00:00Z' });
    db.prepare(
      "INSERT INTO proposals (session_id, goal_id, kind, text, created_at) VALUES ('s1', ?, 'next', 'Park me', '2026-01-01T10:05:00Z')"
    ).run(goalId);
    db.prepare(
      "INSERT INTO proposals (session_id, goal_id, kind, text, created_at) VALUES ('s1', ?, 'next', 'Accept me', '2026-01-01T10:06:00Z')"
    ).run(goalId);

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const done = runCockpit({ db, stdin, stdout, refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();

    // Tab switches to Board
    output = '';
    stdin.write('\t');
    await tick();
    assert.match(stripAnsi(output), /\[2: Board\]/);
    assert.match(stripAnsi(output), /> #\d+ \[next\] Accept me/);

    // Down arrow selects 'Park me', then 'p' parks it via decide()
    stdin.write('\x1b[B');
    await tick();
    output = '';
    stdin.write('p');
    await tick();
    assert.match(stripAnsi(output), /Decided #\d+ \(park\)/);
    assert.equal(listParked(db).length, 1);
    assert.equal(listParked(db)[0].text, 'Park me');
    assert.equal(listProposals(db).length, 1);

    // 1 switches to Sessions, 2 switches back to Board
    output = '';
    stdin.write('1');
    await tick();
    assert.match(stripAnsi(output), /\[1: Sessions\]/);

    output = '';
    stdin.write('2');
    await tick();
    assert.match(stripAnsi(output), /\[2: Board\]/);

    // 'a' accepts remaining proposal via decide()
    stdin.write('a');
    await tick();
    assert.equal(listProposals(db).length, 0);

    stdin.write('q');
    await done;
  });

  it('re-reads the db periodically and keeps the cursor on the same item', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    createSession(db, {
      id: 's-first',
      title: 'Target Session',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const done = runCockpit({ db, stdin, stdout, refreshMs: 25 });
    const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
    await tick();
    assert.match(stripAnsi(output), /> ○ Target Session/);

    // Insert a newer session that sorts above s-first
    createSession(db, {
      id: 's-newer',
      title: 'Newer Session',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T12:00:00Z',
    });

    output = '';
    await tick(60);
    const plain = stripAnsi(output);
    assert.match(plain, /  ○ Newer Session/);
    assert.match(plain, /> ○ Target Session/);

    stdin.write('q');
    await done;
  });

  it('supports snapshotCockpit and runCockpit snapshot mode with initial tab', async () => {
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

    await runCockpit({ db, stdin, stdout, snapshot: true, tab: 'board', refreshMs: 0 });
    assert.match(stripAnsi(output), /Relie Board/);

    output = '';
    const done = runCockpit({ db, stdin, stdout, tab: 'board', refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();
    assert.match(stripAnsi(output), /Relie Board/);

    stdin.write('\t');
    await tick();
    assert.match(stripAnsi(output), /\[1: Sessions\]/);

    stdin.write('q');
    await done;
  });
});

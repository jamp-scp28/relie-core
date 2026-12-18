import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createFixture } from './fixtures/schema.mjs';
import { createSession, addTurn, setCliId, setStatus } from '../src/infra/db/sessions.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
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
    assert.equal(resumeCommand({ engine: 'deepseek', cliId: 'abc-123' }), null);
    assert.equal(resumeCommand(null), null);
  });

  it('runResume spawns with stdio inherit, no shell, and no hidden window', async () => {
    const { spawn, calls } = makeFakeSpawn(0);

    const skipped = await runResume({ engine: 'deepseek', cliId: 'x' }, { spawn });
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

    const plain = stripAnsi(render({ tab: 'sessions', tree, cursor: 0, groupByGoal: false, statusMessage: 'Ready' }));
    assert.equal(
      plain,
      [
        'Relie Cockpit  1: Goals  [2: Sessions]  3: Config  4: Files',
        '',
        'Engineering',
        '  Relie',
        '  > ⠋ Fix bug [claude]',
        '    ○ Write tests [codex]',
        '',
        'Ready',
        'j/k move · d/f project · / filter · F all · b by-goal (off) · o/G goal · g link · x stop · X close · A approvals · n new · w window · Enter chat · R raw CLI · c closed (off) · e 1 empty · ? help · q quit',
      ].join('\n')
    );

    // `e` lists empty projects again
    const withEmpty = stripAnsi(render({ tab: 'sessions', tree, cursor: 0, showEmpty: true, groupByGoal: false }));
    assert.match(withEmpty, /Uncategorized\n {2}OldProj \(archived\)\n {4}\(no open sessions\)/);
  });

  it('renders goals tab with active tab indicator and only active goals', () => {
    const plain = stripAnsi(
      render({
        tab: 'goals',
        goals: [
          { id: 1, title: 'Ship cockpit', status: 'working', kind: 'goal', project: 'Relie', liveSessions: 1 },
          { id: 2, title: 'Old goal', status: 'done', kind: 'goal' },
          { id: 3, title: 'A group', status: 'open', kind: 'group' },
        ],
        cursor: 0,
      })
    );
    assert.match(plain, /Relie Cockpit  \[1: Goals\]  2: Sessions/);
    assert.match(plain, /Uncategorized\n {2}Relie \(1 · 1 running\)\n {4}> {3}#1 \[working\] Ship cockpit {2}● 1 running/);
    assert.doesNotMatch(plain, /Old goal|A group|Proposals|Parked/);
  });

  it('renders empty state cleanly', () => {
    const plain = stripAnsi(render({ tab: 'sessions', tree: [], cursor: -1 }));
    assert.match(plain, /\(no projects\)/);
  });
});

describe('snapshot', () => {
  it('returns one rendered frame for sessions and goals tabs from db', () => {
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
    assert.match(sessionsFrame, /\[2: Sessions\]/);
    assert.match(sessionsFrame, /> ○ Session One \[claude\]/);

    const goalsFrame = stripAnsi(snapshot({ db, tab: 'goals' }));
    assert.match(goalsFrame, /\[1: Goals\]/);
    assert.match(goalsFrame, /Engineering\r?\n {2}Relie \(1 · 1 needs you\)/);
    assert.match(goalsFrame, /> ! #1 \[open\] Goal Alpha {2}1 to decide/);
    assert.equal(stripAnsi(snapshot({ db, tab: 'board' })), goalsFrame, "'board' is an alias for the goals tab");
  });
});

describe('runCockpit', () => {
  it('navigates with arrow keys, resumes on R with fake spawn, and quits on q', async () => {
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
    const done = runCockpit({ tab: 'sessions', db, stdin, stdout, spawn });

    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();

    // Initial render shows both sessions, first is s-codex (newest updatedAt), s-running has spinner
    assert.match(stripAnsi(output), /> ○ Idle Codex \[codex\]/);
    assert.match(stripAnsi(output), /⠋ Running Claude \[claude\]/);

    // Pressing R on codex session does not spawn and shows message
    stdin.write('R');
    await tick();
    assert.equal(calls.length, 0);
    assert.match(stripAnsi(output), /Cannot resume s-codex/);

    // Down arrow moves to s-running
    stdin.write('\x1b[B');
    await tick();
    assert.match(stripAnsi(output), /> ⠋ Running Claude \[claude\]/);

    // Up arrow wraps/moves back, Down arrow returns to s-running
    stdin.write('\x1b[A');
    await tick();
    stdin.write('\x1b[B');
    await tick();

    // R resumes s-running via raw CLI fake spawn
    stdin.write('R');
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
    const done = runCockpit({ tab: 'sessions', db, workspace: 'C:\\ws\\relie', stdin, stdout, spawn, refreshMs: 0 });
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
    assert.match(stripAnsi(output), /Open Session \[claude\]/);
    assert.match(stripAnsi(output), /▎ Hello cockpit/);
    assert.match(stripAnsi(output), /● Hi there!/);

    // Esc returns to Sessions
    output = '';
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();
    assert.match(stripAnsi(output), /\[2: Sessions\]/);

    // Right arrow also opens transcript
    output = '';
    stdin.write('\x1b[C');
    await tick();
    assert.match(stripAnsi(output), /Hello cockpit/);
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();

    // R resumes with workspace as cwd
    stdin.write('R');
    await tick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.cwd, 'C:\\ws\\relie');

    stdin.write('q');
    await done;
  });

  it('switches tabs with Tab/1/2 and lists goals that need you first', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    createSession(db, {
      id: 's1',
      title: 'Session One',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });
    const quietId = addGoal(db, { project: 'Relie', title: 'Quiet Goal', now: '2026-01-01T09:00:00Z' });
    const goalId = addGoal(db, { project: 'Relie', title: 'Decide Goal', now: '2026-01-01T08:00:00Z' });
    db.prepare(
      "INSERT INTO proposals (session_id, goal_id, kind, text, created_at) VALUES ('s1', ?, 'next', 'Accept me', '2026-01-01T10:06:00Z')"
    ).run(goalId);

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const done = runCockpit({ tab: 'sessions', db, stdin, stdout, refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();

    // Tab cycles Sessions -> Config -> Files -> Goals: the goal with a pending decision is listed (and selected) first
    output = '';
    stdin.write('\t');
    await tick();
    assert.match(stripAnsi(output), /\[3: Config\]/);

    output = '';
    stdin.write('\t');
    await tick();
    assert.match(stripAnsi(output), /\[4: Files\]/);

    output = '';
    stdin.write('\t');
    await tick();
    const plain = stripAnsi(output);
    assert.match(plain, /\[1: Goals\]/);
    assert.match(plain, new RegExp(`Relie \\(2 · 1 needs you\\)\\r?\\n {4}> ! #${goalId} \\[open\\] Decide Goal`));
    assert.match(plain, new RegExp(`Decide Goal[^\\n]*\\r?\\n {8}#${quietId} \\[open\\] Quiet Goal`));
    assert.doesNotMatch(plain, /Accept me|Proposals|Parked/);

    // 2 switches to Sessions, 1 switches back to Goals
    output = '';
    stdin.write('2');
    await tick();
    assert.match(stripAnsi(output), /\[2: Sessions\]/);

    output = '';
    stdin.write('1');
    await tick();
    assert.match(stripAnsi(output), /\[1: Goals\]/);

    // Down moves to the second goal, Enter opens it
    stdin.write('\x1b[B');
    await tick();
    output = '';
    stdin.write('\r');
    await tick();
    assert.match(stripAnsi(output), new RegExp(`Goal #${quietId} \\[open\\]`));

    // q only quits from the lists, so go back first
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();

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

    const done = runCockpit({ tab: 'sessions', db, stdin, stdout, refreshMs: 25 });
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

    const snapGoals = stripAnsi(snapshotCockpit({ db, tab: 'goals' }));
    assert.match(snapGoals, /\[1: Goals\]/);
    assert.match(snapGoals, /no active goals/);

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    await runCockpit({ db, stdin, stdout, snapshot: true, tab: 'goals', refreshMs: 0 });
    assert.match(stripAnsi(output), /\[1: Goals\]/);

    output = '';
    const done = runCockpit({ db, stdin, stdout, tab: 'goals', refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();
    assert.match(stripAnsi(output), /\[1: Goals\]/);

    stdin.write('\t');
    await tick();
    assert.match(stripAnsi(output), /\[2: Sessions\]/);

    stdin.write('q');
    await done;
  });

  it('renders /limits header, approvals count badge, and session triage badges from approvals', () => {
    const tree = [
      {
        category: 'Engineering',
        projects: [
          {
            name: 'Relie',
            archived: false,
            sessions: [
              { id: 's1', title: 'Tool Wait', engine: 'claude', status: 'running', goalId: 7 },
              {
                id: 's2',
                title: 'Question Wait',
                engine: 'agy',
                status: 'idle',
              },
            ],
          },
        ],
      },
    ];
    const approvals = [
      { id: 'apr-1', sessionId: 's1', tool: 'Bash', summary: 'Run tests' },
      {
        id: 'apr-2',
        sessionId: 's2',
        tool: 'AskUserQuestion',
        questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }],
      },
    ];
    const limits = { claude: { remaining: 0.8 }, agy: { remaining: 0.45 } };

    const plain = stripAnsi(render({ tab: 'sessions', tree, cursor: 0, approvals, limits, groupByGoal: false }));
    assert.match(plain, /\[A: Approvals \(2\)\]/);
    assert.match(plain, /limits: claude 80% · agy 45%/);
    assert.match(plain, /> ⠋ \[APPROVE\] Tool Wait \[claude\] goal:#7/);
    assert.match(plain, /  ○ \[ANSWER\] Question Wait \[agy\]/);
  });

  it('handles approvals overlay, session stop/close/goal-link keys, and /limits refresh', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    createSession(db, {
      id: 's1',
      title: 'Worker One',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });
    const goalId = addGoal(db, { project: 'Relie', title: 'Wire cockpit', now: '2026-01-01T10:00:00Z' });

    const apiCalls = [];
    let pendingApprovals = [
      { id: 'apr-1', sessionId: 's1', tool: 'Bash', summary: 'npm test', input: { command: 'npm test' } },
    ];
    const api = {
      available: () => true,
      listApprovals: async () => pendingApprovals,
      limits: async () => ({ claude: { remaining: 0.75 }, agy: { remaining: 0.9 } }),
      answerApproval: async (id, payload) => {
        apiCalls.push({ fn: 'answerApproval', id, payload });
        pendingApprovals = pendingApprovals.filter((a) => a.id !== id);
        return { ok: true };
      },
      stopSession: async (id) => {
        apiCalls.push({ fn: 'stopSession', id });
        return { ok: true };
      },
      closeSession: async (id) => {
        apiCalls.push({ fn: 'closeSession', id });
        return { ok: true };
      },
      setSessionGoal: async (id, gId) => {
        apiCalls.push({ fn: 'setSessionGoal', id, gId });
        return { ok: true };
      },
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const done = runCockpit({ tab: 'sessions', db, api, stdin, stdout, refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();

    // Header shows /limits and pending approvals badge + [APPROVE] triage badge
    const initial = stripAnsi(output);
    assert.match(initial, /limits: claude 75% · agy 90%/);
    assert.match(initial, /\[A: Approvals \(1\)\]/);
    assert.match(initial, /\[APPROVE\] Worker One/);

    // 'A' opens approvals overlay, 'a' approves apr-1, Esc closes overlay
    output = '';
    stdin.write('A');
    await tick();
    assert.match(stripAnsi(output), /Pending Approvals \(1\)/);
    assert.match(stripAnsi(output), /npm test/);

    output = '';
    stdin.write('a');
    await tick();
    assert.deepEqual(apiCalls[0], { fn: 'answerApproval', id: 'apr-1', payload: { allow: true } });
    assert.match(stripAnsi(output), /\(no pending approvals\)/);

    output = '';
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();
    assert.match(stripAnsi(output), /\[2: Sessions\]/);

    // 'x' stops session, 'X' prompts y/N before closing session
    stdin.write('x');
    await tick();
    assert.deepEqual(apiCalls[1], { fn: 'stopSession', id: 's1' });

    output = '';
    stdin.write('X');
    await tick();
    assert.match(stripAnsi(output), /Close session s1.*\? \[y\/N\]/);
    assert.equal(apiCalls.length, 2);

    // 'n' cancels close
    stdin.write('n');
    await tick();
    assert.equal(apiCalls.length, 2);

    // 'X' then 'y' confirms close
    stdin.write('X');
    await tick();
    stdin.write('y');
    await tick();
    assert.deepEqual(apiCalls[2], { fn: 'closeSession', id: 's1' });

    // 'g' prompts to link session to goal, typing goalId + Enter calls setSessionGoal
    output = '';
    stdin.write('g');
    await tick();
    assert.match(stripAnsi(output), /Link s1 to goal #/);
    stdin.write(String(goalId));
    stdin.write('\r');
    await tick();
    assert.deepEqual(apiCalls[3], { fn: 'setSessionGoal', id: 's1', gId: goalId });

    stdin.write('q');
    await done;
  });

  it('opens Goal Detail view with G, runs goal actions, and shows the goal gate on the Goals tab', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    createSession(db, {
      id: 's1',
      title: 'Goal Worker',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });
    const goalId = addGoal(db, { project: 'Relie', title: 'Ship v2', now: '2026-01-01T10:00:00Z' });
    db.prepare('UPDATE sessions SET goal_id = ? WHERE id = ?').run(goalId, 's1');
    db.prepare(
      "INSERT INTO proposals (session_id, goal_id, kind, text, created_at) VALUES ('s1', ?, 'gate', '[Gate] Commit changes', '2026-01-01T10:05:00Z')"
    ).run(goalId);
    db.prepare(
      "INSERT INTO proposals (session_id, goal_id, kind, text, created_at) VALUES ('s1', NULL, 'next', 'Promote me', '2026-01-01T10:06:00Z')"
    ).run();
    db.prepare(
      "INSERT INTO tasks (title, priority, project, goal_id, created_at) VALUES ('Finish task', 1, 'Relie', ?, '2026-01-01T10:07:00Z')"
    ).run(goalId);
    db.prepare(
      "INSERT INTO parked (project, goal_id, session_id, text, created_at) VALUES ('Relie', ?, 's1', 'Parked idea', '2026-01-01T10:08:00Z')"
    ).run(goalId);

    const apiCalls = [];
    const api = {
      available: () => true,
      listApprovals: async () => [],
      limits: async () => null,
      updateGoal: async (id, patch) => {
        apiCalls.push({ fn: 'updateGoal', id, patch });
        return { ok: true };
      },
      reopenGoal: async (id) => {
        apiCalls.push({ fn: 'reopenGoal', id });
        return { ok: true };
      },
      gateCommit: async (id) => {
        apiCalls.push({ fn: 'gateCommit', id });
        return { ok: true };
      },
      startForGoal: async (id, opts) => {
        apiCalls.push({ fn: 'startForGoal', id, opts });
        return { id: 's-new' };
      },
      promoteProposal: async (id) => {
        apiCalls.push({ fn: 'promoteProposal', id });
        db.prepare('DELETE FROM proposals WHERE id = ?').run(id);
        return { ok: true };
      },
      dismissParked: async (id) => {
        apiCalls.push({ fn: 'dismissParked', id });
        db.prepare('DELETE FROM parked WHERE id = ?').run(id);
        return { ok: true };
      },
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const done = runCockpit({ tab: 'sessions', db, api, stdin, stdout, refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();

    // 'G' from Sessions opens Goal Detail for linked goal
    output = '';
    stdin.write('G');
    await tick();
    const goalOut = stripAnsi(output);
    assert.match(goalOut, new RegExp(`Goal #${goalId}`));
    assert.match(goalOut, /Ship v2/);
    assert.match(goalOut, /Commit changes/);

    // 'A' toggles autopilot, 'G' commits gate, 'c' closes goal, 'r' reopens goal
    stdin.write('A');
    await tick();
    assert.deepEqual(apiCalls[0], { fn: 'updateGoal', id: goalId, patch: { autopilot: true } });

    stdin.write('G');
    await tick();
    assert.equal(apiCalls[1].fn, 'gateCommit');

    stdin.write('c');
    await tick();
    assert.deepEqual(apiCalls[2], { fn: 'updateGoal', id: goalId, patch: { status: 'done' } });

    stdin.write('r');
    await tick();
    assert.deepEqual(apiCalls[3], { fn: 'reopenGoal', id: goalId });

    // 'N' adds a note via prompt
    stdin.write('N');
    await tick();
    stdin.write('Checked logs\r');
    await tick();
    assert.match(stripAnsi(output), /Added note to Goal #/);

    // 'n' starts a new session via composer
    stdin.write('n');
    await tick();
    stdin.write('Run tests\r');
    await tick();
    assert.deepEqual(apiCalls[4], {
      fn: 'startForGoal',
      id: goalId,
      opts: { prompt: 'Run tests', engine: 'claude', model: null },
    });

    // Esc returns to Sessions, then 1 switches to Goals: the goal needs you (1 gate)
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();
    output = '';
    stdin.write('1');
    await tick();
    const goalsOut = stripAnsi(output);
    assert.match(goalsOut, /Relie \(1 · 1 needs you/);
    assert.match(goalsOut, new RegExp(`> ! #${goalId} \\[\\w+\\] Ship v2 {2}.*1 gate`));
    assert.doesNotMatch(goalsOut, /Promote me|Finish task|Parked idea/);

    // Enter opens the goal from the Goals tab
    output = '';
    stdin.write('\r');
    await tick();
    assert.match(stripAnsi(output), new RegExp(`Goal #${goalId}`));

    // q only quits from the lists, so go back first
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();

    stdin.write('q');
    await done;
  });

  it('renders transcript from Goal Detail, closes session with y/N offline across views, returns from Goals on Esc, and pauses stdin during runResume', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    createSession(db, {
      id: 's1',
      title: 'Goal Transcript',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });
    setCliId(db, 's1', 'cli-s1');
    addTurn(db, { session: 's1', role: 'user', text: 'Inspect bug', now: '2026-01-01T10:01:00Z' });
    const goalId = addGoal(db, { project: 'Relie', title: 'Fix cockpit', now: '2026-01-01T10:00:00Z' });
    db.prepare('UPDATE sessions SET goal_id = ? WHERE id = ?').run(goalId, 's1');

    createSession(db, {
      id: 's2',
      title: 'Goal Second',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:02:00Z',
    });
    db.prepare('UPDATE sessions SET goal_id = ? WHERE id = ?').run(goalId, 's2');

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    let resumeListenerCount = null;
    let resumeStdinPaused = null;
    let releaseSpawn;
    const spawn = () => {
      resumeListenerCount = stdin.listenerCount('keypress');
      resumeStdinPaused = stdin.isPaused();
      return {
        on(event, fn) {
          if (event === 'close') {
            releaseSpawn = () => fn(0);
          }
        },
      };
    };

    const done = runCockpit({ tab: 'sessions', db, stdin, stdout, spawn, refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();

    // '?' renders HELP including close-session y/N and Esc docs
    output = '';
    stdin.write('?');
    await tick();
    const helpOut = stripAnsi(output);
    assert.match(helpOut, /y\/N confirm/);
    assert.match(helpOut, /clear the filter, else back to Goals/);
    stdin.write(' ');
    await tick();

    // Esc (including meta escape) on Sessions with no filter goes to Goals; 2 returns to Sessions
    output = '';
    stdin.emit('keypress', '\x1b\x1b', { name: 'escape', meta: true, sequence: '\x1b\x1b' });
    await tick();
    assert.match(stripAnsi(output), /\[1: Goals\]/);
    output = '';
    stdin.write('2');
    await tick();
    assert.match(stripAnsi(output), /\[2: Sessions\]/);

    // Open Goal Detail with G, then open Transcript with v -> transcript renders over goalDetail
    stdin.write('G');
    await tick();
    assert.match(stripAnsi(output), new RegExp(`Goal #${goalId}`));

    output = '';
    stdin.write('v');
    await tick();
    const trOut = stripAnsi(output);
    assert.match(trOut, /Goal Second \[claude\]|Goal Transcript \[claude\]/);
    assert.match(trOut, /↑\/↓ scroll · Enter chat · w window · X close · Esc/);

    // 'X' then 'y' in Transcript closes the session via offline setStatus fallback
    output = '';
    stdin.write('X');
    await tick();
    assert.match(stripAnsi(output), /Close session s2.*\? \[y\/N\]/);
    stdin.write('y');
    await tick();
    assert.equal(db.prepare('SELECT status FROM sessions WHERE id = ?').get('s2').status, 'closed');
    assert.match(stripAnsi(output), /Closed s2/);

    // Esc returns from Transcript to Goal Detail
    output = '';
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();
    assert.match(stripAnsi(output), new RegExp(`Goal #${goalId}`));

    // Move to s1 in Goal Detail, 'X' + 'n' cancels, 'X' + 'y' closes s1 offline
    stdin.write('\x1b[B');
    await tick();
    stdin.write('X');
    await tick();
    stdin.write('n');
    await tick();
    assert.equal(db.prepare('SELECT status FROM sessions WHERE id = ?').get('s1').status, 'idle');
    stdin.write('X');
    await tick();
    stdin.write('y');
    await tick();
    assert.equal(db.prepare('SELECT status FROM sessions WHERE id = ?').get('s1').status, 'closed');

    // Esc back to Sessions, toggle closed on, move to s1, R resumes s1 -> stdin paused & keypress detached during runResume
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();
    stdin.write('c');
    await tick();
    // sessions are grouped by goal: step from the goal row down to s1
    stdin.write('j');
    await tick();
    stdin.write('R');
    await tick();
    assert.equal(resumeListenerCount, 0);
    assert.equal(resumeStdinPaused, true);
    releaseSpawn();
    await tick();
    assert.equal(stdin.listenerCount('keypress') > 0, true);
    assert.equal(stdin.isPaused(), false);

    stdin.write('q');
    await done;
  });

  it('opens wrapper chat in the same terminal on Enter and returns to cockpit on Esc', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    createSession(db, {
      id: 's-chat',
      title: 'In-Terminal Chat',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });
    addTurn(db, { session: 's-chat', role: 'user', text: 'Check port 7777', now: '2026-01-01T10:01:00Z' });
    addTurn(db, { session: 's-chat', role: 'assistant', text: 'Standalone mode ready.', now: '2026-01-01T10:02:00Z' });

    const sent = [];
    const fakeApi = {
      available: () => true,
      listApprovals: async () => [],
      limits: async () => null,
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      sendMessage: async (id, text) => {
        sent.push({ id, text });
      },
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const done = runCockpit({ db, api: fakeApi, stdin, stdout, refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 20));
    await tick();
    stdin.write('2');
    await tick();

    // '?' help documents Enter chat and R raw CLI
    output = '';
    stdin.write('?');
    await tick();
    const helpOut = stripAnsi(output);
    assert.match(helpOut, /Enter\s+.*Enter chat/);
    assert.match(helpOut, /R\s+.*R raw CLI/);
    stdin.write(' ');
    await tick();

    // Enter opens runChat in the same terminal
    output = '';
    stdin.write('\r');
    await tick();
    const chatOut = stripAnsi(output);
    assert.match(chatOut, /In-Terminal Chat/);
    assert.match(chatOut, /Check port 7777/);
    assert.match(chatOut, /Standalone mode ready\./);

    // Can type and submit a message inside the wrapper chat
    stdin.write('hello\r');
    await tick();
    assert.deepEqual(sent, [{ id: 's-chat', text: 'hello' }]);

    // Esc returns to cockpit Sessions view
    output = '';
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();
    assert.match(stripAnsi(output), /\[2: Sessions\]/);
    assert.match(stripAnsi(output), /Enter chat · R raw CLI/);

    stdin.write('q');
    await done;
  });

  it('fetches getActivity for running sessions on refresh, passes activity and frame to sessions and goal views, and animates spinner only while running', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    const goalId = addGoal(db, { project: 'Relie', title: 'Live activity', now: '2026-01-01T10:00:00Z' });
    createSession(db, {
      id: 's-run',
      title: 'Running Task',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });
    setStatus(db, 's-run', 'running', '2026-01-01T10:01:00Z');
    db.prepare('UPDATE sessions SET goal_id = ? WHERE id = ?').run(goalId, 's-run');

    createSession(db, {
      id: 's-idle',
      title: 'Idle Task',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T09:00:00Z',
    });

    const activityCalls = [];
    const fakeApi = {
      available: () => true,
      listApprovals: async () => [],
      limits: async () => null,
      getActivity: async (id) => {
        activityCalls.push(id);
        return { activeStep: 'Running tests', files: ['a.mjs', 'b.mjs'] };
      },
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const frames = [];
    stdout.on('data', (chunk) => {
      frames.push(stripAnsi(chunk.toString('utf8')));
    });

    const done = runCockpit({ db, api: fakeApi, stdin, stdout, refreshMs: 0 });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(20);
    stdin.write('2');
    await wait(20);

    // Only running session was queried for activity, and sessions view shows its activity line
    assert.deepEqual(activityCalls, ['s-run']);
    const initial = frames.at(-1) ?? '';
    assert.match(initial, /⠋ Running Task/);
    assert.match(initial, /↳ Running tests · \+2 files/);

    // 150ms spinner timer advances the spinner frame while a session is running
    await wait(190);
    const afterSpin = frames.at(-1) ?? '';
    assert.match(afterSpin, /⠙ Running Task/);

    // Open Goal Detail with G -> also receives activity and spinner frame
    stdin.write('G');
    await wait(20);
    const goalOut = frames.at(-1) ?? '';
    assert.match(goalOut, new RegExp(`Goal #${goalId}`));
    assert.match(goalOut, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] running\s+claude\s+.*Running Task/);
    assert.match(goalOut, /↳ Running tests · \+2 files/);

    // Esc back to Sessions, then stop the running session -> spinner stops redrawing
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await wait(20);
    setStatus(db, 's-run', 'idle', '2026-01-01T10:02:00Z');
    // Force a DB refresh via 'c' toggle so syncSpinner observes no running sessions
    stdin.write('c');
    await wait(20);
    const countWhenIdle = frames.length;
    await wait(220);
    assert.equal(frames.length, countWhenIdle, 'expected spinner timer to stop when no session is running');

    stdin.write('q');
    await done;
  });

  it('loads proposals and batches in goal view, routes step/gate/batch intents to api.*, and refreshes while a batch is running', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    const goalId = addGoal(db, { project: 'Relie', title: 'Wire batch cockpit', now: '2026-01-01T10:00:00Z' });
    createSession(db, {
      id: 's-goal',
      title: 'Goal session',
      engine: 'claude',
      project: 'Relie',
      now: '2026-01-01T10:00:00Z',
    });
    db.prepare('UPDATE sessions SET goal_id = ? WHERE id = ?').run(goalId, 's-goal');
    addTurn(db, { session: 's-goal', role: 'user', text: 'Run batch', now: '2026-01-01T10:00:05Z' });
    addTurn(db, {
      session: 's-goal',
      role: 'assistant',
      text: [
        '**What You Are Approving (Expected Result):**',
        '- The cockpit shows what each batch is for',
        '',
        '| Wave | Task | Owned Files | Expected Outcome | Verification |',
        '|---|---|---|---|---|',
        '| 1 | First step | `src/first.mjs` | First thing works | node --test |',
      ].join('\n'),
      now: '2026-01-01T10:00:06Z',
    });

    // Seed pending step proposals and a push gate
    db.prepare(
      "INSERT INTO proposals (id, session_id, text, created_at, goal_id, kind) VALUES (101, 's-goal', '[Wave 1] First step', '2026-01-01T10:01:00Z', ?, 'step')",
    ).run(goalId);
    db.prepare(
      "INSERT INTO proposals (id, session_id, text, created_at, goal_id, kind) VALUES (102, 's-goal', '[Wave 2] Second step', '2026-01-01T10:02:00Z', ?, 'step')",
    ).run(goalId);
    db.prepare(
      "INSERT INTO proposals (id, session_id, text, created_at, goal_id, kind) VALUES (201, 's-goal', '[Gate] Push relie-core: 1 commit(s) ahead of origin/main.', '2026-01-01T10:03:00Z', ?, 'gate')",
    ).run(goalId);

    // Seed a running batch with a task linked to s-goal
    db.prepare(
      `INSERT INTO batches (id, goal_id, source_session_id, title, project, status, max_concurrency, created_at, updated_at)
       VALUES (42, ?, 's-goal', 'Batch 42', 'Relie', 'running', 3, '2026-01-01T10:04:00Z', '2026-01-01T10:04:00Z')`,
    ).run(goalId);
    db.prepare(
      `INSERT INTO batch_tasks (id, batch_id, ord, wave, title, prompt, engine, status, session_id, created_at, updated_at)
       VALUES (501, 42, 0, 1, 'Task 1', 'Do task 1', 'claude', 'running', 's-goal', '2026-01-01T10:04:00Z', '2026-01-01T10:04:00Z')`,
    ).run();

    const calls = [];
    const fakeApi = {
      available: () => true,
      listApprovals: async () => [],
      limits: async () => null,
      listBatches: async () => [],
      getBatch: async (id) => {
        calls.push(['getBatch', id]);
        return null;
      },
      listReviews: async (id) => {
        calls.push(['listReviews', id]);
        return { reviews: [] };
      },
      approveProposal: async (id) => {
        calls.push(['approveProposal', id]);
        return { ok: true };
      },
      dismissProposal: async (id) => {
        calls.push(['dismissProposal', id]);
        return { ok: true };
      },
      gateCommit: async (id) => {
        calls.push(['gateCommit', id]);
        return { ok: true };
      },
      startBatch: async (req) => {
        calls.push(['startBatch', req]);
        return { id: 43, batch: { id: 43, goalId, status: 'running', title: req.title, tasks: req.tasks.map((t, i) => ({ id: 600 + i, ...t, status: 'queued' })) } };
      },
      mergeBatch: async (id) => {
        calls.push(['mergeBatch', id]);
        return { ok: true };
      },
      cancelBatch: async (id) => {
        calls.push(['cancelBatch', id]);
        return { ok: true };
      },
      resolveBatch: async (id) => {
        calls.push(['resolveBatch', id]);
        return { ok: true };
      },
      startReview: async (id) => {
        calls.push(['startReview', id]);
        return { ok: true };
      },
      fixWave: async (id, reviewId) => {
        calls.push(['fixWave', id, reviewId]);
        return { ok: true };
      },
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const frames = [];
    stdout.on('data', (chunk) => {
      frames.push(stripAnsi(chunk.toString('utf8')));
    });

    const done = runCockpit({ db, api: fakeApi, stdin, stdout, refreshMs: 40 });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(25);

    // Open Goal Detail with Enter from default Goals tab
    stdin.write('\r');
    await wait(25);
    const goalOut = frames.at(-1) ?? '';
    assert.match(goalOut, /Steps \(2\) \(B batch draft\)/);
    assert.match(goalOut, /\[W2\] #102 Second step/);
    assert.match(goalOut, /Batches \(1\) \(b latest\)/);
    assert.match(goalOut, /#42 \[running\] Batch 42 · 0\/1 \(0%\) · 1 running/);

    // Push gate G calls approveProposal (not gateCommit)
    stdin.write('G');
    await wait(25);
    assert.deepEqual(calls.find((c) => c[0] === 'approveProposal'), ['approveProposal', 201]);

    // 'a' approves first step (listProposals is newest-first: #102)
    stdin.write('a');
    await wait(25);
    assert.ok(calls.some((c) => c[0] === 'approveProposal' && c[1] === 102));

    // 'D' dismisses step
    stdin.write('D');
    await wait(25);
    assert.ok(calls.some((c) => c[0] === 'dismissProposal' && c[1] === 102));

    // 'B' opens Batch Draft, Enter launches startBatch and opens Batch Detail
    stdin.write('B');
    await wait(25);
    assert.match(frames.at(-1) ?? '', /Batch Draft \(Goal #/);
    assert.match(frames.at(-1) ?? '', /Expected result/);
    assert.match(frames.at(-1) ?? '', /The cockpit shows what each batch is for/);
    stdin.write('\r');
    await wait(25);
    const launched = calls.find((c) => c[0] === 'startBatch')?.[1];
    assert.ok(launched);
    assert.equal(launched.expectedResult, '- The cockpit shows what each batch is for');
    assert.deepEqual(launched.tasks.find((t) => t.title === 'First step')?.ownedFiles, ['src/first.mjs']);
    assert.match(frames.at(-1) ?? '', /Batch #43 \[running\]/);

    // Esc back to Goal Detail, then 'b' opens latest batch (#42 from DB)
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await wait(25);
    stdin.write('b');
    await wait(25);
    assert.match(frames.at(-1) ?? '', /Batch #42 \[running\]/);
    // #42 never stored its plan: the view reads it from the source session.
    assert.match(frames.at(-1) ?? '', /The cockpit shows what each batch is for/);
    assert.match(frames.at(-1) ?? '', /Task #501 · s-goal/);

    // Batch actions route to api.*
    stdin.write('M');
    await wait(25);
    stdin.write('x');
    await wait(25);
    stdin.write('R');
    await wait(25);
    stdin.write('r');
    await wait(25);
    stdin.write('F');
    await wait(25);
    assert.ok(calls.some((c) => c[0] === 'mergeBatch' && c[1] === 42));
    assert.ok(calls.some((c) => c[0] === 'cancelBatch' && c[1] === 42));
    assert.ok(calls.some((c) => c[0] === 'resolveBatch' && c[1] === 42));
    assert.ok(calls.some((c) => c[0] === 'startReview' && c[1] === 42));
    assert.ok(calls.some((c) => c[0] === 'fixWave' && c[1] === 42));

    // 'v' opens task transcript, Esc returns to Batch Detail
    stdin.write('v');
    await wait(25);
    assert.match(frames.at(-1) ?? '', /Run batch/);
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await wait(25);
    assert.match(frames.at(-1) ?? '', /Batch #42 \[running\]/);

    // Refresh timer updates batchDetail when DB changes while batch is running
    const getBatchCallsBefore = calls.filter((c) => c[0] === 'getBatch').length;
    db.prepare("UPDATE batch_tasks SET status = 'done' WHERE id = 501").run();
    db.prepare("UPDATE batches SET status = 'completed' WHERE id = 42").run();
    await wait(80);
    const getBatchCallsAfter = calls.filter((c) => c[0] === 'getBatch').length;
    assert.ok(getBatchCallsAfter > getBatchCallsBefore, 'expected refresh timer to poll running batch');
    assert.match(frames.at(-1) ?? '', /Batch #42 \[completed\]/);

    // Esc out of Batch Detail and Goal Detail, then quit
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await wait(25);
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await wait(25);
    stdin.write('q');
    await done;
  });

  it('new session (n) on Goals tab does not suggest a goal and defaults engine, model, project from last goal', async () => {
    const db = createFixture();
    db.prepare(`INSERT INTO projects (name, category) VALUES ('Engineering', 'Work'), ('Other', 'Work')`).run();
    const gId = addGoal(db, { project: 'Engineering', title: 'Last goal', now: '2026-12-01T10:00:00Z' });
    db.prepare(
      `INSERT INTO sessions (id, title, engine, status, created_at, updated_at, project, goal_id, model)
       VALUES ('s-last', 'Last run', 'agy', 'idle', '2026-12-01T10:01:00Z', '2026-12-01T10:02:00Z', 'Engineering', ?, 'gemini-2.5-pro')`,
    ).run(gId);

    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.setRawMode = () => {};
    const stdout = new PassThrough();
    stdout.isTTY = true;
    stdout.columns = 100;
    stdout.rows = 30;
    const frames = [];
    stdout.on('data', (chunk) => frames.push(stripAnsi(String(chunk))));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    const done = runCockpit({
      db,
      tab: 'goals',
      stdin,
      stdout,
      pollMs: 10_000,
      api: {
        available: () => true,
        models: async () => ({
          claude: [{ id: 'opus', label: 'Claude Opus' }],
          agy: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }],
        }),
        skills: async () => [],
        links: async () => [],
        plugins: async () => [],
      },
    });

    await wait(25);
    stdin.write('n');
    await wait(40);
    const frame = frames.slice(-2).join('\n');
    assert.match(frame, /New session/);
    assert.match(frame, /Engine\s+agy/);
    assert.match(frame, /Model\s+Gemini 2\.5 Pro/);
    assert.match(frame, /Project\s+Engineering/);
    assert.match(frame, /Goal\s+none/);

    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await wait(25);
    stdin.write('q');
    await done;
  });

  it('lists approvals in standalone mode and passes always:true on Shift+A', async () => {
    const db = createFixture();
    db.prepare("INSERT INTO projects (name, category) VALUES ('Relie', 'Engineering')").run();
    createSession(db, {
      id: 's-standalone',
      title: 'Standalone Worker',
      engine: 'claude',
      project: 'Relie',
      status: 'running',
      now: '2026-12-01T10:00:00.000Z',
    });

    const apiCalls = [];
    let pendingApprovals = [
      { id: 'apr-sa', sessionId: 's-standalone', tool: 'Bash', summary: 'git status', input: { command: 'git status --short' } },
    ];
    const api = {
      isStandalone: true,
      available: () => true,
      listApprovals: async () => pendingApprovals,
      answerApproval: async (id, payload) => {
        apiCalls.push({ fn: 'answerApproval', id, payload });
        pendingApprovals = pendingApprovals.filter((a) => a.id !== id);
        return { ok: true };
      },
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const done = runCockpit({ tab: 'sessions', db, api, stdin, stdout, refreshMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();

    assert.match(stripAnsi(output), /\[A: Approvals \(1\)\]/);

    output = '';
    stdin.write('A');
    await tick();
    assert.match(stripAnsi(output), /Pending Approvals \(1\)/);
    assert.match(stripAnsi(output), /git status --short/);

    output = '';
    stdin.write('A');
    await tick();
    assert.deepEqual(apiCalls[0], {
      fn: 'answerApproval',
      id: 'apr-sa',
      payload: { allow: true, always: true },
    });
    assert.match(stripAnsi(output), /\(no pending approvals\)/);

    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await tick();
    stdin.write('q');
    await done;
  });

  it('uses createScreen for TTY enter/leave, CLI handoff suspend/resume, and resize listener lifecycle', async () => {
    const db = createFixture();
    db.prepare(
      `INSERT INTO sessions (id, title, engine, status, cli_id, created_at, updated_at, project)
       VALUES ('s-tty', 'TTY session', 'claude', 'waiting', 'cli-tty', '2026-12-01T10:00:00Z', '2026-12-01T10:01:00Z', 'Engineering')`,
    ).run();

    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.setRawMode = () => {};
    const stdout = new PassThrough();
    stdout.isTTY = true;
    stdout.columns = 100;
    stdout.rows = 30;
    let raw = '';
    stdout.on('data', (chunk) => {
      raw += String(chunk);
    });

    let handoffSawLeave = false;
    const spawn = () => {
      handoffSawLeave = raw.includes('\x1b[?1049l\x1b[?25h');
      raw = '';
      return { status: 0 };
    };

    const done = runCockpit({
      db,
      tab: 'sessions',
      stdin,
      stdout,
      refreshMs: 0,
      spawn,
    });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    await wait(25);
    assert.ok(raw.includes('\x1b[?1049h\x1b[?25l'), 'expected enter() alt-screen sequence');
    assert.equal(stdout.listenerCount('resize'), 1);

    raw = '';
    stdout.emit('resize');
    assert.ok(raw.includes('\x1b[1;1H\x1b[2K'), 'expected resize to invalidate and redraw full frame');

    raw = '';
    stdin.write('R');
    await wait(25);
    assert.equal(handoffSawLeave, true, 'expected leave() before CLI handoff');
    assert.ok(raw.includes('\x1b[?1049h\x1b[?25l'), 'expected re-enter after CLI handoff');
    assert.ok(raw.includes('\x1b[1;1H\x1b[2K'), 'expected invalidated full redraw after CLI handoff');

    raw = '';
    stdin.write('q');
    await done;
    assert.ok(raw.includes('\x1b[?1049l\x1b[?25h'), 'expected leave() on quit');
    assert.equal(stdout.listenerCount('resize'), 0);
  });
});

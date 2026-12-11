import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { isReadOnlyCommand } from '../src/api/cli/commands.mjs';
import { runCli } from '../src/api/cli/index.mjs';
import { buildBrief } from '../src/app/brief.mjs';
import { parseChatCommand, renderChat, runChat } from '../src/app/chat.mjs';
import { addParked, addDeclined } from '../src/infra/db/board.mjs';
import { addEvent, addGoal, autoStatus, closeGoal } from '../src/infra/db/goals.mjs';
import { addTurn, createSession, setCliId } from '../src/infra/db/sessions.mjs';
import { createFixture, SCHEMA_SQL, SCHEMA_VERSION } from './fixtures/schema.mjs';

function makeStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    toString() {
      return buf;
    },
  };
}

async function invoke(db, argv, extra = {}) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runCli(argv, { db, stdout, stderr, ...extra });
  return { code, stdout: stdout.toString(), stderr: stderr.toString() };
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

function seedBriefDb(db, now = new Date().toISOString()) {
  const g = addGoal(db, {
    project: 'relie',
    title: 'Goal lifecycle',
    doneWhen: 'goal_events live',
    nonGoals: '',
    now,
  });
  createSession(db, { id: 's', title: 'Build it', engine: 'claude', project: 'relie', now });
  db.prepare('UPDATE sessions SET goal_id = ?1 WHERE id = ?2').run(g, 's');
  autoStatus(db, g, 'working', { session: 's', now });
  db.prepare(
    "INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES ('s', '[Gate] Push relie: 2 commit(s) ahead of origin/main.', ?1, ?2, 'gate')",
  ).run(now, g);
  db.prepare(
    "INSERT INTO goals (project, kind, title, status, created_at) VALUES ('relie', 'group', 'Loose', 'open', ?1)",
  ).run(now);
  const groupRow = db
    .prepare("SELECT id FROM goals WHERE project = 'relie' AND kind = 'group' ORDER BY id DESC LIMIT 1")
    .get();
  db.prepare(
    "INSERT INTO tasks (title, due, due_time, priority, project, created_at, goal_id) VALUES ('Q1 · Draft report', '2026-11-20', '23:55', 1, 'relie', ?1, ?2)",
  ).run(now, groupRow.id);
  addEvent(db, {
    goal: g,
    kind: 'lesson',
    session: null,
    data: 'lesson: zd tickets need the customer',
    now,
  });
  addDeclined(db, { project: 'relie', text: 'Add telemetry', now });
  createSession(db, {
    id: 'loose',
    title: 'Fix the PDF extractor',
    engine: 'claude',
    project: 'relie',
    now,
  });
  return { g, groupId: groupRow.id };
}

describe('buildBrief', () => {
  it('matches Rust brief formatting for goals, events, gates, groups, lessons, and declined', () => {
    const db = createFixture();
    const now = new Date().toISOString();
    const { g } = seedBriefDb(db, now);

    const text = buildBrief(db, { project: 'relie' });
    assert.ok(text.startsWith('project: relie\n'), text);
    assert.ok(
      text.includes(`goal #${g} [working] autopilot:off  "Goal lifecycle"  done_when: goal_events live`),
      text,
    );
    assert.ok(text.includes('status open\u2192working'), text);
    assert.ok(text.includes('gates: Push relie: 2 commit(s)'), text);
    assert.ok(text.includes('group #') && text.includes('Loose: 0 step(s), 1 task(s)'), text);
    assert.ok(text.includes('task: Q1 · Draft report (due 2026-11-20 23:55)'), text);
    assert.ok(text.includes('Fix the PDF extractor') && !text.includes('Build it'), text);
    assert.ok(text.includes('lessons: zd tickets need the customer'), text);
    assert.ok(text.includes('declined (30d): 1') && !text.includes('Add telemetry'), text);
    assert.ok(text.split('\n').length <= 40);

    const tldr = buildBrief(db, { project: 'relie', tldr: true });
    assert.equal(tldr.split('\n').length, 3, tldr);

    const onlyDeclined = buildBrief(db, { project: 'relie', only: 'declined' });
    assert.ok(onlyDeclined.includes('- Add telemetry') && !onlyDeclined.includes('goal #'), onlyDeclined);

    const byGoal = buildBrief(db, { goal: g });
    assert.ok(byGoal.startsWith('project: relie\n'), byGoal);
    assert.ok(byGoal.includes(`goal #${g}`), byGoal);
    assert.ok(!byGoal.includes('recent chats'), byGoal);

    closeGoal(db, g, 'done', now);
    assert.ok(!buildBrief(db, { project: 'relie' }).includes('goal #'));
    assert.ok(buildBrief(db, { project: 'relie', all: true }).includes(`goal #${g} [done]`));
    assert.equal(buildBrief(db, { project: 'nothing-here' }), '');
  });
});

describe('CLI commands', () => {
  it('supports ls, sessions, session, goal lifecycle, board, decide, and brief', async () => {
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';

    db.prepare("INSERT INTO projects (name, category) VALUES ('Engineering', 'Work')").run();
    createSession(db, {
      id: 'sess-1',
      title: 'Implement CLI',
      engine: 'claude',
      project: 'Engineering',
      now,
    });
    addTurn(db, { session: 'sess-1', role: 'user', text: 'Build CLI', now });
    addTurn(db, { session: 'sess-1', role: 'assistant', text: 'On it', now });

    // ls
    const lsText = await invoke(db, ['ls']);
    assert.equal(lsText.code, 0);
    assert.ok(lsText.stdout.includes('Work'));
    assert.ok(lsText.stdout.includes('Engineering'));
    assert.ok(lsText.stdout.includes('sess-1'));

    const lsJson = await invoke(db, ['ls', '--json']);
    assert.equal(lsJson.code, 0);
    const tree = JSON.parse(lsJson.stdout);
    assert.equal(tree[0].category, 'Work');

    // sessions
    const sessList = await invoke(db, ['sessions', '--open', '-q', 'CLI', '--json']);
    assert.equal(sessList.code, 0);
    const sessions = JSON.parse(sessList.stdout);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, 'sess-1');

    // session <id>
    const sessShow = await invoke(db, ['session', 'sess-1', '--json']);
    assert.equal(sessShow.code, 0);
    const sessObj = JSON.parse(sessShow.stdout);
    assert.equal(sessObj.turns.length, 2);

    const sessMissing = await invoke(db, ['session', 'nope']);
    assert.equal(sessMissing.code, 1);
    assert.ok(sessMissing.stderr.includes('Session not found'));

    // goal add / list / show / status / note
    const gAdd = await invoke(db, ['goal', 'add', 'Ship CLI', '--project', 'Engineering', '--json']);
    assert.equal(gAdd.code, 0);
    const created = JSON.parse(gAdd.stdout);
    assert.equal(created.title, 'Ship CLI');
    assert.equal(created.project, 'Engineering');

    const gList = await invoke(db, ['goal', 'list']);
    assert.equal(gList.code, 0);
    assert.ok(gList.stdout.includes(`#${created.id} [open] (Engineering)`));

    const gStatus = await invoke(db, ['goal', 'status', String(created.id), 'working', '--reason', 'started']);
    assert.equal(gStatus.code, 0);
    assert.ok(gStatus.stdout.includes('open -> working'));

    const gNote = await invoke(db, ['goal', 'note', String(created.id), 'all commands wired']);
    assert.equal(gNote.code, 0);

    const gShow = await invoke(db, ['goal', 'show', String(created.id), '--json']);
    assert.equal(gShow.code, 0);
    const shown = JSON.parse(gShow.stdout);
    assert.equal(shown.status, 'working');
    assert.ok(shown.events.some((e) => e.kind === 'note' && e.data === 'all commands wired'));

    // board & decide
    db.prepare(
      "INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES ('sess-1', 'Add smoke test', ?1, ?2, 'step')",
    ).run(now, created.id);
    db.prepare(
      "INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES ('sess-1', 'Park idea', ?1, ?2, 'step')",
    ).run(now, created.id);
    addParked(db, { project: 'Engineering', session: 'sess-1', text: 'Future cleanup', now });

    const boardRes = await invoke(db, ['board', '--json']);
    assert.equal(boardRes.code, 0);
    const board = JSON.parse(boardRes.stdout);
    assert.equal(board.proposals.length, 2);
    assert.equal(board.parked.length, 1);

    const decDecline = await invoke(db, ['decide', String(board.proposals[0].id), 'decline', '--json']);
    assert.equal(decDecline.code, 0);
    assert.equal(JSON.parse(decDecline.stdout).action, 'decline');

    const decPark = await invoke(db, ['decide', String(board.proposals[1].id), 'park']);
    assert.equal(decPark.code, 0);
    assert.ok(decPark.stdout.includes('(park)'));

    // brief
    const briefRes = await invoke(db, ['brief', '--project', 'Engineering', '--since', '30d']);
    assert.equal(briefRes.code, 0);
    assert.ok(briefRes.stdout.includes('project: Engineering'));
    assert.ok(briefRes.stdout.includes('Ship CLI'));
  });

  it('supports cockpit and resume with injected spawn and help text', async () => {
    assert.equal(isReadOnlyCommand(['cockpit']), false);
    assert.equal(isReadOnlyCommand(['cockpit'], { snapshot: true }), true);
    assert.equal(isReadOnlyCommand(['chat', 'sess-1']), false);
    assert.equal(isReadOnlyCommand(['resume', 'sess-1']), true);

    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    db.prepare("INSERT INTO projects (name, category) VALUES ('Engineering', 'Work')").run();
    createSession(db, {
      id: 'sess-claude',
      title: 'Resumable Claude',
      engine: 'claude',
      project: 'Engineering',
      now,
    });
    setCliId(db, 'sess-claude', 'cli-77');

    createSession(db, {
      id: 'sess-codex',
      title: 'Non-resumable Codex',
      engine: 'codex',
      project: 'Engineering',
      now,
    });

    // help includes cockpit and resume
    const helpRes = await invoke(db, ['--help']);
    assert.equal(helpRes.code, 0);
    assert.ok(helpRes.stdout.includes('cockpit'));
    assert.ok(helpRes.stdout.includes('resume <id>'));

    // resume missing id / not found / not resumable
    const resUsage = await invoke(db, ['resume']);
    assert.equal(resUsage.code, 1);
    assert.ok(resUsage.stderr.includes('Usage: relie resume <id>'));

    const resMissing = await invoke(db, ['resume', 'nope']);
    assert.equal(resMissing.code, 1);
    assert.ok(resMissing.stderr.includes('Session not found'));

    const { spawn: spawnNotResumable, calls: noCalls } = makeFakeSpawn(0);
    const resNonResumable = await invoke(db, ['resume', 'sess-codex'], { spawn: spawnNotResumable });
    assert.equal(resNonResumable.code, 1);
    assert.ok(resNonResumable.stderr.includes('Cannot resume'));
    assert.equal(noCalls.length, 0);

    // resume valid claude session
    const { spawn: spawnResume, calls: resumeCalls } = makeFakeSpawn(0);
    const resOk = await invoke(db, ['resume', 'sess-claude'], { spawn: spawnResume });
    assert.equal(resOk.code, 0);
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0].cmd, 'claude');
    assert.deepEqual(resumeCalls[0].args, ['--resume', 'cli-77']);

    // cockpit with fake stdin/stdout/spawn
    const stdin = new PassThrough();
    const stdout = makeStream();
    const stderr = makeStream();
    const { spawn: spawnCockpit, calls: cockpitCalls } = makeFakeSpawn(0);
    const cockpitPromise = runCli(['cockpit', '--tab', 'sessions'], {
      db,
      seenFile: null,
      stdin,
      stdout,
      stderr,
      spawn: spawnCockpit,
    });
    const tick = () => new Promise((r) => setTimeout(r, 15));
    await tick();
    stdin.write('\x1b[B');
    await tick();
    stdin.write('R');
    await tick();
    stdin.write('q');
    const cockpitCode = await cockpitPromise;
    assert.equal(cockpitCode, 0);
    assert.equal(stderr.toString(), '');
    assert.equal(cockpitCalls.length, 1);
    assert.deepEqual(cockpitCalls[0].args, ['--resume', 'cli-77']);

    // cockpit --snapshot [--tab sessions|goals] ('board' still accepted)
    const snapDefault = await invoke(db, ['cockpit', '--snapshot']);
    assert.equal(snapDefault.code, 0);
    assert.ok(snapDefault.stdout.includes('Relie Cockpit'));

    const snapGoals = await invoke(db, ['cockpit', '--snapshot', '--tab', 'goals']);
    assert.equal(snapGoals.code, 0);
    assert.ok(snapGoals.stdout.includes('[1: Goals]'));
    const snapBoard = await invoke(db, ['cockpit', '--snapshot', '--tab', 'board']);
    assert.equal(snapBoard.code, 0);
    assert.ok(snapBoard.stdout.includes('[1: Goals]'));

    const snapInvalid = await invoke(db, ['cockpit', '--snapshot', '--tab', 'unknown']);
    assert.equal(snapInvalid.code, 1);
    assert.ok(snapInvalid.stderr.includes('Invalid tab'));
  });

  it('runs bin/relie.mjs against a file DB via --db and --workspace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-cli-test-'));
    try {
      const dbFile = join(dir, 'relie.db');
      const fileDb = new DatabaseSync(dbFile);
      fileDb.exec(SCHEMA_SQL);
      fileDb.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      addGoal(fileDb, { project: 'relie', title: 'CLI binary test', now: new Date().toISOString() });
      fileDb.close();

      const binPath = resolve(process.cwd(), 'bin', 'relie.mjs');
      const outDb = execFileSync(
        process.execPath,
        ['--no-warnings', binPath, 'brief', '--project', 'relie', '--db', dbFile],
        { encoding: 'utf8' },
      );
      assert.ok(outDb.includes('CLI binary test'), outDb);

      const outWs = execFileSync(
        process.execPath,
        ['--no-warnings', binPath, 'goal', 'list', '--workspace', dir, '--json'],
        { encoding: 'utf8' },
      );
      const goals = JSON.parse(outWs);
      assert.equal(goals.length, 1);
      assert.equal(goals[0].title, 'CLI binary test');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('chat session controls and approvals', () => {
  const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

  it('parses /stop, /close, /queue, /goal, and /approvals while passing skills through', () => {
    assert.deepEqual(parseChatCommand('/stop'), { type: 'stop' });
    assert.deepEqual(parseChatCommand('/close'), { type: 'close' });
    assert.deepEqual(parseChatCommand('/queue'), { type: 'queue-list' });
    assert.deepEqual(parseChatCommand('/queue list'), { type: 'queue-list' });
    assert.deepEqual(parseChatCommand('/queue rm 2'), { type: 'queue-remove', index: 2 });
    assert.deepEqual(parseChatCommand('/queue check the tests'), { type: 'queue-add', prompt: 'check the tests' });
    assert.deepEqual(parseChatCommand('/goal'), { type: 'goal-show' });
    assert.deepEqual(parseChatCommand('/goal 42'), { type: 'goal-set', goalId: 42 });
    assert.deepEqual(parseChatCommand('/goal #7'), { type: 'goal-set', goalId: 7 });
    assert.deepEqual(parseChatCommand('/goal none'), { type: 'goal-set', goalId: null });
    assert.deepEqual(parseChatCommand('/goal abc'), { type: 'goal-usage' });
    assert.deepEqual(parseChatCommand('/approvals'), { type: 'approvals' });
    assert.equal(parseChatCommand('/brief'), null);
    assert.equal(parseChatCommand('hello world'), null);
  });

  it('renders queued prompts, pending approval banner, and approvalMode panel', () => {
    const base = renderChat({
      session: { id: 's1', title: 'Chat', engine: 'claude', status: 'running', project: 'Relie' },
      turns: [{ role: 'user', text: 'hi' }],
      queue: ['next step', { prompt: 'then verify' }],
      approvals: [{ id: 'apr-1', sessionId: 's1', tool: 'Bash', summary: 'Run tests' }],
      width: 80,
      height: 24,
    });
    const plainBase = stripAnsi(base);
    assert.match(plainBase, /queued \[0\] next step/);
    assert.match(plainBase, /queued \[1\] then verify/);
    assert.match(plainBase, /\[APPROVE\] 1 pending: Run tests \(Ctrl\+A\)/);

    const panel = renderChat({
      session: { id: 's1', title: 'Chat', engine: 'claude', status: 'running' },
      approvals: [{ id: 'apr-1', sessionId: 's1', tool: 'Bash', summary: 'Run tests' }],
      approvalState: { cursor: 0 },
      approvalMode: true,
      width: 80,
      height: 24,
    });
    const plainPanel = stripAnsi(panel);
    assert.match(plainPanel, /Pending Approvals \(1\)/);
    assert.match(plainPanel, /a\/y allow/);
  });

  it('wires /stop, /close, /queue, /goal <id>, and pending approvals in runChat', async () => {
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-chat', title: 'Live Chat', engine: 'claude', project: 'Engineering', now });
    addTurn(db, { session: 'sess-chat', role: 'user', text: 'Start', now });

    const calls = [];
    let queue = ['queued one', 'queued two'];
    let approvals = [
      { id: 'apr-other', sessionId: 'other-session', tool: 'Bash', summary: 'Ignore me' },
      { id: 'apr-1', sessionId: 'sess-chat', tool: 'Bash', summary: 'Run tests' },
      {
        id: 'apr-2',
        sessionId: 'sess-chat',
        tool: 'AskUserQuestion',
        questions: [
          {
            header: 'Mode',
            question: 'Which mode?',
            options: [{ label: 'Fast' }, { label: 'Thorough' }],
          },
        ],
      },
    ];

    const api = {
      available: () => true,
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      sendMessage: async (id, prompt) => {
        calls.push({ op: 'sendMessage', id, prompt });
      },
      stopSession: async (id) => {
        calls.push({ op: 'stopSession', id });
      },
      closeSession: async (id) => {
        calls.push({ op: 'closeSession', id });
      },
      getQueue: async (id) => {
        calls.push({ op: 'getQueue', id });
        return queue;
      },
      removeQueueItem: async (id, index) => {
        calls.push({ op: 'removeQueueItem', id, index });
        queue = queue.filter((_, i) => i !== index);
        return queue;
      },
      setSessionGoal: async (id, goalId) => {
        calls.push({ op: 'setSessionGoal', id, goalId });
      },
      listApprovals: async () => {
        calls.push({ op: 'listApprovals' });
        return approvals;
      },
      answerApproval: async (id, payload) => {
        calls.push({ op: 'answerApproval', id, payload });
        approvals = approvals.filter((a) => a.id !== id);
      },
    };

    const stdin = new PassThrough();
    const stdout = makeStream();
    stdout.columns = 90;
    stdout.rows = 24;

    const tick = () => new Promise((r) => setTimeout(r, 20));
    const typeLine = async (line) => {
      stdin.write(line);
      await tick();
      stdin.write('\r');
      await tick();
    };

    const chatPromise = runChat({ db, id: 'sess-chat', api, stdin, stdout, refreshMs: 0 });
    await tick();

    await typeLine('/stop');
    await typeLine('/queue');
    await typeLine('/queue rm 0');
    await typeLine('/goal 42');
    await typeLine('/goal none');
    await typeLine('/brief');

    // Open approvals with Ctrl+A, approve apr-1 with 'a', then pick option '1' for apr-2
    stdin.write('\x01');
    await tick();
    stdin.write('a');
    await tick();
    stdin.write('1');
    await tick();

    await typeLine('/close');

    // Exit with Ctrl+C
    stdin.write('\x03');
    await chatPromise;

    assert.ok(calls.some((c) => c.op === 'stopSession' && c.id === 'sess-chat'));
    assert.ok(calls.some((c) => c.op === 'getQueue' && c.id === 'sess-chat'));
    assert.ok(calls.some((c) => c.op === 'removeQueueItem' && c.id === 'sess-chat' && c.index === 0));
    assert.ok(calls.some((c) => c.op === 'setSessionGoal' && c.id === 'sess-chat' && c.goalId === 42));
    assert.ok(calls.some((c) => c.op === 'setSessionGoal' && c.id === 'sess-chat' && c.goalId === null));
    assert.ok(calls.some((c) => c.op === 'sendMessage' && c.id === 'sess-chat' && c.prompt === '/brief'));
    assert.ok(
      calls.some(
        (c) =>
          c.op === 'answerApproval' &&
          c.id === 'apr-1' &&
          c.payload.allow === true &&
          c.payload.answers === null,
      ),
    );
    assert.ok(
      calls.some(
        (c) =>
          c.op === 'answerApproval' &&
          c.id === 'apr-2' &&
          c.payload.allow === true &&
          c.payload.answers['Which mode?'] === 'Fast',
      ),
    );
    assert.ok(calls.some((c) => c.op === 'closeSession' && c.id === 'sess-chat'));

    const output = stripAnsi(stdout.toString());
    assert.match(output, /Queue \(2 next/);
    assert.match(output, /queued \[1\] queued two/);
    assert.match(output, /goal #42/);
    assert.match(output, /\(closed\)/);
  });

  it('queues prompts via /queue <message> and displays them immediately', async () => {
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-q', title: 'Queue Chat', engine: 'claude', project: 'Engineering', now });
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = 'sess-q'").run();

    const queue = [];
    const sent = [];
    const api = {
      available: () => true,
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      listApprovals: async () => [],
      getQueue: async () => [...queue],
      sendMessage: async (id, prompt, opts) => {
        sent.push({ id, prompt, opts });
        queue.push(prompt);
        return { ok: true, id };
      },
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = '';
    stdout.on('data', (c) => (out += c.toString('utf8')));
    stdout.columns = 100;
    stdout.rows = 24;

    const chatPromise = runChat({ db, id: 'sess-q', api, stdin, stdout, refreshMs: 0, spinnerMs: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 10));
    await tick();

    for (const ch of '/queue run tests next') {
      stdin.write(ch);
    }
    stdin.write('\r');
    await tick();

    stdin.write('\x03');
    await chatPromise;

    assert.deepEqual(sent, [{ id: 'sess-q', prompt: 'run tests next', opts: { queue: true } }]);
    const plain = stripAnsi(out);
    assert.match(plain, /Queue \(1 next/);
    assert.match(plain, /queued \[0\] run tests next/);
  });
});

describe('CLI batch and step commands', () => {
  it('supports batch list, show, start, merge/cancel/resolve, review, fix, and step approve/dismiss', async () => {
    assert.equal(isReadOnlyCommand(['batch', 'list']), true);
    assert.equal(isReadOnlyCommand(['batch', 'show', '1']), true);
    assert.equal(isReadOnlyCommand(['batch', 'start']), false);
    assert.equal(isReadOnlyCommand(['batch', 'merge', '1']), false);
    assert.equal(isReadOnlyCommand(['batch', 'cancel', '1']), false);
    assert.equal(isReadOnlyCommand(['batch', 'resolve', '1']), false);
    assert.equal(isReadOnlyCommand(['batch', 'review', '1']), false);
    assert.equal(isReadOnlyCommand(['batch', 'fix', '1']), false);
    assert.equal(isReadOnlyCommand(['step', 'approve', '1']), false);
    assert.equal(isReadOnlyCommand(['step', 'dismiss', '1']), false);

    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    const goalId = addGoal(db, { project: 'Engineering', title: 'Batch CLI', now });
    const otherGoalId = addGoal(db, { project: 'Engineering', title: 'Empty goal', now });
    createSession(db, {
      id: 'sess-b',
      title: 'Plan batch',
      engine: 'claude',
      project: 'Engineering',
      now,
    });

    db.prepare(
      `INSERT INTO batches (id, goal_id, source_session_id, title, project, base_branch, integration_branch, status, max_concurrency, created_at, updated_at)
       VALUES (10, ?1, 'sess-b', 'Goal batch', 'Engineering', 'main', 'relie/goal-1-b10', 'completed', 3, ?2, ?2)`,
    ).run(goalId, now);
    db.prepare(
      `INSERT INTO batch_tasks (id, batch_id, ord, wave, title, prompt, engine, status, created_at, updated_at)
       VALUES (100, 10, 0, 1, 'Worker A', 'Do A', 'claude', 'merged', ?1, ?1)`,
    ).run(now);
    db.prepare(
      `INSERT INTO batch_reviews (id, batch_id, round, profile, status, verdict, summary, created_at, updated_at)
       VALUES (200, 10, 1, 'two-stage', 'completed', 'approve', 'Looks good', ?1, ?1)`,
    ).run(now);

    // batch list [--goal N]
    const listText = await invoke(db, ['batch', 'list']);
    assert.equal(listText.code, 0);
    assert.ok(listText.stdout.includes('#10 [completed]'));
    assert.ok(listText.stdout.includes('1/1 (100%)'));

    const listJson = await invoke(db, ['batch', 'list', '--goal', String(goalId), '--json']);
    assert.equal(listJson.code, 0);
    const listed = JSON.parse(listJson.stdout);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 10);

    const listEmpty = await invoke(db, ['batch', 'list', '--goal', String(otherGoalId)]);
    assert.equal(listEmpty.code, 0);
    assert.equal(listEmpty.stdout, '(no batches)\n');

    // batch show <id>
    const showText = await invoke(db, ['batch', 'show', '10']);
    assert.equal(showText.code, 0);
    assert.ok(showText.stdout.includes('id: #10'));
    assert.ok(showText.stdout.includes('Worker A'));
    assert.ok(showText.stdout.includes('Looks good'));

    const showJson = await invoke(db, ['batch', 'show', '10', '--json']);
    assert.equal(showJson.code, 0);
    const shown = JSON.parse(showJson.stdout);
    assert.equal(shown.tasks.length, 1);
    assert.equal(shown.reviews.length, 1);

    const showMissing = await invoke(db, ['batch', 'show', '999']);
    assert.equal(showMissing.code, 1);
    assert.ok(showMissing.stderr.includes('Batch #999 not found'));

    // Seed step proposals for batch start and step approve/dismiss
    db.prepare(
      "INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES ('sess-b', '[Wave 1] Implement args', ?1, ?2, 'step')",
    ).run(now, goalId);
    db.prepare(
      "INSERT INTO proposals (session_id, text, created_at, goal_id, kind) VALUES ('sess-b', '[Wave 2] Add tests', ?1, ?2, 'step')",
    ).run(now, goalId);

    // Relie Desktop is never required: with no secrets/api.json (or a stale one) the standalone
    // engine answers, so errors come from relie.db, not "desktop is not running".
    const ws = mkdtempSync(join(tmpdir(), 'relie-cli-down-'));
    try {
      const downMerge = await invoke(db, ['batch', 'merge', '9999'], { cwd: ws });
      assert.equal(downMerge.code, 1);
      assert.match(downMerge.stderr, /Batch #9999 not found/);
      assert.doesNotMatch(downMerge.stderr, /desktop|not reachable|port/i);

      mkdirSync(join(ws, 'secrets'), { recursive: true });
      writeFileSync(join(ws, 'secrets', 'api.json'), JSON.stringify({ port: 1, token: 'stale' }));
      const staleCancel = await invoke(db, ['batch', 'cancel', '9999'], { cwd: ws });
      assert.equal(staleCancel.code, 1);
      assert.match(staleCancel.stderr, /Batch #9999 not found/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }

    // Standalone work runs in this process: the CLI waits for it before closing relie.db.
    {
      let idleCalls = 0;
      const localApi = {
        isStandalone: true,
        startReview: async () => ({ ok: true }),
        whenIdle: async () => {
          idleCalls += 1;
        },
      };
      const res = await invoke(db, ['batch', 'review', '10'], { api: localApi });
      assert.equal(res.code, 0);
      assert.equal(idleCalls, 1);
      assert.match(res.stdout, /Started review for batch #10/);
      assert.match(res.stdout, /Finished\./);
    }

    // Mock desktop API for mutating batch & step commands
    const calls = [];
    const api = {
      available: () => true,
      startBatch: async (req) => {
        calls.push({ op: 'startBatch', req });
        return { batch: { id: 11, goalId: req.goalId, status: 'running', maxConcurrency: req.maxConcurrency } };
      },
      mergeBatch: async (id) => {
        calls.push({ op: 'mergeBatch', id });
        return { ok: true, id };
      },
      cancelBatch: async (id) => {
        calls.push({ op: 'cancelBatch', id });
        return { ok: true, id };
      },
      resolveBatch: async (id) => {
        calls.push({ op: 'resolveBatch', id });
        return { ok: true, id };
      },
      setBatchFinish: async (id, finish) => {
        calls.push({ op: 'setBatchFinish', id, finish });
        return { ok: true, id, finish };
      },
      restackBatch: async (id) => {
        calls.push({ op: 'restackBatch', id });
        return { ok: true, id, layers: [{ wave: 1, branch: 'feat-w1', base: 'main', prUrl: 'https://example/pr/1', prState: 'OPEN' }] };
      },
      startReview: async (id, opts) => {
        calls.push({ op: 'startReview', id, opts });
        return { ok: true, reviewId: 201 };
      },
      fixWave: async (id, reviewId) => {
        calls.push({ op: 'fixWave', id, reviewId });
        return { ok: true, batchId: id, reviewId };
      },
      approveProposal: async (id) => {
        calls.push({ op: 'approveProposal', id });
        return { ok: true, session: 'sess-new' };
      },
      dismissProposal: async (id) => {
        calls.push({ op: 'dismissProposal', id });
        return { ok: true };
      },
    };

    // batch start --goal N [--concurrency 3]
    const startNoSteps = await invoke(db, ['batch', 'start', '--goal', String(otherGoalId)], { api });
    assert.equal(startNoSteps.code, 1);
    assert.ok(startNoSteps.stderr.includes('no open step proposals'));

    const startRes = await invoke(
      db,
      ['batch', 'start', '--goal', String(goalId), '--concurrency', '2', '--json'],
      { api },
    );
    assert.equal(startRes.code, 0);
    const started = JSON.parse(startRes.stdout);
    assert.equal(started.id, 11);
    assert.equal(calls[0].op, 'startBatch');
    assert.equal(calls[0].req.goalId, goalId);
    assert.equal(calls[0].req.maxConcurrency, 2);
    assert.equal(calls[0].req.tasks.length, 2);
    assert.equal(calls[0].req.tasks[0].wave, 1);
    assert.equal(calls[0].req.tasks[1].wave, 2);
    assert.ok(calls[0].req.tasks.every((t) => t.model === undefined));

    // batch start --engine/--model: every task runs with the chosen agent and model
    const pickRes = await invoke(
      db,
      ['batch', 'start', '--goal', String(goalId), '--engine', 'agy', '--model', 'gemini-pro'],
      { api },
    );
    assert.equal(pickRes.code, 0);
    const picked = calls.filter((c) => c.op === 'startBatch').at(-1).req;
    assert.ok(picked.tasks.every((t) => t.engine === 'agy' && t.model === 'gemini-pro'));

    const badEngine = await invoke(db, ['batch', 'start', '--goal', String(goalId), '--engine', 'gpt'], { api });
    assert.equal(badEngine.code, 1);
    assert.ok(badEngine.stderr.includes('Invalid engine'));

    // batch merge|cancel|resolve
    const mergeRes = await invoke(db, ['batch', 'merge', '10'], { api });
    assert.equal(mergeRes.code, 0);
    assert.ok(mergeRes.stdout.includes('Merged batch #10'));

    const cancelRes = await invoke(db, ['batch', 'cancel', '10', '--json'], { api });
    assert.equal(cancelRes.code, 0);
    assert.equal(JSON.parse(cancelRes.stdout).ok, true);

    const resolveRes = await invoke(db, ['batch', 'resolve', '10'], { api });
    assert.equal(resolveRes.code, 0);
    assert.ok(resolveRes.stdout.includes('Launched resolver for batch #10'));

    // batch finish <id> merge|pr|stack
    const finishStack = await invoke(db, ['batch', 'finish', '10', 'stack'], { api });
    assert.equal(finishStack.code, 0);
    assert.match(finishStack.stdout, /stacked pull requests/i);
    assert.deepEqual(calls.at(-1), { op: 'setBatchFinish', id: 10, finish: 'stack' });

    const finishPr = await invoke(db, ['batch', 'finish', '10', 'pr', '--json'], { api });
    assert.equal(finishPr.code, 0);
    assert.equal(JSON.parse(finishPr.stdout).finish, 'pr');

    const finishBad = await invoke(db, ['batch', 'finish', '10', 'bogus'], { api });
    assert.equal(finishBad.code, 1);
    assert.match(finishBad.stderr, /merge\|pr\|stack/);

    // batch restack <id>
    const restackText = await invoke(db, ['batch', 'restack', '10'], { api });
    assert.equal(restackText.code, 0);
    assert.match(restackText.stdout, /Restacked batch #10 \(1 layer\(s\)\)/);
    assert.deepEqual(calls.at(-1), { op: 'restackBatch', id: 10 });

    const restackJson = await invoke(db, ['batch', 'restack', '10', '--json'], { api });
    assert.equal(restackJson.code, 0);
    assert.equal(JSON.parse(restackJson.stdout).layers.length, 1);

    const restackMissing = await invoke(db, ['batch', 'restack'], { api });
    assert.equal(restackMissing.code, 1);
    assert.match(restackMissing.stderr, /batch restack <id>/);

    // batch review <id> [--profile]
    const revRes = await invoke(db, ['batch', 'review', '10', '--profile', 'security'], { api });
    assert.equal(revRes.code, 0);
    assert.ok(revRes.stdout.includes('Started review for batch #10 (profile: security)'));
    assert.deepEqual(calls.find((c) => c.op === 'startReview').opts, { profile: 'security' });

    // batch fix <id> [--review N]
    const fixRes = await invoke(db, ['batch', 'fix', '10', '--review', '200', '--json'], { api });
    assert.equal(fixRes.code, 0);
    assert.equal(JSON.parse(fixRes.stdout).reviewId, 200);
    assert.equal(calls.find((c) => c.op === 'fixWave').reviewId, 200);

    // step approve|dismiss <id>
    const appRes = await invoke(db, ['step', 'approve', '1'], { api });
    assert.equal(appRes.code, 0);
    assert.ok(appRes.stdout.includes('Approved step #1 (session sess-new)'));

    const disRes = await invoke(db, ['step', 'dismiss', '2', '--json'], { api });
    assert.equal(disRes.code, 0);
    assert.equal(JSON.parse(disRes.stdout).ok, true);
  });
});

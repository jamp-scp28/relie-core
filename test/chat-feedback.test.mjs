import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { SPINNER_FRAMES, reconcilePendingTurns, renderChat, runChat } from '../src/app/chat.mjs';
import { emptyInput, renderInputLines } from '../src/app/input.mjs';
import { openDb, SUPPORTED_SCHEMA } from '../src/infra/db/mod.mjs';
import { addTurn, createSession } from '../src/infra/db/sessions.mjs';
import { createFixture, SCHEMA_SQL } from './fixtures/schema.mjs';

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

function makeCaptureStream(columns = 90, rows = 24) {
  const frames = [];
  return {
    columns,
    rows,
    isTTY: false,
    write(chunk) {
      frames.push(String(chunk));
    },
    frames,
    lastPlain() {
      return stripAnsi(frames.at(-1) ?? '');
    },
    allPlain() {
      return stripAnsi(frames.join('\n'));
    },
  };
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

describe('chat immediate running feedback', () => {
  it('reconcilePendingTurns dedupes optimistic user turns against DB turns', () => {
    const base = [{ role: 'user', text: 'hello' }];
    const pending = [{ role: 'user', text: 'hello', afterIndex: 1 }];

    // Second identical message has not hit DB yet -> keep optimistic turn.
    const beforeDb = reconcilePendingTurns(base, pending);
    assert.equal(beforeDb.pending.length, 1);
    assert.equal(beforeDb.turns.length, 2);

    // Once DB has the second message, optimistic turn is deduped.
    const afterDb = reconcilePendingTurns([...base, { role: 'user', text: 'hello' }], pending);
    assert.equal(afterDb.pending.length, 0);
    assert.equal(afterDb.turns.length, 2);
  });

  it('renderChat shows ● running header and animated Running… footer while starting', () => {
    const frame0 = stripAnsi(
      renderChat({
        session: { id: 's1', title: 'Chat', engine: 'claude', status: 'waiting', project: 'Engineering' },
        turns: [{ role: 'user', text: 'ping' }],
        starting: true,
        spinnerIndex: 0,
        width: 80,
        height: 20,
      }),
    );
    assert.match(frame0, /● running/);
    assert.match(frame0, new RegExp(`${SPINNER_FRAMES[0]} Running…`));

    const frame1 = stripAnsi(
      renderChat({
        session: { id: 's1', title: 'Chat', engine: 'claude', status: 'waiting', project: 'Engineering' },
        turns: [{ role: 'user', text: 'ping' }],
        starting: true,
        spinnerIndex: 1,
        width: 80,
        height: 20,
      }),
    );
    assert.match(frame1, new RegExp(`${SPINNER_FRAMES[1]} Running…`));
  });

  it('shows optimistic user turn, ● running, and animated spinner immediately and dedupes on DB sync', async () => {
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-fb', title: 'Feedback Chat', engine: 'claude', project: 'Engineering', now });
    addTurn(db, { session: 'sess-fb', role: 'user', text: 'Initial', now });

    let resolveSend;
    const api = {
      available: () => true,
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      listApprovals: async () => [],
      sendMessage: async (id, prompt) => {
        await new Promise((r) => {
          resolveSend = r;
        });
        addTurn(db, { session: id, role: 'user', text: prompt, now: '2026-12-01T10:00:01.000Z' });
        db.prepare(`UPDATE sessions SET status = 'running' WHERE id = ?`).run(id);
      },
    };

    const stdin = new PassThrough();
    const stdout = makeCaptureStream();
    const chatPromise = runChat({
      db,
      id: 'sess-fb',
      api,
      stdin,
      stdout,
      refreshMs: 500,
      activeRefreshMs: 25,
      spinnerMs: 20,
    });

    await delay(15);
    stdin.write('Hello optimistic');
    await delay(15);
    stdin.write('\r');
    await delay(10);

    // Immediately after submit (before sendMessage resolves):
    const immediate = stdout.lastPlain();
    assert.match(immediate, /● running/);
    assert.match(immediate, /Hello optimistic/);
    assert.match(immediate, /Running…/);

    // Wait for spinner to advance at least one frame while still starting.
    await delay(55);
    const allWhileStarting = stdout.allPlain();
    assert.ok(
      allWhileStarting.includes(`${SPINNER_FRAMES[1]} Running…`) ||
        allWhileStarting.includes(`${SPINNER_FRAMES[2]} Running…`),
      'expected spinner frame to animate while starting',
    );

    // Now resolve sendMessage (which writes user turn to DB and sets status=running).
    resolveSend();
    await delay(30);

    const afterSync = stdout.lastPlain();
    assert.match(afterSync, /● running/);
    const occurrences = afterSync.match(/Hello optimistic/g) ?? [];
    assert.equal(occurrences.length, 1, `expected deduped user turn, got:\n${afterSync}`);

    // Now simulate assistant reply finishing and session returning to waiting.
    addTurn(db, { session: 'sess-fb', role: 'assistant', text: 'All done!', now: '2026-12-01T10:00:02.000Z' });
    db.prepare(`UPDATE sessions SET status = 'waiting' WHERE id = ?`).run('sess-fb');
    await delay(60);

    const afterDone = stdout.lastPlain();
    assert.match(afterDone, /\(waiting\)/);
    assert.match(afterDone, /All done!/);
    assert.doesNotMatch(afterDone, /Running…/);

    stdin.write('\x03');
    await chatPromise;
  });

  it('restores input and removes optimistic turn if sendMessage fails', async () => {
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-err', title: 'Error Chat', engine: 'claude', project: 'Engineering', now });

    const api = {
      available: () => true,
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      listApprovals: async () => [],
      sendMessage: async () => {
        await delay(20);
        throw new Error('boom');
      },
    };

    const stdin = new PassThrough();
    const stdout = makeCaptureStream();
    const chatPromise = runChat({
      db,
      id: 'sess-err',
      api,
      stdin,
      stdout,
      refreshMs: 0,
      spinnerMs: 20,
    });

    await delay(15);
    stdin.write('Will fail');
    await delay(15);
    stdin.write('\r');
    await delay(50);

    const last = stdout.lastPlain();
    assert.match(last, /Not sent: boom/);
    assert.match(last, /\(idle\)/);
    assert.doesNotMatch(last, /Running…/);
    assert.match(last, /› Will fail/);

    stdin.write('\x03');
    await chatPromise;
  });

  it('polls faster while active than when idle', async () => {
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-poll', title: 'Fast Poll', engine: 'claude', project: 'Engineering', now });

    const api = {
      available: () => true,
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      listApprovals: async () => [],
      sendMessage: async () => {},
    };

    const stdin = new PassThrough();
    const stdout = makeCaptureStream();
    // Idle refresh is 5000ms, active refresh is 25ms.
    const chatPromise = runChat({
      db,
      id: 'sess-poll',
      api,
      stdin,
      stdout,
      refreshMs: 5000,
      activeRefreshMs: 25,
      spinnerMs: 0,
    });

    await delay(15);
    stdin.write('Ping');
    await delay(15);
    stdin.write('\r');
    await delay(20);

    // External DB update arrives while active; should be picked up well before 5000ms.
    addTurn(db, { session: 'sess-poll', role: 'user', text: 'Ping', now: '2026-12-01T10:00:01.000Z' });
    addTurn(db, { session: 'sess-poll', role: 'assistant', text: 'Fast reply!', now: '2026-12-01T10:00:02.000Z' });
    db.prepare(`UPDATE sessions SET status = 'waiting' WHERE id = ?`).run('sess-poll');

    await delay(80);
    assert.match(stdout.lastPlain(), /Fast reply!/);

    stdin.write('\x03');
    await chatPromise;
  });

  it('exits quickly on Esc with 50ms escapeCodeTimeout and handles raw \\x1b keypresses', async () => {
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-esc', title: 'Esc Chat', engine: 'claude', project: 'Engineering', now });

    // 1. Raw \x1b byte through PassThrough stream triggers escape within ~50ms (far below 500ms default).
    const stdin1 = new PassThrough();
    const stdout1 = makeCaptureStream();
    const chat1 = runChat({ db, id: 'sess-esc', stdin: stdin1, stdout: stdout1, refreshMs: 0 });
    await delay(15);
    const t0 = Date.now();
    stdin1.write('\x1b');
    await chat1;
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 250, `expected Esc to exit in <250ms, took ${elapsed}ms`);

    // 2. Direct raw '\x1b' keypress event without key.name === 'escape' cancels non-empty input, then exits when empty.
    const stdin2 = new PassThrough();
    const stdout2 = makeCaptureStream();
    const chat2 = runChat({ db, id: 'sess-esc', stdin: stdin2, stdout: stdout2, refreshMs: 0 });
    await delay(15);
    stdin2.write('draft');
    await delay(15);
    stdin2.emit('keypress', '\x1b', { sequence: '\x1b' });
    await delay(15);
    assert.doesNotMatch(stdout2.lastPlain(), /draft/);
    stdin2.emit('keypress', '\x1b', { sequence: '\x1b' });
    await chat2;
  });

  it('falls back to standalone API when workspace has no api.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-chat-standalone-'));
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-sa', title: 'Standalone Chat', engine: 'claude', project: 'Engineering', now });

    try {
      const stdin = new PassThrough();
      const stdout = makeCaptureStream();
      const chatPromise = runChat({
        db,
        id: 'sess-sa',
        workspace: dir,
        stdin,
        stdout,
        refreshMs: 0,
      });

      await delay(30);
      assert.doesNotMatch(stdout.lastPlain(), /Relie is not running/);

      stdin.write('\x03');
      await chatPromise;
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('polls approvals and gates idle DB refresh on getDataVersion when api.isStandalone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-chat-dv-'));
    const file = join(dir, 'relie.db');
    const reader = openDb(file, { readonly: false });
    const writer = openDb(file, { readonly: false });

    try {
      writer.exec(SCHEMA_SQL);
      writer.exec(`PRAGMA user_version = ${SUPPORTED_SCHEMA}`);
      const now = '2026-12-01T10:00:00.000Z';
      createSession(writer, { id: 'sess-dv', title: 'DataVersion Chat', engine: 'claude', project: 'Engineering', now });
      addTurn(writer, { session: 'sess-dv', role: 'user', text: 'First turn', now });

      let approvalPolls = 0;
      const api = {
        isStandalone: true,
        available: () => true,
        skills: async () => [],
        links: async () => [],
        plugins: async () => [],
        listApprovals: async () => {
          approvalPolls += 1;
          return [];
        },
      };

      const stdin = new PassThrough();
      const stdout = makeCaptureStream();
      const chatPromise = runChat({
        db: reader,
        id: 'sess-dv',
        api,
        stdin,
        stdout,
        refreshMs: 20,
        spinnerMs: 0,
      });

      await delay(75);
      const pollsAfterInit = approvalPolls;
      assert.ok(pollsAfterInit >= 1, `expected at least 1 approval poll, got ${pollsAfterInit}`);

      const framesWhileIdle = stdout.frames.length;
      await delay(65);
      assert.equal(stdout.frames.length, framesWhileIdle, 'expected no redraws when idle and data_version unchanged');
      assert.ok(approvalPolls > pollsAfterInit, 'expected approval polling to continue in standalone mode');

      // External connection commits a new turn -> data_version increments -> chat refreshes.
      addTurn(writer, { session: 'sess-dv', role: 'assistant', text: 'External reply!', now: '2026-12-01T10:00:05.000Z' });
      await delay(65);
      assert.match(stdout.lastPlain(), /External reply!/);

      stdin.write('\x03');
      await chatPromise;
    } finally {
      writer.close();
      reader.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renderChat shows background commands that outlive the turn, even when the session is idle', () => {
    const idle = stripAnsi(
      renderChat({
        session: { id: 's-bg', title: 'BG Chat', engine: 'claude', project: 'Relie', status: 'idle' },
        activity: { backgroundAgents: [{ id: 'cmd:t1', title: 'npm run build', kind: 'command' }] },
        width: 80,
        height: 16,
      }),
    );
    const lines = idle.split('\n');
    assert.match(lines[0], /BG Chat/);
    assert.match(lines[1], /^◌ 1 background task running: npm run build$/);
    assert.match(lines[2], /^─+/);

    const agents = stripAnsi(
      renderChat({
        session: { id: 's-bg', title: 'BG Chat', engine: 'claude', project: 'Relie', status: 'idle' },
        activity: { backgroundAgents: [{ id: 'a', title: 'Explore' }, { id: 'b', title: 'Review' }] },
        width: 80,
        height: 16,
      }),
    );
    assert.match(agents.split('\n')[1], /^◌ 2 agents running: Explore \+1$/);

    const none = stripAnsi(
      renderChat({
        session: { id: 's-bg', title: 'BG Chat', engine: 'claude', project: 'Relie', status: 'idle' },
        activity: { backgroundAgents: [] },
        width: 80,
        height: 16,
      }),
    );
    assert.match(none.split('\n')[1], /^─+/);
  });

  it('renderChat and runChat show ↳ activeStep under the header while running', async () => {
    const runningFrame = stripAnsi(
      renderChat({
        session: { id: 's-act', title: 'Activity Chat', engine: 'claude', project: 'Relie', status: 'running' },
        activity: { activeStep: 'Editing cockpit.mjs' },
        width: 80,
        height: 16,
      }),
    );
    const runningLines = runningFrame.split('\n');
    assert.match(runningLines[0], /Activity Chat .* ● running/);
    assert.match(runningLines[1], /^↳ Editing cockpit\.mjs$/);
    assert.match(runningLines[2], /^─+/);

    const idleFrame = stripAnsi(
      renderChat({
        session: { id: 's-act', title: 'Activity Chat', engine: 'claude', project: 'Relie', status: 'idle' },
        activity: { activeStep: 'Editing cockpit.mjs' },
        width: 80,
        height: 16,
      }),
    );
    assert.doesNotMatch(idleFrame, /↳ Editing cockpit\.mjs/);

    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-act', title: 'Live Step', engine: 'claude', project: 'Engineering', now });
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run('sess-act');

    let step = 'Reading files';
    const api = {
      available: () => true,
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      listApprovals: async () => [],
      getActivity: async () => ({ activeStep: step }),
    };

    const stdin = new PassThrough();
    const stdout = makeCaptureStream();
    const chatPromise = runChat({
      db,
      id: 'sess-act',
      api,
      stdin,
      stdout,
      refreshMs: 500,
      activeRefreshMs: 25,
      spinnerMs: 0,
    });

    await delay(30);
    assert.match(stdout.lastPlain(), /↳ Reading files/);

    step = 'Running tests';
    await delay(50);
    assert.match(stdout.lastPlain(), /↳ Running tests/);

    stdin.write('\x03');
    await chatPromise;
  });

  it('renders activity bullets, active step, and changed files in live running block and redraws on bullet updates', async () => {
    const frame = stripAnsi(
      renderChat({
        session: { id: 's-prog', title: 'Progress Chat', engine: 'claude', project: 'Relie', status: 'running' },
        turns: [{ role: 'user', text: 'Fix it' }],
        activity: {
          activeStep: 'Editing chat.mjs',
          bullets: ['Reading chat.mjs', 'Searching renderChat', 'Editing chat.mjs'],
          filesChanged: ['src/app/chat.mjs', 'src/app/input.mjs'],
        },
        width: 80,
        height: 20,
      }),
    );
    assert.match(frame, /↳ Editing chat\.mjs \(\+2 files\)/);
    assert.match(frame, /• Reading chat\.mjs/);
    assert.match(frame, /• Searching renderChat/);
    assert.match(frame, /  ↳ Editing chat\.mjs/);
    assert.match(frame, /files: chat\.mjs, input\.mjs/);

    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-bul', title: 'Bullets Live', engine: 'claude', project: 'Engineering', now });
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run('sess-bul');

    let bullets = ['Reading chat.mjs'];
    const api = {
      available: () => true,
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      listApprovals: async () => [],
      getActivity: async () => ({ activeStep: 'Working', bullets }),
    };

    const stdin = new PassThrough();
    const stdout = makeCaptureStream();
    const chatPromise = runChat({
      db,
      id: 'sess-bul',
      api,
      stdin,
      stdout,
      refreshMs: 500,
      activeRefreshMs: 25,
      spinnerMs: 0,
    });

    await delay(30);
    assert.match(stdout.lastPlain(), /• Reading chat\.mjs/);

    bullets = ['Reading chat.mjs', 'Running tests'];
    await delay(50);
    assert.match(stdout.lastPlain(), /• Running tests/);

    stdin.write('\x03');
    await chatPromise;
  });

  it('wraps chat input into multiple rows on long lines and newlines without overflowing terminal height', () => {
    const wrapped = renderInputLines(emptyInput('alpha beta gamma delta\nsecond line'), { width: 20 }).map(stripAnsi);
    assert.ok(wrapped.length >= 3, `expected >=3 wrapped rows, got ${JSON.stringify(wrapped)}`);
    assert.ok(wrapped[0].startsWith('› '));
    assert.ok(wrapped[1].startsWith('  '));
    assert.match(wrapped.at(-1), /second line/);

    const capped = renderInputLines(emptyInput('1\n2\n3\n4\n5\n6\n7\n8'), { width: 30, maxRows: 4 }).map(stripAnsi);
    assert.equal(capped.length, 4);
    assert.ok(capped[0].startsWith('↑ '));
    assert.match(capped[3], /8/);

    const chatFrame = stripAnsi(
      renderChat({
        session: { id: 's-wrap', title: 'Wrap Chat', engine: 'claude', project: 'Relie', status: 'waiting' },
        turns: [{ role: 'user', text: 'hi' }],
        input: emptyInput('first row of text\nsecond row of text\nthird row of text'),
        width: 40,
        height: 14,
      }),
    );
    const chatLines = chatFrame.split('\n');
    assert.equal(chatLines.length, 14);
    assert.match(chatFrame, /› first row of text/);
    assert.match(chatFrame, /  second row of text/);
    assert.match(chatFrame, /  third row of text/);
  });

  it('uses createScreen for TTY enter/leave and resize listener lifecycle', async () => {
    const db = createFixture();
    const now = '2026-12-01T10:00:00.000Z';
    createSession(db, { id: 'sess-tty', title: 'TTY Chat', engine: 'claude', project: 'Engineering', now });
    addTurn(db, { session: 'sess-tty', role: 'user', text: 'Hello', now });

    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.setRawMode = () => {};
    const stdout = new PassThrough();
    stdout.isTTY = true;
    stdout.columns = 90;
    stdout.rows = 24;
    let raw = '';
    stdout.on('data', (chunk) => {
      raw += String(chunk);
    });

    const chatPromise = runChat({
      db,
      id: 'sess-tty',
      api: { available: () => false },
      stdin,
      stdout,
      refreshMs: 0,
      spinnerMs: 0,
    });

    await delay(20);
    assert.ok(raw.includes('\x1b[?1049h\x1b[?25l'), 'expected enter() alt-screen sequence');
    assert.equal(stdout.listenerCount('resize'), 1);

    raw = '';
    stdout.emit('resize');
    assert.ok(raw.includes('\x1b[1;1H\x1b[2K'), 'expected resize to invalidate and redraw full frame');

    raw = '';
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
    await chatPromise;
    assert.ok(raw.includes('\x1b[?1049l\x1b[?25h'), 'expected leave() on quit');
    assert.equal(stdout.listenerCount('resize'), 0);
  });
});

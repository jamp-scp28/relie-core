import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { parseChatCommand, runChat } from '../src/app/chat.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { createFixture } from './fixtures/schema.mjs';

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

function exitChat(stdin) {
  for (let i = 0; i < 3; i += 1) {
    stdin.emit('keypress', '\x1b', { name: 'escape', sequence: '\x1b' });
  }
}

describe('chat /remember command', () => {
  it('parseChatCommand parses structured /remember with optional flags', () => {
    assert.deepEqual(parseChatCommand('/remember auth-flow: use JWT with 15m expiry'), {
      type: 'remember',
      key: 'auth-flow',
      content: 'use JWT with 15m expiry',
      project: null,
      repo: null,
      kind: null,
    });

    assert.deepEqual(parseChatCommand('/remember --project relie --repo relie-core --kind decision db-wal: enable WAL'), {
      type: 'remember',
      key: 'db-wal',
      content: 'enable WAL',
      project: 'relie',
      repo: 'relie-core',
      kind: 'decision',
    });

    assert.deepEqual(
      parseChatCommand('/remember --kind=fact --project="My Project" --repo=\'my-repo\' dev-url: http://localhost:3000'),
      {
        type: 'remember',
        key: 'dev-url',
        content: 'http://localhost:3000',
        project: 'My Project',
        repo: 'my-repo',
        kind: 'fact',
      },
    );
  });

  it('parseChatCommand returns null for freeform /remember text and usage for incomplete flags', () => {
    assert.equal(parseChatCommand('/remember always run tests before committing'), null);
    assert.equal(parseChatCommand('/remember the dev server runs on http://localhost:3000'), null);
    assert.deepEqual(parseChatCommand('/remember'), { type: 'remember-usage' });
    assert.deepEqual(parseChatCommand('/remember --project relie'), { type: 'remember-usage' });
    assert.deepEqual(parseChatCommand('/remember --project'), { type: 'remember-usage' });
  });

  it('includes /remember in builtin slash-command suggestions', async () => {
    const db = createFixture();
    createSession(db, {
      id: 'sess-rem-ac',
      title: 'Remember Autocomplete',
      engine: 'claude',
      project: 'Engineering',
      now: '2026-12-01T10:00:00.000Z',
    });

    const api = {
      available: () => true,
      skills: async () => [{ name: 'remember', description: 'Duplicate skill should be deduped.' }],
      links: async () => [],
      plugins: async () => [],
      listApprovals: async () => [],
    };

    const stdin = new PassThrough();
    const stdout = makeCaptureStream();
    const chatPromise = runChat({ db, id: 'sess-rem-ac', api, stdin, stdout, refreshMs: 500 });

    await delay(20);
    stdin.write('/rem');
    await delay(20);

    const frame = stdout.lastPlain();
    assert.match(frame, /remember/);
    assert.match(frame, /Save a memory/);

    exitChat(stdin);
    await chatPromise;
  });

  it('saves structured /remember directly via api.saveMemory defaulting to session project and repo', async () => {
    const db = createFixture();
    createSession(db, {
      id: 'sess-rem-1',
      title: 'Remember Direct',
      engine: 'claude',
      project: 'Engineering',
      now: '2026-12-01T10:00:00.000Z',
    });
    db.prepare('UPDATE sessions SET dirs = ?1 WHERE id = ?2').run(
      JSON.stringify(['C:\\Users\\jorge\\source\\repos\\relie-core']),
      'sess-rem-1',
    );

    const saved = [];
    const sent = [];
    const api = {
      available: () => true,
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      listApprovals: async () => [],
      saveMemory: async (payload) => {
        saved.push(payload);
        return { ok: true };
      },
      sendMessage: async (id, prompt) => {
        sent.push({ id, prompt });
      },
    };

    const stdin = new PassThrough();
    const stdout = makeCaptureStream();
    const chatPromise = runChat({ db, id: 'sess-rem-1', api, stdin, stdout, refreshMs: 500 });

    await delay(20);
    stdin.write('/remember auth-flow: use JWT');
    await delay(15);
    stdin.write('\r');
    await delay(30);

    assert.equal(sent.length, 0);
    assert.deepEqual(saved, [
      {
        key: 'auth-flow',
        content: 'use JWT',
        project: 'Engineering',
        repo: 'relie-core',
      },
    ]);
    assert.match(stdout.lastPlain(), /Saved memory: auth-flow/);

    // Explicit flags override session project/repo and include kind.
    stdin.write('/remember --project Platform --repo relie-web --kind decision cache: use Redis');
    await delay(15);
    stdin.write('\r');
    await delay(30);

    assert.equal(sent.length, 0);
    assert.deepEqual(saved[1], {
      key: 'cache',
      content: 'use Redis',
      project: 'Platform',
      repo: 'relie-web',
      kind: 'decision',
    });
    assert.match(stdout.lastPlain(), /Saved memory: cache/);

    exitChat(stdin);
    await chatPromise;
  });

  it('passes freeform /remember <text> through to api.sendMessage as a normal prompt', async () => {
    const db = createFixture();
    createSession(db, {
      id: 'sess-rem-free',
      title: 'Remember Freeform',
      engine: 'claude',
      project: 'Engineering',
      now: '2026-12-01T10:00:00.000Z',
    });

    const saved = [];
    const sent = [];
    const api = {
      available: () => true,
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      listApprovals: async () => [],
      saveMemory: async (payload) => {
        saved.push(payload);
      },
      sendMessage: async (id, prompt) => {
        sent.push({ id, prompt });
      },
    };

    const stdin = new PassThrough();
    const stdout = makeCaptureStream();
    const chatPromise = runChat({ db, id: 'sess-rem-free', api, stdin, stdout, refreshMs: 500 });

    await delay(20);
    stdin.write('/remember always run tests before pushing');
    await delay(15);
    stdin.write('\r');
    await delay(30);

    assert.equal(saved.length, 0);
    assert.deepEqual(sent, [{ id: 'sess-rem-free', prompt: '/remember always run tests before pushing' }]);

    exitChat(stdin);
    await chatPromise;
  });

  it('restores input and shows error status when api.saveMemory fails', async () => {
    const db = createFixture();
    createSession(db, {
      id: 'sess-rem-err',
      title: 'Remember Error',
      engine: 'claude',
      project: 'Engineering',
      now: '2026-12-01T10:00:00.000Z',
    });

    const api = {
      available: () => true,
      skills: async () => [],
      links: async () => [],
      plugins: async () => [],
      listApprovals: async () => [],
      saveMemory: async () => {
        throw new Error('disk full');
      },
    };

    const stdin = new PassThrough();
    const stdout = makeCaptureStream();
    const chatPromise = runChat({ db, id: 'sess-rem-err', api, stdin, stdout, refreshMs: 500 });

    await delay(20);
    stdin.write('/remember k1: v1');
    await delay(15);
    stdin.write('\r');
    await delay(30);

    const frame = stdout.lastPlain();
    assert.match(frame, /Command failed: disk full/);
    assert.match(frame, /\/remember k1: v1/);

    exitChat(stdin);
    await chatPromise;
  });
});

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { runChat } from '../src/app/chat.mjs';
import { runCockpit } from '../src/app/cockpit.mjs';
import { emptyInput, inputKey, renderInputLine } from '../src/app/input.mjs';
import {
  createPasteCollector,
  extractLocalImagePath,
  handleClipboardPaste,
  handlePastedText,
  insertAttachmentRef,
  OFFLOAD_PASTE_BYTES,
  OFFLOAD_PASTE_CHARS,
  shouldOffloadPaste,
} from '../src/app/paste.mjs';
import { createApi, RelieApiError } from '../src/infra/api.mjs';
import { createSession } from '../src/infra/db/sessions.mjs';
import { createStandaloneApi, saveWorkspaceAttachment } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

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
  };
}

describe('paste helpers (Relie parity)', () => {
  it('shouldOffloadPaste matches Relie char, byte, and cumulative thresholds', () => {
    assert.equal(shouldOffloadPaste(0, 'short paste'), false);
    assert.equal(shouldOffloadPaste(0, 'a'.repeat(OFFLOAD_PASTE_CHARS)), false);
    assert.equal(shouldOffloadPaste(0, 'a'.repeat(OFFLOAD_PASTE_CHARS + 1)), true);
    assert.equal(shouldOffloadPaste(29_500, 'a'.repeat(1_001)), true);
    assert.equal(shouldOffloadPaste(29_500, 'a'.repeat(400)), false);
    // Multi-byte UTF-8 exceeding OFFLOAD_PASTE_BYTES even if char count <= 30_000.
    const emoji = '🔥'.repeat(Math.ceil(OFFLOAD_PASTE_BYTES / 4) + 10);
    assert.equal(shouldOffloadPaste(0, emoji), true);
  });

  it('insertAttachmentRef adds clean leading/trailing spacing', () => {
    assert.equal(
      insertAttachmentRef('build the ui', '[image: downloads/attachments/a.png]'),
      'build the ui [image: downloads/attachments/a.png] ',
    );
    assert.equal(
      insertAttachmentRef('check logs ', '[image: downloads/attachments/b.png]'),
      'check logs [image: downloads/attachments/b.png] ',
    );
    assert.equal(
      insertAttachmentRef('', '[image: downloads/attachments/c.png]'),
      '[image: downloads/attachments/c.png] ',
    );
  });

  it('createPasteCollector buffers bracketed paste and normalizes newlines', () => {
    const collector = createPasteCollector();
    assert.deepEqual(collector.feed('a', { name: 'a' }), { type: 'key' });
    assert.deepEqual(collector.feed(undefined, { name: 'paste-start', sequence: '\x1b[200~' }), { type: 'buffering' });
    assert.equal(collector.isBuffering(), true);
    assert.deepEqual(collector.feed('line 1', { name: 'l' }), { type: 'buffering' });
    assert.deepEqual(collector.feed('\r', { name: 'return', sequence: '\r' }), { type: 'buffering' });
    assert.deepEqual(collector.feed('\n', { name: 'enter', sequence: '\n' }), { type: 'buffering' });
    assert.deepEqual(collector.feed('line 2', { name: 'l' }), { type: 'buffering' });
    const done = collector.feed(undefined, { name: 'paste-end', sequence: '\x1b[201~' });
    assert.deepEqual(done, { type: 'paste', text: 'line 1\nline 2' });
    assert.equal(collector.isBuffering(), false);
  });

  it('extractLocalImagePath detects quoted and unquoted image paths and ignores non-images', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'relie-paste-img-'));
    try {
      const pngPath = join(tmp, 'shot.png');
      const txtPath = join(tmp, 'notes.txt');
      writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      writeFileSync(txtPath, 'hello');

      assert.deepEqual(extractLocalImagePath(pngPath), { filePath: pngPath, ext: 'png' });
      assert.deepEqual(extractLocalImagePath(`"${pngPath}"`), { filePath: pngPath, ext: 'png' });
      assert.deepEqual(extractLocalImagePath(`'${pngPath}'`), { filePath: pngPath, ext: 'png' });
      assert.equal(extractLocalImagePath(txtPath), null);
      assert.equal(extractLocalImagePath(join(tmp, 'missing.png')), null);
      assert.equal(extractLocalImagePath('line 1\nline 2'), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('renderInputLine renders multiline text on a single line with ↵ markers', () => {
    const line = stripAnsi(renderInputLine(emptyInput('first\nsecond\nthird'), { width: 80 }));
    assert.equal(line.includes('\n'), false);
    assert.match(line, /first ↵ second ↵ third/);
  });

  it('inputKey inserts newline on Shift+Enter and Ctrl+J', () => {
    let st = emptyInput('hello');
    st = inputKey(st, '\r', { name: 'return', shift: true }).state;
    st = inputKey(st, 'w', { name: 'w' }).state;
    st = inputKey(st, undefined, { name: 'j', ctrl: true }).state;
    assert.equal(st.text, 'hello\nw\n');
  });
});

describe('attachment API & standalone storage', () => {
  it('createApi.attach sends raw bytes to POST /api/attachments?name=...', async () => {
    const calls = [];
    const api = createApi({
      access: { port: 4321, token: 'tok' },
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ path: 'downloads/attachments/pasted-1.png' }),
        };
      },
    });
    const payload = Buffer.from([1, 2, 3, 4]);
    const res = await api.attach('pasted-1.png', payload);
    assert.deepEqual(res, { path: 'downloads/attachments/pasted-1.png' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:4321/api/attachments?name=pasted-1.png');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers['content-type'], 'application/octet-stream');
    assert.equal(calls[0].init.headers['x-relie-token'], 'tok');
    assert.equal(calls[0].init.body, payload);
  });

  it('saveWorkspaceAttachment and standalone api.attach save collision-safe files and reject bad extensions', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-attach-ws-'));
    try {
      const db = createFixture();
      const api = createStandaloneApi({ db, workspace: ws });
      const r1 = await api.attach('pasted-1.png', Buffer.from([0x89, 0x50]));
      const r2 = await api.attach('pasted-1.png', Buffer.from([0x89, 0x51]));
      assert.equal(r1.path, 'downloads/attachments/pasted-1.png');
      assert.equal(r2.path, 'downloads/attachments/pasted-1-1.png');
      assert.equal(existsSync(join(ws, 'downloads', 'attachments', 'pasted-1.png')), true);
      assert.equal(existsSync(join(ws, 'downloads', 'attachments', 'pasted-1-1.png')), true);

      assert.throws(() => saveWorkspaceAttachment(ws, 'evil.exe', Buffer.from('x')), RelieApiError);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('handlePastedText & handleClipboardPaste', () => {
  it('offloads huge text to .md attachment and formats Relie reference', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-paste-huge-'));
    try {
      const huge = `${'x'.repeat(15_005)}\n${'y'.repeat(15_005)}`;
      const res = await handlePastedText({
        text: huge,
        currentText: 'Review this:',
        workspace: ws,
        now: () => 123456,
      });
      assert.equal(res.kind, 'offloaded-text');
      assert.equal(res.path, 'downloads/attachments/pasted-123456.md');
      assert.equal(
        res.nextText,
        `Review this: [pasted text (${huge.length} chars, 2 lines): downloads/attachments/pasted-123456.md] `,
      );
      assert.equal(readFileSync(join(ws, res.path), 'utf8'), huge);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('handleClipboardPaste uses api.attachFromClipboard first and falls back to readClipboard', async () => {
    const res1 = await handleClipboardPaste({
      currentText: 'Look at',
      api: {
        available: () => true,
        attachFromClipboard: async () => ({ path: 'downloads/attachments/clip.png' }),
      },
    });
    assert.equal(res1.kind, 'image');
    assert.equal(res1.nextText, 'Look at [image: downloads/attachments/clip.png] ');

    const ws = mkdtempSync(join(tmpdir(), 'relie-clip-fb-'));
    try {
      const res2 = await handleClipboardPaste({
        currentText: '',
        workspace: ws,
        api: {
          available: () => true,
          attachFromClipboard: async () => {
            throw new RelieApiError('not found', 404);
          },
          attach: async (name, bytes) => saveWorkspaceAttachment(ws, name, bytes),
        },
        readClipboard: async () => ({ kind: 'image', bytes: Buffer.from([1, 2, 3]), ext: 'png' }),
        now: () => 777,
      });
      assert.equal(res2.kind, 'image');
      assert.equal(res2.nextText, '[image: downloads/attachments/pasted-777.png] ');

      const res404 = await handleClipboardPaste({
        currentText: '',
        platform: 'win32',
        api: {
          available: () => true,
          attachFromClipboard: async () => {
            throw new RelieApiError('not found', 404);
          },
        },
        readClipboard: async () => null,
      });
      assert.equal(res404.kind, 'none');
      assert.match(res404.status, /updating\/restarting the Relie app/i);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('extractLocalImagePath handles PowerShell-style & quoted paths', () => {
    const fakeFs = {
      existsSync: (p) => p === 'C:\\shot 1.png',
      statSync: () => ({ isFile: () => true }),
    };
    const hit = extractLocalImagePath("& 'C:\\shot 1.png'", fakeFs);
    assert.deepEqual(hit, { filePath: 'C:\\shot 1.png', ext: 'png' });
  });
});

describe('integrated chat & cockpit paste E2E', () => {
  it('chat preserves multiline bracketed paste, offloads large paste, and attaches image paths & clipboard images', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-chat-paste-'));
    try {
      const db = createFixture();
      const now = '2026-12-01T10:00:00.000Z';
      createSession(db, { id: 'sess-paste', title: 'Paste Chat', engine: 'claude', project: 'Engineering', now });

      const imgPath = join(ws, 'demo.png');
      writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));

      const sent = [];
      const api = {
        available: () => true,
        skills: async () => [],
        links: async () => [],
        plugins: async () => [],
        listApprovals: async () => [],
        attach: async (name, bytes) => saveWorkspaceAttachment(ws, name, bytes),
        attachFromClipboard: async () => {
          throw new RelieApiError('not found', 404);
        },
        sendMessage: async (_id, prompt) => {
          sent.push(prompt);
        },
      };

      const stdin = new PassThrough();
      const stdout = makeCaptureStream();
      const done = runChat({
        db,
        id: 'sess-paste',
        api,
        workspace: ws,
        stdin,
        stdout,
        refreshMs: 0,
        readClipboard: async () => ({ kind: 'image', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]), ext: 'png' }),
      });

      await delay(20);
      // 1) Multi-line bracketed paste should NOT auto-submit on newline.
      stdin.write('\x1b[200~line one\r\nline two\x1b[201~');
      await delay(25);
      assert.equal(sent.length, 0);
      assert.match(stdout.lastPlain(), /line one ↵ line two/);
      stdin.write('\r');
      await delay(25);
      assert.deepEqual(sent, ['line one\nline two']);

      // 2) Local image path pasted via bracketed paste attaches as [image: ...].
      stdin.write('check ');
      await delay(10);
      stdin.write(`\x1b[200~"${imgPath}"\x1b[201~`);
      await delay(30);
      stdin.write('\r');
      await delay(25);
      assert.equal(sent.length, 2);
      assert.match(sent[1], /^check \[image: downloads\/attachments\/pasted-\d+\.png\]$/);

      // 3) Alt+V attaches clipboard image as [image: ...].
      stdin.write('\x1bv');
      await delay(30);
      stdin.write('\r');
      await delay(25);
      assert.equal(sent.length, 3);
      assert.match(sent[2], /^\[image: downloads\/attachments\/pasted-\d+\.png\]$/);

      // 4) Large prompt (> 30k chars) via bracketed paste offloads to downloads/attachments/*.md.
      const huge = `${'a'.repeat(16_000)}\n${'b'.repeat(16_000)}`;
      stdin.write(`\x1b[200~${huge}\x1b[201~`);
      await delay(40);
      stdin.write('\r');
      await delay(25);
      assert.equal(sent.length, 4);
      assert.match(sent[3], /^\[pasted text \(32001 chars, 2 lines\): downloads\/attachments\/pasted-\d+\.md\]$/);

      stdin.write('\x03');
      await done;
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('cockpit new-session composer supports Alt+V clipboard image paste and launches with [image: ...]', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-cockpit-paste-'));
    try {
      const db = createFixture();
      const launched = [];
      const api = {
        available: () => true,
        models: async () => ({ claude: [], agy: [] }),
        skills: async () => [],
        links: async () => [],
        plugins: async () => [],
        listApprovals: async () => [],
        limits: async () => ({}),
        attach: async (name, bytes) => saveWorkspaceAttachment(ws, name, bytes),
        createSession: async (req) => {
          launched.push(req);
          return { id: 'sess-new', project: req.project };
        },
      };

      const stdin = new PassThrough();
      const stdout = makeCaptureStream();
      const done = runCockpit({
        db,
        workspace: ws,
        api,
        stdin,
        stdout,
        refreshMs: 0,
        tab: 'sessions',
        readClipboard: async () => ({ kind: 'image', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]), ext: 'png' }),
      });

      await delay(25);
      stdin.write('n');
      await delay(25);
      stdin.write('fix ui ');
      await delay(15);
      stdin.write('\x1bv');
      await delay(35);
      stdin.write('\r');
      await delay(30);
      assert.equal(launched.length, 1);
      assert.match(launched[0].prompt, /^fix ui \[image: downloads\/attachments\/pasted-\d+\.png\]$/);

      stdin.write('\x03');
      await done;
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

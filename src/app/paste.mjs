import { execFile } from 'node:child_process';
import { existsSync as fsExistsSync, readFileSync as fsReadFileSync, rmSync, statSync as fsStatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { saveWorkspaceAttachment } from '../infra/standalone-api.mjs';

const execFileAsync = promisify(execFile);

/**
 * Paste & attachment helpers shared by the integrated chat (`chat.mjs`) and the
 * cockpit's New-session composer (`cockpit.mjs` / `compose.mjs`).
 *
 * Matches Relie desktop's attachment conventions:
 *  - Images -> `downloads/attachments/pasted-<ts>.<ext>` referenced as `[image: <path>]`
 *  - Large text (> 30k chars / 100KB) -> `downloads/attachments/pasted-<ts>.md`
 *    referenced as `[pasted text (<chars> chars, <lines> lines): <path>]`
 */

/** Matches Relie's `OFFLOAD_PASTE_CHARS` / `INLINE_PROMPT_LIMIT`. */
export const OFFLOAD_PASTE_CHARS = 30_000;
/** Matches Relie's `OFFLOAD_PASTE_BYTES`. */
export const OFFLOAD_PASTE_BYTES = 100_000;

/** Terminal escape sequences to enable/disable bracketed paste mode. */
export const ENABLE_BRACKETED_PASTE = '\x1b[?2004h';
export const DISABLE_BRACKETED_PASTE = '\x1b[?2004l';

export const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

/**
 * Returns true when pasting `text` into a prompt buffer that already holds `currentChars`
 * should offload to `downloads/attachments/` rather than inserting inline.
 */
export function shouldOffloadPaste(currentChars, text) {
  const s = String(text ?? '');
  const pastedChars = s.length;
  const pastedBytes = Buffer.byteLength(s, 'utf8');
  return (
    pastedChars > OFFLOAD_PASTE_CHARS ||
    pastedBytes > OFFLOAD_PASTE_BYTES ||
    (pastedChars > 1_000 && currentChars + pastedChars > OFFLOAD_PASTE_CHARS)
  );
}

/** Normalizes `\r\n` and bare `\r` line endings to `\n`. */
export function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function formatImageRef(path) {
  return `[image: ${path}]`;
}

export function formatPastedTextRef(path, chars, lines) {
  return `[pasted text (${chars} chars, ${lines} lines): ${path}]`;
}

/**
 * Appends an attachment reference (`[image: ...]` or `[pasted text ...: ...]`) to `currentText`
 * with clean surrounding spacing, matching Relie desktop's `insert_attachment_ref`.
 */
export function insertAttachmentRef(currentText, ref) {
  const base = String(currentText ?? '');
  const needsLead = base.length > 0 && !/\s$/.test(base);
  return `${base}${needsLead ? ' ' : ''}${ref} `;
}

/** True when the keypress is a clipboard-paste shortcut (`Ctrl+V` or `Alt+V`). */
export function isPasteShortcut(str, key = {}) {
  const name = key?.name;
  if (key?.ctrl && name === 'v') return true;
  if (key?.meta && name === 'v') return true;
  if (str === '\x16' || str === '\x1bv' || str === '\x1bV') return true;
  return false;
}

/**
 * Collects terminal bracketed-paste sequences (`\x1b[200~` ... `\x1b[201~`) that Node's
 * `readline.emitKeypressEvents` splits into `paste-start`, individual characters, and `paste-end`.
 */
export const PASTE_STALE_MS = 750;

/**
 * Never traps the keyboard: if the `paste-end` marker is lost (a terminal that drops it, a paste
 * cut short), Ctrl+C or any key arriving after a `staleMs` pause ends the paste. That key then
 * comes back as `{ type: 'key', flushed }`, where `flushed` is the text collected so far.
 */
export function createPasteCollector({ staleMs = PASTE_STALE_MS, now = Date.now } = {}) {
  let buffering = false;
  let chunks = [];
  let lastAt = 0;

  const drain = () => {
    const text = normalizeNewlines(chunks.join(''));
    buffering = false;
    chunks = [];
    return text;
  };

  return {
    isBuffering: () => buffering,
    reset: () => {
      buffering = false;
      chunks = [];
    },
    feed(str, key = {}) {
      const seq = typeof key?.sequence === 'string' ? key.sequence : '';
      const name = key?.name;
      if (name === 'paste-start' || seq === '\x1b[200~') {
        buffering = true;
        chunks = [];
        lastAt = now();
        return { type: 'buffering' };
      }
      if (buffering) {
        if (name === 'paste-end' || seq === '\x1b[201~') {
          return { type: 'paste', text: drain() };
        }
        // A pasted burst arrives with no pause; Ctrl+C or a gap means the end marker was lost.
        const interrupt = str === '\x03' || (key?.ctrl && name === 'c');
        if (interrupt || (staleMs > 0 && now() - lastAt > staleMs)) {
          const flushed = drain();
          return flushed ? { type: 'key', flushed } : { type: 'key' };
        }
        lastAt = now();
        if (typeof str === 'string' && str.length > 0) {
          chunks.push(str);
        } else if (seq) {
          chunks.push(seq);
        }
        return { type: 'buffering' };
      }
      return { type: 'key' };
    },
  };
}

function unquotePath(raw) {
  let s = String(raw ?? '').trim();
  if (s.startsWith('& ')) {
    s = s.slice(2).trim();
  }
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(s)) {
    try {
      const url = new URL(s);
      s = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
    } catch {
      // Fall through with original string.
    }
  }
  return s;
}

/**
 * If `pastedText` is a single local path to an existing image file (e.g. dragged into a terminal
 * or copied via "Copy as path"), returns `{ filePath, ext }`, otherwise `null`.
 */
export function extractLocalImagePath(pastedText, { existsSync = fsExistsSync, statSync = fsStatSync } = {}) {
  const trimmed = String(pastedText ?? '').trim();
  if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) return null;

  const candidates = [];
  const primary = unquotePath(trimmed);
  if (primary) candidates.push(primary);
  // POSIX terminals often backslash-escape spaces when dragging files in.
  if (primary.includes('\\ ')) {
    candidates.push(primary.replace(/\\ /g, ' '));
  }

  for (const candidate of candidates) {
    const ext = extname(candidate).slice(1).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) continue;
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return { filePath: candidate, ext: ext === 'jpeg' ? 'jpg' : ext };
      }
    } catch {
      // Not accessible; try next candidate.
    }
  }
  return null;
}

/**
 * Uploads an attachment via the Relie server (`api.attach`) when available, falling back to
 * saving directly in `<workspace>/downloads/attachments/` when a workspace path is provided.
 */
export async function uploadAttachment({ api = null, workspace = null, name, bytes }) {
  if (api?.available?.() && typeof api.attach === 'function') {
    const res = await api.attach(name, bytes);
    if (res?.path) return res.path;
  }
  if (workspace) {
    return saveWorkspaceAttachment(workspace, name, bytes).path;
  }
  throw new Error('Cannot save attachment: Relie is not running and no workspace is set');
}

/**
 * Processes pasted text (from bracketed paste or system clipboard):
 *  1. Local image file path -> uploads bytes and inserts `[image: downloads/attachments/...]`.
 *  2. Large text (> 30k chars or > 100KB) -> offloads to `.md` and inserts `[pasted text (...): ...]`.
 *  3. Normal text (including multi-line prompts) -> inserts inline preserving newlines.
 */
export async function handlePastedText({
  text,
  currentText = '',
  api = null,
  workspace = null,
  now = Date.now,
  fsDeps = {},
} = {}) {
  const normalized = normalizeNewlines(text);
  if (!normalized) {
    return { kind: 'empty', nextText: currentText, status: '' };
  }

  const readFileSync = fsDeps.readFileSync ?? fsReadFileSync;
  const img = extractLocalImagePath(normalized, fsDeps);
  if (img) {
    const bytes = readFileSync(img.filePath);
    const name = `pasted-${now()}.${img.ext}`;
    const path = await uploadAttachment({ api, workspace, name, bytes });
    return {
      kind: 'image',
      path,
      nextText: insertAttachmentRef(currentText, formatImageRef(path)),
      status: `Attached image: ${path}`,
    };
  }

  if (shouldOffloadPaste(String(currentText ?? '').length, normalized)) {
    const chars = normalized.length;
    const lines = Math.max(1, normalized.split('\n').length);
    const name = `pasted-${now()}.md`;
    const path = await uploadAttachment({ api, workspace, name, bytes: Buffer.from(normalized, 'utf8') });
    return {
      kind: 'offloaded-text',
      path,
      chars,
      lines,
      nextText: insertAttachmentRef(currentText, formatPastedTextRef(path, chars, lines)),
      status: `Attached large paste (${chars.toLocaleString('en-US')} chars, ${lines} lines): ${path}`,
    };
  }

  const nextText = `${currentText}${normalized}`;
  const lineCount = normalized.split('\n').length;
  return {
    kind: 'inline',
    text: normalized,
    nextText,
    status: lineCount > 1 ? `Pasted ${lineCount} lines` : '',
  };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Converts a Windows `CF_DIB` / `CF_DIBV5` bitmap buffer (24-bit BGR or 32-bit BGRA)
 * into a PNG buffer. Returns `null` for unsupported or malformed DIB payloads.
 */
export function dibToPng(dib) {
  if (!Buffer.isBuffer(dib) || dib.length < 40) return null;
  const biSize = dib.readUInt32LE(0);
  if (biSize < 40 || dib.length < biSize) return null;

  const width = dib.readInt32LE(4);
  const rawHeight = dib.readInt32LE(8);
  if (width <= 0 || rawHeight === 0 || width > 32768 || Math.abs(rawHeight) > 32768) return null;
  const topDown = rawHeight < 0;
  const height = Math.abs(rawHeight);

  const planes = dib.readUInt16LE(12);
  const bitCount = dib.readUInt16LE(14);
  const compression = dib.readUInt32LE(16);
  if (planes !== 1 || (bitCount !== 24 && bitCount !== 32) || (compression !== 0 && compression !== 3)) {
    return null;
  }

  const clrUsed = dib.readUInt32LE(32);
  const maskBytes = biSize === 40 && compression === 3 ? 12 : 0;
  const pixelOffset = biSize + maskBytes + clrUsed * 4;
  const srcStride = bitCount === 32 ? width * 4 : (width * 3 + 3) & ~3;
  if (pixelOffset + srcStride * height > dib.length) return null;

  let opaqueAlpha = bitCount === 24;
  if (bitCount === 32 && compression === 0) {
    opaqueAlpha = true;
    for (let y = 0; y < height && opaqueAlpha; y++) {
      const rowStart = pixelOffset + y * srcStride;
      for (let x = 0; x < width; x++) {
        if (dib[rowStart + x * 4 + 3] !== 0) {
          opaqueAlpha = false;
          break;
        }
      }
    }
  }

  const dstStride = 1 + width * 4;
  const raw = Buffer.allocUnsafe(height * dstStride);
  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y;
    const srcRow = pixelOffset + srcY * srcStride;
    const dstRow = y * dstStride;
    raw[dstRow] = 0; // PNG filter: None
    for (let x = 0; x < width; x++) {
      const dstPx = dstRow + 1 + x * 4;
      if (bitCount === 32) {
        const srcPx = srcRow + x * 4;
        raw[dstPx] = dib[srcPx + 2];
        raw[dstPx + 1] = dib[srcPx + 1];
        raw[dstPx + 2] = dib[srcPx];
        raw[dstPx + 3] = opaqueAlpha ? 255 : dib[srcPx + 3];
      } else {
        const srcPx = srcRow + x * 3;
        raw[dstPx] = dib[srcPx + 2];
        raw[dstPx + 1] = dib[srcPx + 1];
        raw[dstPx + 2] = dib[srcPx];
        raw[dstPx + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const WIN_CLIPBOARD_PY = [
  'import base64, ctypes, ctypes.wintypes as w, sys, time',
  'u, k, s = ctypes.windll.user32, ctypes.windll.kernel32, ctypes.windll.shell32',
  'u.OpenClipboard.argtypes, u.OpenClipboard.restype = [w.HWND], w.BOOL',
  'u.CloseClipboard.argtypes, u.CloseClipboard.restype = [], w.BOOL',
  'u.IsClipboardFormatAvailable.argtypes, u.IsClipboardFormatAvailable.restype = [w.UINT], w.BOOL',
  'u.GetClipboardData.argtypes, u.GetClipboardData.restype = [w.UINT], w.HANDLE',
  'u.RegisterClipboardFormatW.argtypes, u.RegisterClipboardFormatW.restype = [w.LPCWSTR], w.UINT',
  'k.GlobalLock.argtypes, k.GlobalLock.restype = [w.HGLOBAL], w.LPVOID',
  'k.GlobalUnlock.argtypes, k.GlobalUnlock.restype = [w.HGLOBAL], w.BOOL',
  'k.GlobalSize.argtypes, k.GlobalSize.restype = [w.HGLOBAL], ctypes.c_size_t',
  's.DragQueryFileW.argtypes, s.DragQueryFileW.restype = [w.HANDLE, w.UINT, w.LPWSTR, w.UINT], w.UINT',
  'def read_bytes(fmt):',
  '  h = u.GetClipboardData(fmt)',
  '  if not h: return None',
  '  sz = k.GlobalSize(h)',
  '  p = k.GlobalLock(h)',
  '  if not p: return None',
  '  try: return ctypes.string_at(p, sz) if sz else None',
  '  finally: k.GlobalUnlock(h)',
  'opened = False',
  'for _ in range(5):',
  '  if u.OpenClipboard(None): opened = True; break',
  '  time.sleep(0.02)',
  'if not opened: sys.exit(0)',
  'try:',
  '  png_fmt = u.RegisterClipboardFormatW("PNG")',
  '  if png_fmt and u.IsClipboardFormatAvailable(png_fmt):',
  '    d = read_bytes(png_fmt)',
  '    if d: print("PNG:" + base64.b64encode(d).decode("ascii")); sys.exit(0)',
  '  for dib_fmt in (17, 8):',
  '    if u.IsClipboardFormatAvailable(dib_fmt):',
  '      d = read_bytes(dib_fmt)',
  '      if d: print("DIB:" + base64.b64encode(d).decode("ascii")); sys.exit(0)',
  '  if u.IsClipboardFormatAvailable(15):',
  '    h = u.GetClipboardData(15)',
  '    if h and s.DragQueryFileW(h, 0xFFFFFFFF, None, 0) >= 1:',
  '      buf = ctypes.create_unicode_buffer(1024)',
  '      if s.DragQueryFileW(h, 0, buf, 1024):',
  '        print("FILE:" + base64.b64encode(buf.value.encode("utf-8")).decode("ascii")); sys.exit(0)',
  '  if u.IsClipboardFormatAvailable(13):',
  '    h = u.GetClipboardData(13)',
  '    p = k.GlobalLock(h) if h else None',
  '    if p:',
  '      try: txt = ctypes.wstring_at(p)',
  '      finally: k.GlobalUnlock(h)',
  '      if txt: print("TEXT:" + base64.b64encode(txt.encode("utf-8")).decode("ascii")); sys.exit(0)',
  'finally:',
  '  u.CloseClipboard()',
].join('\n');

/**
 * Reads an image or text from the OS clipboard without shell spawns (EDR-safe).
 * On macOS uses `osascript`/`pbpaste`; on Linux uses `wl-paste`/`xclip`;
 * on Windows uses Python stdlib `ctypes` (Win32 clipboard APIs) if available.
 */
export async function readSystemClipboard({ platform = process.platform, exec = execFileAsync } = {}) {
  if (platform === 'win32') {
    for (const [cmd, args] of [
      ['python', ['-c', WIN_CLIPBOARD_PY]],
      ['py', ['-3', '-c', WIN_CLIPBOARD_PY]],
    ]) {
      try {
        const { stdout } = await exec(cmd, args, {
          encoding: 'utf8',
          timeout: 4000,
          maxBuffer: 25 * 1024 * 1024,
        });
        const out = String(stdout ?? '').trim();
        if (!out) return null;
        if (out.startsWith('PNG:')) {
          const bytes = Buffer.from(out.slice(4), 'base64');
          if (bytes.length > 0) return { kind: 'image', bytes, ext: 'png' };
        }
        if (out.startsWith('DIB:')) {
          const png = dibToPng(Buffer.from(out.slice(4), 'base64'));
          if (png && png.length > 0) return { kind: 'image', bytes: png, ext: 'png' };
        }
        if (out.startsWith('FILE:')) {
          const filePath = Buffer.from(out.slice(5), 'base64').toString('utf8');
          const img = extractLocalImagePath(filePath);
          if (img) {
            const bytes = fsReadFileSync(img.filePath);
            if (bytes.length > 0) return { kind: 'image', bytes, ext: img.ext };
          }
        }
        if (out.startsWith('TEXT:')) {
          const text = Buffer.from(out.slice(5), 'base64').toString('utf8');
          if (text) return { kind: 'text', text };
        }
        return null;
      } catch {
        // Try next Python launcher.
      }
    }
    return null;
  }
  if (platform === 'darwin') {
    const tmpPath = join(tmpdir(), `relie-clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
    try {
      const script = [
        'try',
        '  set imgData to the clipboard as «class PNGf»',
        `  set f to open for access POSIX file "${tmpPath}" with write permission`,
        '  write imgData to f',
        '  close access f',
        '  return "ok"',
        'on error',
        '  return "none"',
        'end try',
      ].join('\n');
      const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 4000 });
      if (stdout.trim() === 'ok' && fsExistsSync(tmpPath)) {
        const bytes = fsReadFileSync(tmpPath);
        if (bytes.length > 0) return { kind: 'image', bytes, ext: 'png' };
      }
    } catch {
      // Ignore and try text clipboard.
    } finally {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup errors.
      }
    }
    try {
      const { stdout } = await execFileAsync('pbpaste', [], { timeout: 4000, maxBuffer: 20 * 1024 * 1024 });
      if (stdout) return { kind: 'text', text: stdout };
    } catch {
      // Ignore.
    }
    return null;
  }

  if (platform === 'linux') {
    for (const [cmd, args] of [
      ['wl-paste', ['--no-newline', '--type', 'image/png']],
      ['xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']],
    ]) {
      try {
        const { stdout } = await execFileAsync(cmd, args, {
          encoding: 'buffer',
          timeout: 4000,
          maxBuffer: 25 * 1024 * 1024,
        });
        if (stdout && stdout.length > 0) return { kind: 'image', bytes: stdout, ext: 'png' };
      } catch {
        // Try next tool.
      }
    }
    for (const [cmd, args] of [
      ['wl-paste', ['--no-newline']],
      ['xclip', ['-selection', 'clipboard', '-o']],
    ]) {
      try {
        const { stdout } = await execFileAsync(cmd, args, {
          encoding: 'utf8',
          timeout: 4000,
          maxBuffer: 20 * 1024 * 1024,
        });
        if (stdout) return { kind: 'text', text: stdout };
      } catch {
        // Try next tool.
      }
    }
    return null;
  }

  return null;
}

/**
 * Handles an explicit clipboard paste shortcut (`Alt+V` / `Ctrl+V`):
 *  1. Tries `api.attachFromClipboard()` if the Relie server supports it.
 *  2. Tries OS clipboard reader (`readClipboard`) for image or text.
 *  3. Returns a clear status message if nothing could be read.
 */
export async function handleClipboardPaste({
  currentText = '',
  api = null,
  workspace = null,
  platform = process.platform,
  readClipboard = readSystemClipboard,
  now = Date.now,
  fsDeps = {},
} = {}) {
  let serverStatus = null;
  if (api?.available?.() && typeof api.attachFromClipboard === 'function') {
    try {
      const res = await api.attachFromClipboard();
      if (res?.path) {
        return {
          kind: 'image',
          path: res.path,
          nextText: insertAttachmentRef(currentText, formatImageRef(res.path)),
          status: `Attached image: ${res.path}`,
        };
      }
    } catch (err) {
      // 404/501 means server doesn't expose /attachments/clipboard; 400/204 means no image in clipboard.
      if (err?.status && ![204, 400, 404, 501].includes(err.status)) {
        throw err;
      }
      serverStatus = err?.status ?? null;
    }
  }

  const clip = await readClipboard({ platform });
  if (clip?.kind === 'image' && clip.bytes?.length > 0) {
    const ext = clip.ext || 'png';
    const name = `pasted-${now()}.${ext}`;
    const path = await uploadAttachment({ api, workspace, name, bytes: clip.bytes });
    return {
      kind: 'image',
      path,
      nextText: insertAttachmentRef(currentText, formatImageRef(path)),
      status: `Attached image: ${path}`,
    };
  }
  if (clip?.kind === 'text' && clip.text) {
    return handlePastedText({ text: clip.text, currentText, api, workspace, now, fsDeps });
  }

  let status = 'Clipboard has no image or text';
  if (platform === 'win32') {
    if (serverStatus === 404) {
      status = 'Clipboard image capture requires updating/restarting the Relie app (or drag/paste an image file path)';
    } else if (serverStatus === 501) {
      status = 'Clipboard image capture requires the Relie desktop app (or drag/paste an image file path)';
    } else {
      status = 'No clipboard image available (drag or paste an image file path)';
    }
  }

  return {
    kind: 'none',
    nextText: currentText,
    status,
  };
}

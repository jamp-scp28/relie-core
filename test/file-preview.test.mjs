import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPreviewCache,
  renderFilePreview,
  MAX_PREVIEW_BYTES,
  MAX_LARGE_LINES,
} from '../src/app/views/file-preview.mjs';
import { stripAnsi, stringWidth } from '../src/app/term/width.mjs';

function makeTrackedFs(initialFiles = {}) {
  const files = new Map();
  for (const [p, v] of Object.entries(initialFiles)) {
    const content = typeof v === 'string' ? v : v.content;
    const mtimeMs = typeof v === 'string' ? 1000 : (v.mtimeMs ?? 1000);
    const size = typeof v === 'string' ? Buffer.byteLength(content, 'utf8') : (v.size ?? Buffer.byteLength(content, 'utf8'));
    files.set(p, { content, mtimeMs, size });
  }

  const readCounts = new Map();
  const statCounts = new Map();

  const fs = {
    statSync(filePath) {
      statCounts.set(filePath, (statCounts.get(filePath) ?? 0) + 1);
      const entry = files.get(filePath);
      if (!entry) {
        const err = new Error(`ENOENT: ${filePath}`);
        err.code = 'ENOENT';
        throw err;
      }
      return {
        mtimeMs: entry.mtimeMs,
        size: entry.size,
        isFile: () => true,
        isDirectory: () => false,
      };
    },
    readFileSync(filePath) {
      readCounts.set(filePath, (readCounts.get(filePath) ?? 0) + 1);
      const entry = files.get(filePath);
      if (!entry) {
        const err = new Error(`ENOENT: ${filePath}`);
        err.code = 'ENOENT';
        throw err;
      }
      return entry.content;
    },
  };

  return {
    fs,
    readCounts,
    statCounts,
    setFile(filePath, { content, mtimeMs, size }) {
      const nextSize = size ?? Buffer.byteLength(content, 'utf8');
      files.set(filePath, { content, mtimeMs: mtimeMs ?? 1000, size: nextSize });
    },
  };
}

describe('file-preview', () => {
  it('reads each file once across redraws, scrolls, and width changes', () => {
    const { fs, readCounts } = makeTrackedFs({
      '/repo/README.md': {
        content: '# Title\n\nSome **bold** paragraph that is long enough to wrap across widths.\n\n- item 1\n- item 2\n',
        mtimeMs: 1234,
      },
    });
    const cache = createPreviewCache();

    const r1 = renderFilePreview('/repo/README.md', { width: 40, height: 4, scroll: 0, mode: 'auto', fs, cache });
    const r2 = renderFilePreview('/repo/README.md', { width: 40, height: 4, scroll: 1, mode: 'auto', fs, cache });
    const r3 = renderFilePreview('/repo/README.md', { width: 25, height: 4, scroll: 0, mode: 'auto', fs, cache });
    const r4 = renderFilePreview('/repo/README.md', { width: 25, height: 4, scroll: 0, mode: 'raw', fs, cache });

    assert.equal(readCounts.get('/repo/README.md'), 1);
    assert.ok(r1.total > 0);
    assert.equal(r1.lines.length, Math.min(4, r1.total));
    assert.notDeepEqual(r1.lines, r2.lines);
    assert.ok(r3.total >= r1.total);
    assert.match(stripAnsi(r4.lines[0]), /^\s*1 │ /);
  });

  it('re-reads when mtimeMs or size changes', () => {
    const { fs, readCounts, setFile } = makeTrackedFs({
      '/repo/notes.txt': { content: 'alpha\nbeta\n', mtimeMs: 1000 },
    });
    const cache = createPreviewCache();

    const first = renderFilePreview('/repo/notes.txt', { width: 40, height: 10, fs, cache });
    assert.equal(readCounts.get('/repo/notes.txt'), 1);
    assert.match(stripAnsi(first.lines[0]), /1 │ alpha/);

    // Same mtimeMs + size -> cached
    renderFilePreview('/repo/notes.txt', { width: 40, height: 10, fs, cache });
    assert.equal(readCounts.get('/repo/notes.txt'), 1);

    // Changed mtimeMs -> re-read
    setFile('/repo/notes.txt', { content: 'gamma\nbeta\n', mtimeMs: 2000, size: 11 });
    const second = renderFilePreview('/repo/notes.txt', { width: 40, height: 10, fs, cache });
    assert.equal(readCounts.get('/repo/notes.txt'), 2);
    assert.match(stripAnsi(second.lines[0]), /1 │ gamma/);

    // Changed size -> re-read
    setFile('/repo/notes.txt', { content: 'gamma\nbeta\ndelta\n', mtimeMs: 2000 });
    const third = renderFilePreview('/repo/notes.txt', { width: 40, height: 10, fs, cache });
    assert.equal(readCounts.get('/repo/notes.txt'), 3);
    assert.match(stripAnsi(third.lines[2]), /3 │ delta/);
  });

  it('renders .md and .markdown with renderMarkdown in auto/rendered mode and raw line-numbered wrap in raw mode', () => {
    const md = '# Heading\n\nParagraph with `code` and **strong** text.\n';
    const { fs } = makeTrackedFs({
      '/docs/guide.markdown': md,
      '/docs/code.js': 'const a = "hello world from a very long line that wraps";\n',
    });
    const cache = createPreviewCache();

    const mdAuto = renderFilePreview('/docs/guide.markdown', { width: 50, height: 20, mode: 'auto', fs, cache });
    const mdRendered = renderFilePreview('/docs/guide.markdown', { width: 50, height: 20, mode: 'rendered', fs, cache });
    const mdRaw = renderFilePreview('/docs/guide.markdown', { width: 50, height: 20, mode: 'raw', fs, cache });

    assert.deepEqual(mdAuto, mdRendered);
    assert.ok(mdAuto.lines.some((l) => stripAnsi(l).includes('Heading')));
    // Raw mode has line numbers; rendered markdown does not
    assert.doesNotMatch(stripAnsi(mdAuto.lines[0]), /^\s*1 │ /);
    assert.match(stripAnsi(mdRaw.lines[0]), /^\s*1 │ # Heading/);

    const jsAuto = renderFilePreview('/docs/code.js', { width: 30, height: 10, mode: 'auto', fs, cache });
    assert.ok(jsAuto.total >= 2);
    assert.match(stripAnsi(jsAuto.lines[0]), /^\s*1 │ /);
    for (const line of jsAuto.lines) {
      assert.ok(stringWidth(line) <= 30, `line exceeded width 30: ${stripAnsi(line)}`);
    }
  });

  it('shows raw first 5000 lines with a notice for files >1MB', () => {
    const totalLines = 5500;
    const lines = [];
    for (let i = 1; i <= totalLines; i++) {
      lines.push(`# line ${i}`);
    }
    const content = lines.join('\n');
    const { fs, readCounts } = makeTrackedFs({
      '/repo/huge.md': {
        content,
        mtimeMs: 5000,
        size: MAX_PREVIEW_BYTES + 1024,
      },
    });
    const cache = createPreviewCache();

    const top = renderFilePreview('/repo/huge.md', { width: 80, height: 10, scroll: 0, mode: 'auto', fs, cache });
    assert.equal(readCounts.get('/repo/huge.md'), 1);
    assert.match(stripAnsi(top.lines[0]), /Notice:.*>1MB.*5000 lines/i);
    assert.match(stripAnsi(top.lines[1]), /^\s*1 │ # line 1$/);
    // 1 notice line + 5000 raw lines = 5001
    assert.equal(top.total, MAX_LARGE_LINES + 1);

    const bottom = renderFilePreview('/repo/huge.md', {
      width: 80,
      height: 5,
      scroll: top.total - 5,
      mode: 'rendered',
      fs,
      cache,
    });
    assert.equal(readCounts.get('/repo/huge.md'), 1);
    assert.match(stripAnsi(bottom.lines[bottom.lines.length - 1]), /5000 │ # line 5000$/);
  });

  it('evicts least-recently-used entries when cache exceeds max', () => {
    const { fs, readCounts } = makeTrackedFs({
      '/a.txt': 'a\n',
      '/b.txt': 'b\n',
      '/c.txt': 'c\n',
    });
    const cache = createPreviewCache({ max: 2 });
    assert.equal(cache.max, 2);

    renderFilePreview('/a.txt', { fs, cache });
    renderFilePreview('/b.txt', { fs, cache });
    // Touch /a.txt so /b.txt becomes LRU
    renderFilePreview('/a.txt', { fs, cache });
    // Adding /c.txt should evict /b.txt
    renderFilePreview('/c.txt', { fs, cache });

    assert.equal(cache.size, 2);
    assert.equal(cache.has('/a.txt'), true);
    assert.equal(cache.has('/c.txt'), true);
    assert.equal(cache.has('/b.txt'), false);

    renderFilePreview('/a.txt', { fs, cache });
    assert.equal(readCounts.get('/a.txt'), 1);

    renderFilePreview('/b.txt', { fs, cache });
    assert.equal(readCounts.get('/b.txt'), 2);
  });

  it('handles missing files gracefully', () => {
    const { fs } = makeTrackedFs({});
    const res = renderFilePreview('/does/not/exist.txt', { width: 40, height: 10, fs });
    assert.ok(res.total >= 1);
    assert.match(stripAnsi(res.lines[0]), /Cannot read/);
  });
});

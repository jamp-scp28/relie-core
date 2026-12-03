import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const INK_MARKER = join(ROOT, 'ui', 'node_modules', 'ink', 'package.json');

process.env.FORCE_COLOR = '3';

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(str) {
  return str.replace(ANSI_RE, '');
}

function createStreams(columns = 100, rows = 24) {
  const stdout = new PassThrough();
  stdout.columns = columns;
  stdout.rows = rows;
  let output = '';
  const frames = [];
  stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    output += text;
    frames.push(text);
  });

  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  return {
    stdout,
    stdin,
    getOutput: () => output,
    getLastFrame: () => frames[frames.length - 1] ?? '',
    getFrames: () => frames,
  };
}

function createTempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'relie-files-focus-'));
  mkdirSync(join(dir, 'subdir'), { recursive: true });
  writeFileSync(join(dir, 'subdir', 'nested.txt'), 'nested line 1\nnested line 2\n', 'utf8');

  const lines = Array.from({ length: 60 }, (_, i) => `line ${String(i + 1).padStart(2, '0')} content`);
  writeFileSync(join(dir, 'long.txt'), lines.join('\n'), 'utf8');
  return dir;
}

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

test('FilesView sets left pane to max(26, floor(width*0.3)) and right pane takes the rest', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const req = createRequire(join(ROOT, 'ui', 'views', 'files.mjs'));
  const React = await import(pathToFileURL(req.resolve('react')).href);
  const { render } = await import(pathToFileURL(req.resolve('ink')).href);
  const { FilesView } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'files.mjs')).href);

  const ws = createTempWorkspace();
  try {
    for (const [width, expectedLeft, expectedRight] of [
      [100, 30, 70],
      [80, 26, 54],
    ]) {
      const { stdout, stdin, getOutput } = createStreams(width, 22);
      const instance = render(
        React.createElement(FilesView, { workspace: ws, width, height: 22 }),
        { stdout, stdin },
      );
      await tick(80);
      instance.unmount();
      stdin.destroy();
      await tick(20);

      const plain = stripAnsi(getOutput());
      const topBorderLine = plain.split(/\r?\n/).find((line) => line.includes('╭') && line.includes('╮'));
      assert.ok(topBorderLine, `expected top border line for width=${width}`);

      const segments = topBorderLine.match(/╭─+╮/g) || [];
      assert.equal(segments.length, 2, `expected 2 pane borders for width=${width}`);
      assert.equal(segments[0].length, expectedLeft, `left pane width for width=${width}`);
      assert.equal(segments[1].length, expectedRight, `right pane width for width=${width}`);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('FilesView focuses preview on file with l/Right/Enter, scrolls with j/k/u/d/g/G, returns with h/Left/Esc, and opens folders', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const req = createRequire(join(ROOT, 'ui', 'views', 'files.mjs'));
  const React = await import(pathToFileURL(req.resolve('react')).href);
  const { render } = await import(pathToFileURL(req.resolve('ink')).href);
  const { FilesView } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'files.mjs')).href);

  const ws = createTempWorkspace();
  try {
    const { stdout, stdin, getOutput } = createStreams(100, 22);
    const instance = render(
      React.createElement(FilesView, { workspace: ws, width: 100, height: 22 }),
      { stdout, stdin },
    );

    await tick(80);
    // Initial state: subdir/ is first, long.txt is second. Move down to long.txt.
    stdin.write('j');
    await tick(50);

    // 1. Focus preview with 'l'
    stdin.write('l');
    await tick(50);
    let out = stripAnsi(getOutput());
    assert.match(out, /g\/G: top\/end/);
    assert.match(out, /h\/←\/Esc: back/);
    assert.match(out, /long\.txt \(1-17\/60\)/);

    // 2. Scroll with j, k, d, u, G, g
    stdin.write('j');
    await tick(40);
    assert.match(stripAnsi(getOutput()), /long\.txt \(2-18\/60\)/);

    stdin.write('k');
    await tick(40);
    assert.match(stripAnsi(getOutput()), /long\.txt \(1-17\/60\)/);

    stdin.write('d');
    await tick(40);
    // bodyHeight = 20, previewBodyLines = 17, halfPage = 8 -> offset 8 -> lines 9-25/60
    assert.match(stripAnsi(getOutput()), /long\.txt \(9-25\/60\)/);

    stdin.write('u');
    await tick(40);
    assert.match(stripAnsi(getOutput()), /long\.txt \(1-17\/60\)/);

    stdin.write('G');
    await tick(40);
    // maxOffset = 60 - 17 = 43 -> lines 44-60/60
    assert.match(stripAnsi(getOutput()), /long\.txt \(44-60\/60\)/);
    assert.match(stripAnsi(getOutput()), /line 60 content/);

    stdin.write('g');
    await tick(40);
    assert.match(stripAnsi(getOutput()), /long\.txt \(1-17\/60\)/);
    assert.match(stripAnsi(getOutput()), /line 01 content/);

    // 3. Return to list with 'h', then re-focus with Right arrow, return with Left arrow
    stdin.write('h');
    await tick(40);
    assert.match(stripAnsi(getOutput()), /Enter\/l\/→: open\/preview/);

    stdin.write('\x1b[C'); // Right arrow
    await tick(40);
    assert.match(stripAnsi(getOutput()), /h\/←\/Esc: back/);

    stdin.write('\x1b[D'); // Left arrow
    await tick(40);
    assert.match(stripAnsi(getOutput()), /Enter\/l\/→: open\/preview/);

    // 4. Re-focus with Enter, return with Esc
    stdin.write('\r');
    await tick(40);
    assert.match(stripAnsi(getOutput()), /h\/←\/Esc: back/);

    stdin.write('\x1b'); // Esc
    await tick(40);
    assert.match(stripAnsi(getOutput()), /Enter\/l\/→: open\/preview/);

    // 5. Move up to subdir/ and press Enter -> opens folder instead of focusing preview
    stdin.write('k');
    await tick(40);
    stdin.write('\r');
    await tick(50);
    out = stripAnsi(getOutput());
    assert.match(out, /DIR: subdir/);
    assert.match(out, /nested\.txt/);

    instance.unmount();
    stdin.destroy();
    await tick(20);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('FilesView applies BORDERS.focused (accent color) to preview pane when focused', async (t) => {
  if (!existsSync(INK_MARKER)) {
    t.skip('ui/node_modules/ink not installed');
    return;
  }

  const req = createRequire(join(ROOT, 'ui', 'views', 'files.mjs'));
  const React = await import(pathToFileURL(req.resolve('react')).href);
  const { render } = await import(pathToFileURL(req.resolve('ink')).href);
  const { FilesView } = await import(pathToFileURL(join(ROOT, 'ui', 'views', 'files.mjs')).href);

  const ws = createTempWorkspace();
  try {
    const { stdout, stdin, getLastFrame } = createStreams(100, 22);
    const instance = render(
      React.createElement(FilesView, { workspace: ws, width: 100, height: 22 }),
      { stdout, stdin },
    );

    await tick(80);
    // Select long.txt and focus preview
    stdin.write('j');
    await tick(40);
    const listFocusedFrame = getLastFrame();

    stdin.write('l');
    await tick(50);
    const previewFocusedFrame = getLastFrame();

    // Accent color #7DD3FC -> RGB(125, 211, 252) in 24-bit ANSI: 38;2;125;211;252
    // Border color #1E3A4C -> RGB(30, 58, 76) in 24-bit ANSI: 38;2;30;58;76
    const listTopBorder = listFocusedFrame.split(/\r?\n/).find((l) => stripAnsi(l).includes('╭') && stripAnsi(l).includes('╮'));
    const previewTopBorder = previewFocusedFrame.split(/\r?\n/).find((l) => stripAnsi(l).includes('╭') && stripAnsi(l).includes('╮'));
    assert.ok(listTopBorder && previewTopBorder);

    // Split at the boundary between left and right pane top borders
    const splitAtFirstClose = (line) => {
      const idx = line.indexOf('╮');
      return [line.slice(0, idx + 1), line.slice(idx + 1)];
    };

    const [listLeftBefore, listRightBefore] = splitAtFirstClose(listTopBorder);
    assert.match(listLeftBefore, /38;2;125;211;252/);
    assert.match(listRightBefore, /38;2;30;58;76/);

    const [listLeftAfter, listRightAfter] = splitAtFirstClose(previewTopBorder);
    assert.match(listLeftAfter, /38;2;30;58;76/);
    assert.match(listRightAfter, /38;2;125;211;252/);

    instance.unmount();
    stdin.destroy();
    await tick(20);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

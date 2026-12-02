import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isInside, listDir, readPreview, searchText, walkFiles } from '../src/infra/fs-browse.mjs';

describe('fs-browse', () => {
  let baseDir;
  let rootA;
  let rootB;
  let outsideDir;
  let linksCreated = false;

  before(() => {
    baseDir = mkdtempSync(join(tmpdir(), 'fs-browse-test-'));
    rootA = join(baseDir, 'root');
    rootB = join(baseDir, 'root-extra');
    outsideDir = join(baseDir, 'outside');

    mkdirSync(join(rootA, 'sub', 'deep'), { recursive: true });
    mkdirSync(join(rootA, '.hidden-dir'), { recursive: true });
    mkdirSync(join(rootA, '.git', 'objects'), { recursive: true });
    mkdirSync(join(rootA, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(rootB, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    writeFileSync(join(rootA, 'alpha.txt'), 'Hello World\nSecond line\nThird hello\n', 'utf8');
    writeFileSync(join(rootA, 'beta.txt'), 'CRLF\r\nlines here\r\n', 'utf8');
    writeFileSync(join(rootA, '.secret'), 'hidden hello\n', 'utf8');
    writeFileSync(join(rootA, 'sub', 'deep', 'nested.js'), 'const hello = "world";\n', 'utf8');
    writeFileSync(join(rootA, '.git', 'config'), 'hello in git\n', 'utf8');
    writeFileSync(join(rootA, 'node_modules', 'pkg', 'index.js'), 'hello in node_modules\n', 'utf8');
    writeFileSync(join(rootA, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42, 0x43]));
    writeFileSync(join(rootA, 'empty.txt'), '', 'utf8');
    writeFileSync(join(rootA, 'large.txt'), 'x'.repeat(200), 'utf8');
    writeFileSync(join(rootB, 'extra.txt'), 'extra hello\n', 'utf8');
    writeFileSync(join(outsideDir, 'escape.txt'), 'outside hello\n', 'utf8');

    // Create a directory link (junction on Windows works without elevation) pointing outside rootA
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      symlinkSync(outsideDir, join(rootA, 'escape-link'), linkType);
      symlinkSync(join(rootA, 'sub'), join(rootA, 'internal-link'), linkType);
      linksCreated = true;
    } catch {
      // Symlink/junction creation may be restricted in sandboxed environments
    }
  });

  after(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  describe('isInside', () => {
    it('accepts paths inside roots and rejects outside or prefix-similar paths', () => {
      assert.equal(isInside([rootA], rootA), true);
      assert.equal(isInside(rootA, join(rootA, 'alpha.txt')), true);
      assert.equal(isInside([rootA], join(rootA, 'nonexistent', 'file.txt')), true);

      assert.equal(isInside([rootA], outsideDir), false);
      assert.equal(isInside([rootA], join(rootA, '..', 'outside', 'escape.txt')), false);
      // Prefix trap: root-extra starts with "root"
      assert.equal(isInside([rootA], rootB), false);
      assert.equal(isInside([rootA, rootB], join(rootB, 'extra.txt')), true);
    });

    it('resolves real paths so links cannot escape roots', (t) => {
      if (!linksCreated) {
        t.skip('symlink/junction creation not permitted in this environment');
        return;
      }
      assert.equal(isInside([rootA], join(rootA, 'escape-link')), false);
      assert.equal(isInside([rootA], join(rootA, 'escape-link', 'escape.txt')), false);
      assert.equal(isInside([rootA], join(rootA, 'internal-link', 'deep', 'nested.js')), true);
    });
  });

  describe('listDir', () => {
    it('lists folders first, hides dotfiles by default, and excludes escaping links', () => {
      const entries = listDir([rootA], rootA);
      const names = entries.map((e) => e.name);

      assert.equal(names.includes('.secret'), false);
      assert.equal(names.includes('.hidden-dir'), false);
      if (linksCreated) {
        assert.equal(names.includes('escape-link'), false);
        assert.equal(names.includes('internal-link'), true);
      }

      // Folders come before files
      const firstFileIdx = entries.findIndex((e) => !e.isDir);
      assert.ok(firstFileIdx > 0);
      assert.ok(entries.slice(0, firstFileIdx).every((e) => e.isDir));
      assert.ok(entries.slice(firstFileIdx).every((e) => !e.isDir));

      const alpha = entries.find((e) => e.name === 'alpha.txt');
      assert.ok(alpha);
      assert.equal(alpha.isDir, false);
      assert.ok(alpha.size > 0);
      assert.equal(typeof alpha.path, 'string');
    });

    it('includes hidden entries when showHidden is true', () => {
      const entries = listDir([rootA], rootA, { showHidden: true });
      const names = entries.map((e) => e.name);
      assert.equal(names.includes('.secret'), true);
      assert.equal(names.includes('.hidden-dir'), true);
      assert.equal(names.includes('escape-link'), false);
    });

    it('returns empty array when dir is outside roots', () => {
      assert.deepEqual(listDir([rootA], outsideDir), []);
      if (linksCreated) {
        assert.deepEqual(listDir([rootA], join(rootA, 'escape-link')), []);
      }
    });
  });

  describe('readPreview', () => {
    it('reads text, detects binary via NUL byte, enforces maxBytes, and reports errors', () => {
      const text = readPreview(join(rootA, 'alpha.txt'));
      assert.equal(text.kind, 'text');
      assert.deepEqual(text.lines, ['Hello World', 'Second line', 'Third hello', '']);

      const crlf = readPreview(join(rootA, 'beta.txt'));
      assert.equal(crlf.kind, 'text');
      assert.deepEqual(crlf.lines, ['CRLF', 'lines here', '']);

      const empty = readPreview(join(rootA, 'empty.txt'));
      assert.deepEqual(empty, { kind: 'text', lines: [] });

      const bin = readPreview(join(rootA, 'bin.dat'));
      assert.deepEqual(bin, { kind: 'binary', lines: [] });

      const large = readPreview(join(rootA, 'large.txt'), { maxBytes: 100 });
      assert.deepEqual(large, { kind: 'too-large', lines: [] });

      const missing = readPreview(join(rootA, 'does-not-exist.txt'));
      assert.deepEqual(missing, { kind: 'error', lines: [] });

      const dir = readPreview(rootA);
      assert.deepEqual(dir, { kind: 'error', lines: [] });
    });
  });

  describe('walkFiles', () => {
    it('walks files skipping .git, node_modules, and escaping links, and respects limit', () => {
      const files = walkFiles([rootA, rootB]);
      assert.equal(files.some((f) => f.includes('.git')), false);
      assert.equal(files.some((f) => f.includes('node_modules')), false);
      assert.equal(files.some((f) => f.includes('escape.txt')), false);
      assert.equal(files.some((f) => f.endsWith('nested.js')), true);
      assert.equal(files.some((f) => f.endsWith('extra.txt')), true);

      const limited = walkFiles([rootA, rootB], { limit: 2 });
      assert.equal(limited.length, 2);
    });
  });

  describe('searchText', () => {
    it('finds case-insensitive matches, skips binary/.git/node_modules, and respects limit', () => {
      const matches = searchText([rootA, rootB], 'hello');
      assert.ok(matches.length >= 4);
      assert.equal(matches.some((m) => m.path.includes('.git')), false);
      assert.equal(matches.some((m) => m.path.includes('node_modules')), false);
      assert.equal(matches.some((m) => m.path.includes('escape.txt')), false);

      const alphaFirst = matches.find((m) => m.path.endsWith('alpha.txt') && m.line === 1);
      assert.deepEqual(alphaFirst, {
        path: join(rootA, 'alpha.txt'),
        line: 1,
        text: 'Hello World',
      });

      const limited = searchText([rootA, rootB], 'hello', { limit: 2 });
      assert.equal(limited.length, 2);

      assert.deepEqual(searchText([rootA], ''), []);
    });
  });
});

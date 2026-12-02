import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { extractLinks, osc52Copy, resolveFileLink, toFileUrl } from '../src/app/links.mjs';

describe('extractLinks', () => {
  it('returns [] for empty or falsy input', () => {
    assert.deepEqual(extractLinks(''), []);
    assert.deepEqual(extractLinks(null), []);
    assert.deepEqual(extractLinks(undefined), []);
  });

  it('extracts markdown links for URLs and files with optional lines', () => {
    const text = [
      'See [docs](https://example.com/guide "Guide")',
      'and [wiki](https://en.wikipedia.org/wiki/Foo_(bar))',
      'and [impl](src/app/links.mjs:42)',
      'and [anchor](#section)',
      'and [win](<C:\\My Docs\\notes.md#L7>).',
    ].join(' ');
    assert.deepEqual(extractLinks(text), [
      { kind: 'url', target: 'https://example.com/guide' },
      { kind: 'url', target: 'https://en.wikipedia.org/wiki/Foo_(bar)' },
      { kind: 'file', target: 'src/app/links.mjs', line: 42 },
      { kind: 'file', target: 'C:\\My Docs\\notes.md', line: 7 },
    ]);
  });

  it('extracts autolinks and ignores HTML/JSX tags', () => {
    const text = '<div>Visit <https://example.com/a> or <file:///tmp/x.txt>.</div>';
    assert.deepEqual(extractLinks(text), [
      { kind: 'url', target: 'https://example.com/a' },
      { kind: 'url', target: 'file:///tmp/x.txt' },
    ]);
  });

  it('extracts bare URLs and trims trailing punctuation while keeping balanced parens', () => {
    const text = 'Check (https://example.com/a_(b)), http://localhost:3000/api?x=1.';
    assert.deepEqual(extractLinks(text), [
      { kind: 'url', target: 'https://example.com/a_(b)' },
      { kind: 'url', target: 'http://localhost:3000/api?x=1' },
    ]);
  });

  it('extracts path-like tokens (relative, line-numbered, Windows, Unix) without URL/prose false positives', () => {
    const text = [
      'Files: docs/x.md, src/a.mjs:42, test/b.mjs:10:5,',
      'C:\\Users\\jorge\\notes.txt:12, ./local/run.sh, ../up/cfg.json, /var/log/app.log.',
      'Ignore and/or, true/false, 12/02/2026.',
      'URL https://example.com/docs/x.md should not emit docs/x.md again if only in URL.',
    ].join(' ');
    // Note: docs/x.md appeared earlier as its own token, so let's also test URL-only separately.
    assert.deepEqual(extractLinks(text), [
      { kind: 'file', target: 'docs/x.md' },
      { kind: 'file', target: 'src/a.mjs', line: 42 },
      { kind: 'file', target: 'test/b.mjs', line: 10 },
      { kind: 'file', target: 'C:\\Users\\jorge\\notes.txt', line: 12 },
      { kind: 'file', target: './local/run.sh' },
      { kind: 'file', target: '../up/cfg.json' },
      { kind: 'file', target: '/var/log/app.log' },
      { kind: 'url', target: 'https://example.com/docs/x.md' },
    ]);

    assert.deepEqual(extractLinks('Only URL https://example.com/docs/y.md here.'), [
      { kind: 'url', target: 'https://example.com/docs/y.md' },
    ]);
  });

  it('preserves order, deduplicates identical entries, and strips ANSI SGR codes', () => {
    const text = '\x1b[32msrc/a.mjs:42\x1b[0m then https://x.dev then docs/x.md then src/a.mjs:42 and src/a.mjs:99';
    assert.deepEqual(extractLinks(text), [
      { kind: 'file', target: 'src/a.mjs', line: 42 },
      { kind: 'url', target: 'https://x.dev' },
      { kind: 'file', target: 'docs/x.md' },
      { kind: 'file', target: 'src/a.mjs', line: 99 },
    ]);
  });
});

describe('resolveFileLink', () => {
  it('resolves relative targets across baseDirs via fs.statSync', () => {
    const dirA = path.resolve('repo-a');
    const dirB = path.resolve('repo-b');
    const expected = path.resolve(dirB, 'docs/x.md');
    const checked = [];
    const mockFs = {
      statSync(p) {
        checked.push(p);
        if (p === expected) return { isFile: () => true, isDirectory: () => false };
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    };

    assert.equal(resolveFileLink('docs/x.md', [dirA, dirB], mockFs), expected);
    assert.deepEqual(checked, [path.resolve(dirA, 'docs/x.md'), expected]);
  });

  it('resolves absolute targets directly and returns null when missing', () => {
    const abs = path.resolve('some', 'file.mjs');
    const mockFs = {
      statSync(p) {
        if (p === abs) return { isFile: () => true, isDirectory: () => false };
        throw new Error('ENOENT');
      },
    };

    assert.equal(resolveFileLink(abs, [], mockFs), abs);
    assert.equal(resolveFileLink('missing.mjs', [path.resolve('repo')], mockFs), null);
    assert.equal(resolveFileLink('', [path.resolve('repo')], mockFs), null);
  });
});

describe('toFileUrl', () => {
  it('converts absolute paths to file:// URLs and encodes spaces', () => {
    const sample = path.resolve('dir with spaces', 'file.txt');
    const url = toFileUrl(sample);
    assert.ok(url.startsWith('file:///'));
    assert.ok(url.endsWith('/dir%20with%20spaces/file.txt'));
    assert.equal(toFileUrl('file:///already/url'), 'file:///already/url');
    assert.equal(toFileUrl(''), null);
  });
});

describe('osc52Copy', () => {
  it('builds an OSC 52 clipboard escape sequence with UTF-8 base64 payload', () => {
    assert.equal(osc52Copy('hello'), `\x1b]52;c;${Buffer.from('hello', 'utf8').toString('base64')}\x07`);
    assert.equal(osc52Copy('café 🚀'), `\x1b]52;c;${Buffer.from('café 🚀', 'utf8').toString('base64')}\x07`);
    assert.equal(osc52Copy(''), '\x1b]52;c;\x07');
  });
});

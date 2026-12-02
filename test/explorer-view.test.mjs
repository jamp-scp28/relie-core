import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { explorerState, explorerKey, renderExplorer, buildVisibleTree } from '../src/app/views/explorer.mjs';
import { stripAnsi, stringWidth } from '../src/app/term/width.mjs';

/**
 * Create an in-memory fake `fs` from a nested object tree.
 * Directories are plain objects; files are strings (or `{ content }` objects).
 */
function makeFakeFs(tree) {
  const resolveNode = (targetPath) => {
    const parts = String(targetPath).split('/').filter(Boolean);
    let cur = tree;
    for (const part of parts) {
      if (!cur || typeof cur !== 'object' || !(part in cur)) {
        return undefined;
      }
      cur = cur[part];
    }
    return cur;
  };

  return {
    readdirSync(dirPath, opts) {
      const node = resolveNode(dirPath);
      if (!node || typeof node !== 'object' || typeof node.content === 'string') {
        const err = new Error(`ENOENT: ${dirPath}`);
        err.code = 'ENOENT';
        throw err;
      }
      const names = Object.keys(node);
      if (opts?.withFileTypes) {
        return names.map((name) => {
          const child = node[name];
          const isDir = Boolean(child && typeof child === 'object' && typeof child.content !== 'string');
          return {
            name,
            isDirectory: () => isDir,
            isFile: () => !isDir,
          };
        });
      }
      return names;
    },
    statSync(targetPath) {
      const node = resolveNode(targetPath);
      if (node === undefined) {
        const err = new Error(`ENOENT: ${targetPath}`);
        err.code = 'ENOENT';
        throw err;
      }
      const isDir = Boolean(node && typeof node === 'object' && typeof node.content !== 'string');
      return {
        isDirectory: () => isDir,
        isFile: () => !isDir,
      };
    },
    readFileSync(filePath) {
      const node = resolveNode(filePath);
      if (typeof node === 'string') return node;
      if (node && typeof node === 'object' && typeof node.content === 'string') return node.content;
      const err = new Error(`ENOENT: ${filePath}`);
      err.code = 'ENOENT';
      throw err;
    },
  };
}

const SAMPLE_TREE = {
  repo: {
    src: {
      'index.mjs': 'export function main() {\n  return "hello";\n}\n',
      'utils.mjs': 'export const add = (a, b) => a + b;\n// TODO: optimize\n',
    },
    docs: {
      'guide.md': '# Guide\nWelcome to the explorer.\n',
    },
    'README.md': '# Repo\nLine two\nLine three\n',
    'package.json': '{"name":"repo"}\n',
  },
};

describe('explorer view', () => {
  it('initializes pure state with normalized roots collapsed by default', () => {
    const state = explorerState({ roots: ['/repo', { path: '/other', name: 'Other' }] });
    assert.equal(state.roots.length, 2);
    assert.deepEqual(state.roots[0], { path: '/repo', name: 'repo' });
    assert.deepEqual(state.roots[1], { path: '/other', name: 'Other' });
    assert.equal(state.expanded.size, 0);
    assert.equal(state.cursor, 0);
    assert.equal(state.mode, 'tree');
  });

  it('navigates with j/k and clamps at boundaries without mutating state', () => {
    const fs = makeFakeFs(SAMPLE_TREE);
    let s0 = explorerState({ roots: ['/repo'] });
    ({ state: s0 } = explorerKey(s0, 'l', { name: 'l' }, { fs }));
    const items = buildVisibleTree(s0, fs);
    // /repo, docs, src, package.json, README.md
    assert.equal(items.length, 5);

    const { state: s1 } = explorerKey(s0, 'j', { name: 'j' }, { fs });
    assert.equal(s1.cursor, 1);
    assert.equal(s0.cursor, 0);

    const { state: s2 } = explorerKey(s1, 'k', { name: 'k' }, { fs });
    assert.equal(s2.cursor, 0);

    const { state: sTop } = explorerKey(s2, 'k', { name: 'k' }, { fs });
    assert.equal(sTop.cursor, 0);

    const { state: sEnd } = explorerKey(s2, 'G', { name: 'g', shift: true }, { fs });
    assert.equal(sEnd.cursor, items.length - 1);
  });

  it('collapses and expands directories with h/l', () => {
    const fs = makeFakeFs(SAMPLE_TREE);
    let state = explorerState({ roots: ['/repo'] });
    assert.equal(buildVisibleTree(state, fs).length, 1);

    // Expand `/repo` root with l
    ({ state } = explorerKey(state, 'l', { name: 'l' }, { fs }));
    assert.equal(state.expanded.has('/repo'), true);

    // Move to `docs` (index 1)
    ({ state } = explorerKey(state, 'j', { name: 'j' }, { fs }));
    assert.equal(buildVisibleTree(state, fs)[state.cursor].path, '/repo/docs');

    // Expand `docs` with l
    ({ state } = explorerKey(state, 'l', { name: 'l' }, { fs }));
    assert.equal(state.expanded.has('/repo/docs'), true);
    let items = buildVisibleTree(state, fs);
    assert.equal(items[2].path, '/repo/docs/guide.md');

    // Pressing l again moves into first child
    ({ state } = explorerKey(state, 'l', { name: 'l' }, { fs }));
    assert.equal(items[state.cursor].path, '/repo/docs/guide.md');

    // Pressing h on child jumps back to parent `/repo/docs`
    ({ state } = explorerKey(state, 'h', { name: 'h' }, { fs }));
    assert.equal(items[state.cursor].path, '/repo/docs');

    // Pressing h on expanded `/repo/docs` collapses it
    ({ state } = explorerKey(state, 'h', { name: 'h' }, { fs }));
    assert.equal(state.expanded.has('/repo/docs'), false);
    assert.equal(buildVisibleTree(state, fs).length, 5);
  });

  it('previews file on Enter and renders tree | preview via hsplit', () => {
    const fs = makeFakeFs(SAMPLE_TREE);
    let state = explorerState({ roots: ['/repo'] });
    ({ state } = explorerKey(state, 'l', { name: 'l' }, { fs }));
    const items = buildVisibleTree(state, fs);
    const readmeIdx = items.findIndex((it) => it.path === '/repo/README.md');
    state = { ...state, cursor: readmeIdx };

    ({ state } = explorerKey(state, '\r', { name: 'return' }, { fs }));
    assert.equal(state.previewPath, '/repo/README.md');

    const output = renderExplorer(state, { width: 70, height: 10, fs });
    const lines = output.split('\n');
    assert.equal(lines.length, 10);

    for (const line of lines) {
      assert.equal(stringWidth(line), 70);
    }

    const plain = stripAnsi(output);
    assert.match(plain, /│/);
    assert.match(plain, /README\.md/);
    assert.match(plain, /# Repo/);
    assert.match(plain, /Line two/);
  });

  it('emits open-editor, new-session, and close actions', () => {
    const fs = makeFakeFs(SAMPLE_TREE);
    let state = explorerState({ roots: ['/repo'] });
    ({ state } = explorerKey(state, 'l', { name: 'l' }, { fs }));
    const items = buildVisibleTree(state, fs);
    const pkgIdx = items.findIndex((it) => it.path === '/repo/package.json');
    state = { ...state, cursor: pkgIdx };

    const editRes = explorerKey(state, 'e', { name: 'e' }, { fs });
    assert.deepEqual(editRes.action, { type: 'open-editor', path: '/repo/package.json' });

    const sessRes = explorerKey(state, 'n', { name: 'n' }, { fs });
    assert.deepEqual(sessRes.action, { type: 'new-session', path: '/repo/package.json' });

    const closeRes = explorerKey(state, 'q', { name: 'q' }, { fs });
    assert.deepEqual(closeRes.action, { type: 'close' });

    const escRes = explorerKey(state, '\x1b', { name: 'escape' }, { fs });
    assert.deepEqual(escRes.action, { type: 'close' });
  });

  it('supports / fuzzy find using fuzzyScore and jumps to match on Enter', () => {
    const fs = makeFakeFs(SAMPLE_TREE);
    let state = explorerState({ roots: ['/repo'] });

    ({ state } = explorerKey(state, '/', { name: '/' }, { fs }));
    assert.equal(state.mode, 'fuzzy');

    for (const ch of 'idx') {
      ({ state } = explorerKey(state, ch, { name: ch }, { fs }));
    }
    assert.equal(state.query, 'idx');

    const rendered = stripAnsi(renderExplorer(state, { width: 80, height: 12, fs }));
    assert.match(rendered, /\[FUZZY\]/);
    assert.match(rendered, /src\/index\.mjs/);

    ({ state } = explorerKey(state, '\r', { name: 'return' }, { fs }));
    assert.equal(state.mode, 'tree');
    assert.equal(state.expanded.has('/repo/src'), true);
    assert.equal(state.previewPath, '/repo/src/index.mjs');
    const items = buildVisibleTree(state, fs);
    assert.equal(items[state.cursor].path, '/repo/src/index.mjs');
  });

  it('supports ? content search and jumps to matched file and line on Enter', () => {
    const fs = makeFakeFs(SAMPLE_TREE);
    let state = explorerState({ roots: ['/repo'] });

    ({ state } = explorerKey(state, '?', { name: '?' }, { fs }));
    assert.equal(state.mode, 'search');

    for (const ch of 'TODO') {
      ({ state } = explorerKey(state, ch, { name: ch }, { fs }));
    }
    assert.equal(state.searchResults.length, 1);
    assert.equal(state.searchResults[0].path, '/repo/src/utils.mjs');
    assert.equal(state.searchResults[0].line, 2);

    const rendered = stripAnsi(renderExplorer(state, { width: 80, height: 12, fs }));
    assert.match(rendered, /\[SEARCH\]/);
    assert.match(rendered, /src\/utils\.mjs:2:/);

    ({ state } = explorerKey(state, '\r', { name: 'return' }, { fs }));
    assert.equal(state.mode, 'tree');
    assert.equal(state.previewPath, '/repo/src/utils.mjs');
    assert.equal(state.previewScroll, 1);
  });

  it('handles string-only readdirSync fallback and empty roots gracefully', () => {
    const baseFs = makeFakeFs(SAMPLE_TREE);
    const stringFs = {
      readdirSync(dir) {
        return baseFs.readdirSync(dir);
      },
      statSync(p) {
        return baseFs.statSync(p);
      },
      readFileSync(p) {
        return baseFs.readFileSync(p);
      },
    };

    let s = explorerState({ roots: ['/repo'] });
    ({ state: s } = explorerKey(s, 'l', { name: 'l' }, { fs: stringFs }));
    const items = buildVisibleTree(s, stringFs);
    assert.equal(items.length, 5);

    const empty = explorerState({ roots: [] });
    const out = stripAnsi(renderExplorer(empty, { width: 50, height: 6, fs: stringFs }));
    assert.match(out, /\(no roots\)/);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { explorerState, buildVisibleTree } from '../src/app/views/explorer.mjs';
import { activeRootForState, filterRoots } from '../src/app/views/explorer-scope.mjs';

function makeFakeFs(tree) {
  const resolveNode = (targetPath) => {
    const parts = String(targetPath).split('/').filter(Boolean);
    let cur = tree;
    for (const part of parts) {
      if (!cur || typeof cur !== 'object' || !(part in cur)) return undefined;
      cur = cur[part];
    }
    return cur;
  };

  return {
    readdirSync(dirPath, opts) {
      const node = resolveNode(dirPath);
      if (!node || typeof node !== 'object') return [];
      const names = Object.keys(node);
      if (opts?.withFileTypes) {
        return names.map((name) => {
          const child = node[name];
          const isDir = Boolean(child && typeof child === 'object');
          return { name, isDirectory: () => isDir, isFile: () => !isDir };
        });
      }
      return names;
    },
  };
}

describe('explorer-scope', () => {
  describe('activeRootForState', () => {
    it('resolves the active root under cursor across multiple repos', () => {
      const fs = makeFakeFs({
        alpha: { src: { 'a.mjs': '' }, 'README.md': '' },
        beta: { lib: { 'b.mjs': '' }, 'package.json': '' },
      });
      const state = {
        ...explorerState({ roots: ['/alpha', { path: '/beta', name: 'Beta Repo' }] }),
        expanded: new Set(['/alpha', '/beta']),
      };
      const items = buildVisibleTree(state, fs);
      // /alpha, /alpha/src, /alpha/README.md, /beta, /beta/lib, /beta/package.json
      assert.equal(activeRootForState({ ...state, cursor: 1 }, items)?.path, '/alpha');
      assert.deepEqual(activeRootForState({ ...state, cursor: 4 }, items), {
        path: '/beta',
        name: 'Beta Repo',
      });
    });

    it('clamps out-of-bounds, negative, and non-integer cursors', () => {
      const state = explorerState({ roots: ['/first', '/second'] });
      const items = [
        { path: '/first/a.mjs', rootPath: '/first' },
        { path: '/second/b.mjs', rootPath: '/second' },
      ];
      assert.equal(activeRootForState({ ...state, cursor: -5 }, items)?.path, '/first');
      assert.equal(activeRootForState({ ...state, cursor: 99 }, items)?.path, '/second');
      assert.equal(activeRootForState({ ...state, cursor: 1.5 }, items)?.path, '/first');
    });

    it('resolves by longest path prefix when item.rootPath is omitted', () => {
      const state = {
        roots: ['/work/app', '/work/app-web', 'C:\\repos\\core'],
        cursor: 1,
      };
      const items = [
        { path: '/work/app/index.js' },
        { path: '/work/app-web/src/main.js' },
        { path: 'C:\\repos\\core\\src\\lib.rs' },
      ];
      assert.equal(activeRootForState(state, items)?.path, '/work/app-web');
      assert.equal(activeRootForState({ ...state, cursor: 0 }, items)?.path, '/work/app');
      assert.equal(activeRootForState({ ...state, cursor: 2 }, items)?.path, 'C:\\repos\\core');
    });

    it('falls back to previewPath, then roots[0], then null when items is empty', () => {
      const state = {
        roots: [
          { path: '/alpha', name: 'alpha' },
          { path: '/beta', name: 'beta' },
        ],
        cursor: 0,
        previewPath: '/beta/src/index.mjs',
      };
      assert.equal(activeRootForState(state, [])?.path, '/beta');
      assert.equal(activeRootForState({ ...state, previewPath: null }, [])?.path, '/alpha');
      assert.equal(activeRootForState({ roots: [], cursor: 0 }, []), null);
      assert.equal(activeRootForState(null, undefined), null);
    });
  });

  describe('filterRoots', () => {
    it('returns all normalized roots when query is empty or whitespace', () => {
      const roots = ['/work/alpha/', { path: '/work/beta', name: 'Beta', branch: 'main' }];
      const res = filterRoots(roots, '   ');
      assert.equal(res.length, 2);
      assert.deepEqual(res[0], { path: '/work/alpha', name: 'alpha' });
      assert.deepEqual(res[1], { path: '/work/beta', name: 'Beta', branch: 'main' });
    });

    it('handles empty or invalid roots lists', () => {
      assert.deepEqual(filterRoots([], 'abc'), []);
      assert.deepEqual(filterRoots(null, 'abc'), []);
      assert.deepEqual(filterRoots(undefined, ''), []);
    });

    it('matches by name and path, ranking name matches above path-only matches', () => {
      const roots = [
        { path: '/clients/acme/docs', name: 'docs' },
        { path: '/work/acme-core', name: 'acme-core' },
        { path: '/work/my-acme', name: 'my-acme' },
        { path: '/work/other', name: 'other' },
      ];
      const res = filterRoots(roots, 'acme');
      assert.deepEqual(
        res.map((r) => r.name),
        ['acme-core', 'my-acme', 'docs']
      );
    });

    it('filters large root lists quickly and accurately', () => {
      const largeRoots = [];
      for (let i = 0; i < 5000; i++) {
        largeRoots.push({ path: `/repos/team-${i % 50}/service-${i}`, name: `service-${i}` });
      }
      largeRoots.push({ path: '/repos/special/relie-core', name: 'relie-core' });
      largeRoots.push({ path: '/repos/relie-core/docs', name: 'docs-site' });

      const start = performance.now();
      const matches = filterRoots(largeRoots, 'relie-core');
      const elapsedMs = performance.now() - start;

      assert.equal(matches.length, 2);
      assert.equal(matches[0].name, 'relie-core');
      assert.equal(matches[1].name, 'docs-site');
      assert.ok(elapsedMs < 500, `expected fast filtering, took ${elapsedMs.toFixed(1)}ms`);
    });
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { flowGraphSignature, mergeFlowNodes, normalizeNodes } from '../web/public/components/flow.mjs';

const node = (id, x, y, data = {}) => ({ id, position: { x, y }, data });

describe('flow graph stability (cards must not flicker while the coordinator runs)', () => {
  it('flowGraphSignature is equal for identical content and differs when anything shown changes', () => {
    const a = normalizeNodes([node('a', 0, 0, { title: 'Plan', status: 'done' }), node('b', 0, 100, { title: 'Run' })]);
    const b = normalizeNodes([node('a', 0, 0, { title: 'Plan', status: 'done' }), node('b', 0, 100, { title: 'Run' })]);
    assert.equal(flowGraphSignature(a), flowGraphSignature(b));
    b[1].data.title = 'Run tests';
    assert.notEqual(flowGraphSignature(a), flowGraphSignature(b));
  });

  it('flowGraphSignature returns null for unserialisable data so callers always rebuild', () => {
    const cyclic = { id: 'x', position: { x: 0, y: 0 }, data: {} };
    cyclic.data.self = cyclic;
    assert.equal(flowGraphSignature([cyclic]), null);
  });

  it('mergeFlowNodes keeps measured size and selection, so a rebuilt node is never unmeasured (hidden)', () => {
    const prev = [{ ...node('a', 0, 0, { title: 'Plan' }), width: 280, height: 96, selected: true }];
    const next = normalizeNodes([node('a', 0, 0, { title: 'Plan', status: 'running' })]);
    const [merged] = mergeFlowNodes(prev, next, { prevRaw: new Map([['a', { x: 0, y: 0 }]]) });
    assert.equal(merged.width, 280);
    assert.equal(merged.height, 96);
    assert.equal(merged.selected, true);
    assert.equal(merged.data.status, 'running', 'new content wins');
  });

  it('mergeFlowNodes leaves a brand-new node as the layout gave it', () => {
    const next = normalizeNodes([node('new', 10, 20, {})]);
    const [merged] = mergeFlowNodes([], next);
    assert.deepEqual(merged.position, { x: 10, y: 20 });
    assert.equal(merged.width, undefined);
  });

  it('mergeFlowNodes keeps a dragged position only while the layout did not move that node', () => {
    const dragged = { ...node('a', 500, 500), width: 100, height: 50 };
    const sameLayout = mergeFlowNodes([dragged], normalizeNodes([node('a', 0, 0)]), { prevRaw: new Map([['a', { x: 0, y: 0 }]]) });
    assert.deepEqual(sameLayout[0].position, { x: 500, y: 500 });

    const layoutMoved = mergeFlowNodes([dragged], normalizeNodes([node('a', 0, 140)]), { prevRaw: new Map([['a', { x: 0, y: 0 }]]) });
    assert.deepEqual(layoutMoved[0].position, { x: 0, y: 140 }, 'a relaid-out node follows the new layout');
  });

  it('mergeFlowNodes with reset (Auto layout) takes laid-out positions but still keeps measurements', () => {
    const dragged = { ...node('a', 500, 500), width: 100, height: 50 };
    const [merged] = mergeFlowNodes([dragged], normalizeNodes([node('a', 0, 0)]), { prevRaw: new Map([['a', { x: 0, y: 0 }]]), reset: true });
    assert.deepEqual(merged.position, { x: 0, y: 0 });
    assert.equal(merged.width, 100);
  });

  it('mergeFlowNodes drops nodes that left the graph', () => {
    const merged = mergeFlowNodes([{ ...node('gone', 0, 0), width: 1, height: 1 }], normalizeNodes([node('a', 0, 0)]));
    assert.deepEqual(merged.map((n) => n.id), ['a']);
  });
});

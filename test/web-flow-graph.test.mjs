import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { GROUP_LIMIT, NODE_W, SESSION_GROUP_ID, buildFlowGraph } from '../web/public/lib/flow-graph.mjs';

const VALID_KINDS = new Set([
  'orchestrator',
  'session_running',
  'session_done',
  'session_pending',
  'side_session',
  'batch_approved',
  'group',
  'batch_approval',
  'gate',
]);

function assertValidNodeShape(node) {
  assert.equal(typeof node.id, 'string');
  assert.ok(node.id.length > 0);
  assert.equal(node.type, 'relie');
  assert.equal(typeof node.position?.x, 'number');
  assert.equal(typeof node.position?.y, 'number');
  assert.ok(Number.isFinite(node.position.x));
  assert.ok(Number.isFinite(node.position.y));

  const d = node.data;
  assert.ok(VALID_KINDS.has(d.kind), `unexpected kind: ${d.kind}`);
  assert.equal(typeof d.title, 'string');
  assert.equal(typeof d.subtitle, 'string');
  assert.equal(typeof d.badge, 'string');
  assert.equal(typeof d.category, 'string');
  assert.ok(d.progress === null || (typeof d.progress === 'number' && d.progress >= 0 && d.progress <= 100));
  assert.ok(d.ref && typeof d.ref.type === 'string' && d.ref.id !== undefined);
  assert.ok(Array.isArray(d.actions));
  for (const a of d.actions) {
    assert.equal(typeof a.id, 'string');
    assert.equal(typeof a.label, 'string');
    assert.equal(typeof a.tone, 'string');
  }
}

function assertValidEdgeShape(edge, nodeIds) {
  assert.equal(typeof edge.id, 'string');
  assert.ok(nodeIds.has(edge.source), `missing edge source: ${edge.source}`);
  assert.ok(nodeIds.has(edge.target), `missing edge target: ${edge.target}`);
  assert.equal(edge.type, 'smoothstep');
  assert.equal(typeof edge.style?.stroke, 'string');
  assert.equal(edge.style?.strokeWidth, 1.5);
  assert.equal(edge.markerEnd?.type, 'arrowclosed');
  assert.equal(edge.markerEnd?.color, edge.style.stroke);
}

describe('web/public/lib/flow-graph buildFlowGraph', () => {
  it('returns empty graph when neither goal nor detail is provided', () => {
    assert.deepEqual(buildFlowGraph(), { nodes: [], edges: [] });
    assert.deepEqual(buildFlowGraph({ goal: null, detail: null, approvals: [] }), { nodes: [], edges: [] });
  });

  it('builds a single orchestrator node when goal has no sessions or batches', () => {
    const { nodes, edges } = buildFlowGraph({
      goal: { id: 12, title: 'Bootstrap flow UI', status: 'open' },
    });
    assert.equal(nodes.length, 1);
    assert.equal(edges.length, 0);
    assertValidNodeShape(nodes[0]);
    assert.equal(nodes[0].data.kind, 'orchestrator');
    assert.equal(nodes[0].position.y, 0);
    assert.deepEqual(nodes[0].data.ref, { type: 'goal', id: 12 });
    assert.ok(nodes[0].data.actions.some((a) => a.id === 'new_session'));
  });

  it('maps full goal topology matching aether tier layout, kinds, and edge labels', () => {
    const goal = { id: 75, title: 'EU market expansion', status: 'working' };
    const detail = {
      goal,
      sessions: [
        { id: 's-main', title: 'Main Session: Orchestrator', status: 'running', engine: 'claude', model: 'opus' },
        { id: 's-indep', title: 'Benelux Pricing Watcher', status: 'running', engine: 'codex', model: 'gpt-5', progress: 72 },
        { id: 's-t1', title: 'Market Data', status: 'idle', engine: 'claude', parentId: 's-main' },
        { id: 's-t2', title: 'Competitor Intel', status: 'running', engine: 'claude', parentId: 's-main', progress: 85 },
        { id: 's-side', title: 'Side Session: Alpha Margin', status: 'idle', engine: 'claude', parentId: 's-t2' },
      ],
      batches: [
        {
          id: 1,
          sourceSessionId: 's-main',
          title: 'Batch 01: Market & Intel',
          status: 'running',
          tasks: [
            { id: 101, title: 'Sub-agent 01: Market Data', status: 'done', sessionId: 's-t1' },
            { id: 102, title: 'Sub-agent 02: Competitor Intel', status: 'running', sessionId: 's-t2' },
          ],
        },
      ],
      batchPlans: [
        {
          id: 'plan:s-main',
          sessionId: 's-main',
          title: 'Batch 02: Financial & Risk',
          status: 'draft',
          tasks: [
            { id: 'p1', title: 'Sub-agent 03: Financial Synth', status: 'planned' },
            { id: 'p2', title: 'Sub-agent 04: Regulatory Risk', status: 'planned' },
          ],
        },
      ],
      gates: [
        { id: 9, session: 's-main', text: 'Confirm Q3 budget cap before deploy' },
      ],
      tasks: [],
    };

    const { nodes, edges } = buildFlowGraph({ goal, detail, approvals: [] });
    const nodeIds = new Set(nodes.map((n) => n.id));
    for (const n of nodes) assertValidNodeShape(n);
    for (const e of edges) assertValidEdgeShape(e, nodeIds);

    // Every requested kind is represented
    const kinds = new Set(nodes.map((n) => n.data.kind));
    for (const k of ['orchestrator', 'batch_approved', 'batch_approval', 'gate', 'session_running', 'session_done', 'session_pending', 'side_session']) {
      assert.ok(kinds.has(k), `missing kind ${k}`);
    }

    // Batch-linked sessions (s-t1, s-t2) are NOT duplicated as independent Tier 1 nodes
    const sessionRefs = nodes.filter((n) => n.data.ref.type === 'session').map((n) => n.data.ref.id);
    assert.deepEqual(sessionRefs.sort(), ['s-indep', 's-main', 's-side', 's-t1', 's-t2']);

    // Tree rows: each depth is one 200px row (0 -> 200 -> 400 -> 600)
    const byId = new Map(nodes.map((n) => [n.id, n]));
    assert.equal(byId.get('main').position.y, 0);
    assert.equal(byId.get('batch-1').position.y, 200);
    assert.equal(byId.get('plan-s-main').position.y, 200);
    assert.equal(byId.get('gate-9').position.y, 200);
    assert.equal(byId.get('session-s-indep').position.y, 200);
    assert.equal(byId.get('task-1-101').position.y, 400);
    assert.equal(byId.get('task-1-102').position.y, 400);
    assert.equal(byId.get('plan-s-main-task-p1').position.y, 400);
    assert.equal(byId.get('plan-s-main-task-p2').position.y, 400);
    assert.equal(byId.get('session-s-side').position.y, 600);

    // Edge labels and styles match reference
    const edgeTo = (targetId) => edges.find((e) => e.target === targetId);
    assert.equal(edgeTo('batch-1').label, 'batch 01');
    assert.equal(edgeTo('batch-1').style.stroke, '#10B981');

    assert.equal(edgeTo('plan-s-main').label, 'needs approval');
    assert.equal(edgeTo('plan-s-main').animated, true);
    assert.equal(edgeTo('plan-s-main').style.stroke, '#F59E0B');

    assert.equal(edgeTo('session-s-indep').label, 'independent');
    assert.equal(edgeTo('session-s-indep').animated, true);
    assert.equal(edgeTo('session-s-indep').style.stroke, '#3B82F6');

    assert.equal(edgeTo('gate-9').label, 'gate');
    assert.equal(edgeTo('gate-9').style.stroke, '#F59E0B');

    assert.equal(edgeTo('plan-s-main-task-p1').label, 'gated');
    assert.equal(edgeTo('plan-s-main-task-p1').style.stroke, '#64748B');
    assert.equal(edgeTo('plan-s-main-task-p1').style.strokeDasharray, '4 4');

    const sideEdge = edgeTo('session-s-side');
    assert.equal(sideEdge.source, 'task-1-102');
    assert.equal(sideEdge.label, 'side-question');
    assert.equal(sideEdge.style.stroke, '#8B5CF6');
    assert.equal(sideEdge.style.strokeDasharray, '4 3');
  });

  it('supports numeric detail.batchPlans count from /api/goals/:id/detail', () => {
    const { nodes, edges } = buildFlowGraph({
      goal: { id: 5, title: 'Numeric plans', status: 'waiting' },
      detail: {
        sessions: [{ id: 's-1', title: 'Main', status: 'idle' }],
        batches: [],
        gates: [],
        batchPlans: 2,
      },
    });
    const planNodes = nodes.filter((n) => n.data.kind === 'batch_approval');
    assert.equal(planNodes.length, 2);
    assert.equal(planNodes[0].position.y, 200);
    assert.equal(planNodes[1].position.y, 200);
    assert.notEqual(planNodes[0].position.x, planNodes[1].position.x);
    assert.ok(edges.every((e) => e.label === 'needs approval' && e.animated === true));
  });

  it('annotates nodes with approval badge and allow/deny actions from approvals', () => {
    const { nodes } = buildFlowGraph({
      goal: { id: 8, title: 'Approval test', status: 'working' },
      detail: {
        sessions: [
          { id: 's-main', title: 'Orchestrator', status: 'running' },
          { id: 's-side', title: 'Side Q', status: 'running', parentId: 's-main' },
        ],
        batches: [],
        gates: [],
      },
      approvals: [
        { id: 'apr-1', sessionId: 's-side', tool: 'Bash', summary: 'Run migration' },
        { id: 'apr-other', sessionId: 'unrelated-session', tool: 'Bash', summary: 'Other goal' },
      ],
    });
    const side = nodes.find((n) => n.data.ref.id === 's-side');
    assert.equal(side.data.badge, 'Needs You');
    assert.deepEqual(
      side.data.actions.map((a) => a.id),
      ['approve', 'deny', 'stop'],
    );
    const main = nodes.find((n) => n.id === 'main');
    assert.ok(!main.data.actions.some((a) => a.id === 'approve'));
  });

  it('handles nested side sessions without overlapping and breaks parentId cycles', () => {
    const { nodes, edges } = buildFlowGraph({
      goal: { id: 9, title: 'Nested side sessions', status: 'working' },
      detail: {
        sessions: [
          { id: 's-main', title: 'Main', status: 'running' },
          { id: 's-1', title: 'Indep 1', status: 'running' },
          { id: 's-c1', title: 'Side A', status: 'idle', parentId: 's-1' },
          { id: 's-c2', title: 'Side B', status: 'running', parentId: 's-1' },
          { id: 's-gc', title: 'Grandchild Side', status: 'running', parentId: 's-c1' },
          { id: 's-cyc1', title: 'Cycle 1', status: 'idle', parentId: 's-cyc2' },
          { id: 's-cyc2', title: 'Cycle 2', status: 'idle', parentId: 's-cyc1' },
        ],
        batches: [],
        gates: [],
      },
    });
    const nodeIds = new Set(nodes.map((n) => n.id));
    for (const n of nodes) assertValidNodeShape(n);
    for (const e of edges) assertValidEdgeShape(e, nodeIds);

    // Side A and Side B on row 2 (y=400) must not overlap
    const byRefId = new Map(nodes.map((n) => [n.data.ref.id, n]));
    assert.equal(byRefId.get('s-c1').position.y, 400);
    assert.equal(byRefId.get('s-c2').position.y, 400);
    assert.ok(Math.abs(byRefId.get('s-c1').position.x - byRefId.get('s-c2').position.x) >= 220);

    // Grandchild on row 3 (y=600)
    assert.equal(byRefId.get('s-gc').position.y, 600);
    assert.ok(edges.some((e) => e.source === byRefId.get('s-c1').id && e.target === byRefId.get('s-gc').id));

    // Cyclic sessions still placed and connected without infinite loops
    assert.ok(byRefId.has('s-cyc1'));
    assert.ok(byRefId.has('s-cyc2'));
  });
});

describe('flow-graph collapsing and layout', () => {
  const overlaps = (nodes) => {
    const H = 160;
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i].position;
        const b = nodes[j].position;
        if (Math.abs(a.x - b.x) < NODE_W && Math.abs(a.y - b.y) < H) return [nodes[i].id, nodes[j].id];
      }
    }
    return null;
  };

  const bigGoal = () => {
    const sessions = [{ id: 's-main', title: 'Main', status: 'running' }];
    for (let i = 0; i < 9; i += 1) sessions.push({ id: `s-i${i}`, title: `Idle ${i}`, status: 'idle' });
    sessions.push({ id: 's-src', title: 'Batch source', status: 'idle' });
    const mk = (id, n, status, src) => ({
      id,
      status,
      title: `Batch ${id}`,
      sourceSessionId: src,
      tasks: Array.from({ length: n }, (_, k) => {
        const sid = `s-b${id}-${k}`;
        sessions.push({ id: sid, title: `Task ${k}`, status: 'idle' });
        return { id: id * 100 + k, title: `Task ${k}`, status: 'done', sessionId: sid };
      }),
    });
    return {
      goal: { id: 1, title: 'Big', status: 'working' },
      detail: { sessions, batches: [mk(75, 10, 'merged', 's-main'), mk(76, 7, 'running', 's-src')], gates: [], plans: [] },
    };
  };

  it('collapses finished batches by default and expands running ones', () => {
    const { nodes } = buildFlowGraph(bigGoal());
    const ids = new Set(nodes.map((n) => n.id));
    assert.ok(!ids.has('task-75-7500'), 'merged batch tasks hidden');
    assert.ok(ids.has('task-76-7600'), 'running batch tasks shown');
    const toggle = nodes.find((n) => n.id === 'batch-75').data.actions.find((a) => a.id === 'toggle');
    assert.deepEqual(toggle.ref, { type: 'toggle', id: 'batch-75', expanded: false });
    assert.equal(toggle.label, 'Show 10 sessions');
  });

  it('honours explicit expanded overrides', () => {
    const { nodes } = buildFlowGraph({ ...bigGoal(), expanded: { 'batch-75': true, 'batch-76': false } });
    const ids = new Set(nodes.map((n) => n.id));
    assert.ok(ids.has('task-75-7500'));
    assert.ok(!ids.has('task-76-7600'));
  });

  it(`groups idle independent sessions beyond ${GROUP_LIMIT} into one expandable node`, () => {
    const { nodes, edges } = buildFlowGraph(bigGoal());
    const group = nodes.find((n) => n.id === SESSION_GROUP_ID);
    assert.ok(group, 'group node present');
    assert.equal(group.data.kind, 'group');
    const independents = nodes.filter((n) => n.data.category === 'Independent Session');
    assert.ok(independents.some((n) => n.data.ref.id === 's-src'), 'batch source session always shown');
    assert.equal(independents.length, GROUP_LIMIT);
    assert.equal(group.data.badge, `+${10 - GROUP_LIMIT}`);
    assert.ok(edges.some((e) => e.target === SESSION_GROUP_ID));

    const open = buildFlowGraph({ ...bigGoal(), expanded: { [SESSION_GROUP_ID]: true } });
    assert.equal(open.nodes.filter((n) => n.data.category === 'Independent Session').length, 10);
    assert.equal(open.nodes.find((n) => n.id === SESSION_GROUP_ID).data.ref.expanded, true);
  });

  it('never overlaps cards, collapsed or fully expanded', () => {
    for (const expanded of [{}, { [SESSION_GROUP_ID]: true, 'batch-75': true }]) {
      const { nodes } = buildFlowGraph({ ...bigGoal(), expanded });
      assert.equal(overlaps(nodes), null);
    }
  });

  it('puts no "Open" action on any card', () => {
    const { nodes } = buildFlowGraph({ ...bigGoal(), expanded: { [SESSION_GROUP_ID]: true, 'batch-75': true } });
    for (const n of nodes) assert.ok(!n.data.actions.some((a) => a.label === 'Open'), n.id);
  });

  it('gives completed batches their own kind and cyan edge, apart from running batches', () => {
    const goal = { id: 9, title: 'G', status: 'working' };
    const detail = {
      goal,
      sessions: [{ id: 's-main', status: 'running' }],
      batches: [
        { id: 1, title: 'Done', status: 'merged', sourceSessionId: 's-main', tasks: [] },
        { id: 2, title: 'PR', status: 'pr_open', sourceSessionId: 's-main', tasks: [] },
        { id: 3, title: 'Live', status: 'running', sourceSessionId: 's-main', tasks: [] },
      ],
    };
    const { nodes, edges } = buildFlowGraph({ goal, detail });
    const kind = (id) => nodes.find((n) => n.id === id).data.kind;
    assert.equal(kind('batch-1'), 'batch_done');
    assert.equal(kind('batch-2'), 'batch_done');
    assert.equal(kind('batch-3'), 'batch_approved');
    assert.equal(edges.find((e) => e.target === 'batch-1').style.stroke, '#22D3EE');
    assert.equal(edges.find((e) => e.target === 'batch-3').style.stroke, '#10B981');
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  itemState,
  goalState,
  goalStateLabel,
  loopTrack,
  goalMap,
  mapSummary,
  batchWaves,
  decisions,
  stripGoals,
  indexRows,
  attentionGoals,
} from '../web/public/lib/study-model.mjs';
import { filterGroups, projectGroups } from '../web/public/components/study/goals.mjs';

const NOW = Date.parse('2026-12-17T12:00:00Z');
const session = (id, goalId, status, extra = {}) => ({ id, goalId, status, title: id, createdAt: '2026-12-17T10:00:00Z', updatedAt: '2026-12-17T10:30:00Z', parentId: null, ...extra });
const task = (id, wave, status, sessionId = null, extra = {}) => ({ id, wave, ord: id, title: `Task ${id}`, status, sessionId, ...extra });

describe('web/public/lib/study-model.mjs', () => {
  it('maps any status onto the six display states', () => {
    assert.equal(itemState('running'), 'running');
    assert.equal(itemState('working'), 'running');
    assert.equal(itemState('merged'), 'done');
    assert.equal(itemState('idle'), 'done');
    assert.equal(itemState('failed'), 'blocked');
    assert.equal(itemState('waiting'), 'review');
    assert.equal(itemState('paused'), 'paused');
    assert.equal(itemState('pending'), 'queued');
    assert.equal(itemState(undefined), 'queued');
  });

  it('derives the goal state with blocked > review > paused > running > queued', () => {
    const g = { id: 1, status: 'working', liveSessions: 0, sessions: 1 };
    assert.equal(goalState({ ...g, status: 'done' }), 'done');
    assert.equal(goalState({ ...g, status: 'blocked' }), 'blocked');
    const failed = { goal: { id: 1 }, sessions: [], batches: [{ id: 9, tasks: [task(1, 1, 'failed')] }] };
    assert.equal(goalState(g, { detail: failed }), 'blocked');
    assert.equal(goalState(g, { approvals: [{ sessionId: 's1' }], sessions: [session('s1', 1, 'running')] }), 'review');
    assert.equal(goalState({ ...g, openProposals: 1 }), 'review');
    assert.equal(goalState(g, { detail: { goal: { id: 1 }, sessions: [], loop: { state: { paused: true } } } }), 'paused');
    assert.equal(goalState({ ...g, liveSessions: 2 }), 'running');
    assert.equal(goalState(g), 'queued');
    assert.equal(goalStateLabel(g, 'queued'), 'Idle');
    assert.equal(goalStateLabel({ ...g, sessions: 0 }, 'queued'), 'Queued');
    assert.equal(goalStateLabel({ status: 'dropped' }, 'done'), 'Dropped');
  });

  it('builds the loop track from the loop ledger only (batches stay on the map)', () => {
    const goal = { id: 1 };
    const loop = { name: 'ship', state: {}, ledger: [{ key: 'a', title: 'Plan', status: 'done' }, { key: 'x', title: 'Old', status: 'done', retired: true }, { key: 'b', title: 'Build', status: 'running' }, { key: 'c', title: 'Ship', status: 'pending' }] };
    const t = loopTrack(goal, { goal, loop });
    assert.equal(t.kind, 'loop');
    assert.deepEqual(t.stages.map((s) => `${s.title}:${s.state}`), ['Plan:done', 'Build:running', 'Ship:queued']);
    assert.equal(t.step, 1);
    const batchOnly = loopTrack(goal, { goal, batches: [{ id: 3, status: 'running', tasks: [task(1, 1, 'done'), task(2, 2, 'failed')] }] });
    assert.equal(batchOnly.kind, 'none', 'a batch is not a loop');
    assert.deepEqual(batchOnly.stages, []);
    assert.equal(loopTrack(goal, { goal }).kind, 'none');
  });

  it('puts the batch source session at the centre and its tasks on the branches', () => {
    const goal = { id: 1 };
    const detail = {
      goal,
      sessions: [session('lead', 1, 'idle'), session('w1', 1, 'idle'), session('w2', 1, 'running')],
      batches: [{ id: 30, status: 'running', sourceSessionId: 'lead', tasks: [task(1, 1, 'done', 'w1'), task(2, 2, 'running', 'w2'), task(3, 3, 'queued')] }],
    };
    const map = goalMap(goal, detail, { approvals: [{ sessionId: 'w2', tool: 'Bash' }], now: NOW });
    assert.equal(map.main.id, 'lead');
    assert.equal(map.source, 'batch');
    assert.deepEqual(map.branches.map((b) => b.state), ['done', 'review', 'queued']);
    assert.equal(map.branches[1].desc, 'Allow Bash?');
    assert.equal(map.branches[2].desc, 'Waiting for wave 2');
    assert.equal(map.branches[2].kind, 'Task');
    assert.deepEqual(batchWaves(map), { total: 3, current: 2 });
    assert.equal(mapSummary(map), 'Batch 30   /   wave 2 of 3   /   1 of 3 done');
    const empty = goalMap(goal, { goal, sessions: [] });
    assert.equal(empty.main, null);
    assert.equal(mapSummary(empty), 'No sessions yet');
  });

  it('lists decisions: approvals, failed tasks, gates, plans and pauses', () => {
    const goal = { id: 2 };
    const detail = {
      goal,
      sessions: [session('s1', 2, 'running')],
      batches: [{ id: 40, status: 'blocked', tasks: [task(7, 1, 'failed', 's1', { error: 'Merge: conflicts in a.ts' })] }],
      gates: [{ id: 401, session: 's1', text: 'Confirm replay' }],
      plans: [{ id: 'p', title: 'Plan', tasks: [{ id: 1, title: 'A' }] }],
      pause: { paused: true, questions: ['Which?'], summary: 'Need input' },
    };
    const d = decisions(goal, detail, { approvals: [{ id: 'ap', sessionId: 's1', tool: 'Bash' }, { id: 'other', sessionId: 'zz' }] });
    assert.deepEqual(d.map((x) => x.kind), ['approval', 'failed', 'gate', 'plan', 'pause']);
    assert.match(d[1].title, /merge conflict/);
    assert.deepEqual(d[0].choices.map((c) => c.id), ['allow', 'always', 'deny']);
    assert.ok(d.every((x) => x.primary[x.choices[0].id]));
  });

  it('orders the goal strip pins first, keeps the selected goal, and searches the index', () => {
    const goals = [
      { id: 1, title: 'One', status: 'working', liveSessions: 1 },
      { id: 2, title: 'Two', status: 'blocked' },
      { id: 3, title: 'Three', status: 'open', project: 'Web' },
      { id: 4, title: 'Four', status: 'done' },
      { id: 5, kind: 'group', title: 'Group' },
    ];
    const strip = stripGoals({ goals, pins: [3], selectedGoalId: 4 }, 3);
    assert.equal(strip[0].goal.id, 3);
    assert.ok(strip.some((x) => x.goal.id === 4));
    assert.equal(strip.length, 3);
    assert.deepEqual(attentionGoals({ goals }).map((g) => g.id), [2]);
    assert.deepEqual(indexRows({ goals }, 'web').map((r) => r.goal.id), [3]);
    assert.equal(indexRows({ goals }).at(-1).goal.id, 4, 'closed goals last');
  });

  it('groups several batches with their waves and keys tasks by batch', () => {
    const goal = { id: 6 };
    const detail = {
      goal,
      sessions: [session('lead', 6, 'idle'), session('a', 6, 'idle'), session('b', 6, 'running')],
      batches: [
        { id: 1, status: 'done', sourceSessionId: 'lead', tasks: [task(1, 1, 'done', 'a')] },
        { id: 2, status: 'running', sourceSessionId: 'lead', tasks: [task(1, 1, 'failed', 'b'), task(2, 2, 'queued')] },
      ],
    };
    const map = goalMap(goal, detail, { now: NOW });
    assert.equal(map.main.id, 'lead');
    assert.deepEqual(map.groups.map((g) => [g.key, g.state, g.waves.length, g.desc]), [['b:1', 'done', 1, '1 of 1 done'], ['b:2', 'blocked', 2, '0 of 2 done']]);
    // Task ids repeat across batches, so keys carry the batch.
    assert.deepEqual(map.branches.map((b) => b.key), ['t:1:1', 't:2:1', 't:2:2']);
    assert.deepEqual(map.targets.map((t) => t.key), ['b:1', 'b:2']);
    assert.equal(mapSummary(map), '2 batches   /   1 of 3 done');
    const failed = decisions(goal, detail).find((x) => x.kind === 'failed');
    assert.equal(failed.branchKey, 't:2:1');
    // A batch whose source is a task session does not become the main session.
    const fromTask = goalMap(goal, { ...detail, batches: [{ ...detail.batches[0], sourceSessionId: 'a' }] });
    assert.equal(fromTask.main.id, 'lead');
  });

  it('groups goals by project with pins first and filters by title, project, #id or session', () => {
    const st = {
      goals: [
        { id: 1, title: 'Ship offline mode', project: 'Mobile', status: 'working' },
        { id: 2, title: 'Billing', project: 'Payments', status: 'done' },
        { id: 3, title: 'Settings', project: 'Payments', status: 'open' },
        { id: 9, kind: 'group', title: 'Group' },
      ],
      pins: [3],
      sessions: [session('s', 1, 'running', { title: 'Fix the importer' })],
    };
    const groups = projectGroups(st);
    assert.deepEqual(groups.map((p) => [p.name, p.rows.map((r) => r.goal.id)]), [['Payments', [3, 2]], ['Mobile', [1]]]);
    assert.equal(groups[0].rows[0].pinned, true);
    const ids = (q) => filterGroups(groups, q, st.sessions).flatMap((p) => p.rows.map((r) => r.goal.id));
    assert.deepEqual(ids('pay'), [3, 2]);
    assert.deepEqual(ids('#2'), [2]);
    assert.deepEqual(ids('importer'), [1]);
    assert.deepEqual(ids('zzz'), []);
    assert.equal(filterGroups(groups, '  '), groups);
  });
});

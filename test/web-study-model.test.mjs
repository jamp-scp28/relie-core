import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFixture } from './fixtures/schema.mjs';
import { addGoal, closeGoal } from '../src/infra/db/goals.mjs';
import { addTurn, createSession, listGoalSessions } from '../src/infra/db/sessions.mjs';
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
import { makeKit, readPalette, syncMotion } from '../web/public/components/study/svg.mjs';
import { mapView, visibleBranches, renderLoopBar, loopStopAnchor, STAGES_PER_PAGE } from '../web/public/components/study/views.mjs';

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
    assert.deepEqual(map.groups.map((g) => [g.key, g.state, g.waves.length, g.desc]), [['b:2', 'blocked', 2, '0 of 2 done'], ['b:1', 'done', 1, '1 of 1 done']]);
    // Task ids repeat across batches, so keys carry the batch.
    assert.deepEqual(map.branches.map((b) => b.key), ['t:1:1', 't:2:1', 't:2:2']);
    assert.deepEqual(map.targets.map((t) => t.key), ['b:2', 'b:1']);
    assert.equal(mapSummary(map), '2 batches   /   1 of 3 done');
    const failed = decisions(goal, detail).find((x) => x.kind === 'failed');
    assert.equal(failed.branchKey, 't:2:1');
    // A batch whose source is a task session does not become the main session.
    const fromTask = goalMap(goal, { ...detail, batches: [{ ...detail.batches[0], sourceSessionId: 'a' }] });
    assert.equal(fromTask.main.id, 'lead');
  });

  it('orders mixed targets by activity and marks the latest even when the map overflows', () => {
    const goal = { id: 1 };
    const at = (minutes) => new Date(NOW - minutes * 60000).toISOString();
    const detail = {
      goal, sessions: [
        session('lead', 1, 'idle'), session('side', 1, 'idle', { updatedAt: at(2) }),
        session('worker', 1, 'idle', { updatedAt: at(1) }),
      ],
      batches: [
        { id: 90, status: 'done', updatedAt: at(5), tasks: [] },
        { id: 15, status: 'done', sourceSessionId: 'lead', tasks: [task(1, 1, 'done', 'worker')] },
        { id: 32, status: 'done', reviews: [{ updatedAt: at(3) }] },
      ],
    };
    const make = () => goalMap(goal, detail, { now: NOW });
    const map = make();
    assert.deepEqual(map.targets.map((b) => b.key), ['b:15', 's:side', 'b:32', 'b:90']);
    assert.equal(map.latest.age, '1m ago');
    assert.equal(map.latest.key, 'b:15');
    const crowded = visibleBranches([...map.targets, ...Array.from({ length: 10 }, () => ({ state: 'review' }))]);
    assert.equal(crowded[0], map.latest);
    assert.ok(crowded.at(-1).more);
    detail.sessions[1].updatedAt = at(0.5);
    assert.equal(make().latest.key, 's:side');
    detail.sessions[0].updatedAt = at(0);
    assert.equal(make().latest.key, 's:lead');
    const svg = mapView(makeKit(readPalette()), { goal, map: make(), decisions: [] });
    assert.equal(svg.match(/>LATEST</g).length, 1);
    assert.equal(goalMap(goal, { goal, plans: [{ tasks: [{ id: 1 }] }] }).latest, null);
  });

  it('uses the last turn when closing a goal stamps every session with one timestamp', () => {
    const db = createFixture();
    try {
      const goal = { id: addGoal(db, { title: 'Ship' }) };
      for (const id of ['lead', 'side']) {
        createSession(db, { id, title: id, goalId: goal.id, parentId: id === 'side' ? 'lead' : null,
          engine: 'codex', now: '2026-12-17T09:00:00Z' });
        addTurn(db, { session: id, role: 'assistant', text: 'Done', now: id === 'lead' ? '2026-12-17T10:00:00Z' : '2026-12-17T11:00:00Z' });
      }
      closeGoal(db, goal.id, 'done', '2026-12-17T12:00:00Z');
      const sessions = listGoalSessions(db, goal.id);
      const { latest } = goalMap(goal, { goal, sessions }, { now: NOW });
      assert.equal(latest.key, 's:side');
      assert.equal(latest.age, '1h ago');
    } finally { db.close(); }
  });

  it('keeps dense loop labels readable and stage links absolute in both sizes', () => {
    const goal = { id: 1 };
    const ledger = Array.from({ length: 16 }, (_, i) => ({ title: 'Long step ' + i, status: i === 8 ? 'running' : 'pending' }));
    const track = loopTrack(goal, { goal, loop: { ledger } });
    assert.equal(track.step, 8);
    for (const compact of [true, false]) {
      const bar = renderLoopBar(makeKit(readPalette()), { goal, view: 'map', track, state: 'running', stageStart: 6, compact });
      assert.match(bar, /data-do="stage8"/);
      assert.equal(bar.match(/data-do="stage\d+"/g).length, 6);
      assert.match(bar, /data-do="stages-prev"/);
      assert.match(bar, /data-do="stages-next"/);
      assert.match(bar, /data-do="loop"/);
      assert.match(bar, /0 OF 16 DONE/);
    }
  });

  it('keeps pins across projects in pin order, searchable by their original project', () => {
    const st = {
      goals: [
        { id: 1, title: 'Ship offline mode', project: 'Mobile', status: 'working' },
        { id: 2, title: 'Billing', project: 'Payments', status: 'done' },
        { id: 3, title: 'Settings', project: 'Payments', status: 'open' },
        { id: 4, title: 'Sync', project: 'Mobile', status: 'open' },
        { id: 9, kind: 'group', title: 'Group' },
      ],
      pins: ['3', 4, 2],
      sessions: [session('s', 1, 'running', { title: 'Fix the importer' })],
    };
    const byGroup = (status) => projectGroups(st, status).map((p) => [p.name, p.rows.map((r) => r.goal.id)]);
    assert.deepEqual(byGroup(), [['Pinned', [3, 4]], ['Mobile', [1]]]);
    assert.deepEqual(byGroup('done'), [['Pinned', [2]]]);
    assert.deepEqual(byGroup('running'), [['Mobile', [1]]]);
    const groups = projectGroups(st, 'all');
    assert.deepEqual(byGroup('all'), [['Pinned', [3, 4, 2]], ['Mobile', [1]]]);
    const ids = (q) => filterGroups(groups, q, st.sessions).flatMap((p) => p.rows.map((r) => r.goal.id));
    assert.deepEqual(ids('pay'), [3, 2]);
    assert.deepEqual(ids('#2'), [2]);
    assert.deepEqual(ids('importer'), [1]);
    assert.deepEqual(ids('zzz'), []);
    assert.equal(filterGroups(groups, '  '), groups);
  });

  it('sorts goals and project groups strictly by last active, modified, or active session recency', () => {
    const st = {
      goals: [
        { id: 1, status: 'open', lastActiveAt: '2026-12-17T10:00:00Z' },
        { id: 2, status: 'working', updatedAt: '2026-12-18T10:00:00Z', lastActiveAt: '2026-12-12T10:00:00Z' },
        { id: 3, status: 'blocked', lastActiveAt: '2026-12-15T10:00:00Z' },
        { id: 4, status: 'working', liveSessions: 1, lastActiveAt: '2026-12-14T10:00:00Z' },
        { id: 5, status: 'dropped', lastActiveAt: '2026-12-19T10:00:00Z' },
        { id: 6, status: 'open', gates: 1, lastActiveAt: '2026-12-16T10:00:00Z' },
      ],
      sessions: [
        session('s4', 4, 'running', { updatedAt: '2026-12-20T10:00:00Z' }),
      ],
    };
    const ids = (status) => projectGroups(st, status).flatMap((p) => p.rows.map((r) => r.goal.id));
    // Pure recency: #4 (session 12-20) > #2 (updatedAt 12-18) > #1 (12-17) > #6 (12-16) > #3 (12-15).
    assert.deepEqual(ids(), [4, 2, 1, 6, 3]);
    assert.deepEqual(ids('working'), [4, 2]);
    assert.deepEqual(ids('running'), [4]);
    assert.deepEqual(ids('review'), [6]);
    assert.deepEqual(ids('closed'), [5]);
    // Selecting a goal loads its detail; that must not move or recolour its row.
    st.goalDetail = { goal: { id: 1 }, blockedReason: 'Needs input', pause: { paused: false } };
    assert.deepEqual(ids('blocked'), [3]);
    assert.deepEqual(ids(), [4, 2, 1, 6, 3]);
  });

  it('anchors the resume capsule on the summit of the step the loop stopped on', () => {
    const stages = ['Plan', 'Build', 'Ship'].map((title, i) => ({ key: title, title, state: i === 0 ? 'done' : 'queued', refs: {} }));
    const vm = { view: 'map', track: { stages, step: 1 }, stageStart: 0, state: 'review', compact: false };
    const a = loopStopAnchor(vm);
    assert.equal(a.x, 800);
    assert.equal(a.y, 739 - 105);
    assert.equal(a.tone, 'review');
    assert.ok(renderLoopBar(makeKit(readPalette()), vm).includes('peak peak-active'));
    assert.equal(loopStopAnchor({ ...vm, view: 'batch' }), null);
    assert.equal(loopStopAnchor({ ...vm, stageStart: STAGES_PER_PAGE }), null);
    assert.equal(loopStopAnchor({ ...vm, track: { stages: [], step: 0 } }), null);
    const c = loopStopAnchor({ ...vm, compact: true });
    assert.equal(c.height, 140);
    assert.ok(c.x > 42 && c.x < 1558);
  });

  it('takes a goal state from the snapshot attention, whichever goal is selected', () => {
    const g = { id: 7, status: 'working', liveSessions: 0, sessions: 2 };
    const stale = { goal: { id: 7 }, sessions: [], blockedReason: 'old pause', loop: { state: { pause: { reason: 'old' } } }, batches: [{ id: 1, status: 'completed', tasks: [task(1, 1, 'failed')] }] };
    assert.equal(goalState({ ...g, attention: null }, { detail: stale }), 'queued');
    assert.equal(goalState({ ...g, attention: { kind: 'failed' } }), 'blocked');
    assert.equal(goalState({ ...g, attention: { kind: 'input', questions: 2 } }), 'review');
    assert.equal(goalState({ ...g, attention: { kind: 'paused' } }), 'paused');
    assert.equal(goalState({ ...g, attention: { kind: 'resuming', sessionId: 's1' } }), 'running');
    // A real tool approval still surfaces as review even while resuming.
    assert.equal(goalState({ ...g, attention: { kind: 'resuming', sessionId: 's1' } }, {
      sessions: [{ id: 's1', goalId: 7, status: 'running' }],
      approvals: [{ id: 'ap1', sessionId: 's1', tool: 'Bash' }],
    }), 'review');
    // While resumeAfter is pending or resuming=true, stale pause decisions are suppressed and attentionGoals drops it.
    const pausedDetail = {
      goal: g,
      sessions: [{ id: 's1', goalId: 7, status: 'running' }],
      pause: { paused: true, sessionId: 's1', reason: 'Need input', questions: [{ key: 'q1', question: 'Continue?' }] },
      loop: { state: { paused: true, resumeAfter: { sessionId: 's1', at: '2026-12-21T15:00:00Z' } } },
      blockedReason: 'Need input',
    };
    assert.equal(goalState(g, { detail: pausedDetail }), 'running');
    assert.deepEqual(decisions(g, pausedDetail), []);
    assert.deepEqual(attentionGoals({ goals: [{ ...g, attention: { kind: 'input', questions: 1 } }], resuming: { 7: Date.now() } }), []);
    // Without the snapshot field, a failed task in a finished batch is history, not a block.
    assert.equal(goalState(g, { detail: stale }), 'queued');
    assert.equal(goalState(g, { detail: { ...stale, batches: [{ id: 2, status: 'blocked', tasks: [task(1, 1, 'failed')] }] } }), 'blocked');
  });

  it('anchors replacement animations to the document clock without restarting transitions', () => {
    const logo = makeKit(readPalette()).core(0, 0);
    assert.match(logo, /class="study-ribbon"><use href="\.\/icons\/logo\.svg#relie-ribbon"\/><\/g><use href="\.\/icons\/logo\.svg#relie-prompt"/);
    const spin = { animationName: 'study-spin', startTime: 12345 };
    const transition = { startTime: 10 };
    syncMotion({ getAnimations: ({ subtree }) => subtree ? [spin, transition] : [] });
    assert.equal(spin.startTime, 0);
    assert.equal(transition.startTime, 10);
  });

  it('uses cleaned firstPrompt when sibling goal sessions inherit the goal title', () => {
    const g = { id: 169, title: 'Relie-Core new UI', status: 'working' };
    const detail = {
      goal: g,
      sessions: [
        { id: 's1', title: 'Relie-Core new UI', firstPrompt: 'Work on goal #169: Relie-Core new UI', status: 'idle', createdAt: '2026-12-18T10:00:00Z' },
        { id: 's2', title: 'Relie-Core new UI', firstPrompt: '[image: downloads/a.png] fix the outputs drawer scroll', status: 'done', createdAt: '2026-12-18T11:00:00Z' },
        { id: 's3', title: 'Relie-Core new UI', shortTitle: 'Short summary', firstPrompt: 'something longer', status: 'done', createdAt: '2026-12-18T12:00:00Z' },
        { id: 's4', title: 'Custom task title', firstPrompt: 'You are working on task #4...', status: 'done', createdAt: '2026-12-18T13:00:00Z' },
      ],
    };
    const map = goalMap(g, detail);
    assert.equal(map.mainBranch.name, 'Relie-Core new UI');
    assert.deepEqual(map.branches.map((b) => b.name), [
      'Custom task title',
      'Short summary',
      'fix the outputs drawer scroll',
    ]);
  });
});

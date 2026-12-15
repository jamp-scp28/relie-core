import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { describeLoopActivity } from '../web/public/lib/loop-activity.mjs';

const NOW = Date.parse('2026-12-09T02:00:00Z');
const goal = { id: 162, status: 'working', autopilot: true };
const detail = { loop: { state: {} }, sessions: [{ id: 's1', status: 'idle' }] };
const alive = { alive: true, current: null, phase: null, nextTickAt: null };

describe('describeLoopActivity', () => {
  it('says the coordinator is choosing while the worker is on this goal', () => {
    const a = describeLoopActivity({ goal, detail, worker: { ...alive, current: 162, phase: 'coordinator' }, now: NOW });
    assert.deepEqual(a, { state: 'thinking', text: 'Coordinator is choosing the next step…', busy: true });
    assert.equal(describeLoopActivity({ goal, detail, worker: { ...alive, current: 162, phase: 'step' }, now: NOW }).text, 'Starting the next step…');
    assert.equal(describeLoopActivity({ goal, detail, worker: { ...alive, current: 162, phase: 'batch' }, now: NOW }).text, 'Launching the batch…');
  });

  it('prefers worker.active over legacy current and describes queued or busy multiple goals', () => {
    const multi = {
      ...alive,
      current: 99,
      phase: 'coordinator',
      active: [
        { goalId: 99, phase: 'coordinator' },
        { goalId: 162, phase: 'step' },
      ],
    };
    assert.deepEqual(describeLoopActivity({ goal, detail, worker: multi, now: NOW }), {
      state: 'starting',
      text: 'Starting the next step…',
      busy: true,
    });
    assert.deepEqual(
      describeLoopActivity({ goal: { ...goal, id: 99 }, detail, worker: multi, now: NOW }),
      { state: 'thinking', text: 'Coordinator is choosing the next step…', busy: true },
    );
    assert.deepEqual(
      describeLoopActivity({
        goal,
        detail,
        worker: { ...alive, active: [{ goalId: 162, phase: 'batch' }] },
        now: NOW,
      }),
      { state: 'starting', text: 'Launching the batch…', busy: true },
    );

    // Explicit empty active list takes precedence over stale legacy current.
    assert.deepEqual(
      describeLoopActivity({
        goal,
        detail,
        worker: { ...alive, current: 162, phase: 'step', active: [] },
        now: NOW,
      }),
      { state: 'waiting', text: "Waiting for the worker's next check", busy: false },
    );

    // Queued behind one or many active goals (with and without nextTickAt).
    assert.deepEqual(
      describeLoopActivity({
        goal,
        detail,
        worker: { ...alive, active: [{ goalId: 100, phase: 'coordinator' }] },
        now: NOW,
      }),
      { state: 'waiting', text: 'Queued behind goal #100', busy: false },
    );
    assert.deepEqual(
      describeLoopActivity({
        goal,
        detail,
        worker: { ...alive, active: [{ goalId: 100, phase: 'coordinator' }, { goalId: 101, phase: 'step' }] },
        now: NOW,
      }),
      { state: 'waiting', text: 'Queued behind goals #100, #101', busy: false },
    );
    assert.deepEqual(
      describeLoopActivity({
        goal,
        detail,
        worker: {
          ...alive,
          active: [{ goalId: 100, phase: 'coordinator' }, { goalId: 101, phase: 'step' }],
          nextTickAt: '2026-12-09T02:00:20Z',
        },
        now: NOW,
      }),
      {
        state: 'waiting',
        text: "Waiting for the worker's next check in ~20s (busy with goals #100, #101)",
        busy: false,
      },
    );
    assert.deepEqual(
      describeLoopActivity({
        goal,
        detail,
        worker: {
          ...alive,
          current: 100,
          phase: 'coordinator',
          nextTickAt: '2026-12-09T02:00:20Z',
        },
        now: NOW,
      }),
      {
        state: 'waiting',
        text: "Waiting for the worker's next check in ~20s (busy with goal #100)",
        busy: false,
      },
    );
  });

  it('shows the wait until the next worker check, and "starting" when it is imminent', () => {
    const waiting = describeLoopActivity({ goal, detail, worker: { ...alive, nextTickAt: '2026-12-09T02:00:20Z' }, now: NOW });
    assert.equal(waiting.state, 'waiting');
    assert.match(waiting.text, /next check in ~20s/);
    assert.equal(waiting.busy, false);
    const soon = describeLoopActivity({ goal, detail, worker: { ...alive, nextTickAt: '2026-12-09T02:00:01Z' }, now: NOW });
    assert.deepEqual(soon, { state: 'starting', text: 'Next step starting…', busy: true });
  });

  it('flags a dead worker', () => {
    assert.equal(describeLoopActivity({ goal, detail, worker: { alive: false }, now: NOW }).state, 'stopped');
  });

  it('stays quiet when a session is running, the loop is paused, the goal is closed or has no loop/autopilot', () => {
    const worker = { ...alive, current: 162, phase: 'coordinator' };
    assert.equal(describeLoopActivity({ goal, detail: { ...detail, sessions: [{ status: 'running' }] }, worker, now: NOW }), null);
    assert.equal(describeLoopActivity({ goal, detail: { ...detail, loop: { state: { paused: true } } }, worker, now: NOW }), null);
    assert.equal(describeLoopActivity({ goal: { ...goal, status: 'blocked' }, detail, worker, now: NOW }), null);
    assert.equal(describeLoopActivity({ goal: { ...goal, status: 'done' }, detail, worker, now: NOW }), null);
    assert.equal(describeLoopActivity({ goal: { ...goal, autopilot: false }, detail, worker, now: NOW }), null);
    assert.equal(describeLoopActivity({ goal, detail: { ...detail, loop: null }, worker, now: NOW }), null);
    assert.equal(describeLoopActivity({ goal, detail, worker: null, now: NOW }), null);
  });

  it('says the loop is resuming instead of leaving a paused look after you resume or answer', () => {
    const blocked = { ...goal, status: 'blocked' };
    const pausedDetail = { ...detail, loop: { state: { paused: true } } };
    assert.deepEqual(
      describeLoopActivity({ goal: blocked, detail: pausedDetail, worker: alive, resuming: true, now: NOW }),
      { state: 'starting', text: 'Resuming…', busy: true },
    );
    const answered = {
      loop: { state: { paused: true, resumeAfter: { sessionId: 's1', at: '2026-12-09T01:59:00Z' } } },
      sessions: [{ id: 's1', status: 'running' }],
    };
    const a = describeLoopActivity({ goal: blocked, detail: answered, worker: alive, now: NOW });
    assert.equal(a.busy, true);
    assert.match(a.text, /resumes when the session finishes its reply/);
  });
});

describe('loop panel resuming phase', () => {
  it('replaces the Review pause controls with a disabled "Resuming…" button', async () => {
    const { loopPhase, renderLoopPanel } = await import('../web/public/components/loop-panel.mjs');
    const paused = { name: 'ticket-to-prod', ledger: [{ key: 'implement', status: 'in_progress' }], state: { paused: true, pauseReason: 'hard stop' } };
    assert.equal(loopPhase(paused), 'paused');
    assert.equal(loopPhase(paused, false, { resuming: true }), 'resuming');
    assert.equal(loopPhase({ ...paused, state: { ...paused.state, resumeAfter: { sessionId: 's1' } } }), 'resuming');
    assert.equal(loopPhase({ state: { paused: false } }, false, { resuming: true }), 'running');

    const h = (tag, props, ...children) => ({ tag, props: props ?? {}, children: children.flat(Infinity).filter((c) => c != null && c !== false) });
    const text = (node) => (node == null ? '' : typeof node === 'string' ? node : node.children.map(text).join(' '));
    const out = text(renderLoopPanel(h, { loop: paused, resuming: true, activity: { state: 'starting', text: 'Resuming…', busy: true } }));
    assert.doesNotMatch(out, /Review pause/);
    assert.match(out, /Resuming…/);
  });
});

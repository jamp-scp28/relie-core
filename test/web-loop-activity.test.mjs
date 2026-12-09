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
});

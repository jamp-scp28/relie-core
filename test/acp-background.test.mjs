import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createAcpBackgroundTracker } from '../src/infra/acp-background.mjs';

describe('infra/acp-background', () => {
  it('tracks RFD subagent_update running, idle, and unknown states on root', () => {
    let tick = 1000;
    const tracker = createAcpBackgroundTracker({ now: () => new Date(tick++).toISOString() });
    tracker.setRootSessionId('root-1');

    const r1 = tracker.observe({
      sessionId: 'root-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        state: 'running',
        title: 'Explore codebase',
      },
    });
    assert.deepEqual(r1, { scope: 'root', agentsChanged: true, autonomousEnd: false, bookkeeping: true });
    assert.equal(tracker.count(), 1);
    const list1 = tracker.agents();
    assert.equal(list1.length, 1);
    assert.equal(list1[0].id, 'child-1');
    assert.equal(list1[0].title, 'Explore codebase');
    assert.ok(typeof list1[0].startedAt === 'string' && !Number.isNaN(Date.parse(list1[0].startedAt)));
    const initialStartedAt = list1[0].startedAt;

    // Duplicate running with identical title does not change state or startedAt.
    const r2 = tracker.observe({
      sessionId: 'root-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        state: 'running',
        title: 'Explore codebase',
      },
    });
    assert.deepEqual(r2, { scope: 'root', agentsChanged: false, autonomousEnd: false, bookkeeping: true });
    assert.equal(tracker.agents()[0].startedAt, initialStartedAt);

    // Updating title on running subagent reports agentsChanged while preserving startedAt.
    const r3 = tracker.observe({
      sessionId: 'root-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        state: 'running',
        title: 'Run tests',
      },
    });
    assert.deepEqual(r3, { scope: 'root', agentsChanged: true, autonomousEnd: false, bookkeeping: true });
    assert.equal(tracker.agents()[0].title, 'Run tests');
    assert.equal(tracker.agents()[0].startedAt, initialStartedAt);

    // Defensive copy check.
    const snapshot = tracker.agents();
    snapshot[0].title = 'mutated';
    snapshot.push({ id: 'fake', title: 'fake', startedAt: 'x' });
    assert.equal(tracker.count(), 1);
    assert.equal(tracker.agents()[0].title, 'Run tests');

    // Add a second child, then remove via 'idle' and 'unknown'.
    tracker.observe({
      sessionId: 'root-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-2',
        state: 'running',
        title: 'Review diff',
      },
    });
    assert.equal(tracker.count(), 2);

    const idleRes = tracker.observe({
      sessionId: 'root-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        state: 'idle',
      },
    });
    assert.deepEqual(idleRes, { scope: 'root', agentsChanged: true, autonomousEnd: false, bookkeeping: true });
    assert.equal(tracker.count(), 1);
    assert.equal(tracker.agents()[0].id, 'child-2');

    const unknownRes = tracker.observe({
      sessionId: 'root-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-2',
        state: 'unknown',
      },
    });
    assert.deepEqual(unknownRes, { scope: 'root', agentsChanged: true, autonomousEnd: false, bookkeeping: true });
    assert.equal(tracker.count(), 0);
    assert.deepEqual(tracker.agents(), []);

    // Removing an already absent child is a no-op.
    const noopRes = tracker.observe({
      sessionId: 'root-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-2',
        state: 'unknown',
      },
    });
    assert.deepEqual(noopRes, { scope: 'root', agentsChanged: false, autonomousEnd: false, bookkeeping: true });
  });

  it('tracks AIR subagent_spawned and subagent_state_update', () => {
    const tracker = createAcpBackgroundTracker({ now: () => '2026-12-10T12:00:00.000Z' });
    tracker.setRootSessionId('root-air');

    const spawned = tracker.observe({
      sessionId: 'root-air',
      update: {
        sessionUpdate: 'subagent_spawned',
        subagentSessionId: 'air-child-1',
        title: 'Code Reviewer',
      },
    });
    assert.deepEqual(spawned, { scope: 'root', agentsChanged: true, autonomousEnd: false, bookkeeping: true });
    assert.deepEqual(tracker.agents(), [
      { id: 'air-child-1', title: 'Code Reviewer', startedAt: '2026-12-10T12:00:00.000Z', kind: 'subagent' },
    ]);

    // State update keeping it running with a new title.
    const runningUpdate = tracker.observe({
      sessionId: 'root-air',
      update: {
        sessionUpdate: 'subagent_state_update',
        subagentSessionId: 'air-child-1',
        state: 'running',
        title: 'Security Reviewer',
      },
    });
    assert.deepEqual(runningUpdate, { scope: 'root', agentsChanged: true, autonomousEnd: false, bookkeeping: true });
    assert.equal(tracker.agents()[0].title, 'Security Reviewer');

    // Completed status removes it.
    const completed = tracker.observe({
      sessionId: 'root-air',
      update: {
        sessionUpdate: 'subagent_state_update',
        subagentSessionId: 'air-child-1',
        status: 'completed',
      },
    });
    assert.deepEqual(completed, { scope: 'root', agentsChanged: true, autonomousEnd: false, bookkeeping: true });
    assert.equal(tracker.count(), 0);
  });

  it('routes child-scoped updates and sets autonomousEnd only on root usage_update', () => {
    const tracker = createAcpBackgroundTracker();
    tracker.setRootSessionId('root-1');

    tracker.observe({
      sessionId: 'root-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        state: 'running',
        title: 'Worker',
      },
    });

    // Child usage_update must report scope 'child' and autonomousEnd false.
    const childUsage = tracker.observe({
      sessionId: 'child-1',
      update: { sessionUpdate: 'usage_update', used: 1000, size: 200000 },
    });
    assert.deepEqual(childUsage, { scope: 'child', agentsChanged: false, autonomousEnd: false });

    // Child nested subagent_update or text must not alter root agent count.
    const childNested = tracker.observe({
      sessionId: 'child-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'grandchild-1',
        state: 'running',
      },
    });
    assert.deepEqual(childNested, { scope: 'child', agentsChanged: false, autonomousEnd: false });
    assert.equal(tracker.count(), 1);

    // An intermediate usage_update (no cost) does not end an autonomous turn; the final one (with cost) does.
    const stepUsage = tracker.observe({
      sessionId: 'root-1',
      update: { sessionUpdate: 'usage_update', used: 5000, size: 200000 },
    });
    assert.deepEqual(stepUsage, { scope: 'root', agentsChanged: false, autonomousEnd: false });
    const rootUsage = tracker.observe({
      sessionId: 'root-1',
      update: { sessionUpdate: 'usage_update', used: 5000, size: 200000, cost: { amount: 0.01, currency: 'USD' } },
    });
    assert.deepEqual(rootUsage, { scope: 'root', agentsChanged: false, autonomousEnd: true });

    // Non-usage root update has autonomousEnd false.
    const rootMsg = tracker.observe({
      sessionId: 'root-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
    });
    assert.deepEqual(rootMsg, { scope: 'root', agentsChanged: false, autonomousEnd: false });
  });

  it('uses Async agent launched / <task-notification> text as fallback across chunks and tool updates', () => {
    const tracker = createAcpBackgroundTracker({ now: () => '2026-12-10T12:00:00.000Z' });
    tracker.setRootSessionId('root-fb');

    // Split across chunks.
    assert.deepEqual(
      tracker.observe({
        sessionId: 'root-fb',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Async agent ' } },
      }),
      { scope: 'root', agentsChanged: false, autonomousEnd: false },
    );
    assert.equal(tracker.count(), 0);

    assert.deepEqual(
      tracker.observe({
        sessionId: 'root-fb',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'launched successfully.' } },
      }),
      { scope: 'root', agentsChanged: true, autonomousEnd: false },
    );
    assert.equal(tracker.count(), 1);

    // Tool call update snapshot with agentId; duplicate update for same toolCallId does not double-count.
    assert.deepEqual(
      tracker.observe({
        sessionId: 'root-fb',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-agent-2',
          title: 'Search tests',
          status: 'completed',
          rawOutput: 'Async agent launched successfully.\nagentId: bg-42',
        },
      }),
      { scope: 'root', agentsChanged: true, autonomousEnd: false },
    );
    assert.equal(tracker.count(), 2);

    assert.deepEqual(
      tracker.observe({
        sessionId: 'root-fb',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-agent-2',
          title: 'Search tests',
          status: 'completed',
          rawOutput: 'Async agent launched successfully.\nagentId: bg-42',
        },
      }),
      { scope: 'root', agentsChanged: false, autonomousEnd: false },
    );
    assert.equal(tracker.count(), 2);

    // Targeted removal via <task-notification><task-id>bg-42</task-id></task-notification>.
    assert.deepEqual(
      tracker.observe({
        sessionId: 'root-fb',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'text',
            text: '<task-notification><task-id>bg-42</task-id><status>completed</status></task-notification>',
          },
        },
      }),
      { scope: 'root', agentsChanged: true, autonomousEnd: false },
    );
    assert.equal(tracker.count(), 1);
    assert.notEqual(tracker.agents()[0].id, 'bg-42');

    // Split <task-notification> removes remaining fallback agent.
    assert.deepEqual(
      tracker.observe({
        sessionId: 'root-fb',
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<task-' } },
      }),
      { scope: 'root', agentsChanged: false, autonomousEnd: false },
    );
    assert.deepEqual(
      tracker.observe({
        sessionId: 'root-fb',
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'notification>done</task-notification>' } },
      }),
      { scope: 'root', agentsChanged: true, autonomousEnd: false },
    );
    assert.equal(tracker.count(), 0);

    // Extra <task-notification> when count is 0 is a no-op.
    assert.deepEqual(
      tracker.observe({
        sessionId: 'root-fb',
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<task-notification>extra</task-notification>' } },
      }),
      { scope: 'root', agentsChanged: false, autonomousEnd: false },
    );
  });

  it('disables text fallback and clears fallback entries on first subagent_update', () => {
    const tracker = createAcpBackgroundTracker();
    tracker.setRootSessionId('root-switch');

    // Fallback starts tracking.
    tracker.observe({
      sessionId: 'root-switch',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Async agent launched' } },
    });
    assert.equal(tracker.count(), 1);

    // First RFD subagent_update supersedes fallback and clears the synthetic fallback entry.
    const firstStructured = tracker.observe({
      sessionId: 'root-switch',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'real-child-1',
        state: 'running',
        title: 'Real worker',
      },
    });
    assert.deepEqual(firstStructured, { scope: 'root', agentsChanged: true, autonomousEnd: false, bookkeeping: true });
    assert.equal(tracker.count(), 1);
    assert.equal(tracker.agents()[0].id, 'real-child-1');

    // Subsequent fallback text is ignored even while structured agent is running or after it goes idle.
    const ignoredLaunch = tracker.observe({
      sessionId: 'root-switch',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Async agent launched' } },
    });
    assert.deepEqual(ignoredLaunch, { scope: 'root', agentsChanged: false, autonomousEnd: false });
    assert.equal(tracker.count(), 1);

    const ignoredNotify = tracker.observe({
      sessionId: 'root-switch',
      update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<task-notification>x</task-notification>' } },
    });
    assert.deepEqual(ignoredNotify, { scope: 'root', agentsChanged: false, autonomousEnd: false });
    assert.equal(tracker.count(), 1);

    tracker.observe({
      sessionId: 'root-switch',
      update: { sessionUpdate: 'subagent_update', sessionId: 'real-child-1', state: 'idle' },
    });
    assert.equal(tracker.count(), 0);

    const stillIgnored = tracker.observe({
      sessionId: 'root-switch',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Async agent launched' } },
    });
    assert.deepEqual(stillIgnored, { scope: 'root', agentsChanged: false, autonomousEnd: false });
    assert.equal(tracker.count(), 0);
  });

  it('ignores malformed updates, thought chunks, and self-referential child IDs', () => {
    const tracker = createAcpBackgroundTracker();
    tracker.setRootSessionId('root-safe');

    assert.deepEqual(tracker.observe(null), { scope: 'root', agentsChanged: false, autonomousEnd: false });
    assert.deepEqual(tracker.observe({}), { scope: 'root', agentsChanged: false, autonomousEnd: false });
    assert.deepEqual(
      tracker.observe({
        sessionId: 'root-safe',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Async agent launched' } },
      }),
      { scope: 'root', agentsChanged: false, autonomousEnd: false },
    );
    assert.deepEqual(
      tracker.observe({
        sessionId: 'root-safe',
        update: { sessionUpdate: 'subagent_update', sessionId: 'root-safe', state: 'running' },
      }),
      { scope: 'root', agentsChanged: false, autonomousEnd: false, bookkeeping: true },
    );
    assert.equal(tracker.count(), 0);
  });

  it('remove(id) drops one agent and clear() drops every tracked agent', () => {
    const tracker = createAcpBackgroundTracker();
    tracker.setRootSessionId('root-clear');

    tracker.observe({
      sessionId: 'root-clear',
      update: { sessionUpdate: 'subagent_update', sessionId: 'child-a', state: 'running', title: 'A' },
    });
    tracker.observe({
      sessionId: 'root-clear',
      update: { sessionUpdate: 'subagent_update', sessionId: 'child-b', state: 'running', title: 'B' },
    });
    assert.equal(tracker.count(), 2);

    assert.equal(tracker.remove('child-a'), true);
    assert.equal(tracker.count(), 1);
    assert.deepEqual(tracker.agents().map((a) => a.id), ['child-b']);
    assert.equal(tracker.remove('child-a'), false, 'removing an unknown id is a no-op');

    assert.equal(tracker.clear(), 1);
    assert.equal(tracker.count(), 0);
    assert.deepEqual(tracker.agents(), []);
    assert.equal(tracker.clear(), 0, 'clearing an empty tracker is a no-op');
  });
});

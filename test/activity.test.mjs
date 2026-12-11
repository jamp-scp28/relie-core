import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  activityPath,
  clearActivity,
  clearActivityBackgroundAgents,
  createInitialActivity,
  parseAcpActivityUpdate,
  parseActivityEvent,
  readActivity,
  updateActivityState,
  writeActivity,
} from '../src/infra/activity.mjs';

describe('parseActivityEvent', () => {
  it('maps assistant tool_use blocks and accumulates bullets and filesChanged', () => {
    const ev1 = {
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Let me inspect that.' },
          { type: 'tool_use', name: 'Read', input: { file_path: 'src/app/cockpit.mjs' } },
        ],
      },
    };
    const act1 = parseActivityEvent(ev1);
    assert.equal(act1.activeStep, 'Reading cockpit.mjs');
    assert.deepEqual(act1.bullets, ['Reading cockpit.mjs']);
    assert.deepEqual(act1.filesChanged, []);
    assert.ok(typeof act1.updatedAt === 'string' && !Number.isNaN(Date.parse(act1.updatedAt)));

    const ev2 = {
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Edit', input: { file_path: 'C:\\repos\\relie-core\\src\\app\\cockpit.mjs' } },
          { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } },
        ],
      },
    };
    const act2 = parseActivityEvent(ev2, act1);
    assert.equal(act2.activeStep, 'Running npm test');
    assert.deepEqual(act2.bullets, ['Reading cockpit.mjs', 'Editing cockpit.mjs', 'Running npm test']);
    assert.deepEqual(act2.filesChanged, ['C:\\repos\\relie-core\\src\\app\\cockpit.mjs']);

    const ev3 = {
      type: 'tool_use',
      name: 'Write',
      input: { file_path: 'src/infra/activity.mjs' },
    };
    const act3 = parseActivityEvent(ev3, act2);
    assert.equal(act3.activeStep, 'Writing activity.mjs');
    assert.deepEqual(act3.filesChanged, [
      'C:\\repos\\relie-core\\src\\app\\cockpit.mjs',
      'src/infra/activity.mjs',
    ]);
  });

  it('maps agy step_update tool events and ignores non-ACTIVE duplicates', () => {
    const ev1 = {
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-1',
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'replace_file_content',
        tool_info: {
          name: 'replace_file_content',
          parameters: { TargetFile: 'C:\\repos\\relie-core\\src\\infra\\runner.mjs' },
        },
      },
    };
    const act1 = parseActivityEvent(ev1);
    assert.equal(act1.activeStep, 'Editing runner.mjs');
    assert.deepEqual(act1.bullets, ['Editing runner.mjs']);
    assert.deepEqual(act1.filesChanged, ['C:\\repos\\relie-core\\src\\infra\\runner.mjs']);

    const evDone = {
      event: 'step_update',
      step_update: { ...ev1.step_update, state: 'DONE' },
    };
    assert.equal(parseActivityEvent(evDone, act1), null);
  });

  it('maps agy thinking and error/retry events while preserving bullets and filesChanged', () => {
    const prev = {
      activeStep: 'Reading runner.mjs',
      bullets: ['Reading runner.mjs'],
      filesChanged: ['src/infra/runner.mjs'],
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const thinking = parseActivityEvent(
      { event: 'step_update', step_update: { step_type: 'thinking', state: 'ACTIVE' } },
      prev,
    );
    assert.equal(thinking.activeStep, 'Thinking…');
    assert.equal(thinking.waiting, undefined);
    assert.deepEqual(thinking.bullets, ['Reading runner.mjs']);

    const retry = parseActivityEvent(
      {
        type: 'ERROR_MESSAGE',
        error: 'API error (attempt 2): transport error (Unavailable, HTTP 503): No capacity available',
      },
      thinking,
    );
    assert.match(retry.waiting, /^Retrying \(HTTP 503: No capacity available/);
    assert.equal(retry.activeStep, retry.waiting);
    assert.deepEqual(retry.bullets, ['Reading runner.mjs']);
    assert.deepEqual(retry.filesChanged, ['src/infra/runner.mjs']);
  });

  it('replaces the placeholder of a streamed call once its input arrives', () => {
    const start = { type: 'content_block_start', content_block: { type: 'tool_use', name: 'PowerShell', input: {} } };
    const full = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'PowerShell', input: { command: 'npm test' } }] } };
    const first = parseActivityEvent({ type: 'stream_event', event: start });
    assert.deepEqual(first.bullets, ['Using PowerShell']);
    assert.deepEqual(parseActivityEvent(full, first).bullets, ['Running npm test']);
  });

  it('returns null for events without tool_use blocks', () => {
    assert.equal(parseActivityEvent(null), null);
    assert.equal(parseActivityEvent({ type: 'system', subtype: 'init' }), null);
    assert.equal(
      parseActivityEvent({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done' }] } }),
      null,
    );
    assert.equal(parseActivityEvent({ type: 'result', result: 'ok' }), null);
  });

  it('tracks Claude thinking_delta and tool_result errors in logs and metadata', () => {
    const t = parseActivityEvent({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } },
    });
    assert.equal(t.activeStep, 'Thinking…');
    assert.equal(t.phase, 'thinking');
    assert.ok(t.startedAt);
    assert.equal(t.eventCount, 1);
    assert.ok(t.logs.some((l) => l.includes('· Thinking…')));

    const err = parseActivityEvent(
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', is_error: true, content: 'Command exited with code 1' }] },
      },
      t,
    );
    assert.match(err.activeStep, /Tool error: Command exited with code 1/);
    assert.equal(err.eventCount, 2);
    assert.ok(err.logs.some((l) => l.includes('✕ Tool error: Command exited with code 1')));
  });
});

describe('parseAcpActivityUpdate & createInitialActivity', () => {
  it('accumulates bullets, timestamped logs, filesChanged, thoughtText, and plan across ACP updates', () => {
    const init = createInitialActivity({ engine: 'agy', transport: 'acp', now: '2026-12-06T00:00:00.000Z' });
    assert.equal(init.phase, 'starting');
    assert.equal(init.activeStep, 'Starting agy (ACP)…');
    assert.equal(init.startedAt, '2026-12-06T00:00:00.000Z');
    assert.equal(init.logs.length, 1);

    const thought = parseAcpActivityUpdate(
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking sessions.mjs' } },
      init,
      { now: '2026-12-06T00:00:02.000Z' },
    );
    assert.equal(thought.phase, 'thinking');
    assert.equal(thought.activeStep, 'Thinking…');
    assert.equal(thought.thoughtText, 'Checking sessions.mjs');

    const call1 = parseAcpActivityUpdate(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Edit ui/views/sessions.mjs',
        kind: 'edit',
        locations: [{ path: 'ui/views/sessions.mjs' }],
      },
      thought,
      { now: '2026-12-06T00:00:04.000Z' },
    );
    assert.equal(call1.activeStep, 'Edit ui/views/sessions.mjs');
    assert.deepEqual(call1.bullets, ['Edit ui/views/sessions.mjs']);
    assert.deepEqual(call1.filesChanged, ['ui/views/sessions.mjs']);
    assert.ok(call1.logs.some((l) => l.includes('▸ Edit ui/views/sessions.mjs')));

    const done1 = parseAcpActivityUpdate(
      { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'Edit ui/views/sessions.mjs', status: 'completed' },
      call1,
      { now: '2026-12-06T00:00:06.000Z' },
    );
    assert.ok(done1.logs.some((l) => l.includes('✓ Edit ui/views/sessions.mjs')));
    assert.deepEqual(done1.bullets, ['Edit ui/views/sessions.mjs']);
    assert.deepEqual(done1.filesChanged, ['ui/views/sessions.mjs']);

    const fail2 = parseAcpActivityUpdate(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-2',
        title: 'Run npm test',
        status: 'failed',
        rawOutput: { error: 'Assertion failed' },
      },
      done1,
      { now: '2026-12-06T00:00:08.000Z' },
    );
    assert.equal(fail2.activeStep, 'Failed: Run npm test');
    assert.ok(fail2.logs.some((l) => l.includes('✕ Run npm test: Assertion failed')));

    const plan = parseAcpActivityUpdate(
      {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Inspect runner', status: 'completed' },
          { content: 'Fix Ink status', status: 'in_progress' },
        ],
      },
      fail2,
      { now: '2026-12-06T00:00:10.000Z' },
    );
    assert.equal(plan.activeStep, 'Plan (1/2): Fix Ink status');
    assert.ok(plan.logs.some((l) => l.includes('· Plan (1/2): Fix Ink status')));

    const msg = parseAcpActivityUpdate(
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All fixed!' } },
      plan,
      { partialText: 'All fixed!', now: '2026-12-06T00:00:12.000Z' },
    );
    assert.equal(msg.partialText, 'All fixed!');
    assert.deepEqual(msg.filesChanged, ['ui/views/sessions.mjs'], 'partial text preserves filesChanged');
    assert.deepEqual(msg.bullets, ['Edit ui/views/sessions.mjs'], 'partial text preserves bullets');
    assert.equal(msg.startedAt, '2026-12-06T00:00:00.000Z', 'startedAt preserved across turn');

    const cleared = updateActivityState(
      { ...msg, waiting: 'Waiting for approval: Bash' },
      { phase: 'tool', waiting: null, activeStep: 'Running Bash' },
    );
    assert.equal(cleared.waiting, undefined);
  });
});

describe('readActivity / writeActivity / clearActivity', () => {
  it('writes, reads, and clears sidecar JSON at <workspace>/.relie-core/activity/<id>.json', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-activity-'));
    try {
      assert.equal(readActivity(ws, 'sess-1'), null);
      const expectedPath = join(ws, '.relie-core', 'activity', 'sess-1.json');
      assert.equal(activityPath(ws, 'sess-1'), expectedPath);

      const payload = {
        activeStep: 'Editing cockpit.mjs',
        bullets: ['Editing cockpit.mjs'],
        filesChanged: ['src/app/cockpit.mjs'],
        updatedAt: '2026-12-01T00:00:00.000Z',
      };
      assert.equal(writeActivity(ws, 'sess-1', payload), true);
      assert.equal(existsSync(expectedPath), true);
      assert.deepEqual(readActivity(ws, 'sess-1'), payload);

      assert.equal(writeActivity(ws, 'sess-1', null), true);
      assert.equal(existsSync(expectedPath), false);
      assert.equal(readActivity(ws, 'sess-1'), null);

      writeActivity(ws, 'sess-1', payload);
      assert.equal(clearActivity(ws, 'sess-1'), true);
      assert.equal(existsSync(expectedPath), false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('clearActivityBackgroundAgents', () => {
  it('strips persisted backgroundAgents but keeps the rest of the sidecar', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-activity-bg-'));
    try {
      writeActivity(ws, 'sess-bg', {
        activeStep: '',
        partialText: '',
        backgroundAgents: [{ id: 'child-1', title: 'Explore' }],
        updatedAt: '2026-12-01T00:00:00.000Z',
      });
      assert.equal(clearActivityBackgroundAgents(ws, 'sess-bg'), true);
      assert.deepEqual(readActivity(ws, 'sess-bg'), {
        activeStep: '',
        partialText: '',
        updatedAt: '2026-12-01T00:00:00.000Z',
      });

      // Drops the file entirely when backgroundAgents was the only field.
      writeActivity(ws, 'sess-bg', { backgroundAgents: [{ id: 'child-1' }] });
      assert.equal(clearActivityBackgroundAgents(ws, 'sess-bg'), true);
      assert.equal(existsSync(activityPath(ws, 'sess-bg')), false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('is a no-op when there is no persisted backgroundAgents list', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-activity-nobg-'));
    try {
      assert.equal(clearActivityBackgroundAgents(ws, 'missing'), false);
      writeActivity(ws, 'sess-no-bg', { activeStep: 'Working', updatedAt: '2026-12-01T00:00:00.000Z' });
      assert.equal(clearActivityBackgroundAgents(ws, 'sess-no-bg'), false);
      assert.deepEqual(readActivity(ws, 'sess-no-bg'), {
        activeStep: 'Working',
        updatedAt: '2026-12-01T00:00:00.000Z',
      });
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

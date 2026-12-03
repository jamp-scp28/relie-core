import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  activityPath,
  clearActivity,
  parseActivityEvent,
  readActivity,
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

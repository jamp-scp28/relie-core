import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  buildCodexHookArgs,
  buildCodexPreToolUseCommand,
  CODEX_HOOK_COVERAGE_LIMITATION,
} from '../src/infra/codex-hooks.mjs';
import { normalizeHookInput } from '../src/domain/brain/hooks.mjs';

// Captured from codex-cli 0.180 PreToolUse hook stdin.
const CODEX_PRETOOLUSE_FIXTURE = {
  session_id: '01a2c3a8-33d3-7d63-9879-10cccb6225f9',
  turn_id: '01a2c3a8-365b-7272-ada8-6f6477e76048',
  cwd: 'C:/work/repo',
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command: 'git push --force origin main' },
  tool_use_id: 'exec-47ac321f',
};

describe('codex hooks', () => {
  it('builds the relie hook command for the codex engine', () => {
    const cmd = buildCodexPreToolUseCommand({ workspace: 'C:/ws', nodePath: 'node', relieBin: 'bin/relie.mjs' });
    assert.ok(cmd.includes(`"${resolve('bin/relie.mjs')}" hook --engine codex --workspace "${resolve('C:/ws')}"`));
  });

  it('emits per-invocation -c hook config without trust bypass, without touching global config', () => {
    const { args, registered, limitation } = buildCodexHookArgs({ enabled: true, workspace: 'C:/ws' });
    assert.equal(registered, true);
    assert.match(limitation, /trust/);
    assert.equal(args[0], '-c');
    assert.match(args[1], /^hooks\.PreToolUse=\[\{matcher="\*",hooks=\[\{type="command",command="/);
    assert.match(args[1], /hook --engine codex/);
    assert.deepEqual(args, ['-c', args[1]]);
  });

  it('previews the exact bounded Codex launch hook for manual review', async () => {
    const { handleHook } = await import('../src/api/cli/brain-commands.mjs');
    const workspace = resolve('review fixture');
    const preview = JSON.parse(await handleHook(null, ['hook', 'review'], { engine: 'codex' }, true, { workspace }));
    assert.deepEqual(preview.args, buildCodexHookArgs({ workspace }).args);
    assert.match(preview.args[1], /timeout=30/);
  });

  it('exposes an explicit coverage limitation when disabled', () => {
    const r = buildCodexHookArgs({ enabled: false });
    assert.deepEqual(r.args, []);
    assert.equal(r.registered, false);
    assert.equal(r.limitation, CODEX_HOOK_COVERAGE_LIMITATION);
  });

  it('normalizes the codex PreToolUse payload as a gate event', () => {
    const n = normalizeHookInput('codex', CODEX_PRETOOLUSE_FIXTURE);
    assert.equal(n.engine, 'codex');
    assert.equal(n.event, 'gate');
    assert.equal(n.toolName, 'Bash');
    assert.equal(n.toolInput.command, 'git push --force origin main');
    assert.equal(n.sessionId, CODEX_PRETOOLUSE_FIXTURE.session_id);
  });
});

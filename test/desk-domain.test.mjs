import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DESK_FORBIDDEN_INPUT_METHODS,
  DESK_LOOK_ONLY_METHODS,
  deskEngineStatus,
  deskNote,
} from '../src/domain/desk.mjs';

describe('DESK_LOOK_ONLY_METHODS', () => {
  it('exports the exact four read-only helper methods as a frozen array', () => {
    assert.deepEqual(DESK_LOOK_ONLY_METHODS, [
      'list_apps',
      'list_windows',
      'get_window',
      'get_window_state',
    ]);
    assert.equal(Object.isFrozen(DESK_LOOK_ONLY_METHODS), true);
  });

  it('does not overlap with forbidden input methods', () => {
    const allowed = new Set(DESK_LOOK_ONLY_METHODS);
    for (const method of DESK_FORBIDDEN_INPUT_METHODS) {
      assert.equal(allowed.has(method), false, `Forbidden method leaked into allowlist: ${method}`);
    }
  });
});

describe('deskNote', () => {
  it('enforces look-only, text-first observation, forbidden input verbs, and §5 safety bans', () => {
    const note = deskNote({ mode: 'look', approvedApps: ['Brave', '  Notepad ', 'brave', ''] });

    for (const method of DESK_LOOK_ONLY_METHODS) {
      assert.match(note, new RegExp(`\\b${method}\\b`));
    }
    assert.match(note, /include_text:\s*true/);
    assert.match(note, /include_screenshot:\s*false/);
    assert.match(note, /unless text is insufficient/i);

    for (const verb of ['click', 'type', 'scroll', 'drag', 'press_key', 'set_value']) {
      assert.match(note, new RegExp(`\\b${verb}\\b`));
    }

    assert.match(note, /elevated|admin|UIAccess/i);
    assert.match(note, /UAC/);
    assert.match(note, /LockApp\.exe/);
    assert.match(note, /approvalRequest/);
    assert.match(note, /1password-browsersupport/);
    assert.match(note, /terminals/i);
    assert.match(note, /Run dialog/i);
    assert.match(note, /password managers/i);
    assert.match(note, /security apps/i);
    assert.match(note, /Win key/i);
    assert.match(note, /Escape/);
    assert.match(note, /Approved apps for this session:\s*Brave, Notepad\./);
  });

  it('forbids shell fallback and asks for Codex Desktop when Computer Use is unavailable', () => {
    const note = deskNote({ mode: 'look' });
    assert.match(note, /Never run shell commands, scripts or process listings/);
    assert.match(note, /start Codex Desktop; do not answer from another source/);
  });

  it('handles empty approvedApps explicitly', () => {
    const note = deskNote({ mode: 'look', approvedApps: [] });
    assert.match(note, /Approved apps for this session:\s*none yet\./i);
  });

  it('rejects non-look modes', () => {
    assert.throws(() => deskNote({ mode: 'act', approvedApps: ['Brave'] }), TypeError);
    assert.throws(() => deskNote({ mode: 'write' }), TypeError);
  });
});

describe('deskEngineStatus', () => {
  it('supports codex by default and normalizes chatgpt/openai aliases', () => {
    const status = deskEngineStatus('codex');
    assert.equal(status.engine, 'codex');
    assert.equal(status.supported, true);
    assert.ok(status.reason.length > 0);

    const alias = deskEngineStatus('ChatGPT');
    assert.equal(alias.engine, 'codex');
    assert.equal(alias.supported, true);
  });

  it('gates codex on probe failures and passes on probe success', () => {
    const failedObj = deskEngineStatus('codex', { ok: false, reason: 'helper missing' });
    assert.equal(failedObj.supported, false);
    assert.equal(failedObj.reason, 'helper missing');

    const failedStatus = deskEngineStatus('codex', { status: 'missing' });
    assert.equal(failedStatus.supported, false);

    const failedBool = deskEngineStatus('codex', false);
    assert.equal(failedBool.supported, false);

    const okStatus = deskEngineStatus('codex', { status: 'ready', reason: 'probe ok' });
    assert.equal(okStatus.supported, true);
    assert.equal(okStatus.reason, 'probe ok');
  });

  it('rejects claude and agy unless probe explicitly marks desk supported', () => {
    assert.equal(deskEngineStatus('claude').supported, false);
    assert.equal(deskEngineStatus('claude', { status: 'ready' }).supported, false);
    assert.equal(deskEngineStatus('agy').supported, false);
    assert.equal(deskEngineStatus('agy', { ok: true }).supported, false);

    const explicit = deskEngineStatus('claude', { supported: true, reason: 'custom mcp wired' });
    assert.equal(explicit.engine, 'claude');
    assert.equal(explicit.supported, true);
    assert.equal(explicit.reason, 'custom mcp wired');
  });

  it('rejects empty or missing engine', () => {
    assert.equal(deskEngineStatus('').supported, false);
    assert.equal(deskEngineStatus(null).supported, false);
  });
});

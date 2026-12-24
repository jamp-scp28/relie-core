import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFixture } from './fixtures/schema.mjs';
import {
  buildSettingsItems,
  getConfigurableSettings,
  isBypassPermissionMode,
  normalizeDefaultAgent,
  normalizePermissionMode,
  readMaxParallelGoals,
  readWorkspacePermissionMode,
  readWorkspaceSettings,
  writeWorkspaceSettings,
} from '../src/infra/settings.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { runCli } from '../src/api/cli/config-commands.mjs';

describe('workspace settings', () => {
  it('normalizes permission modes and detects bypass aliases', () => {
    assert.equal(normalizePermissionMode('auto'), 'auto');
    assert.equal(normalizePermissionMode('accept-edits'), 'acceptEdits');
    assert.equal(normalizePermissionMode('acceptEdits'), 'acceptEdits');
    assert.equal(normalizePermissionMode('bypass'), 'bypassPermissions');
    assert.equal(normalizePermissionMode('dangerous'), 'bypassPermissions');
    assert.equal(normalizePermissionMode('dangerously-skip-permissions'), 'bypassPermissions');
    assert.equal(normalizePermissionMode('bypassPermissions'), 'bypassPermissions');
    assert.equal(normalizePermissionMode('plan'), 'plan');
    assert.equal(normalizePermissionMode('inherit', { allowEmpty: true }), '');
    assert.equal(normalizePermissionMode('', { allowEmpty: true }), '');
    assert.throws(() => normalizePermissionMode('bogus'));

    assert.equal(isBypassPermissionMode('bypassPermissions'), true);
    assert.equal(isBypassPermissionMode('bypass'), true);
    assert.equal(isBypassPermissionMode('dangerously-skip-permissions'), true);
    assert.equal(isBypassPermissionMode('auto'), false);
  });

  it('persists patches to settings.json without clobbering unrelated keys', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-settings-'));
    try {
      writeFileSync(
        join(ws, 'settings.json'),
        JSON.stringify({ workMin: 50, permissionMode: 'auto', voiceLang: 'en' }),
      );

      writeWorkspaceSettings(ws, { agyPermissionMode: 'bypassPermissions' });
      const raw = JSON.parse(readFileSync(join(ws, 'settings.json'), 'utf8'));
      assert.equal(raw.workMin, 50);
      assert.equal(raw.voiceLang, 'en');
      assert.equal(raw.permissionMode, 'auto');
      assert.equal(raw.agyPermissionMode, 'bypassPermissions');

      assert.equal(readWorkspacePermissionMode(ws, 'claude'), 'auto');
      assert.equal(readWorkspacePermissionMode(ws, 'agy'), 'bypassPermissions');

      assert.equal(normalizeDefaultAgent(undefined), '');
      assert.equal(normalizeDefaultAgent('none'), '');
      assert.equal(normalizeDefaultAgent('codex'), 'codex');
      assert.equal(normalizeDefaultAgent('chatgpt'), 'codex');
      assert.throws(() => normalizeDefaultAgent('bogus'));

      const items = buildSettingsItems(ws);
      assert.equal(items.length, 15);
      const defaultAgentItem = items.find((i) => i.key === 'defaultAgent');
      assert.equal(defaultAgentItem.value, '');
      assert.deepEqual(defaultAgentItem.options, ['', 'claude', 'codex', 'agy']);
      const agyItem = items.find((i) => i.key === 'agyPermissionMode');
      assert.equal(agyItem.value, 'bypassPermissions');
      assert.match(agyItem.hint, /--dangerously-skip-permissions/);
      const workerItem = items.find((i) => i.key === 'workerPermissionMode');
      assert.equal(workerItem.value, '');
      assert.equal(workerItem.effective, 'auto');
      assert.match(workerItem.hint, /inherits Permission mode \(auto\)/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('supports agyDangerouslySkipPermissions legacy boolean fallback', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-settings-bool-'));
    try {
      writeFileSync(
        join(ws, 'settings.json'),
        JSON.stringify({ permissionMode: 'auto', agyDangerouslySkipPermissions: true }),
      );
      assert.equal(readWorkspacePermissionMode(ws, 'agy'), 'bypassPermissions');
      assert.equal(readWorkspacePermissionMode(ws, 'claude'), 'auto');
      assert.equal(getConfigurableSettings(ws).agyPermissionMode, 'bypassPermissions');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('persists settings via standalone-api patchSettings and reads via getSettings', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-settings-api-'));
    try {
      const db = createFixture();
      const api = createStandaloneApi({ db, workspace: ws });
      await api.patchSettings({ permissionMode: 'auto', agyPermissionMode: 'bypass' });
      const s = await api.getSettings();
      assert.equal(s.permissionMode, 'auto');
      assert.equal(s.agyPermissionMode, 'bypassPermissions');
      assert.equal(s.effectiveAgyPermissionMode, 'bypassPermissions');
      assert.equal(readWorkspaceSettings(ws).agyPermissionMode, 'bypassPermissions');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('supports relie settings show and relie settings set CLI commands', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-settings-cli-'));
    try {
      const db = createFixture();
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ workMin: 45, permissionMode: 'auto' }));

      const res1 = runCli(['settings', 'show'], { db, cwd: ws });
      assert.match(res1.output, /permissionMode: auto/);
      assert.match(res1.output, /agyPermissionMode: inherit \(auto\)/);

      const res2 = runCli(['settings', 'set', '--agy-permission-mode', 'bypassPermissions'], { db, cwd: ws });
      assert.match(res2.output, /Updated settings:/);
      assert.match(res2.output, /agyPermissionMode: bypassPermissions/);
      assert.equal(readWorkspaceSettings(ws).workMin, 45);
      assert.equal(readWorkspaceSettings(ws).agyPermissionMode, 'bypassPermissions');

      const res3 = runCli(['settings', 'set', '--agy-permission-mode', 'inherit'], { db, cwd: ws });
      assert.match(res3.output, /agyPermissionMode: inherit \(auto\)/);
      assert.equal(readWorkspaceSettings(ws).agyPermissionMode, '');

      const res4 = runCli(['settings', 'set', '--worker-permission-mode', 'acceptEdits'], { db, cwd: ws });
      assert.match(res4.output, /workerPermissionMode: acceptEdits/);
      assert.equal(readWorkspaceSettings(ws).workerPermissionMode, 'acceptEdits');

      const res5 = runCli(['settings', 'set', '--worker-permission-mode', 'inherit'], { db, cwd: ws });
      assert.match(res5.output, /workerPermissionMode: inherit \(auto\)/);
      assert.equal(readWorkspaceSettings(ws).workerPermissionMode, '');

      const res6 = runCli(['settings', 'set', '--default-agent', 'codex'], { db, cwd: ws });
      assert.match(res6.output, /defaultAgent: codex/);
      assert.equal(readWorkspaceSettings(ws).defaultAgent, 'codex');

      const res7 = runCli(['settings', 'set', '--default-agent', 'none'], { db, cwd: ws });
      assert.match(res7.output, /defaultAgent: \(none\)/);
      assert.equal(readWorkspaceSettings(ws).defaultAgent, '');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('reads maxParallelGoals clamped to 1..8 and defaults to 1 when missing or invalid', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-settings-parallel-'));
    try {
      assert.equal(readMaxParallelGoals(null), 1);
      assert.equal(readMaxParallelGoals(ws), 1);
      writeFileSync(join(ws, 'settings.json'), JSON.stringify({}));
      assert.equal(readMaxParallelGoals(ws), 1);

      const cases = [
        [0, 1],
        [-3, 1],
        ['3', 3],
        [3, 3],
        [3.7, 3],
        [1, 1],
        [8, 8],
        [99, 8],
        ['x', 1],
        ['', 1],
        ['Infinity', 1],
        [null, 1],
        [true, 1],
        [[5], 1],
      ];
      for (const [value, expected] of cases) {
        writeFileSync(join(ws, 'settings.json'), JSON.stringify({ maxParallelGoals: value }));
        assert.equal(readMaxParallelGoals(ws), expected, `maxParallelGoals=${JSON.stringify(value)}`);
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSettingsItems,
  readStackSettings,
  writeProviderSecrets,
  writeWorkspaceSettings,
} from '../src/infra/settings.mjs';

describe('stacked PR settings', () => {
  it('defaults readStackSettings to enabled=false and maxFiles=30', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-stack-settings-'));
    try {
      assert.deepEqual(readStackSettings(null), { enabled: false, maxFiles: 30 });
      assert.deepEqual(readStackSettings(ws), { enabled: false, maxFiles: 30 });

      writeWorkspaceSettings(ws, { stackedPrs: 'true', stackMaxFiles: 0 });
      assert.deepEqual(readStackSettings(ws), { enabled: false, maxFiles: 30 });

      writeFileSync(join(ws, 'settings.json'), JSON.stringify({ stackedPrs: true, stackMaxFiles: 15 }));
      assert.deepEqual(readStackSettings(ws), { enabled: true, maxFiles: 15 });
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('lists stackedPrs, stackMaxFiles, and masked azureDevOpsPat in buildSettingsItems', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-stack-items-'));
    try {
      const defaults = buildSettingsItems(ws);
      const stackedItem = defaults.find((i) => i.key === 'stackedPrs');
      const maxFilesItem = defaults.find((i) => i.key === 'stackMaxFiles');
      const patItem = defaults.find((i) => i.key === 'azureDevOpsPat');

      assert.ok(stackedItem);
      assert.equal(stackedItem.value, false);
      assert.ok(maxFilesItem);
      assert.equal(maxFilesItem.value, 30);
      assert.ok(patItem);
      assert.equal(patItem.kind, 'secret');
      assert.equal(patItem.value, '');

      writeWorkspaceSettings(ws, { stackedPrs: true, stackMaxFiles: 20 });
      writeProviderSecrets(ws, { azureDevOpsPat: 'ado-pat-secret-9876' });

      const updated = buildSettingsItems(ws);
      assert.equal(updated.find((i) => i.key === 'stackedPrs')?.value, true);
      assert.equal(updated.find((i) => i.key === 'stackMaxFiles')?.value, 20);
      const updatedPat = updated.find((i) => i.key === 'azureDevOpsPat');
      assert.equal(updatedPat?.kind, 'secret');
      assert.equal(updatedPat?.value, 'ado-•••9876');
      assert.equal(updatedPat?.value.includes('ado-pat-secret-9876'), false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

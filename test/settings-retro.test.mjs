import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_RETRO_SETTINGS,
  getConfigurableSettings,
  readRetroSettings,
  writeWorkspaceSettings,
} from '../src/infra/settings.mjs';

describe('retro settings', () => {
  it('defaults readRetroSettings to retroGoals=3, retroMaxSessions=25, retroMaxChars=12000, retroIncludeRelated=true, retroAutoOnClose=true, retroSteeringThreshold=5, retroAutoApply=true', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-retro-settings-'));
    try {
      const expectedDefaults = {
        retroGoals: 3,
        retroMaxSessions: 25,
        retroMaxChars: 12000,
        retroIncludeRelated: true,
        retroAutoOnClose: true,
        retroSteeringThreshold: 5,
        retroAutoApply: true,
      };
      assert.deepEqual(DEFAULT_RETRO_SETTINGS, expectedDefaults);
      assert.deepEqual(readRetroSettings(null), expectedDefaults);
      assert.deepEqual(readRetroSettings(ws), expectedDefaults);

      // Invalid values fall back to defaults
      writeWorkspaceSettings(ws, {
        retroGoals: 0,
        retroMaxSessions: -5,
        retroMaxChars: 'not-a-number',
        retroIncludeRelated: 'false',
        retroAutoOnClose: 'yes',
        retroSteeringThreshold: 0,
        retroAutoApply: 1,
      });
      assert.deepEqual(readRetroSettings(ws), expectedDefaults);

      // Valid overrides are respected
      writeFileSync(
        join(ws, 'settings.json'),
        JSON.stringify({
          retroGoals: 7,
          retroMaxSessions: 12,
          retroMaxChars: 8000,
          retroIncludeRelated: false,
          retroAutoOnClose: false,
          retroSteeringThreshold: 9,
          retroAutoApply: false,
        }),
      );
      assert.deepEqual(readRetroSettings(ws), {
        retroGoals: 7,
        retroMaxSessions: 12,
        retroMaxChars: 8000,
        retroIncludeRelated: false,
        retroAutoOnClose: false,
        retroSteeringThreshold: 9,
        retroAutoApply: false,
      });

      // Exposed via getConfigurableSettings
      const configurable = getConfigurableSettings(ws);
      assert.equal(configurable.retroGoals, 7);
      assert.equal(configurable.retroMaxSessions, 12);
      assert.equal(configurable.retroMaxChars, 8000);
      assert.equal(configurable.retroIncludeRelated, false);
      assert.equal(configurable.retroAutoOnClose, false);
      assert.equal(configurable.retroSteeringThreshold, 9);
      assert.equal(configurable.retroAutoApply, false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

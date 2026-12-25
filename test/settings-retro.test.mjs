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
  it('defaults readRetroSettings to retroGoals=3, retroMaxSessions=25, retroMaxChars=12000, retroIncludeRelated=true, retroAutoOnClose=true, retroSteeringThreshold=5, retroAutoApply=true, countSuggestionRedirects=true', () => {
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
        countSuggestionRedirects: true,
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
        countSuggestionRedirects: 'no',
      });
      assert.deepEqual(readRetroSettings(ws), expectedDefaults);

      // Valid overrides are respected (flat)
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
          countSuggestionRedirects: false,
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
        countSuggestionRedirects: false,
      });

      // Nested retro.countSuggestionRedirects is supported too
      writeFileSync(
        join(ws, 'settings.json'),
        JSON.stringify({ retro: { countSuggestionRedirects: false } }),
      );
      assert.equal(readRetroSettings(ws).countSuggestionRedirects, false);

      // Exposed via getConfigurableSettings
      const configurable = getConfigurableSettings(ws);
      assert.equal(configurable.countSuggestionRedirects, false);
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
          retro: { countSuggestionRedirects: false },
        }),
      );
      const configurableOverrides = getConfigurableSettings(ws);
      assert.equal(configurableOverrides.retroGoals, 7);
      assert.equal(configurableOverrides.retroMaxSessions, 12);
      assert.equal(configurableOverrides.retroMaxChars, 8000);
      assert.equal(configurableOverrides.retroIncludeRelated, false);
      assert.equal(configurableOverrides.retroAutoOnClose, false);
      assert.equal(configurableOverrides.retroSteeringThreshold, 9);
      assert.equal(configurableOverrides.retroAutoApply, false);
      assert.equal(configurableOverrides.countSuggestionRedirects, false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

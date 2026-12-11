import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readRetroSkillText } from '../src/app/retro.mjs';
import { LOOP_RETRO_INSTRUCTIONS } from '../src/domain/retro.mjs';

describe('app/retro readRetroSkillText', () => {
  it('returns the built-in instructions when the workspace has no override', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-retro-'));
    try {
      assert.equal(readRetroSkillText({ workspace: ws }), LOOP_RETRO_INSTRUCTIONS);
      assert.equal(readRetroSkillText(), LOOP_RETRO_INSTRUCTIONS);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('prefers <workspace>/plugins/loops/skills/loop-retro/SKILL.md, without its frontmatter', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-retro-'));
    try {
      const dir = join(ws, 'plugins', 'loops', 'skills', 'loop-retro');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), '---\nname: loop-retro\n---\n\nCustom retro rules.\n');
      assert.equal(readRetroSkillText({ workspace: ws }), 'Custom retro rules.');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

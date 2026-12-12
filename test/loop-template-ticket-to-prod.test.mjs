import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { EFFECT_VOCABULARY } from '../src/domain/coordinator.mjs';
import { normalizeTemplateSteps } from '../src/domain/loop-ledger.mjs';
import { validateCycles } from '../src/domain/loop-cycles.mjs';
import { listPluginTools } from '../src/infra/plugin-tools.mjs';

const template = JSON.parse(
  readFileSync(new URL('../docs/loops/ticket-to-prod.json', import.meta.url), 'utf8'),
);
const steps = normalizeTemplateSteps(template.steps);
const byKey = new Map(steps.map((s) => [s.key, s]));

describe('docs/loops/ticket-to-prod.json', () => {
  it('declares valid effects on every step', () => {
    assert.equal(steps.length, template.steps.length);
    for (const step of steps) {
      assert.ok(Array.isArray(step.effects) && step.effects.length > 0, `${step.key} effects`);
      for (const e of step.effects) assert.ok(EFFECT_VOCABULARY.includes(e), `${step.key}: ${e}`);
    }
  });

  it('runs `relie goal prs` before steps that push', () => {
    for (const key of ['draft-pr', 'code-review', 'feedback', 'e2e-implement']) {
      assert.match(byKey.get(key).prompt, /relie goal prs/, key);
    }
  });

  it('asks for layers and a size budget, and wires code review and feedback', () => {
    assert.match(byKey.get('plan').prompt, /\*\*Layers:\*\*/);
    assert.match(byKey.get('plan').prompt, /\*\*Size Budget:\*\*/);
    assert.ok(
      byKey.get('code-review').prompt.includes('claude -p "/code-review medium --max-findings all --comment <PR>"'),
    );
    assert.match(byKey.get('feedback').prompt, /every open review thread/);
    assert.match(byKey.get('feedback').prompt, /human or a bot/);
  });

  it('has the three capped cycles', () => {
    const cycles = validateCycles(template.cycles, template.steps);
    assert.deepEqual(
      cycles.map((c) => [c.id, c.body, c.exit, c.maxRounds]),
      [
        ['pre-pr', ['pre-pr-review', 'pre-pr-fix'], 'no_new_important', 3],
        ['code-review', ['code-review', 'feedback'], 'no_new_important', 3],
        ['e2e', ['e2e-plan', 'e2e-implement', 'e2e-run'], 'passed', 3],
      ],
    );
  });

  it('declares pr-watch and jira-watch jobs whose tools exist', () => {
    const jobs = steps.flatMap((s) => (s.jobs ?? []).map((j) => ({ ...j, step: s.key })));
    const pr = jobs.find((j) => j.name === 'pr-watch');
    const jira = jobs.find((j) => j.name === 'jira-watch');
    assert.equal(pr.step, 'draft-pr');
    assert.equal(pr.everyMin, 5);
    assert.equal(jira.step, steps[0].key);
    assert.equal(jira.everyMin, 15);
    const refs = new Set(listPluginTools(null).map((t) => t.ref));
    for (const job of jobs) assert.ok(refs.has(job.tool), `${job.name} tool ${job.tool}`);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_PROJECT,
  composeKey,
  currentModel,
  currentProject,
  extractDraft,
  newComposer,
} from '../src/app/compose.mjs';

function k(name, opts = {}) {
  return { name, ctrl: false, meta: false, shift: false, ...opts };
}

const MODELS = {
  claude: [
    { id: 'sonnet', label: 'Sonnet' },
    { id: 'opus', label: 'Opus' },
  ],
  agy: [
    { id: 'flash', label: 'Flash' },
    { id: 'pro', label: 'Pro' },
  ],
};

describe('composer draft preservation', () => {
  it('extractDraft returns null for empty or whitespace-only prompts', () => {
    assert.equal(extractDraft(null), null);
    assert.equal(extractDraft(undefined), null);
    assert.equal(extractDraft(newComposer()), null);
    assert.equal(extractDraft(newComposer({ text: '   \n  ' })), null);
  });

  it('preserves text, engine, model, and project on Esc and restores them via newComposer({ draft })', () => {
    let c = newComposer({
      projects: ['Alpha', 'Beta'],
      models: MODELS,
    });

    for (const ch of 'refactor auth') {
      c = composeKey(c, ch, k(ch)).state;
    }
    c = composeKey(c, undefined, k('e', { ctrl: true })).state; // agy
    c = composeKey(c, undefined, k('o', { ctrl: true })).state; // flash
    c = composeKey(c, undefined, k('o', { ctrl: true })).state; // pro
    c = composeKey(c, undefined, k('p', { ctrl: true })).state; // Alpha

    const cancelled = composeKey(c, undefined, k('escape'));
    assert.equal(cancelled.cancel, true);

    const draft = extractDraft(cancelled.state);
    assert.deepEqual(draft, {
      text: 'refactor auth',
      engine: 'agy',
      model: 'pro',
      project: 'Alpha',
    });

    const restored = newComposer({
      engine: 'claude',
      model: 'sonnet',
      projects: ['Alpha', 'Beta'],
      project: 'Beta',
      models: MODELS,
      draft,
    });

    assert.equal(restored.input.text, 'refactor auth');
    assert.equal(restored.engine, 'agy');
    assert.equal(currentModel(restored).id, 'pro');
    assert.equal(currentProject(restored), 'Alpha');

    const launched = composeKey(restored, undefined, k('return'));
    assert.deepEqual(launched.launch, {
      prompt: 'refactor auth',
      engine: 'agy',
      model: 'pro',
      project: 'Alpha',
    });
  });

  it('Ctrl+U clears the prompt so extractDraft returns null even after Esc', () => {
    let c = newComposer({
      projects: ['Alpha'],
      models: MODELS,
      draft: { text: 'keep me', engine: 'agy', model: 'flash', project: 'Alpha' },
    });
    assert.equal(c.input.text, 'keep me');

    c = composeKey(c, undefined, k('u', { ctrl: true })).state;
    assert.equal(c.input.text, '');
    assert.equal(extractDraft(c), null);

    const cancelled = composeKey(c, undefined, k('escape'));
    assert.equal(cancelled.cancel, true);
    assert.equal(extractDraft(cancelled.state), null);
  });

  it('restores explicit auto project (null) over goal preferProject defaults', () => {
    const c = newComposer({
      projects: ['Alpha', 'Beta'],
      preferProject: 'Alpha',
      goalId: 7,
      goalLabel: 'Ship it',
      models: MODELS,
      draft: { text: 'continue goal', engine: 'claude', model: '', project: null },
    });

    assert.equal(c.input.text, 'continue goal');
    assert.equal(currentProject(c), AUTO_PROJECT);
    assert.equal(currentModel(c).id, '');
  });

  it('falls back safely when draft has unknown engine, model, or project', () => {
    const c = newComposer({
      projects: ['Alpha'],
      preferProject: 'Alpha',
      models: MODELS,
      draft: { text: 'hello', engine: 'unknown', model: 'missing', project: 'Missing' },
    });

    assert.equal(c.input.text, 'hello');
    assert.equal(c.engine, 'claude');
    assert.equal(currentModel(c).id, '');
    assert.equal(currentProject(c), AUTO_PROJECT);
  });

  it('ignores null or undefined draft and uses supplied defaults', () => {
    const c = newComposer({
      engine: 'agy',
      model: 'flash',
      projects: ['Alpha'],
      project: 'Alpha',
      models: MODELS,
      text: 'fresh',
      draft: null,
    });

    assert.equal(c.input.text, 'fresh');
    assert.equal(c.engine, 'agy');
    assert.equal(currentModel(c).id, 'flash');
    assert.equal(currentProject(c), 'Alpha');
  });
});

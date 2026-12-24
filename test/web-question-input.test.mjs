import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuestionState } from '../web/public/lib/question-state.mjs';
import { renderQuestionInput } from '../web/public/components/question-input.mjs';

function mount(state) {
  const elements = [];
  const doc = {
    createTextNode: text => ({ nodeType: 3, text }),
    createElement(tag) {
      const node = {
        nodeType: 1, tag, children: [], style: {}, attrs: {}, events: {},
        appendChild(child) { this.children.push(child); },
        setAttribute(key, value) { this.attrs[key] = value; },
        addEventListener(name, handler) { this.events[name] = handler; },
        focus() { doc.activeElement = this; },
        key(key, extra) {
          let prevented = false;
          this.events.keydown({ key, preventDefault() { prevented = true; }, ...extra });
          return prevented;
        },
        typeText(value) { this.value = value; this.events.input(); },
        get text() { return this.children.map(child => child.text).join(' '); },
      };
      elements.push(node);
      return node;
    },
  };

  const changes = [];
  const previous = globalThis.document;
  let control;
  try {
    globalThis.document = doc;
    control = renderQuestionInput(state, { onChange: answer => changes.push(answer) });
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
  return {
    ...control, doc, changes,
    buttons: elements.filter(el => el.tag === 'button'),
    input: elements.find(el => el.tag === 'input'),
  };
}

test('single choice shows descriptions, impacts and suggestions without implicitly accepting', () => {
  const state = createQuestionState({
    type: 'single_choice', text: 'Storage?', description: 'Choose a backend', impact: 'Changes deployment',
    options: [{ label: 'Local', value: 'disk', suggested: true, impact: 'Offline' }, 'Remote'],
    optionDescriptions: ['On this machine'], allowOther: false,
  });
  const ui = mount(state);
  assert.match(ui.node.text, /Storage\?.*Choose a backend.*Changes deployment.*Local.*On this machine.*Offline.*Suggested/);
  assert.equal(ui.input, undefined);
  assert.equal(state.answer, null);
  assert.equal(state.applyDefault(), true);
  ui.refresh();
  assert.equal(ui.buttons[0].attrs['aria-checked'], 'true');
  ui.buttons[1].events.click();
  assert.equal(state.applyDefault(), false);
  assert.equal(state.answer, 'Remote');
});

test('multi-select supports independent toggles, keyboard focus and Other together', () => {
  const state = createQuestionState({ type: 'multiple_choice', text: 'Checks', options: ['Unit', 'UI'], suggested: ['Unit', 'UI'] });
  assert.equal(state.applyDefault(), true);
  const { buttons: [unit, ui, other], input, changes, doc } = mount(state);
  assert.equal(unit.attrs.role, 'checkbox');
  assert.ok(unit.key('ArrowRight'));
  assert.equal(doc.activeElement, ui);
  assert.deepEqual(state.answer, ['Unit', 'UI']);
  ui.key(' ');
  other.events.click();
  assert.equal(doc.activeElement, input);
  input.typeText(' Smoke ');
  assert.deepEqual(changes.at(-1), ['Unit', 'Smoke']);
  other.events.click();
  assert.deepEqual(state.answer, ['Unit']);
  unit.events.click();
  assert.equal(state.answer, null);
  assert.equal(state.applyDefault(), false);
});

test('confirmation requires activation even with a preset, recommendation or arrow navigation', () => {
  const state = createQuestionState({ type: 'confirmation', text: 'Publish?', recommended: true, default: 'Yes' }, { preselect: true });
  const { buttons: [yes, no], input, doc, setDisabled } = mount(state);
  assert.match(yes.text, /Yes Suggested/);
  assert.equal(input, undefined);
  assert.equal(state.applyDefault(), false);
  yes.key('ArrowRight');
  assert.equal(doc.activeElement, no);
  assert.equal(state.answer, null);
  assert.equal(no.key('Enter', { isComposing: true }), false);
  no.key('Enter');
  assert.equal(state.answer, 'No');
  setDisabled(true);
  assert.equal(yes.disabled, true);
  yes.events.click();
  yes.key(' ');
  assert.equal(state.answer, 'No');
});

test('short text preserves raw drafts but sends trimmed nonempty answers', () => {
  const raw = { type: 'short_text', id: 'name', prompt: 'Name?', default: 'Example' };
  const state = createQuestionState(raw);
  const { input, buttons } = mount(state);
  assert.equal(buttons.length, 0);
  input.typeText('  hello ');
  const restored = createQuestionState(raw, { draft: JSON.parse(JSON.stringify(state.draft)) });
  assert.equal(restored.draft.text, '  hello ');
  assert.equal(restored.answer, 'hello');
  input.typeText('  ');
  assert.equal(state.answer, null);
  assert.equal(state.applyDefault(), false);
});

test('segmented Other survives switching and rebuilding while changed prompts discard drafts', () => {
  const raw = { id: 'size', text: 'Size?', options: ['S', 'M'], recommended: 'S' };
  const state = createQuestionState(raw, { preselect: true });
  const { buttons: [s, m, other], input } = mount(state);
  assert.match(s.text, /Suggested/);
  assert.equal(state.answer, 'S');
  s.key('ArrowRight');
  assert.equal(state.answer, 'M');
  other.events.click();
  input.typeText(' XL ');
  m.events.click();
  const restored = createQuestionState(raw, { draft: state.draft });
  assert.equal(restored.answer, 'M');
  restored.chooseOther();
  assert.equal(restored.answer, 'XL');
  assert.equal(createQuestionState({ ...raw, text: 'Different?' }, { draft: state.draft }).answer, null);
});

test('rejects invalid defaults and never preselects consent-sensitive choices', () => {
  for (const raw of [
    { type: 'multi', default: ['A', 'missing'] },
    { type: 'single', default: 'missing' },
    { safeDefault: false, recommended: 'A' },
    { requiresConsent: true, recommended: 'A', default: 'A' },
    { type: 'confirm', suggested: 'A' },
  ]) {
    const state = createQuestionState({ options: ['A', 'B'], ...raw }, { preselect: true });
    assert.equal(state.applyDefault(), false);
    assert.equal(state.answer, null);
  }
});

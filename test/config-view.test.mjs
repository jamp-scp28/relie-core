import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONFIG_SECTIONS,
  renderConfigView,
  configViewKey,
} from '../src/app/views/config.mjs';

const sampleState = {
  section: 'links',
  selectedIndex: 0,
  links: [
    { name: 'relie', path: 'C:\\repos\\relie', project: 'core', mapped: true },
    { name: 'docs', path: 'C:\\docs' },
  ],
  projects: [
    { name: 'core', description: 'Main workspace' },
    { name: 'personal', path: 'C:\\personal' },
  ],
  notes: [
    { id: 1, text: 'wifi: hunter2\nsecond line', project: 'personal' },
    { id: 2, text: 'call the bank' },
  ],
  reminders: [
    { id: 10, title: 'Standup', schedule: '09:30', enabled: true, project: 'core' },
    { id: 11, title: 'Pay rent', dueAt: '2026-12-01', enabled: false },
  ],
  settings: [
    { key: 'permissionMode', label: 'Permission mode', kind: 'enum', value: 'auto', options: ['auto', 'acceptEdits', 'bypassPermissions', 'plan'], hint: 'default for claude & agy sessions' },
    { key: 'agyPermissionMode', label: 'Agy permission mode', kind: 'enum', value: '', effective: 'auto', options: ['', 'bypassPermissions', 'acceptEdits', 'auto', 'plan'], hint: 'inherits Permission mode (auto)' },
    { key: 'claudeModel', label: 'Claude model', kind: 'string', value: 'opus', hint: 'default model for new claude sessions' },
  ],
};

describe('config view', () => {
  it('exports CONFIG_SECTIONS in expected order', () => {
    assert.deepStrictEqual(CONFIG_SECTIONS, ['links', 'projects', 'notes', 'reminders', 'settings']);
  });

  describe('renderConfigView', () => {
    it('renders empty state gracefully with default links section', () => {
      const out = renderConfigView();
      assert.match(out, /\[1:Links\]/);
      assert.match(out, /2:Projects/);
      assert.match(out, /3:Notes/);
      assert.match(out, /4:Reminders/);
      assert.match(out, /\(no links configured\)/);
      assert.match(out, /A add_each/);
    });

    it('renders links with selection marker, path, project tag, and mapped indicator', () => {
      const out = renderConfigView({ ...sampleState, section: 'links', selectedIndex: 1 });
      assert.match(out, /  @relie -> C:\\repos\\relie \[core\] \(mapped\)/);
      assert.match(out, /> @docs -> C:\\docs/);
    });

    it('renders projects section and clamps out-of-range selectedIndex', () => {
      const out = renderConfigView({ ...sampleState, section: 'projects', selectedIndex: 99 });
      assert.match(out, /\[2:Projects\]/);
      assert.match(out, /  core - Main workspace/);
      assert.match(out, /> personal \(C:\\personal\)/);
    });

    it('renders notes using first line as title', () => {
      const out = renderConfigView({ ...sampleState, section: 'notes', selectedIndex: 0 });
      assert.match(out, /\[3:Notes\]/);
      assert.match(out, /> wifi: hunter2 \[personal\]/);
      assert.doesNotMatch(out, /second line/);
      assert.match(out, /  call the bank/);
    });

    it('renders reminders with enabled checkbox and schedule', () => {
      const out = renderConfigView({ ...sampleState, section: 'reminders', selectedIndex: 1 });
      assert.match(out, /\[4:Reminders\]/);
      assert.match(out, /  \[x\] Standup \(09:30\) \[core\]/);
      assert.match(out, /> \[ \] Pay rent \(2026-12-01\)/);
      assert.match(out, /Space toggle/);
    });

    it('renders settings with enum values, inherited labels, and change hints', () => {
      const out = renderConfigView({ ...sampleState, section: 'settings', selectedIndex: 1 });
      assert.match(out, /\[5:Settings\]/);
      assert.match(out, /  Permission mode: auto/);
      assert.match(out, /> Agy permission mode: inherit \(auto\)/);
      assert.match(out, /  Claude model: opus/);
      assert.match(out, /Space\/Enter change/);
    });
  });

  describe('configViewKey', () => {
    it('returns move intents for vertical navigation', () => {
      assert.deepStrictEqual(configViewKey('j', sampleState), { type: 'move', delta: 1 });
      assert.deepStrictEqual(configViewKey('ArrowDown', sampleState), { type: 'move', delta: 1 });
      assert.deepStrictEqual(configViewKey('k', sampleState), { type: 'move', delta: -1 });
      assert.deepStrictEqual(configViewKey({ name: 'up' }, sampleState), { type: 'move', delta: -1 });
    });

    it('returns section intents for numbers, Tab, Shift+Tab, and left/right', () => {
      assert.deepStrictEqual(configViewKey('1', sampleState), { type: 'section', section: 'links' });
      assert.deepStrictEqual(configViewKey('2', sampleState), { type: 'section', section: 'projects' });
      assert.deepStrictEqual(configViewKey('3', sampleState), { type: 'section', section: 'notes' });
      assert.deepStrictEqual(configViewKey('4', sampleState), { type: 'section', section: 'reminders' });
      assert.deepStrictEqual(configViewKey('5', sampleState), { type: 'section', section: 'settings' });

      assert.deepStrictEqual(configViewKey('Tab', { section: 'links' }), {
        type: 'section',
        section: 'projects',
      });
      assert.deepStrictEqual(configViewKey('Tab', { section: 'reminders' }), {
        type: 'section',
        section: 'settings',
      });
      assert.deepStrictEqual(configViewKey('Tab', { section: 'settings' }), {
        type: 'section',
        section: 'links',
      });
      assert.deepStrictEqual(configViewKey({ name: 'tab', shift: true }, { section: 'links' }), {
        type: 'section',
        section: 'settings',
      });
      assert.deepStrictEqual(configViewKey('h', { section: 'notes' }), {
        type: 'section',
        section: 'projects',
      });
      assert.deepStrictEqual(configViewKey('l', { section: 'notes' }), {
        type: 'section',
        section: 'reminders',
      });
    });

    it('returns add and add_each intents', () => {
      assert.deepStrictEqual(configViewKey('a', { section: 'notes' }), {
        type: 'add',
        section: 'notes',
      });
      assert.deepStrictEqual(configViewKey('n', { section: 'reminders' }), {
        type: 'add',
        section: 'reminders',
      });
      assert.deepStrictEqual(configViewKey('A', { section: 'links' }), {
        type: 'add_each',
        section: 'links',
      });
      assert.deepStrictEqual(configViewKey({ name: 'a', shift: true }, { section: 'links' }), {
        type: 'add_each',
        section: 'links',
      });
      assert.deepStrictEqual(configViewKey('A', { section: 'notes' }), { type: 'noop' });
    });

    it('returns edit, rename, tag, toggle, and delete intents when an item is selected', () => {
      assert.deepStrictEqual(configViewKey('e', sampleState), {
        type: 'edit',
        section: 'links',
        index: 0,
        item: sampleState.links[0],
      });
      assert.deepStrictEqual(configViewKey('r', { ...sampleState, section: 'projects', selectedIndex: 1 }), {
        type: 'rename',
        section: 'projects',
        index: 1,
        item: sampleState.projects[1],
      });
      assert.deepStrictEqual(configViewKey('r', { ...sampleState, section: 'notes' }), {
        type: 'noop',
      });

      assert.deepStrictEqual(configViewKey('t', { ...sampleState, section: 'notes', selectedIndex: 0 }), {
        type: 'tag',
        section: 'notes',
        index: 0,
        item: sampleState.notes[0],
      });
      assert.deepStrictEqual(configViewKey('t', { ...sampleState, section: 'projects' }), {
        type: 'noop',
      });

      assert.deepStrictEqual(configViewKey(' ', { ...sampleState, section: 'reminders', selectedIndex: 1 }), {
        type: 'toggle',
        section: 'reminders',
        index: 1,
        item: sampleState.reminders[1],
      });
      assert.deepStrictEqual(configViewKey(' ', { ...sampleState, section: 'links' }), {
        type: 'noop',
      });

      assert.deepStrictEqual(configViewKey('d', { ...sampleState, section: 'notes', selectedIndex: 1 }), {
        type: 'delete',
        section: 'notes',
        index: 1,
        item: sampleState.notes[1],
      });

      assert.deepStrictEqual(configViewKey(' ', { ...sampleState, section: 'settings', selectedIndex: 1 }), {
        type: 'toggle',
        section: 'settings',
        index: 1,
        item: sampleState.settings[1],
      });
      assert.deepStrictEqual(configViewKey('Enter', { ...sampleState, section: 'settings', selectedIndex: 0 }), {
        type: 'toggle',
        section: 'settings',
        index: 0,
        item: sampleState.settings[0],
      });
      assert.deepStrictEqual(configViewKey('Enter', { ...sampleState, section: 'settings', selectedIndex: 2 }), {
        type: 'edit',
        section: 'settings',
        index: 2,
        item: sampleState.settings[2],
      });
      assert.deepStrictEqual(configViewKey('a', { ...sampleState, section: 'settings' }), { type: 'noop' });
      assert.deepStrictEqual(configViewKey('d', { ...sampleState, section: 'settings' }), { type: 'noop' });
    });

    it('returns noop for item actions on empty sections or unrecognized/modified keys', () => {
      const empty = { section: 'links', links: [] };
      assert.deepStrictEqual(configViewKey('e', empty), { type: 'noop' });
      assert.deepStrictEqual(configViewKey('r', empty), { type: 'noop' });
      assert.deepStrictEqual(configViewKey('t', empty), { type: 'noop' });
      assert.deepStrictEqual(configViewKey('d', empty), { type: 'noop' });
      assert.deepStrictEqual(configViewKey(' ', { section: 'reminders', reminders: [] }), {
        type: 'noop',
      });

      assert.deepStrictEqual(configViewKey('z', sampleState), { type: 'noop' });
      assert.deepStrictEqual(configViewKey({ name: 'a', ctrl: true }, sampleState), { type: 'noop' });
      assert.deepStrictEqual(configViewKey(null, sampleState), { type: 'noop' });
    });
  });
});

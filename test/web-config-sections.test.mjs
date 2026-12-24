import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CONFIG_SECTIONS,
  SETTINGS_REOPEN_SETUP_ACTION,
  formatBrainExportNotice,
  formatBrainImportNotice,
  formatDistillNotice,
  itemKeyFor,
  sectionFormFields,
  sectionRowSummary,
  serializeFormValues,
} from '../web/public/lib/config-sections.mjs';

function valuesFromFields(fields) {
  return Object.fromEntries(fields.map((f) => [f.key, f.value]));
}

describe('web/public/lib/config-sections.mjs', () => {
  describe('CONFIG_SECTIONS', () => {
    it('exports all ten frozen section descriptors with expected capabilities', () => {
      assert.ok(Object.isFrozen(CONFIG_SECTIONS));
      assert.deepStrictEqual(
        CONFIG_SECTIONS.map((s) => s.id),
        [
          'links',
          'projects',
          'loops',
          'jobs',
          'settings',
          'notes',
          'reminders',
          'playbook',
          'memories',
          'brain',
          'plans',
        ],
      );

      for (const sec of CONFIG_SECTIONS) {
        assert.ok(Object.isFrozen(sec), `${sec.id} descriptor should be frozen`);
        assert.equal(typeof sec.label, 'string');
        assert.equal(typeof sec.singular, 'string');
        assert.equal(typeof sec.description, 'string');
        assert.equal(typeof sec.emptyText, 'string');
      }

      const byId = Object.fromEntries(CONFIG_SECTIONS.map((s) => [s.id, s]));

      // Plans are strictly read-only
      assert.equal(byId.plans.readOnly, true);
      assert.equal(byId.plans.canAdd, false);
      assert.equal(byId.plans.canEdit, false);
      assert.equal(byId.plans.canDelete, false);

      // Settings are edit-only (and toggleable for enums) with reopen setup action
      assert.equal(byId.settings.readOnly, false);
      assert.equal(byId.settings.canAdd, false);
      assert.equal(byId.settings.canEdit, true);
      assert.equal(byId.settings.canDelete, false);
      assert.equal(byId.settings.canToggle, true);
      assert.equal(byId.settings.canReopenSetup, true);
      assert.equal(SETTINGS_REOPEN_SETUP_ACTION.id, 'reopen-setup');

      // Playbook supports retire
      assert.equal(byId.playbook.canRetire, true);

      // Loops and projects support retro; loops support revisions
      assert.equal(byId.projects.canRetro, true);
      assert.equal(byId.loops.canRetro, true);
      assert.equal(byId.loops.canRevisions, true);

      // Reminders and jobs support toggle
      assert.equal(byId.reminders.canToggle, true);
      assert.equal(byId.jobs.canToggle, true);

      // Full CRUD sections
      for (const id of ['links', 'projects', 'loops', 'notes', 'reminders', 'playbook', 'memories', 'jobs']) {
        assert.equal(byId[id].canAdd, true, `${id} should be addable`);
        assert.equal(byId[id].canEdit, true, `${id} should be editable`);
        assert.equal(byId[id].canDelete, true, `${id} should be deletable`);
        assert.equal(byId[id].readOnly, false, `${id} should not be readOnly`);
      }
    });

    it('contains no Node built-in imports so it stays browser-safe', () => {
      const src = readFileSync(
        join(process.cwd(), 'web', 'public', 'lib', 'config-sections.mjs'),
        'utf8',
      );
      assert.doesNotMatch(src, /from\s+['"]node:/);
    });
  });

  describe('itemKeyFor', () => {
    it('extracts stable keys for all ten sections and handles fallbacks', () => {
      assert.equal(itemKeyFor('links', { name: '@relie-core', path: '/repos/relie-core' }), 'relie-core');
      assert.equal(itemKeyFor(CONFIG_SECTIONS[0], { name: 'docs' }), 'docs');
      assert.equal(itemKeyFor('projects', { name: 'Core' }), 'Core');
      assert.equal(itemKeyFor('loops', { id: 7, name: 'release' }), '7');
      assert.equal(itemKeyFor('loops', { name: 'release' }), 'release');
      assert.equal(itemKeyFor('settings', { key: 'permissionMode', value: 'auto' }), 'permissionMode');
      assert.equal(itemKeyFor('notes', { id: 12, text: 'Hello' }), '12');
      assert.equal(itemKeyFor('reminders', { id: 5, title: 'Standup' }), '5');
      assert.equal(itemKeyFor('playbook', { id: 9, title: 'Timeout' }), '9');
      assert.equal(itemKeyFor('memories', { id: 3, key: 'test-cmd' }), '3');
      assert.equal(
        itemKeyFor('memories', { key: 'test-cmd', project: 'relie', repo: 'relie-core' }),
        'relie:relie-core:test-cmd',
      );
      assert.equal(itemKeyFor('plans', { id: 'plan:sess-1', sessionId: 'sess-1' }), 'plan:sess-1');
      assert.equal(itemKeyFor('plans', { sessionId: 'sess-2' }), 'plan:sess-2');
      assert.equal(itemKeyFor('jobs', { id: 14, name: 'nightly-audit' }), '14');
      assert.equal(itemKeyFor('jobs', { name: 'nightly-audit' }), 'nightly-audit');
      assert.equal(itemKeyFor('links', null), '');
      assert.equal(itemKeyFor('links', undefined), '');
    });
  });

  describe('sectionRowSummary', () => {
    it('summarizes links, projects, loops, and settings', () => {
      assert.deepStrictEqual(
        sectionRowSummary('links', { name: 'relie-core', path: '/repos/relie-core', project: 'relie' }),
        {
          title: '@relie-core',
          subtitle: '/repos/relie-core',
          meta: '@relie',
          badges: ['@relie'],
        },
      );
      assert.deepStrictEqual(
        sectionRowSummary('links', { name: '@docs', path: '/docs' }),
        {
          title: '@docs',
          subtitle: '/docs',
          meta: 'unmapped',
          badges: [],
        },
      );

      assert.deepStrictEqual(
        sectionRowSummary('projects', {
          name: 'Relie',
          category: 'Work',
          archived: true,
          tools: ['git', 'node'],
        }),
        {
          title: 'Relie',
          subtitle: 'Work · git, node',
          meta: 'archived',
          badges: ['Work', 'archived', '2 tools'],
        },
      );

      assert.deepStrictEqual(
        sectionRowSummary('loops', {
          id: 1,
          name: 'release',
          description: 'Ship safely',
          steps: [{ id: 'build', prompt: 'Run build' }, { prompt: 'Tag release' }],
          hardStops: ['dirty tree'],
        }),
        {
          title: 'release',
          subtitle: 'Ship safely',
          meta: '2 steps',
          badges: ['2 steps', '1 hard stop'],
        },
      );

      // Loop without description falls back to step preview
      const previewLoop = sectionRowSummary('loops', {
        id: 2,
        name: 'tdd',
        steps: [{ id: 'red', prompt: 'Write failing test' }, { prompt: 'Make it pass' }],
      });
      assert.equal(previewLoop.subtitle, 'red → Make it pass');
      assert.equal(previewLoop.meta, '2 steps');

      // Loop with numeric step count (e.g. from /api/loops)
      const countOnlyLoop = sectionRowSummary('loops', { id: 3, name: 'quick', steps: 1 });
      assert.equal(countOnlyLoop.meta, '1 step');
      assert.deepStrictEqual(countOnlyLoop.badges, ['1 step']);

      // Settings: enum inherit, string default, secret masked, secret unset
      assert.deepStrictEqual(
        sectionRowSummary('settings', {
          key: 'agyPermissionMode',
          label: 'Agy permission mode',
          kind: 'enum',
          value: '',
          effective: 'auto',
          hint: 'inherits Permission mode (auto)',
        }),
        {
          title: 'Agy permission mode',
          subtitle: 'inherits Permission mode (auto)',
          meta: 'inherit (auto)',
          badges: ['inherit (auto)'],
        },
      );
      assert.equal(
        sectionRowSummary('settings', { key: 'claudeModel', label: 'Claude model', kind: 'string', value: '' }).meta,
        '(CLI default)',
      );
      assert.deepStrictEqual(
        sectionRowSummary('settings', {
          key: 'deepseekApiKey',
          label: 'DeepSeek API key',
          kind: 'secret',
          value: 'sk-1•••9876',
          hint: 'encrypted',
        }),
        {
          title: 'DeepSeek API key',
          subtitle: 'encrypted',
          meta: 'sk-1•••9876',
          badges: ['sk-1•••9876', 'secret'],
        },
      );
      assert.equal(
        sectionRowSummary('settings', { key: 'deepseekApiKey', kind: 'secret', value: '' }).meta,
        '(not set)',
      );
    });

    it('summarizes notes, reminders, playbook, memories, plans, and null items', () => {
      assert.deepStrictEqual(
        sectionRowSummary('notes', { id: 4, text: 'Release notes\nCheck migrations\nRun smoke test' }),
        {
          title: 'Release notes',
          subtitle: 'Check migrations Run smoke test',
          meta: '#4',
          badges: [],
        },
      );
      assert.equal(sectionRowSummary('notes', { id: 5, text: '   ' }).title, '(empty note)');

      assert.deepStrictEqual(
        sectionRowSummary('reminders', {
          id: 8,
          title: 'Standup',
          due: '2026-12-09',
          dueTime: '09:30',
          priority: 1,
          project: 'core',
          doneAt: null,
        }),
        {
          title: 'Standup',
          subtitle: '2026-12-09 09:30 · @core',
          meta: '2026-12-09 09:30',
          badges: ['open', 'P1'],
        },
      );
      assert.deepStrictEqual(
        sectionRowSummary('reminders', { id: 9, title: 'Shipped', doneAt: '2026-12-08T10:00:00Z' }).badges,
        ['done', 'P2'],
      );

      assert.deepStrictEqual(
        sectionRowSummary('playbook', {
          id: 2,
          kind: 'pitfall',
          status: 'retired',
          title: 'Cache stampede',
          body: 'Add singleflight lock',
          repo: 'relie-core',
          stepKey: 'verify',
        }),
        {
          title: 'Cache stampede',
          subtitle: 'Add singleflight lock',
          meta: 'pitfall/retired',
          badges: ['pitfall', 'retired', 'repo:relie-core', 'step:verify'],
        },
      );

      assert.deepStrictEqual(
        sectionRowSummary('memories', {
          id: 6,
          key: 'test-cmd',
          content: 'Always pass --test-timeout=300000',
          kind: 'fact',
          project: 'relie',
          repo: 'relie-core',
        }),
        {
          title: 'test-cmd',
          subtitle: 'Always pass --test-timeout=300000',
          meta: 'repo:relie-core',
          badges: ['repo:relie-core', 'fact'],
        },
      );
      assert.equal(
        sectionRowSummary('memories', { id: 7, key: 'style', content: 'Keep replies concise' }).meta,
        'global',
      );

      assert.deepStrictEqual(
        sectionRowSummary('plans', {
          id: 'plan:sess-9',
          sessionId: 'sess-9',
          title: 'Ship web config',
          goalId: 161,
          project: 'relie',
          autonomy: 'auto',
          tasks: [{ id: 't1' }, { id: 't2' }],
        }),
        {
          title: 'Ship web config',
          subtitle: 'Goal #161 · @relie · Session sess-9',
          meta: '2 tasks',
          badges: ['read-only', '2 tasks', 'auto'],
        },
      );

      assert.deepStrictEqual(sectionRowSummary('links', null), {
        title: '(empty)',
        subtitle: '',
        meta: '',
        badges: [],
      });
    });

    it('summarizes jobs showing kind, every N min, approved/paused, and lastStatus', () => {
      assert.deepStrictEqual(
        sectionRowSummary('jobs', {
          id: 1,
          name: 'nightly-audit',
          project: 'relie',
          kind: 'agent',
          prompt: 'Check repo health',
          everyMin: 60,
          enabled: true,
          approved: true,
          lastStatus: 'ok',
        }),
        {
          title: 'nightly-audit',
          subtitle: 'every 60 min · @relie · last: ok · Check repo health',
          meta: 'agent · every 60 min · approved · last: ok',
          badges: ['agent', 'every 60 min', 'approved', 'enabled', 'last: ok', '@relie'],
        },
      );

      assert.deepStrictEqual(
        sectionRowSummary('jobs', {
          id: 2,
          name: 'sync-plugin',
          kind: 'tool',
          tool: 'sync.ps1',
          everyMin: 15,
          enabled: false,
          approved: false,
          lastStatus: 'error',
        }),
        {
          title: 'sync-plugin',
          subtitle: 'every 15 min · last: error · sync.ps1',
          meta: 'tool · every 15 min · unapproved · paused · last: error',
          badges: ['tool', 'every 15 min', 'unapproved', 'paused', 'last: error'],
        },
      );

      const minimal = sectionRowSummary('jobs', { id: 3, name: 'ping', everyMin: 5 });
      assert.equal(minimal.title, 'ping');
      assert.deepStrictEqual(minimal.badges, ['agent', 'every 5 min', 'unapproved', 'enabled']);
    });
  });

  describe('sectionFormFields', () => {
    it('builds create and edit field descriptors for links, projects, notes, reminders, playbook, and memories', () => {
      assert.deepStrictEqual(
        sectionFormFields('links', null).map((f) => [f.key, f.type, f.required, f.value]),
        [
          ['name', 'text', true, ''],
          ['path', 'text', true, ''],
          ['project', 'text', false, ''],
        ],
      );
      assert.deepStrictEqual(
        valuesFromFields(sectionFormFields('links', { name: '@docs', path: '/docs', projects: ['core'] })),
        { name: 'docs', path: '/docs', project: 'core' },
      );

      // Projects: archived only on edit
      assert.deepStrictEqual(
        sectionFormFields('projects', null).map((f) => f.key),
        ['name', 'category', 'tools'],
      );
      assert.deepStrictEqual(
        sectionFormFields('projects', { name: 'Core', category: 'Work', tools: ['git', 'node'], archived: true }).map(
          (f) => [f.key, f.type, f.value],
        ),
        [
          ['name', 'text', 'Core'],
          ['category', 'text', 'Work'],
          ['tools', 'text', 'git, node'],
          ['archived', 'checkbox', true],
        ],
      );

      // Notes
      assert.deepStrictEqual(
        sectionFormFields('notes', { id: 1, text: 'Line 1\nLine 2' }).map((f) => [f.key, f.type, f.value]),
        [['text', 'textarea', 'Line 1\nLine 2']],
      );

      // Reminders: done checkbox only on edit
      assert.deepStrictEqual(
        sectionFormFields('reminders', null).map((f) => [f.key, f.type, f.value]),
        [
          ['title', 'text', ''],
          ['due', 'date', ''],
          ['dueTime', 'time', ''],
          ['priority', 'number', '2'],
          ['project', 'text', ''],
        ],
      );
      assert.deepStrictEqual(
        valuesFromFields(
          sectionFormFields('reminders', {
            id: 5,
            title: 'Standup',
            due: '2026-12-09',
            dueTime: '09:30',
            priority: 1,
            project: 'core',
            doneAt: '2026-12-09T09:45:00Z',
          }),
        ),
        {
          title: 'Standup',
          due: '2026-12-09',
          dueTime: '09:30',
          priority: '1',
          project: 'core',
          done: true,
        },
      );

      // Playbook
      const pbFields = sectionFormFields('playbook', null);
      assert.deepStrictEqual(
        pbFields.map((f) => [f.key, f.type, f.value]),
        [
          ['title', 'text', ''],
          ['kind', 'select', 'rule'],
          ['status', 'select', 'active'],
          ['body', 'textarea', ''],
          ['project', 'text', ''],
          ['repo', 'text', ''],
          ['stepKey', 'text', ''],
          ['goalId', 'number', ''],
          ['loopId', 'number', ''],
        ],
      );
      assert.deepStrictEqual(
        pbFields.find((f) => f.key === 'kind').options.map((o) => o.value),
        ['rule', 'pitfall', 'decision', 'reference'],
      );
      assert.deepStrictEqual(
        pbFields.find((f) => f.key === 'status').options.map((o) => o.value),
        ['active', 'retired'],
      );

      // Memories
      assert.deepStrictEqual(
        sectionFormFields('memories', null).map((f) => [f.key, f.type, f.value]),
        [
          ['key', 'text', ''],
          ['content', 'textarea', ''],
          ['kind', 'text', 'memory'],
          ['project', 'text', ''],
          ['repo', 'text', ''],
        ],
      );

      // Jobs
      const jobCreateFields = sectionFormFields('jobs', null);
      assert.deepStrictEqual(
        jobCreateFields.map((f) => [f.key, f.type, f.required, f.value]),
        [
          ['name', 'text', true, ''],
          ['project', 'text', false, ''],
          ['kind', 'select', true, 'agent'],
          ['prompt', 'textarea', false, ''],
          ['tool', 'text', false, ''],
          ['args', 'text', false, ''],
          ['everyMin', 'number', true, ''],
          ['outDir', 'text', false, ''],
          ['enabled', 'checkbox', false, true],
          ['approved', 'checkbox', false, false],
        ],
      );
      assert.deepStrictEqual(
        jobCreateFields.find((f) => f.key === 'kind').options.map((o) => o.value),
        ['agent', 'tool'],
      );
      assert.equal(jobCreateFields.find((f) => f.key === 'everyMin').min, 1);

      assert.deepStrictEqual(
        valuesFromFields(
          sectionFormFields('jobs', {
            id: 4,
            name: 'sync-tool',
            project: 'relie',
            kind: 'tool',
            prompt: null,
            tool: 'sync.ps1',
            args: ['--dry-run', '--limit=10'],
            everyMin: 30,
            outDir: '/tmp/out',
            enabled: false,
            approved: true,
          }),
        ),
        {
          name: 'sync-tool',
          project: 'relie',
          kind: 'tool',
          prompt: '',
          tool: 'sync.ps1',
          args: '--dry-run, --limit=10',
          everyMin: '30',
          outDir: '/tmp/out',
          enabled: false,
          approved: true,
        },
      );
    });

    it('builds structured steps field for loops without mutating the source item', () => {
      const createFields = sectionFormFields('loops', null);
      assert.deepStrictEqual(
        createFields.map((f) => [f.key, f.type]),
        [
          ['name', 'text'],
          ['description', 'textarea'],
          ['steps', 'steps'],
          ['doneWhen', 'text'],
          ['hardStops', 'textarea'],
        ],
      );
      const createStepsField = createFields.find((f) => f.key === 'steps');
      assert.deepStrictEqual(createStepsField.value, []);
      assert.deepStrictEqual(
        createStepsField.itemFields.map((sf) => [sf.key, sf.required]),
        [
          ['id', false],
          ['prompt', true],
        ],
      );

      const original = {
        id: 10,
        name: 'ship',
        description: 'Ship flow',
        steps: [
          { id: 'plan', prompt: 'Draft the batch plan' },
          'Run tests',
          { prompt: 'Open PR' },
        ],
        doneWhen: 'Merged to main',
        hardStops: ['dirty tree', 'failing tests'],
      };
      const editFields = sectionFormFields('loops', original);
      const editStepsField = editFields.find((f) => f.key === 'steps');
      assert.deepStrictEqual(editStepsField.value, [
        { id: 'plan', prompt: 'Draft the batch plan' },
        { id: '', prompt: 'Run tests' },
        { id: '', prompt: 'Open PR' },
      ]);
      assert.equal(editFields.find((f) => f.key === 'hardStops').value, 'dirty tree\nfailing tests');

      // Mutating returned step objects must not mutate original
      editStepsField.value[0].prompt = 'mutated';
      assert.equal(original.steps[0].prompt, 'Draft the batch plan');
    });

    it('handles settings (edit-only enum/secret/string) and read-only plans', () => {
      assert.deepStrictEqual(sectionFormFields('settings', null), []);
      assert.deepStrictEqual(sectionFormFields('plans', null), []);
      assert.deepStrictEqual(sectionFormFields('plans', { id: 'plan:s1', title: 'P' }), []);

      const enumFields = sectionFormFields('settings', {
        key: 'agyPermissionMode',
        label: 'Agy permission mode',
        kind: 'enum',
        value: '',
        effective: 'auto',
        options: ['', 'bypassPermissions', 'auto'],
        hint: 'inherits Permission mode',
      });
      assert.equal(enumFields.length, 1);
      assert.equal(enumFields[0].type, 'select');
      assert.equal(enumFields[0].key, 'agyPermissionMode');
      assert.equal(enumFields[0].value, '');
      assert.deepStrictEqual(enumFields[0].options, [
        { value: '', label: 'inherit (auto)' },
        { value: 'bypassPermissions', label: 'bypassPermissions' },
        { value: 'auto', label: 'auto' },
      ]);

      const secretFields = sectionFormFields('settings', {
        key: 'deepseekApiKey',
        label: 'DeepSeek API key',
        kind: 'secret',
        value: 'sk-a•••1234',
        hint: 'encrypted',
      });
      assert.equal(secretFields[0].type, 'password');
      assert.equal(secretFields[0].value, '');
      assert.equal(secretFields[0].maskedValue, 'sk-a•••1234');

      const stringFields = sectionFormFields('settings', {
        key: 'claudeModel',
        label: 'Claude model',
        kind: 'string',
        value: 'opus',
      });
      assert.equal(stringFields[0].type, 'text');
      assert.equal(stringFields[0].value, 'opus');
    });

    it('throws on unknown section, invalid item, or setting missing key', () => {
      assert.throws(() => sectionFormFields('bogus', null), /Unknown config section/);
      assert.throws(() => sectionFormFields('links', 'bad'), /object or null/);
      assert.throws(() => sectionFormFields('links', []), /object or null/);
      assert.throws(() => sectionFormFields('settings', {}), /Setting item must have a key/);
    });
  });

  describe('serializeFormValues', () => {
    it('serializes and validates links, projects, notes, reminders, playbook, and memories', () => {
      assert.deepStrictEqual(
        serializeFormValues('links', { name: ' @relie-core ', path: ' /repos/relie-core ', project: '  ' }),
        { name: 'relie-core', path: '/repos/relie-core', project: null },
      );
      assert.throws(() => serializeFormValues('links', { name: '@', path: '/x' }), /Link name is required/);
      assert.throws(() => serializeFormValues('links', { name: 'x', path: '  ' }), /Link path is required/);

      assert.deepStrictEqual(
        serializeFormValues('projects', {
          name: ' Core ',
          category: ' Work ',
          tools: 'git, node, ',
          archived: 'true',
        }),
        { name: 'Core', category: 'Work', tools: ['git', 'node'], archived: true },
      );
      assert.throws(() => serializeFormValues('projects', { name: '   ' }), /Project name is required/);

      assert.deepStrictEqual(
        serializeFormValues('notes', { text: '  hello\nworld  ' }),
        { text: 'hello\nworld' },
      );
      assert.throws(() => serializeFormValues('notes', { text: '  ' }), /Note text is required/);

      assert.deepStrictEqual(
        serializeFormValues('reminders', {
          title: ' Standup ',
          due: '2026-12-09',
          dueTime: '',
          priority: '1',
          project: '',
          done: false,
        }),
        {
          title: 'Standup',
          due: '2026-12-09',
          dueTime: null,
          priority: 1,
          project: null,
          done: false,
        },
      );
      assert.throws(() => serializeFormValues('reminders', { title: '' }), /Reminder title is required/);
      assert.throws(
        () => serializeFormValues('reminders', { title: 'Ok', priority: 'urgent' }),
        /Invalid priority/,
      );

      assert.deepStrictEqual(
        serializeFormValues('playbook', {
          title: ' Hung timer ',
          kind: 'pitfall',
          status: 'retired',
          body: ' Close in finally ',
          project: 'relie',
          repo: '',
          stepKey: ' verify ',
          goalId: '161',
          loopId: '',
        }),
        {
          title: 'Hung timer',
          kind: 'pitfall',
          status: 'retired',
          body: 'Close in finally',
          project: 'relie',
          repo: null,
          stepKey: 'verify',
          goalId: 161,
          loopId: null,
        },
      );
      assert.throws(() => serializeFormValues('playbook', { title: '' }), /Playbook title is required/);
      assert.throws(
        () => serializeFormValues('playbook', { title: 'X', kind: 'bug' }),
        /Invalid playbook kind/,
      );
      assert.throws(
        () => serializeFormValues('playbook', { title: 'X', status: 'closed' }),
        /Invalid playbook status/,
      );
      assert.throws(
        () => serializeFormValues('playbook', { title: 'X', goalId: '0' }),
        /Goal ID must be a positive integer/,
      );
      assert.throws(
        () => serializeFormValues('playbook', { title: 'X', loopId: 'abc' }),
        /Loop ID must be a positive integer/,
      );

      assert.deepStrictEqual(
        serializeFormValues('memories', {
          key: ' test-cmd ',
          content: ' npm test ',
          kind: '',
          project: ' relie ',
          repo: '',
        }),
        {
          key: 'test-cmd',
          content: 'npm test',
          kind: 'memory',
          project: 'relie',
          repo: null,
        },
      );
      assert.throws(() => serializeFormValues('memories', { key: '', content: 'x' }), /Memory key is required/);
      assert.throws(() => serializeFormValues('memories', { key: 'k', content: '' }), /Memory content is required/);
    });

    it('serializes and validates jobs with agent|tool kind, args, everyMin, and booleans', () => {
      assert.deepStrictEqual(
        serializeFormValues('jobs', {
          name: ' nightly-audit ',
          project: ' relie ',
          kind: 'agent',
          prompt: ' Check repo health ',
          tool: '',
          args: '--fast, --json',
          everyMin: '60',
          outDir: '  ',
          enabled: true,
          approved: 'true',
        }),
        {
          name: 'nightly-audit',
          project: 'relie',
          kind: 'agent',
          prompt: 'Check repo health',
          tool: null,
          args: ['--fast', '--json'],
          everyMin: 60,
          outDir: null,
          enabled: true,
          approved: true,
        },
      );

      assert.deepStrictEqual(
        serializeFormValues('jobs', {
          name: 'sync-tool',
          kind: 'tool',
          tool: ' sync.ps1 ',
          args: '["--dry-run","--limit=5"]',
          everyMin: 15,
          enabled: false,
          approved: false,
        }),
        {
          name: 'sync-tool',
          project: null,
          kind: 'tool',
          prompt: null,
          tool: 'sync.ps1',
          args: ['--dry-run', '--limit=5'],
          everyMin: 15,
          outDir: null,
          enabled: false,
          approved: false,
        },
      );

      // Defaults enabled=true and approved=false when omitted on create
      assert.deepStrictEqual(
        serializeFormValues('jobs', { name: 'ping', everyMin: '5' }),
        {
          name: 'ping',
          project: null,
          kind: 'agent',
          prompt: null,
          tool: null,
          args: [],
          everyMin: 5,
          outDir: null,
          enabled: true,
          approved: false,
        },
      );

      assert.throws(() => serializeFormValues('jobs', { name: '  ', everyMin: '5' }), /Job name is required/);
      assert.throws(() => serializeFormValues('jobs', { name: 'x', everyMin: '' }), /everyMin.*required/i);
      assert.throws(
        () => serializeFormValues('jobs', { name: 'x', everyMin: '0' }),
        /everyMin.*positive integer/i,
      );
      assert.throws(
        () => serializeFormValues('jobs', { name: 'x', everyMin: '5', kind: 'cron' }),
        /Invalid job kind/,
      );
    });

    it('serializes loops with structured steps (optional id + prompt) and round-trips cleanly', () => {
      const initial = {
        id: 4,
        name: 'release',
        description: 'Ship safely',
        steps: [
          { id: 'build', prompt: 'Run build and tests' },
          'Tag release',
          { prompt: 'Verify deploy' },
        ],
        doneWhen: 'All checks green',
        hardStops: ['dirty tree', 'failing tests'],
      };
      const fields = sectionFormFields('loops', initial);
      const formValues = valuesFromFields(fields);
      // Add an untouched blank row to simulate an empty editor row
      formValues.steps.push({ id: '', prompt: '' });

      assert.deepStrictEqual(serializeFormValues('loops', formValues), {
        name: 'release',
        description: 'Ship safely',
        steps: [
          { id: 'build', prompt: 'Run build and tests' },
          { prompt: 'Tag release' },
          { prompt: 'Verify deploy' },
        ],
        doneWhen: 'All checks green',
        hardStops: ['dirty tree', 'failing tests'],
      });

      // Supports JSON array string for steps and comma-separated hardStops
      assert.deepStrictEqual(
        serializeFormValues('loops', {
          name: 'ci',
          steps: '[{"id":"lint","prompt":"Run lint"},{"prompt":"Run tests"}]',
          hardStops: 'dirty tree, failing tests',
        }),
        {
          name: 'ci',
          description: '',
          steps: [{ id: 'lint', prompt: 'Run lint' }, { prompt: 'Run tests' }],
          doneWhen: '',
          hardStops: ['dirty tree', 'failing tests'],
        },
      );

      // Step with id but blank prompt throws
      assert.throws(
        () =>
          serializeFormValues('loops', {
            name: 'broken',
            steps: [{ id: 'build', prompt: '   ' }],
          }),
        /Loop step 1 \("build"\) requires a prompt/,
      );

      assert.throws(
        () => serializeFormValues('loops', { name: 'broken', steps: '{bad json' }),
        /valid JSON array/,
      );
      assert.throws(() => serializeFormValues('loops', { name: '' }), /Loop name is required/);
    });

    it('serializes settings with or without item and rejects read-only plans', () => {
      const enumItem = {
        key: 'agyPermissionMode',
        kind: 'enum',
        value: '',
        options: ['', 'auto', 'plan'],
      };
      assert.deepStrictEqual(
        serializeFormValues('settings', { agyPermissionMode: '' }, enumItem),
        { agyPermissionMode: '' },
      );
      assert.deepStrictEqual(
        serializeFormValues('settings', { value: 'plan' }, enumItem),
        { agyPermissionMode: 'plan' },
      );
      assert.throws(
        () => serializeFormValues('settings', { agyPermissionMode: 'invalid' }, enumItem),
        /Invalid value/,
      );
      assert.throws(
        () => serializeFormValues('settings', {}, enumItem),
        /Missing value/,
      );

      // Without item: trims provided entries
      assert.deepStrictEqual(
        serializeFormValues('settings', { claudeModel: ' opus ' }),
        { claudeModel: 'opus' },
      );
      assert.throws(() => serializeFormValues('settings', {}), /cannot be empty/);

      // Plans are read-only
      assert.throws(() => serializeFormValues('plans', { title: 'Nope' }), /read-only/i);

      // General validation
      assert.throws(() => serializeFormValues('bogus', {}), /Unknown config section/);
      assert.throws(() => serializeFormValues('notes', null), /Form values must be an object/);
      assert.throws(() => serializeFormValues('notes', { text: 'ok' }, 'bad'), /object or null/);
    });
  });
});

describe('config sections: brain dedup visibility', () => {
  it('shows replaces/always badges and the root cause on distilled drafts', () => {
    const row = sectionRowSummary('brain', {
      id: 23,
      kind: 'rule',
      status: 'inbox',
      title: 'Check what exists first',
      body: 'b',
      triggers: { supersedesItemId: 11, supersedesItemIds: [11, 12], always: true, rootCause: 'Built before checking' },
    });
    assert.ok(row.badges.includes('replaces B#11, B#12'));
    assert.ok(row.badges.includes('always'));
    assert.match(row.meta, /why: Built before checking/);
  });

  it('formats re-learn and inbox notices', () => {
    assert.match(
      formatDistillNotice({ distilledCases: 3, created: [1], updated: [], newCases: [1, 2], reopenedCases: 1, engine: 'claude' }, { goalId: 7 }),
      /Re-learned goal #7: 2 missed pushback\(s\) found, 1 past case\(s\) reopened\. Distilled 3 case\(s\) via claude: 1 new, 0 improved \(drafts/,
    );
    assert.equal(formatDistillNotice({ distilledCases: 0 }), 'No pending correction cases in the inbox to distill.');
  });

  it('formats brain export notices for zero, singular, plural, global, and all scopes', () => {
    assert.equal(formatBrainExportNotice({ count: 0, scope: 'global' }), 'No approved brain items to export.');
    assert.equal(formatBrainExportNotice({ count: 1, scope: 'global' }), 'Exported 1 brain item (global).');
    assert.equal(
      formatBrainExportNotice({ count: 12, scope: 'all' }),
      'Exported 12 brain items (all, incl. goal-scoped).',
    );
    assert.equal(formatBrainExportNotice(), 'No approved brain items to export.');
  });

  it('formats brain import notices for dry-run previews and applied imports', () => {
    assert.equal(
      formatBrainImportNotice({ imported: 12, review: 3, skipped: 5, total: 20 }, { dryRun: true }),
      'Preview: 12 new, 3 to review (goal-scoped → inbox), 5 duplicates',
    );
    assert.equal(
      formatBrainImportNotice({ imported: 12, review: 3, skipped: 5, total: 20 }, { dryRun: false }),
      'Imported: 12 new, 3 to review (goal-scoped → inbox), 5 duplicates',
    );
    assert.equal(
      formatBrainImportNotice({ imported: 4, review: 0, skipped: 1, total: 5 }, { dryRun: false }),
      'Imported: 4 new, 1 duplicate',
    );
    assert.equal(formatBrainImportNotice({ imported: 0, review: 0, skipped: 0, total: 0 }, { dryRun: true }), 'Preview: no brain items to import.');
    assert.equal(formatBrainImportNotice({ imported: 0, review: 0, skipped: 0, total: 0 }, { dryRun: false }), 'No brain items to import.');
  });
});

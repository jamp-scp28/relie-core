import { executeCommand } from '../src/api/cli/config-commands.mjs';
import { addTask, deleteTask, updateTask } from '../src/infra/db/tasks.mjs';

const VALID_SECTIONS = new Set(['links', 'projects', 'notes', 'reminders', 'settings']);
const EDITABLE_SETTINGS = new Set([
  'permissionMode',
  'agyPermissionMode',
  'claudeModel',
  'agyModel',
]);

function assertSection(section) {
  if (typeof section !== 'string' || !VALID_SECTIONS.has(section)) {
    throw new Error(`Unknown config section: ${String(section)}`);
  }
}

function assertItemObject(item, label = 'Item') {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`${label} must be an object`);
  }
}

function assertDb(db) {
  if (!db) {
    throw new Error('Database is required');
  }
}

function parseToolsInput(raw) {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }
  throw new Error('Tools must be an array or comma-separated string');
}

function parsePriority(raw, fallback = 2) {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`Invalid priority: ${String(raw)}`);
  }
  return num;
}

function parseOptionalBool(raw) {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(`Invalid boolean value: ${String(raw)}`);
}

/**
 * Returns form field descriptors `[{ key, label, value }]` for creating or editing
 * an item in the given config section.
 *
 * @param {'links'|'projects'|'notes'|'reminders'|'settings'} section
 * @param {Record<string, any> | null | undefined} item
 * @returns {Array<{ key: string, label: string, value: string }>}
 */
export function fieldsFor(section, item = null) {
  assertSection(section);
  if (item != null && (typeof item !== 'object' || Array.isArray(item))) {
    throw new Error('Item must be an object or null');
  }

  switch (section) {
    case 'links':
      return [
        { key: 'name', label: 'Name', value: item?.name ? String(item.name) : '' },
        { key: 'path', label: 'Path', value: item?.path ? String(item.path) : '' },
        { key: 'project', label: 'Project', value: item?.project ? String(item.project) : '' },
      ];

    case 'projects':
      return [
        { key: 'name', label: 'Name', value: item?.name ? String(item.name) : '' },
        { key: 'category', label: 'Category', value: item?.category ? String(item.category) : '' },
        {
          key: 'tools',
          label: 'Tools',
          value: Array.isArray(item?.tools)
            ? item.tools.join(', ')
            : item?.tools
              ? String(item.tools)
              : '',
        },
      ];

    case 'notes':
      return [
        { key: 'text', label: 'Text', value: item?.text != null ? String(item.text) : '' },
      ];

    case 'reminders':
      return [
        { key: 'title', label: 'Title', value: item?.title ? String(item.title) : '' },
        { key: 'due', label: 'Due', value: item?.due ? String(item.due) : '' },
        { key: 'dueTime', label: 'Due time', value: item?.dueTime ? String(item.dueTime) : '' },
        {
          key: 'priority',
          label: 'Priority',
          value: item?.priority != null ? String(item.priority) : '2',
        },
        { key: 'project', label: 'Project', value: item?.project ? String(item.project) : '' },
      ];

    case 'settings':
      assertItemObject(item, 'Setting item');
      if (typeof item.key !== 'string' || !EDITABLE_SETTINGS.has(item.key)) {
        throw new Error(`Unknown setting key: ${String(item.key)}`);
      }
      return [
        {
          key: item.key,
          label: item.label ?? item.key,
          value: item.value != null ? String(item.value) : '',
        },
      ];
  }
}

/**
 * Creates or updates an item in the given config section.
 * Links, projects, and notes delegate to `executeCommand`; reminders use `tasks.mjs`;
 * settings are edit-only.
 *
 * @param {{ db?: import('node:sqlite').DatabaseSync, workspace?: string }} ctx
 * @param {'links'|'projects'|'notes'|'reminders'|'settings'} section
 * @param {Record<string, any> | null | undefined} item
 * @param {Record<string, any>} values
 */
export function saveItem(ctx, section, item, values) {
  assertSection(section);
  if (!ctx || typeof ctx !== 'object') {
    throw new Error('Context { db, workspace } is required');
  }
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('Values must be an object');
  }
  if (item != null && (typeof item !== 'object' || Array.isArray(item))) {
    throw new Error('Item must be an object or null');
  }

  const { db, workspace } = ctx;
  const cmdDeps = { db, ...(workspace ? { cwd: workspace } : {}) };

  switch (section) {
    case 'links': {
      assertDb(db);
      if (!item) {
        const name = typeof values.name === 'string' ? values.name : String(values.name ?? '');
        if (typeof values.path !== 'string' || !values.path.trim()) {
          throw new Error('Link path cannot be empty');
        }
        const project =
          values.project != null && String(values.project).trim() !== ''
            ? String(values.project).trim()
            : undefined;
        return executeCommand(
          {
            command: 'link',
            subcommand: 'add',
            args: { name, path: values.path.trim() },
            options: project ? { project } : {},
          },
          cmdDeps,
        );
      }

      if (typeof item.name !== 'string' || !item.name.trim()) {
        throw new Error('Existing link item must have a name');
      }
      const options = {};
      if (values.path !== undefined) {
        if (typeof values.path !== 'string' || !values.path.trim()) {
          throw new Error('Link path cannot be empty');
        }
        options.path = values.path.trim();
      }
      if (values.name !== undefined) {
        const nextNorm = String(values.name).trim().replace(/^@+/, '');
        const prevNorm = item.name.trim().replace(/^@+/, '');
        if (!nextNorm) {
          throw new Error('Link name cannot be empty');
        }
        if (nextNorm !== prevNorm) {
          options.rename = nextNorm;
        }
      }
      if (values.project !== undefined) {
        const proj = String(values.project ?? '').trim();
        if (proj === '') {
          options.clearProject = true;
        } else {
          options.project = proj;
        }
      }
      return executeCommand(
        {
          command: 'link',
          subcommand: 'set',
          args: { name: item.name },
          options,
        },
        cmdDeps,
      );
    }

    case 'projects': {
      assertDb(db);
      if (!item) {
        const name = typeof values.name === 'string' ? values.name.trim() : '';
        if (!name) {
          throw new Error('Project name cannot be empty');
        }
        const category = values.category != null ? String(values.category).trim() : '';
        const tools = parseToolsInput(values.tools) ?? [];
        return executeCommand(
          {
            command: 'project',
            subcommand: 'add',
            args: { name },
            options: { category, tools },
          },
          cmdDeps,
        );
      }

      if (typeof item.name !== 'string' || !item.name.trim()) {
        throw new Error('Existing project item must have a name');
      }
      let targetName = item.name;
      let lastResult = null;
      if (values.name !== undefined) {
        const nextName = typeof values.name === 'string' ? values.name.trim() : '';
        if (!nextName) {
          throw new Error('Project name cannot be empty');
        }
        if (nextName !== item.name) {
          lastResult = executeCommand(
            {
              command: 'project',
              subcommand: 'rename',
              args: { oldName: item.name, newName: nextName },
              options: {},
            },
            cmdDeps,
          );
          targetName = nextName;
        }
      }

      const setOptions = {};
      if (values.category !== undefined) {
        setOptions.category = String(values.category ?? '').trim();
      }
      if (values.tools !== undefined) {
        setOptions.tools = parseToolsInput(values.tools);
      }
      if (values.archived !== undefined) {
        setOptions.archived = parseOptionalBool(values.archived);
      }

      if (Object.keys(setOptions).length > 0 || !lastResult) {
        lastResult = executeCommand(
          {
            command: 'project',
            subcommand: 'set',
            args: { name: targetName },
            options: setOptions,
          },
          cmdDeps,
        );
      }
      return lastResult;
    }

    case 'notes': {
      assertDb(db);
      if (!item) {
        return executeCommand(
          {
            command: 'note',
            subcommand: 'add',
            args: { text: values.text },
            options: {},
          },
          cmdDeps,
        );
      }
      if (item.id == null) {
        throw new Error('Existing note item must have an id');
      }
      return executeCommand(
        {
          command: 'note',
          subcommand: 'edit',
          args: { id: item.id, text: values.text },
          options: {},
        },
        cmdDeps,
      );
    }

    case 'reminders': {
      assertDb(db);
      if (!item) {
        const title = typeof values.title === 'string' ? values.title.trim() : '';
        if (!title) {
          throw new Error('Reminder title cannot be empty');
        }
        const due = values.due != null && String(values.due).trim() !== '' ? String(values.due).trim() : null;
        const dueTime =
          values.dueTime != null && String(values.dueTime).trim() !== ''
            ? String(values.dueTime).trim()
            : null;
        const priority = parsePriority(values.priority, 2);
        const project =
          values.project != null && String(values.project).trim() !== ''
            ? String(values.project).trim()
            : null;
        const id = addTask(db, { title, due, dueTime, priority, project });
        return { id, title, due, dueTime, priority, project };
      }

      if (item.id == null) {
        throw new Error('Existing reminder item must have an id');
      }
      const patch = {};
      if (values.title !== undefined) {
        const title = typeof values.title === 'string' ? values.title.trim() : '';
        if (!title) {
          throw new Error('Reminder title cannot be empty');
        }
        patch.title = title;
      }
      if (values.due !== undefined) {
        patch.due = values.due != null && String(values.due).trim() !== '' ? String(values.due).trim() : null;
      }
      if (values.dueTime !== undefined) {
        patch.dueTime =
          values.dueTime != null && String(values.dueTime).trim() !== ''
            ? String(values.dueTime).trim()
            : null;
      }
      if (values.priority !== undefined) {
        patch.priority = parsePriority(values.priority, item.priority ?? 2);
      }
      if (values.project !== undefined) {
        patch.project =
          values.project != null && String(values.project).trim() !== ''
            ? String(values.project).trim()
            : null;
      }
      if (values.done !== undefined) {
        patch.done = parseOptionalBool(values.done);
      }
      if (values.archived !== undefined) {
        patch.archived = parseOptionalBool(values.archived);
      }
      const ok = updateTask(db, item.id, patch);
      if (!ok) {
        throw new Error(`Reminder #${item.id} not found`);
      }
      return { id: item.id, ...patch };
    }

    case 'settings': {
      if (!item) {
        throw new Error('Settings are edit-only');
      }
      if (typeof item.key !== 'string' || !EDITABLE_SETTINGS.has(item.key)) {
        throw new Error(`Unknown setting key: ${String(item.key)}`);
      }
      if (!workspace) {
        throw new Error('Workspace path is required to save settings');
      }
      const hasKey = Object.prototype.hasOwnProperty.call(values, item.key);
      const hasValue = Object.prototype.hasOwnProperty.call(values, 'value');
      if (!hasKey && !hasValue) {
        throw new Error(`Missing value for setting "${item.key}"`);
      }
      const rawValue = hasKey ? values[item.key] : values.value;
      return executeCommand(
        {
          command: 'settings',
          subcommand: 'set',
          options: { [item.key]: rawValue },
        },
        { db, cwd: workspace },
      );
    }
  }
}

/**
 * Deletes an existing item from the given config section.
 * Settings are edit-only and cannot be deleted.
 *
 * @param {{ db?: import('node:sqlite').DatabaseSync }} ctx
 * @param {'links'|'projects'|'notes'|'reminders'|'settings'} section
 * @param {Record<string, any>} item
 */
export function deleteItem(ctx, section, item) {
  assertSection(section);
  if (section === 'settings') {
    throw new Error('Settings are edit-only and cannot be deleted');
  }
  if (!ctx || typeof ctx !== 'object') {
    throw new Error('Context { db } is required');
  }
  assertDb(ctx.db);
  assertItemObject(item, 'Item');

  switch (section) {
    case 'links':
      if (typeof item.name !== 'string' || !item.name.trim()) {
        throw new Error('Link item must have a name');
      }
      return executeCommand(
        { command: 'link', subcommand: 'rm', args: { name: item.name }, options: {} },
        { db: ctx.db },
      );

    case 'projects':
      if (typeof item.name !== 'string' || !item.name.trim()) {
        throw new Error('Project item must have a name');
      }
      return executeCommand(
        { command: 'project', subcommand: 'rm', args: { name: item.name }, options: {} },
        { db: ctx.db },
      );

    case 'notes':
      if (item.id == null) {
        throw new Error('Note item must have an id');
      }
      return executeCommand(
        { command: 'note', subcommand: 'rm', args: { id: item.id }, options: {} },
        { db: ctx.db },
      );

    case 'reminders': {
      if (item.id == null) {
        throw new Error('Reminder item must have an id');
      }
      const ok = deleteTask(ctx.db, item.id);
      if (!ok) {
        throw new Error(`Reminder #${item.id} not found`);
      }
      return { id: item.id };
    }
  }
}

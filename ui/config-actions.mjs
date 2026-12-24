import { writeProviderSecrets } from '../src/infra/settings.mjs';
import { executeCommand } from '../src/api/cli/config-commands.mjs';
import { addJob, deleteJob, getJob, updateJob } from '../src/infra/db/jobs.mjs';
import {
  createLoopTemplate,
  deleteLoopTemplate,
  ensureLoopsSchema,
  getLoopTemplate,
  listLoopRevisions,
  restoreLoopRevision,
  updateLoopTemplate,
} from '../src/infra/db/loops.mjs';
import { deleteMemory, ensureMemoriesSchema, upsertMemory } from '../src/infra/db/memories.mjs';
import {
  addEntry,
  ensurePlaybookSchema,
  migratePostmortemsToPlaybook,
  retireEntry,
  updateEntry,
} from '../src/infra/db/playbook.mjs';
import { addTask, deleteTask, updateTask } from '../src/infra/db/tasks.mjs';

const VALID_SECTIONS = new Set([
  'links',
  'projects',
  'notes',
  'reminders',
  'settings',
  'loops',
  'playbook',
  'memories',
  'plans',
  'jobs',
]);
const EDITABLE_SETTINGS = new Set([
  'defaultAgent',
  'permissionMode',
  'agyPermissionMode',
  'codexPermissionMode',
  'workerPermissionMode',
  'claudeModel',
  'agyModel',
  'codexModel',
  'codexReasoningEffort',
  'deepseekModel',
  'acpMode',
  'deepseekApiKey',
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
  if (raw === 1 || raw === 'true' || raw === '1') return true;
  if (raw === 0 || raw === 'false' || raw === '0') return false;
  throw new Error(`Invalid boolean value: ${String(raw)}`);
}

function parseOptionalTrimmed(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  return trimmed === '' ? null : trimmed;
}

function parseJobEveryMin(raw, { required = false } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    if (required) {
      throw new Error('Job interval (everyMin) is required');
    }
    throw new Error('Job interval (everyMin) cannot be empty');
  }
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`Invalid job interval (everyMin): ${String(raw)}`);
  }
  return num;
}

function parseJobKind(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const kind = String(raw).trim();
  if (kind !== 'agent' && kind !== 'tool') {
    throw new Error(`Invalid job kind "${kind}": expected agent or tool`);
  }
  return kind;
}

function parseJobArgs(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) {
    return raw.map((entry) => String(entry ?? '').trim()).filter(Boolean);
  }
  if (typeof raw !== 'string') {
    throw new Error('Job args must be an array or string');
  }
  return parseListInput(raw, 'args')
    .map((entry) => String(entry ?? '').trim())
    .filter(Boolean);
}

function parseOptionalNextRunAt(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`Invalid nextRunAt: ${String(raw)}`);
  }
  return num;
}

function formatListField(list) {
  if (!Array.isArray(list)) {
    return list != null ? String(list) : '';
  }
  if (list.length === 0) return '';
  if (list.every((entry) => typeof entry === 'string')) {
    return list.join(', ');
  }
  return JSON.stringify(list);
}

function parseListInput(raw, label) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw;
  const text = String(raw).trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Invalid ${label} JSON array`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`Invalid ${label}: expected JSON array`);
    }
    return parsed;
  }
  return text
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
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
          value: item.kind === 'secret' ? '' : (item.value != null ? String(item.value) : ''),
        },
      ];

    case 'loops':
      return [
        { key: 'name', label: 'Name', value: item?.name ? String(item.name) : '' },
        {
          key: 'description',
          label: 'Description',
          value: item?.description ? String(item.description) : '',
        },
        { key: 'steps', label: 'Steps', value: formatListField(item?.steps) },
        { key: 'doneWhen', label: 'Done when', value: item?.doneWhen ? String(item.doneWhen) : '' },
        { key: 'hardStops', label: 'Hard stops', value: formatListField(item?.hardStops) },
      ];

    case 'playbook':
      return [
        { key: 'title', label: 'Title', value: item?.title ? String(item.title) : '' },
        { key: 'kind', label: 'Kind', value: item?.kind ? String(item.kind) : 'rule' },
        { key: 'status', label: 'Status', value: item?.status ? String(item.status) : 'active' },
        {
          key: 'body',
          label: 'Body',
          value:
            item?.body != null
              ? String(item.body)
              : item?.content != null
                ? String(item.content)
                : '',
        },
        { key: 'project', label: 'Project', value: item?.project ? String(item.project) : '' },
        { key: 'repo', label: 'Repo', value: item?.repo ? String(item.repo) : '' },
        { key: 'stepKey', label: 'Step key', value: item?.stepKey ? String(item.stepKey) : '' },
        {
          key: 'goalId',
          label: 'Goal ID',
          value: item?.goalId != null ? String(item.goalId) : '',
        },
        {
          key: 'loopId',
          label: 'Loop ID',
          value: item?.loopId != null ? String(item.loopId) : '',
        },
      ];

    case 'memories':
      return [
        { key: 'key', label: 'Key', value: item?.key ? String(item.key) : '' },
        {
          key: 'content',
          label: 'Content',
          value: item?.content != null ? String(item.content) : '',
        },
        { key: 'kind', label: 'Kind', value: item?.kind ? String(item.kind) : 'memory' },
        { key: 'project', label: 'Project', value: item?.project ? String(item.project) : '' },
        { key: 'repo', label: 'Repo', value: item?.repo ? String(item.repo) : '' },
      ];

    case 'plans':
      throw new Error('Plans are read-only');

    case 'jobs':
      return [
        { key: 'name', label: 'Name', value: item?.name ? String(item.name) : '' },
        { key: 'project', label: 'Project', value: item?.project ? String(item.project) : '' },
        { key: 'kind', label: 'Kind', value: item?.kind ? String(item.kind) : 'agent' },
        { key: 'prompt', label: 'Prompt', value: item?.prompt != null ? String(item.prompt) : '' },
        { key: 'tool', label: 'Tool ref', value: item?.tool ? String(item.tool) : '' },
        { key: 'args', label: 'Args', value: formatListField(item?.args) },
        {
          key: 'everyMin',
          label: 'Every (min)',
          value: item?.everyMin != null ? String(item.everyMin) : '',
        },
        { key: 'outDir', label: 'Output dir', value: item?.outDir ? String(item.outDir) : '' },
        {
          key: 'enabled',
          label: 'Enabled',
          value: item?.enabled === false ? 'false' : 'true',
        },
        {
          key: 'approved',
          label: 'Approved',
          value: item?.approved ? 'true' : 'false',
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
      if (item.kind === 'secret' || item.key === 'deepseekApiKey') {
        writeProviderSecrets(workspace, { [item.key]: String(rawValue ?? '').trim() });
        return { kind: 'settings:secret', data: { key: item.key, saved: Boolean(String(rawValue ?? '').trim()) } };
      }
      return executeCommand(
        {
          command: 'settings',
          subcommand: 'set',
          options: { [item.key]: rawValue },
        },
        { db, cwd: workspace },
      );
    }

    case 'loops': {
      assertDb(db);
      ensureLoopsSchema(db);
      if (!item) {
        const name = typeof values.name === 'string' ? values.name.trim() : '';
        if (!name) {
          throw new Error('Loop template name is required');
        }
        if (getLoopTemplate(db, name)) {
          throw new Error(`Loop "${name}" already exists`);
        }
        return createLoopTemplate(db, {
          name,
          description: values.description != null ? String(values.description) : '',
          steps: values.steps !== undefined ? parseListInput(values.steps, 'steps') : [],
          doneWhen: values.doneWhen != null ? String(values.doneWhen) : '',
          hardStops:
            values.hardStops !== undefined ? parseListInput(values.hardStops, 'hardStops') : [],
        });
      }

      if (item.id == null) {
        throw new Error('Existing loop item must have an id');
      }
      const patch = {};
      if (values.name !== undefined) {
        const nextName = typeof values.name === 'string' ? values.name.trim() : '';
        if (!nextName) {
          throw new Error('Loop template name is required');
        }
        patch.name = nextName;
      }
      if (values.description !== undefined) {
        patch.description = String(values.description ?? '');
      }
      if (values.steps !== undefined) {
        patch.steps = parseListInput(values.steps, 'steps');
      }
      if (values.doneWhen !== undefined) {
        patch.doneWhen = String(values.doneWhen ?? '');
      }
      if (values.hardStops !== undefined) {
        patch.hardStops = parseListInput(values.hardStops, 'hardStops');
      }
      const updated = updateLoopTemplate(db, item.id, patch);
      if (!updated) {
        throw new Error(`Loop #${item.id} not found`);
      }
      return updated;
    }

    case 'playbook': {
      assertDb(db);
      ensurePlaybookSchema(db);
      migratePostmortemsToPlaybook(db);
      if (!item) {
        return addEntry(db, {
          title: values.title,
          kind: values.kind != null && String(values.kind).trim() !== '' ? values.kind : 'rule',
          status: values.status != null && String(values.status).trim() !== '' ? values.status : 'active',
          body: values.body ?? values.content ?? values.text ?? '',
          project: values.project ?? null,
          repo: values.repo ?? null,
          stepKey: values.stepKey ?? values.step_key ?? null,
          goalId: values.goalId ?? null,
          loopId: values.loopId ?? null,
          retiredReason: values.retiredReason ?? null,
        });
      }

      if (item.id == null) {
        throw new Error('Existing playbook item must have an id');
      }
      const patch = {};
      if (values.title !== undefined) patch.title = values.title;
      if (values.kind !== undefined) patch.kind = values.kind;
      if (values.status !== undefined) patch.status = values.status;
      if (values.body !== undefined) patch.body = values.body;
      else if (values.content !== undefined) patch.body = values.content;
      else if (values.text !== undefined) patch.body = values.text;
      if (values.project !== undefined) patch.project = values.project;
      if (values.repo !== undefined) patch.repo = values.repo;
      if (values.stepKey !== undefined) patch.stepKey = values.stepKey;
      else if (values.step_key !== undefined) patch.stepKey = values.step_key;
      if (values.goalId !== undefined) patch.goalId = values.goalId;
      if (values.loopId !== undefined) patch.loopId = values.loopId;
      if (values.retiredReason !== undefined) patch.retiredReason = values.retiredReason;
      const updated = updateEntry(db, item.id, patch);
      if (!updated) {
        throw new Error(`Playbook entry #${item.id} not found`);
      }
      return updated;
    }

    case 'memories': {
      assertDb(db);
      ensureMemoriesSchema(db);
      if (!item) {
        return upsertMemory(db, {
          key: values.key,
          content: values.content,
          kind: values.kind != null && String(values.kind).trim() !== '' ? values.kind : 'memory',
          project: values.project ?? null,
          repo: values.repo ?? null,
        });
      }

      if (item.id == null) {
        throw new Error('Existing memory item must have an id');
      }
      const cleanKey = values.key !== undefined ? String(values.key ?? '').trim() : String(item.key ?? '').trim();
      if (!cleanKey) {
        throw new Error('Memory key is required');
      }
      const cleanContent =
        values.content !== undefined ? String(values.content ?? '').trim() : String(item.content ?? '').trim();
      if (!cleanContent) {
        throw new Error('Memory content is required');
      }
      const cleanKind =
        values.kind !== undefined
          ? String(values.kind ?? '').trim() || 'memory'
          : String(item.kind ?? 'memory').trim() || 'memory';
      const cleanProject =
        values.project !== undefined
          ? String(values.project ?? '').trim() || null
          : item.project ?? null;
      const cleanRepo =
        values.repo !== undefined ? String(values.repo ?? '').trim() || null : item.repo ?? null;

      const now = new Date().toISOString();
      const row = db
        .prepare(
          `UPDATE memories
           SET key = ?1, content = ?2, kind = ?3, project = ?4, repo = ?5, updated_at = ?6
           WHERE id = ?7
           RETURNING id, key, content, kind, project, repo, source_session, created_at, updated_at`,
        )
        .get(cleanKey, cleanContent, cleanKind, cleanProject, cleanRepo, now, Number(item.id));
      if (!row) {
        throw new Error(`Memory #${item.id} not found`);
      }
      return {
        id: Number(row.id),
        key: row.key,
        content: row.content,
        kind: row.kind,
        project: row.project ?? null,
        repo: row.repo ?? null,
        sourceSession: row.source_session ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    }

    case 'plans':
      throw new Error('Plans are read-only');

    case 'jobs': {
      assertDb(db);
      if (!item) {
        const name = typeof values.name === 'string' ? values.name.trim() : '';
        if (!name) {
          throw new Error('Job name is required');
        }
        if (getJob(db, name)) {
          throw new Error(`Job "${name}" already exists`);
        }
        const project = parseOptionalTrimmed(values.project);
        const tool = parseOptionalTrimmed(values.tool);
        const kind = parseJobKind(values.kind, tool ? 'tool' : 'agent');
        const prompt = parseOptionalTrimmed(values.prompt);
        const args = values.args !== undefined ? parseJobArgs(values.args) : [];
        const everyMin = parseJobEveryMin(values.everyMin, { required: true });
        const outDir = parseOptionalTrimmed(values.outDir);
        const enabled =
          values.enabled !== undefined ? parseOptionalBool(values.enabled) : undefined;
        const approved =
          values.approved !== undefined ? parseOptionalBool(values.approved) : undefined;
        const nextRunAt =
          values.nextRunAt !== undefined ? parseOptionalNextRunAt(values.nextRunAt) : undefined;
        const createdBy =
          values.createdBy != null && String(values.createdBy).trim() !== ''
            ? String(values.createdBy).trim()
            : undefined;

        const id = addJob(db, {
          name,
          project,
          kind,
          tool,
          args,
          prompt,
          everyMin,
          outDir,
          ...(createdBy !== undefined ? { createdBy } : {}),
          ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        });

        const postCreatePatch = {};
        if (enabled === false) postCreatePatch.enabled = false;
        if (approved === true) postCreatePatch.approved = true;
        if (Object.keys(postCreatePatch).length > 0) {
          updateJob(db, id, postCreatePatch);
        }
        return getJob(db, id);
      }

      if (item.id == null) {
        throw new Error('Existing job item must have an id');
      }
      const jobId = Number(item.id);
      const existing = getJob(db, jobId);
      if (!existing) {
        throw new Error(`Job #${item.id} not found`);
      }

      const patch = {};
      let nextName;
      if (values.name !== undefined) {
        nextName = typeof values.name === 'string' ? values.name.trim() : '';
        if (!nextName) {
          throw new Error('Job name cannot be empty');
        }
        const collision = getJob(db, nextName);
        if (collision && collision.id !== jobId) {
          throw new Error(`Job "${nextName}" already exists`);
        }
      }
      let nextKind;
      if (values.kind !== undefined) {
        nextKind = parseJobKind(values.kind);
        if (!nextKind) {
          throw new Error('Job kind cannot be empty');
        }
      }
      if (values.project !== undefined) {
        patch.project = parseOptionalTrimmed(values.project);
      }
      if (values.prompt !== undefined) {
        patch.prompt = parseOptionalTrimmed(values.prompt);
      }
      if (values.tool !== undefined) {
        patch.tool = parseOptionalTrimmed(values.tool);
      }
      if (values.args !== undefined) {
        patch.args = parseJobArgs(values.args);
      }
      if (values.everyMin !== undefined) {
        patch.everyMin = parseJobEveryMin(values.everyMin);
      }
      if (values.outDir !== undefined) {
        patch.outDir = parseOptionalTrimmed(values.outDir);
      }
      if (values.enabled !== undefined) {
        patch.enabled = parseOptionalBool(values.enabled);
      }
      if (values.approved !== undefined) {
        patch.approved = parseOptionalBool(values.approved);
      }
      if (values.nextRunAt !== undefined) {
        patch.nextRunAt = parseOptionalNextRunAt(values.nextRunAt);
      }

      const ok = updateJob(db, jobId, patch);
      if (!ok) {
        throw new Error(`Job #${item.id} not found`);
      }
      if (nextName !== undefined && nextName !== existing.name) {
        db.prepare('UPDATE jobs SET name = ?2 WHERE id = ?1').run(jobId, nextName);
      }
      if (nextKind !== undefined && nextKind !== existing.kind) {
        db.prepare('UPDATE jobs SET kind = ?2 WHERE id = ?1').run(jobId, nextKind);
      }
      return getJob(db, jobId);
    }
  }
}

/**
 * Retires a playbook item, transitioning its status to `'retired'` and
 * optionally recording `reason` (`retiredReason`).
 *
 * @param {{ db?: import('node:sqlite').DatabaseSync }} ctx
 * @param {'playbook'} section
 * @param {Record<string, any>} item
 * @param {{ reason?: string, retiredReason?: string }} [values]
 */
export function retireItem(ctx, section, item, values = {}) {
  assertSection(section);
  if (section !== 'playbook') {
    throw new Error(`Retire is only supported for playbook (got: ${section})`);
  }
  if (!ctx || typeof ctx !== 'object') {
    throw new Error('Context { db } is required');
  }
  assertDb(ctx.db);
  assertItemObject(item, 'Item');
  if (item.id == null) {
    throw new Error('Playbook item must have an id');
  }
  ensurePlaybookSchema(ctx.db);
  const reason =
    values?.reason !== undefined
      ? values.reason
      : values?.retiredReason !== undefined
        ? values.retiredReason
        : undefined;
  const updated = retireEntry(ctx.db, item.id, reason !== undefined ? { reason } : undefined);
  if (!updated) {
    throw new Error(`Playbook entry #${item.id} not found`);
  }
  return updated;
}

/**
 * Lists saved revisions for a loop template.
 *
 * @param {{ db?: import('node:sqlite').DatabaseSync }} ctx
 * @param {Record<string, any> | number | string} loop
 * @param {{ limit?: number }} [opts]
 */
export function listRevisions(ctx, loop, opts = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error('Context { db } is required');
  }
  assertDb(ctx.db);
  ensureLoopsSchema(ctx.db);
  const key =
    loop && typeof loop === 'object' ? (loop.id ?? loop.name) : loop;
  if (key == null || String(key).trim() === '') {
    throw new Error('Loop item must have an id or name');
  }
  const tpl = getLoopTemplate(ctx.db, key);
  if (!tpl) {
    throw new Error(`Loop "${key}" not found`);
  }
  return listLoopRevisions(ctx.db, tpl.id, opts);
}

/**
 * Restores a loop template to an earlier saved revision.
 *
 * @param {{ db?: import('node:sqlite').DatabaseSync }} ctx
 * @param {Record<string, any> | number | string} loop
 * @param {number | string} revision
 * @param {{ summary?: string }} [opts]
 */
export function restoreRevision(ctx, loop, revision, opts = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error('Context { db } is required');
  }
  assertDb(ctx.db);
  ensureLoopsSchema(ctx.db);
  const key =
    loop && typeof loop === 'object' ? (loop.id ?? loop.name) : loop;
  if (key == null || String(key).trim() === '') {
    throw new Error('Loop item must have an id or name');
  }
  const tpl = getLoopTemplate(ctx.db, key);
  if (!tpl) {
    throw new Error(`Loop "${key}" not found`);
  }
  const restored = restoreLoopRevision(ctx.db, tpl.id, revision, opts);
  if (!restored) {
    throw new Error(`Revision ${revision} not found for loop "${tpl.name}"`);
  }
  return restored;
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
  if (section === 'plans') {
    throw new Error('Plans are read-only and cannot be deleted');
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

    case 'loops': {
      if (item.id == null) {
        throw new Error('Loop item must have an id');
      }
      ensureLoopsSchema(ctx.db);
      let ok;
      try {
        ok = deleteLoopTemplate(ctx.db, item.id);
      } catch (err) {
        if (/FOREIGN KEY constraint failed/i.test(err?.message)) {
          throw new Error('Cannot delete loop: still attached to one or more goals');
        }
        throw err;
      }
      if (!ok) {
        throw new Error(`Loop #${item.id} not found`);
      }
      return { id: item.id };
    }

    case 'playbook': {
      if (item.id == null) {
        throw new Error('Playbook item must have an id');
      }
      ensurePlaybookSchema(ctx.db);
      const info = ctx.db.prepare('DELETE FROM playbook_entries WHERE id = ?1').run(Number(item.id));
      if (info.changes !== 1) {
        throw new Error(`Playbook entry #${item.id} not found`);
      }
      return { id: item.id };
    }

    case 'memories': {
      ensureMemoriesSchema(ctx.db);
      let ok;
      if (item.id != null) {
        ok = deleteMemory(ctx.db, Number(item.id));
      } else if (typeof item.key === 'string' && item.key.trim()) {
        ok = deleteMemory(ctx.db, {
          key: item.key,
          project: item.project ?? null,
          repo: item.repo ?? null,
        });
      } else {
        throw new Error('Memory item must have an id or key');
      }
      if (!ok) {
        throw new Error('Memory not found');
      }
      return { id: item.id ?? null, key: item.key ?? null };
    }

    case 'jobs': {
      if (item.id == null) {
        throw new Error('Job item must have an id');
      }
      const ok = deleteJob(ctx.db, item.id);
      if (!ok) {
        throw new Error(`Job #${item.id} not found`);
      }
      return { id: item.id };
    }
  }
}

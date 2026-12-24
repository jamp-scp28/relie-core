/**
 * CLI command execution for link, project, note, and reminder commands.
 */

import nodeFs from 'node:fs';
import nodePath from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { listNotes, addNote, updateNote, deleteNote } from '../../infra/db/notes.mjs';
import { listTasks, addTask, updateTask, deleteTask } from '../../infra/db/tasks.mjs';
import {
  getConfigurableSettings,
  normalizeCodexReasoningEffort,
  normalizeDefaultAgent,
  normalizePermissionMode,
  normalizeReviewCardMode,
  REVIEW_CARD_MODES,
  writeWorkspaceSettings,
} from '../../infra/settings.mjs';
import {
  ensureMemoriesSchema,
  listMemories,
  upsertMemory,
  deleteMemory,
} from '../../infra/db/memories.mjs';
import { parseArgs, formatHelp } from './args.mjs';
import { formatResult } from './format.mjs';

/**
 * Normalize a link name by trimming whitespace and stripping a leading '@'.
 * @param {string} raw
 * @returns {string}
 */
function normalizeLinkName(raw) {
  const name = String(raw ?? '').trim().replace(/^@+/, '');
  if (!name) {
    throw new Error('Link name cannot be empty');
  }
  return name;
}

/**
 * Check whether a table has a given column.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} table
 * @param {string} column
 * @returns {boolean}
 */
function hasColumn(db, table, column) {
  try {
    const rows = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all();
    return rows.some((r) => r.name === column);
  } catch {
    return false;
  }
}

/**
 * Check whether a table exists in the database.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} table
 * @returns {boolean}
 */
function hasTable(db, table) {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1")
    .get(table);
  return Boolean(row);
}

/**
 * Parse a JSON string array safely.
 * @param {unknown} raw
 * @returns {string[]}
 */
function parseToolsColumn(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * Map a project row to a normalized JS object.
 * @param {Record<string, unknown>} row
 */
function projectFromRow(row) {
  return {
    name: row.name,
    category: row.category ?? '',
    archived: Boolean(row.archived),
    updatedAt: row.updated_at ?? '',
    tools: parseToolsColumn(row.tools),
  };
}

/**
 * Load project associations for all links from `project_items`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Map<string, string[]>}
 */
function loadLinkProjects(db) {
  const map = new Map();
  if (!hasTable(db, 'project_items')) return map;
  const rows = db
    .prepare("SELECT ref, project FROM project_items WHERE kind = 'link' ORDER BY project")
    .all();
  for (const row of rows) {
    const list = map.get(row.ref) ?? [];
    list.push(row.project);
    map.set(row.ref, list);
  }
  return map;
}

/**
 * Execute `link` subcommands.
 */
function runLinkCommand(subcommand, { args, options }, { db, now, fs, cwd }) {
  switch (subcommand) {
    case 'list': {
      const linkProjects = loadLinkProjects(db);
      let links = db
        .prepare('SELECT name, path, created_at AS createdAt FROM links ORDER BY name')
        .all()
        .map((row) => ({
          name: row.name,
          path: row.path,
          createdAt: row.createdAt,
          projects: linkProjects.get(row.name) ?? [],
        }));

      if (options.project) {
        const target = options.project.toLowerCase();
        links = links.filter((l) => l.projects.some((p) => p.toLowerCase() === target));
      }
      return { kind: 'link:list', data: links };
    }

    case 'add': {
      const name = normalizeLinkName(args.name);
      const resolvedPath = nodePath.resolve(cwd, args.path);
      const info = db
        .prepare('INSERT OR IGNORE INTO links (name, path, created_at) VALUES (?1, ?2, ?3)')
        .run(name, resolvedPath, now);
      if (info.changes === 0) {
        throw new Error(`Link "@${name}" already exists`);
      }
      if (options.project && hasTable(db, 'project_items')) {
        db.prepare(
          "INSERT OR IGNORE INTO project_items (kind, ref, project) VALUES ('link', ?1, ?2)",
        ).run(name, options.project);
      }
      return {
        kind: 'link:add',
        data: { name, path: resolvedPath, project: options.project ?? null, createdAt: now },
      };
    }

    case 'add-each': {
      const resolvedDir = nodePath.resolve(cwd, args.dir);
      let stat;
      try {
        stat = fs.statSync(resolvedDir);
      } catch {
        throw new Error(`Directory not found: ${resolvedDir}`);
      }
      if (!stat.isDirectory()) {
        throw new Error(`Not a directory: ${resolvedDir}`);
      }

      const entries = fs
        .readdirSync(resolvedDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name));

      const insertLink = db.prepare(
        'INSERT OR IGNORE INTO links (name, path, created_at) VALUES (?1, ?2, ?3)',
      );
      const insertProjectItem = hasTable(db, 'project_items')
        ? db.prepare(
            "INSERT OR IGNORE INTO project_items (kind, ref, project) VALUES ('link', ?1, ?2)",
          )
        : null;

      const added = [];
      const skipped = [];

      for (const entry of entries) {
        const name = normalizeLinkName(`${options.prefix ?? ''}${entry.name}`);
        const targetPath = nodePath.join(resolvedDir, entry.name);
        const info = insertLink.run(name, targetPath, now);
        if (info.changes === 1) {
          if (options.project && insertProjectItem) {
            insertProjectItem.run(name, options.project);
          }
          added.push({ name, path: targetPath });
        } else {
          skipped.push({ name, path: targetPath });
        }
      }

      return {
        kind: 'link:add-each',
        data: { dir: resolvedDir, project: options.project ?? null, added, skipped },
      };
    }

    case 'set': {
      const name = normalizeLinkName(args.name);
      const existing = db.prepare('SELECT name, path FROM links WHERE name = ?1').get(name);
      if (!existing) {
        throw new Error(`Link "@${name}" not found`);
      }

      let nextName = existing.name;
      let nextPath = existing.path;

      if (options.path !== undefined) {
        nextPath = nodePath.resolve(cwd, options.path);
        db.prepare('UPDATE links SET path = ?2 WHERE name = ?1').run(existing.name, nextPath);
      }

      if (options.rename !== undefined) {
        const renamed = normalizeLinkName(options.rename);
        if (renamed !== existing.name) {
          const conflict = db.prepare('SELECT 1 FROM links WHERE name = ?1').get(renamed);
          if (conflict) {
            throw new Error(`Link "@${renamed}" already exists`);
          }
          db.prepare('UPDATE links SET name = ?2 WHERE name = ?1').run(existing.name, renamed);
          if (hasTable(db, 'project_items')) {
            db.prepare(
              "UPDATE project_items SET ref = ?2 WHERE kind = 'link' AND ref = ?1",
            ).run(existing.name, renamed);
          }
          nextName = renamed;
        }
      }

      if (hasTable(db, 'project_items')) {
        if (options.clearProject) {
          db.prepare("DELETE FROM project_items WHERE kind = 'link' AND ref = ?1").run(nextName);
        } else if (options.project !== undefined) {
          db.prepare("DELETE FROM project_items WHERE kind = 'link' AND ref = ?1").run(nextName);
          db.prepare(
            "INSERT OR IGNORE INTO project_items (kind, ref, project) VALUES ('link', ?1, ?2)",
          ).run(nextName, options.project);
        }
      }

      return {
        kind: 'link:set',
        data: {
          name: nextName,
          path: nextPath,
          project: options.clearProject ? null : options.project,
        },
      };
    }

    case 'rm': {
      const name = normalizeLinkName(args.name);
      const info = db.prepare('DELETE FROM links WHERE name = ?1').run(name);
      if (info.changes === 0) {
        throw new Error(`Link "@${name}" not found`);
      }
      if (hasTable(db, 'project_items')) {
        db.prepare("DELETE FROM project_items WHERE kind = 'link' AND ref = ?1").run(name);
      }
      return { kind: 'link:rm', data: { name } };
    }

    default:
      throw new Error(`Unknown link subcommand: ${subcommand}`);
  }
}

/**
 * Execute `project` subcommands.
 */
function runProjectCommand(subcommand, { args, options }, { db, now }) {
  const withDeleted = hasColumn(db, 'projects', 'deleted');
  const withTools = hasColumn(db, 'projects', 'tools');
  const selectCols = `name, category, archived, updated_at${withTools ? ', tools' : ''}`;

  switch (subcommand) {
    case 'list': {
      const where = [];
      const params = [];
      if (withDeleted) where.push('deleted = 0');
      if (options.archived) {
        where.push('archived != 0');
      } else if (!options.all) {
        where.push('archived = 0');
      }
      if (options.category) {
        params.push(options.category);
        where.push(`category = ?${params.length} COLLATE NOCASE`);
      }
      const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const rows = db
        .prepare(`SELECT ${selectCols} FROM projects ${whereClause} ORDER BY name COLLATE NOCASE`)
        .all(...params)
        .map(projectFromRow);
      return { kind: 'project:list', data: rows };
    }

    case 'add': {
      const name = args.name.trim();
      if (!name) throw new Error('Project name cannot be empty');

      const existing = db
        .prepare(`SELECT name${withDeleted ? ', deleted' : ''} FROM projects WHERE name = ?1 COLLATE NOCASE`)
        .get(name);
      const toolsJson = JSON.stringify(options.tools ?? []);

      if (existing) {
        if (withDeleted && existing.deleted) {
          const sets = ['deleted = 0', 'archived = 0', 'category = ?2', 'updated_at = ?3'];
          const params = [existing.name, options.category ?? '', now];
          if (withTools) {
            sets.push('tools = ?4');
            params.push(toolsJson);
          }
          db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE name = ?1 COLLATE NOCASE`).run(
            ...params,
          );
          return {
            kind: 'project:add',
            data: {
              name: existing.name,
              category: options.category ?? '',
              tools: options.tools ?? [],
              restored: true,
            },
          };
        }
        throw new Error(`Project "${existing.name}" already exists`);
      }

      if (withTools) {
        db.prepare(
          'INSERT INTO projects (name, category, archived, updated_at, tools) VALUES (?1, ?2, 0, ?3, ?4)',
        ).run(name, options.category ?? '', now, toolsJson);
      } else {
        db.prepare(
          'INSERT INTO projects (name, category, archived, updated_at) VALUES (?1, ?2, 0, ?3)',
        ).run(name, options.category ?? '', now);
      }

      return {
        kind: 'project:add',
        data: { name, category: options.category ?? '', tools: options.tools ?? [], restored: false },
      };
    }

    case 'set': {
      const whereActive = withDeleted ? 'AND deleted = 0' : '';
      const existing = db
        .prepare(`SELECT ${selectCols} FROM projects WHERE name = ?1 COLLATE NOCASE ${whereActive}`)
        .get(args.name);
      if (!existing) {
        throw new Error(`Project "${args.name}" not found`);
      }

      const sets = ['updated_at = ?2'];
      const params = [existing.name, now];
      if (options.category !== undefined) {
        params.push(options.category);
        sets.push(`category = ?${params.length}`);
      }
      if (options.archived !== undefined) {
        params.push(options.archived ? 1 : 0);
        sets.push(`archived = ?${params.length}`);
      }
      if (options.tools !== undefined && withTools) {
        params.push(JSON.stringify(options.tools));
        sets.push(`tools = ?${params.length}`);
      }

      db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE name = ?1 COLLATE NOCASE`).run(
        ...params,
      );
      const updated = db
        .prepare(`SELECT ${selectCols} FROM projects WHERE name = ?1 COLLATE NOCASE`)
        .get(existing.name);
      return { kind: 'project:set', data: projectFromRow(updated) };
    }

    case 'rename': {
      const whereActive = withDeleted ? 'AND deleted = 0' : '';
      const existing = db
        .prepare(`SELECT name FROM projects WHERE name = ?1 COLLATE NOCASE ${whereActive}`)
        .get(args.oldName);
      if (!existing) {
        throw new Error(`Project "${args.oldName}" not found`);
      }
      const nextName = args.newName.trim();
      if (!nextName) {
        throw new Error('New project name cannot be empty');
      }

      const conflict = db
        .prepare(`SELECT name FROM projects WHERE name = ?1 COLLATE NOCASE ${whereActive}`)
        .get(nextName);
      if (conflict && conflict.name.toLowerCase() !== existing.name.toLowerCase()) {
        throw new Error(`Project "${conflict.name}" already exists`);
      }

      if (withDeleted) {
        db.prepare('DELETE FROM projects WHERE name = ?1 COLLATE NOCASE AND deleted != 0').run(
          nextName,
        );
      }

      db.prepare('UPDATE projects SET name = ?2, updated_at = ?3 WHERE name = ?1 COLLATE NOCASE').run(
        existing.name,
        nextName,
        now,
      );

      for (const [table, col] of [
        ['project_items', 'project'],
        ['tasks', 'project'],
        ['sessions', 'project'],
        ['goals', 'project'],
        ['parked', 'project'],
      ]) {
        if (hasTable(db, table)) {
          db.prepare(`UPDATE ${table} SET ${col} = ?2 WHERE ${col} = ?1 COLLATE NOCASE`).run(
            existing.name,
            nextName,
          );
        }
      }
      if (hasTable(db, 'project_items')) {
        db.prepare(
          "UPDATE project_items SET ref = ?2 WHERE kind = 'project' AND ref = ?1 COLLATE NOCASE",
        ).run(existing.name, nextName);
      }

      return { kind: 'project:rename', data: { oldName: existing.name, newName: nextName } };
    }

    case 'rm': {
      const whereActive = withDeleted ? 'AND deleted = 0' : '';
      const existing = db
        .prepare(`SELECT name FROM projects WHERE name = ?1 COLLATE NOCASE ${whereActive}`)
        .get(args.name);
      if (!existing) {
        throw new Error(`Project "${args.name}" not found`);
      }

      const hard = Boolean(options.hard) || !withDeleted;
      if (hard) {
        db.prepare('DELETE FROM projects WHERE name = ?1 COLLATE NOCASE').run(existing.name);
        if (hasTable(db, 'project_items')) {
          db.prepare(
            "DELETE FROM project_items WHERE project = ?1 COLLATE NOCASE OR (kind = 'project' AND ref = ?1 COLLATE NOCASE)",
          ).run(existing.name);
        }
      } else {
        db.prepare(
          'UPDATE projects SET deleted = 1, updated_at = ?2 WHERE name = ?1 COLLATE NOCASE',
        ).run(existing.name, now);
      }

      return { kind: 'project:rm', data: { name: existing.name, hard } };
    }

    case 'link': {
      const whereActive = withDeleted ? 'AND deleted = 0' : '';
      const existing = db
        .prepare(`SELECT name FROM projects WHERE name = ?1 COLLATE NOCASE ${whereActive}`)
        .get(args.project);
      if (!existing) {
        throw new Error(`Project "${args.project}" not found`);
      }

      const ref = options.kind === 'link' ? normalizeLinkName(args.ref) : args.ref.trim();
      if (!ref) throw new Error('Reference cannot be empty');

      db.prepare(
        'INSERT OR IGNORE INTO project_items (kind, ref, project) VALUES (?1, ?2, ?3)',
      ).run(options.kind, ref, existing.name);

      return {
        kind: 'project:link',
        data: { project: existing.name, kind: options.kind, ref },
      };
    }

    case 'unlink': {
      const ref = options.kind === 'link' ? normalizeLinkName(args.ref) : args.ref.trim();
      const info = db
        .prepare(
          'DELETE FROM project_items WHERE kind = ?1 AND ref = ?2 AND project = ?3 COLLATE NOCASE',
        )
        .run(options.kind, ref, args.project);
      if (info.changes === 0) {
        throw new Error(`No ${options.kind} "${ref}" linked to project "${args.project}"`);
      }
      return {
        kind: 'project:unlink',
        data: { project: args.project, kind: options.kind, ref },
      };
    }

    default:
      throw new Error(`Unknown project subcommand: ${subcommand}`);
  }
}

/**
 * Execute `note` subcommands.
 */
function runNoteCommand(subcommand, { args, options }, { db, now }) {
  switch (subcommand) {
    case 'list': {
      let notes = listNotes(db);
      if (options.limit !== null) {
        notes = notes.slice(0, options.limit);
      }
      return { kind: 'note:list', data: notes };
    }

    case 'add': {
      const id = addNote(db, args.text, now);
      return { kind: 'note:add', data: { id, text: args.text.trim(), updatedAt: now } };
    }

    case 'edit': {
      const ok = updateNote(db, args.id, args.text, now);
      if (!ok) {
        throw new Error(`Note #${args.id} not found`);
      }
      return { kind: 'note:edit', data: { id: args.id, text: args.text.trim(), updatedAt: now } };
    }

    case 'rm': {
      const ok = deleteNote(db, args.id);
      if (!ok) {
        throw new Error(`Note #${args.id} not found`);
      }
      return { kind: 'note:rm', data: { id: args.id } };
    }

    default:
      throw new Error(`Unknown note subcommand: ${subcommand}`);
  }
}

/**
 * Execute `reminder` subcommands.
 */
function runReminderCommand(subcommand, { args, options }, { db, now }) {
  switch (subcommand) {
    case 'list': {
      let tasks = listTasks(db, {
        includeArchived: Boolean(options.archived),
        includeDone: Boolean(options.all),
      });
      if (options.project) {
        const target = options.project.toLowerCase();
        tasks = tasks.filter((t) => (t.project ?? '').toLowerCase() === target);
      }
      return { kind: 'reminder:list', data: tasks };
    }

    case 'add': {
      const id = addTask(db, {
        title: args.title,
        due: options.due,
        dueTime: options.dueTime,
        priority: options.priority,
        project: options.project,
        now,
      });
      return {
        kind: 'reminder:add',
        data: {
          id,
          title: args.title,
          due: options.due,
          dueTime: options.dueTime,
          priority: options.priority,
          project: options.project,
        },
      };
    }

    case 'done': {
      const done = !options.undo;
      const ok = updateTask(db, args.id, { done }, now);
      if (!ok) {
        throw new Error(`Reminder #${args.id} not found`);
      }
      return { kind: 'reminder:done', data: { id: args.id, done } };
    }

    case 'rm': {
      const ok = deleteTask(db, args.id);
      if (!ok) {
        throw new Error(`Reminder #${args.id} not found`);
      }
      return { kind: 'reminder:rm', data: { id: args.id } };
    }

    default:
      throw new Error(`Unknown reminder subcommand: ${subcommand}`);
  }
}

function runSettingsCommand(subcommand, parsed, ctx) {
  const { options } = parsed;
  const workspace = ctx.cwd;

  switch (subcommand) {
    case 'show': {
      return { kind: 'settings:show', data: getConfigurableSettings(workspace) };
    }

    case 'set': {
      const patch = {};
      if (options.defaultAgent !== undefined) {
        patch.defaultAgent = normalizeDefaultAgent(options.defaultAgent);
      }
      if (options.permissionMode !== undefined) {
        patch.permissionMode = normalizePermissionMode(options.permissionMode);
      }
      if (options.agyPermissionMode !== undefined) {
        const normalized = normalizePermissionMode(options.agyPermissionMode, { allowEmpty: true });
        patch.agyPermissionMode = normalized;
        if (normalized !== 'bypassPermissions') {
          patch.agyDangerouslySkipPermissions = false;
        }
      }
      if (options.codexPermissionMode !== undefined) {
        patch.codexPermissionMode = normalizePermissionMode(options.codexPermissionMode, { allowEmpty: true });
      }
      if (options.workerPermissionMode !== undefined) {
        patch.workerPermissionMode = normalizePermissionMode(options.workerPermissionMode, {
          allowEmpty: true,
          allowBypass: false,
        });
      }
      if (options.claudeModel !== undefined) {
        patch.claudeModel = String(options.claudeModel).trim();
      }
      if (options.agyModel !== undefined) {
        patch.agyModel = String(options.agyModel).trim();
      }
      if (options.codexModel !== undefined) {
        patch.codexModel = String(options.codexModel).trim();
      }
      if (options.codexReasoningEffort !== undefined) {
        patch.codexReasoningEffort = normalizeCodexReasoningEffort(options.codexReasoningEffort);
      }
      if (options.deepseekModel !== undefined) {
        patch.deepseekModel = String(options.deepseekModel).trim();
      }
      if (options.acpMode !== undefined) {
        const mode = String(options.acpMode).trim().toLowerCase();
        if (mode !== 'on' && mode !== 'off') {
          throw new Error(`Invalid acpMode "${options.acpMode}". Expected one of: on, off`);
        }
        patch.acpMode = mode;
      }
      if (options.reviewCards !== undefined) {
        const mode = normalizeReviewCardMode(options.reviewCards);
        if (!mode) {
          throw new Error(`Invalid reviewCards "${options.reviewCards}". Expected one of: ${REVIEW_CARD_MODES.join(', ')}`);
        }
        patch.reviewCards = mode;
      }
      writeWorkspaceSettings(workspace, patch);
      return { kind: 'settings:set', data: getConfigurableSettings(workspace) };
    }

    default:
      throw new Error(`Unknown settings subcommand: ${subcommand}`);
  }
}

/**
 * Execute `memory` subcommands.
 */
function runMemoryCommand(subcommand, { args, options }, { db, now }) {
  ensureMemoriesSchema(db);

  switch (subcommand) {
    case 'list': {
      let memories = listMemories(db, {
        project: options.project,
        repos: options.repo ? [options.repo] : [],
      });
      if (options.kind) {
        const targetKind = options.kind.toLowerCase();
        memories = memories.filter((m) => (m.kind ?? '').toLowerCase() === targetKind);
      }
      return { kind: 'memory:list', data: memories };
    }

    case 'save': {
      const memory = upsertMemory(db, {
        key: args.key,
        content: args.content,
        kind: options.kind,
        project: options.project,
        repo: options.repo,
        now,
      });
      return { kind: 'memory:save', data: memory };
    }

    case 'rm': {
      if (args.id !== null && args.id !== undefined) {
        const ok = deleteMemory(db, args.id);
        if (!ok) {
          throw new Error(`Memory #${args.id} not found`);
        }
        return { kind: 'memory:rm', data: { id: args.id } };
      }
      const ok = deleteMemory(db, {
        key: args.key,
        project: options.project,
        repo: options.repo,
      });
      if (!ok) {
        throw new Error(`Memory "${args.key}" not found`);
      }
      return {
        kind: 'memory:rm',
        data: { key: args.key, project: options.project, repo: options.repo },
      };
    }

    default:
      throw new Error(`Unknown memory subcommand: ${subcommand}`);
  }
}

/**
 * Execute a parsed CLI command against the given dependencies.
 * @param {object} parsed
 * @param {{ db: import('node:sqlite').DatabaseSync, now?: string, fs?: typeof nodeFs, cwd?: string }} deps
 * @returns {{ kind: string, data: any }}
 */
export function executeCommand(parsed, deps) {
  const ctx = {
    db: deps.db,
    now: deps.now ?? new Date().toISOString(),
    fs: deps.fs ?? nodeFs,
    cwd: deps.cwd ?? process.cwd(),
  };

  switch (parsed.command) {
    case 'link':
      return runLinkCommand(parsed.subcommand, parsed, ctx);
    case 'project':
      return runProjectCommand(parsed.subcommand, parsed, ctx);
    case 'note':
      return runNoteCommand(parsed.subcommand, parsed, ctx);
    case 'reminder':
      return runReminderCommand(parsed.subcommand, parsed, ctx);
    case 'settings':
      return runSettingsCommand(parsed.subcommand, parsed, ctx);
    case 'memory':
      return runMemoryCommand(parsed.subcommand, parsed, ctx);
    default:
      throw new Error(`Unknown command: ${parsed.command}`);
  }
}

/**
 * Run the full CLI pipeline from argv to formatted string output.
 * Opens `relie.db` if `deps.db` is not supplied.
 * @param {string[]} argv
 * @param {{ db?: import('node:sqlite').DatabaseSync, now?: string, fs?: typeof nodeFs, cwd?: string }} [deps]
 * @returns {{ output: string, result?: object }}
 */
export function runCli(argv = [], deps = {}) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    const topic = parsed.command === 'help' ? parsed.subcommand : parsed.command;
    return { output: formatHelp(topic) };
  }

  let ownedDb = null;
  let db = deps.db;
  if (!db) {
    const cwd = deps.cwd ?? process.cwd();
    const ws = parsed.global.workspace ? nodePath.resolve(cwd, parsed.global.workspace) : cwd;
    const dbPath = parsed.global.db
      ? nodePath.resolve(cwd, parsed.global.db)
      : nodePath.join(ws, 'relie.db');
    ownedDb = new DatabaseSync(dbPath);
    ownedDb.exec('PRAGMA busy_timeout = 5000;');
    db = ownedDb;
  }

  try {
    const result = executeCommand(parsed, { ...deps, db });
    const output = formatResult(result, { json: parsed.global.json });
    return { output, result };
  } finally {
    if (ownedDb) {
      ownedDb.close();
    }
  }
}

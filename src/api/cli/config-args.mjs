/**
 * CLI argument parser and help text for workspace configuration commands:
 * link, project, note, and reminder.
 */

export const CLI_COMMANDS = Object.freeze({
  link: Object.freeze(['list', 'add', 'add-each', 'set', 'rm']),
  project: Object.freeze(['list', 'add', 'set', 'rename', 'rm', 'link', 'unlink']),
  note: Object.freeze(['list', 'add', 'edit', 'rm']),
  reminder: Object.freeze(['list', 'add', 'done', 'rm']),
  settings: Object.freeze(['show', 'set']),
  memory: Object.freeze(['list', 'save', 'rm']),
});

export const HELP_TEXT = `relie - workspace configuration CLI

Usage:
  relie <command> <subcommand> [options] [args]

Global options:
  -h, --help              Show help (for all commands or a specific command)
  --json                  Output JSON
  --db <path>             Path to SQLite database (default: <workspace>/relie.db)
  -w, --workspace <path>  Workspace directory (default: cwd)

Commands:
  link
    list [--project <name>]
    add <name> <path> [--project <name>]
    add-each <dir> [--project <name>] [--prefix <prefix>]
    set <name> [--path <path>] [--project <name> | --no-project] [--rename <newName>]
    rm <name>

  project
    list [--archived] [--all] [--category <cat>]
    add <name> [--category <cat>] [--tools <a,b>]
    set <name> [--category <cat>] [--archived | --unarchived] [--tools <a,b>]
    rename <oldName> <newName>
    rm <name> [--hard]
    link <project> <ref> [--kind <link|library|project>]
    unlink <project> <ref> [--kind <link|library|project>]

  note
    list [--limit <n>]
    add <text...>
    edit <id> <text...>
    rm <id>

  reminder
    list [--all] [--archived] [--project <name>]
    add <title...> [--due <YYYY-MM-DD>] [--time <HH:MM>] [--priority <1|2|3>] [--project <name>]
    done <id> [--undo]
    rm <id>

  settings
    show
    set [--default-agent <none|claude|codex|agy>]
        [--permission-mode <auto|acceptEdits|bypassPermissions|plan>]
        [--agy-permission-mode <inherit|auto|acceptEdits|bypassPermissions|plan>]
        [--codex-permission-mode <inherit|auto|acceptEdits|bypassPermissions|plan>]
        [--worker-permission-mode <inherit|auto|acceptEdits|plan>]
        [--claude-model <model>] [--agy-model <model>] [--codex-model <model>]
        [--codex-reasoning-effort <default|low|medium|high|xhigh>]
        [--review-cards <always|auto|off>]

  memory
    list [--project <name>] [--repo <name>] [--kind <kind>]
    save <key> <content...> [--project <name>] [--repo <name>] [--kind <kind>]
    rm <key> [--project <name>] [--repo <name>] | --id <id>
`;

const COMMAND_HELP = Object.freeze({
  link: `Usage: relie link <subcommand> [options] [args]

Subcommands:
  list [--project <name>]
      List registered folder links.
  add <name> <path> [--project <name>]
      Register a folder link (@name -> path).
  add-each <dir> [--project <name>] [--prefix <prefix>]
      Register each subdirectory of <dir> as a link.
  set <name> [--path <path>] [--project <name> | --no-project] [--rename <newName>]
      Update a link's path, name, or project association.
  rm <name>
      Remove a folder link.
`,
  project: `Usage: relie project <subcommand> [options] [args]

Subcommands:
  list [--archived] [--all] [--category <cat>]
      List projects.
  add <name> [--category <cat>] [--tools <a,b>]
      Create or restore a project.
  set <name> [--category <cat>] [--archived | --unarchived] [--tools <a,b>]
      Update project metadata or archive state.
  rename <oldName> <newName>
      Rename a project and update references.
  rm <name> [--hard]
      Delete a project (soft-delete by default, --hard to purge).
  link <project> <ref> [--kind <link|library|project>]
      Associate a link, library path, or project with a project.
  unlink <project> <ref> [--kind <link|library|project>]
      Remove an association from a project.
`,
  note: `Usage: relie note <subcommand> [options] [args]

Subcommands:
  list [--limit <n>]
      List notes, newest edit first.
  add <text...>
      Add a new note.
  edit <id> <text...>
      Update an existing note by id.
  rm <id>
      Delete a note by id.
`,
  reminder: `Usage: relie reminder <subcommand> [options] [args]

Subcommands:
  list [--all] [--archived] [--project <name>]
      List reminders/tasks.
  add <title...> [--due <YYYY-MM-DD>] [--time <HH:MM>] [--priority <1|2|3>] [--project <name>]
      Add a reminder/task.
  done <id> [--undo]
      Mark a reminder done (or reopen with --undo).
  rm <id>
      Delete a reminder by id.
`,
  settings: `Usage: relie settings <subcommand> [options]

Subcommands:
  show
      Show workspace runner settings (defaultAgent, permissionMode, agyPermissionMode, codexPermissionMode, workerPermissionMode, models).
  set [--default-agent <none|claude|codex|agy>] [--permission-mode <mode>] [--agy-permission-mode <mode|inherit>]
      [--codex-permission-mode <mode|inherit>] [--worker-permission-mode <mode|inherit>]
      [--claude-model <model>] [--agy-model <model>] [--codex-model <model>]
      [--codex-reasoning-effort <default|low|medium|high|xhigh>] [--review-cards <always|auto|off>]
      Update workspace settings in <workspace>/settings.json.
`,
  memory: `Usage: relie memory <subcommand> [options] [args]

Subcommands:
  list [--project <name>] [--repo <name>] [--kind <kind>]
      List memories (optionally scoped by project, repo, or kind).
  save <key> <content...> [--project <name>] [--repo <name>] [--kind <kind>]
      Save or update a memory by key.
  rm <key> [--project <name>] [--repo <name>] | --id <id>
      Delete a memory by key+scope or numeric id.
`,
});

/**
 * Format help text globally or for a single command.
 * @param {string} [command]
 * @returns {string}
 */
export function formatHelp(command) {
  if (command && COMMAND_HELP[command]) {
    return COMMAND_HELP[command];
  }
  return HELP_TEXT;
}

const VALUE_FLAGS = new Set([
  'db',
  'workspace',
  'project',
  'prefix',
  'path',
  'rename',
  'category',
  'tools',
  'kind',
  'limit',
  'due',
  'time',
  'due-time',
  'priority',
  'text',
  'title',
  'default-agent',
  'permission-mode',
  'agy-permission-mode',
  'codex-permission-mode',
  'worker-permission-mode',
  'claude-model',
  'agy-model',
  'codex-model',
  'codex-reasoning-effort',
  'review-cards',
  'repo',
  'id',
]);

const BOOLEAN_FLAGS = new Set([
  'help',
  'json',
  'no-project',
  'archived',
  'unarchived',
  'all',
  'hard',
  'undo',
]);

const SHORT_FLAGS = Object.freeze({
  h: 'help',
  w: 'workspace',
  p: 'project',
});

/**
 * Parse a positive integer id from an argument string.
 * @param {string} raw
 * @param {string} label
 * @returns {number}
 */
function parseId(raw, label = 'id') {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid ${label}: "${raw}" (expected a positive integer)`);
  }
  return num;
}

/**
 * Parse CLI tokens into a structured command invocation.
 * @param {string[]} [argv]
 * @returns {object}
 */
export function parseArgs(argv = []) {
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const rawName = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (BOOLEAN_FLAGS.has(rawName)) {
        if (inlineValue !== undefined) {
          flags[rawName] = inlineValue !== 'false' && inlineValue !== '0';
        } else {
          flags[rawName] = true;
        }
        continue;
      }

      if (VALUE_FLAGS.has(rawName)) {
        if (inlineValue !== undefined) {
          flags[rawName] = inlineValue;
        } else {
          if (i + 1 >= argv.length) {
            throw new Error(`Option --${rawName} requires a value`);
          }
          flags[rawName] = argv[++i];
        }
        continue;
      }

      throw new Error(`Unknown option: --${rawName}`);
    }

    if (token.startsWith('-') && token.length > 1) {
      const shortKey = token.slice(1);
      const mapped = SHORT_FLAGS[shortKey];
      if (!mapped) {
        throw new Error(`Unknown option: ${token}`);
      }
      if (BOOLEAN_FLAGS.has(mapped)) {
        flags[mapped] = true;
      } else {
        if (i + 1 >= argv.length) {
          throw new Error(`Option -${shortKey} requires a value`);
        }
        flags[mapped] = argv[++i];
      }
      continue;
    }

    positionals.push(token);
  }

  const global = {
    json: Boolean(flags.json),
    db: flags.db ?? null,
    workspace: flags.workspace ?? null,
    help: Boolean(flags.help),
  };

  if (positionals.length === 0) {
    return { command: 'help', subcommand: null, global, options: {}, args: {}, help: true };
  }

  const [command, subcommand, ...rest] = positionals;

  if (command === 'help') {
    return {
      command: 'help',
      subcommand: subcommand ?? null,
      global,
      options: {},
      args: {},
      help: true,
    };
  }

  const validSubs = CLI_COMMANDS[command];
  if (!validSubs) {
    throw new Error(`Unknown command: ${command}`);
  }

  if (global.help && !subcommand) {
    return { command, subcommand: null, global, options: {}, args: {}, help: true };
  }

  if (!subcommand) {
    throw new Error(`Missing subcommand for "${command}". Expected one of: ${validSubs.join(', ')}`);
  }

  if (!validSubs.includes(subcommand)) {
    throw new Error(
      `Unknown subcommand "${subcommand}" for "${command}". Expected one of: ${validSubs.join(', ')}`,
    );
  }

  if (global.help) {
    return { command, subcommand, global, options: {}, args: {}, help: true };
  }

  const { options, args } = parseCommandArgs(command, subcommand, rest, flags);
  return { command, subcommand, global, options, args, help: false };
}

/**
 * Validate and normalize command-specific options and positional arguments.
 * @param {string} command
 * @param {string} subcommand
 * @param {string[]} rest
 * @param {Record<string, unknown>} flags
 * @returns {{ options: object, args: object }}
 */
function parseCommandArgs(command, subcommand, rest, flags) {
  switch (`${command}:${subcommand}`) {
    case 'link:list':
      return {
        options: { project: flags.project ?? null },
        args: {},
      };

    case 'link:add': {
      const [name, targetPath] = rest;
      if (!name || !targetPath) {
        throw new Error('Usage: relie link add <name> <path> [--project <name>]');
      }
      return {
        options: { project: flags.project ?? null },
        args: { name, path: targetPath },
      };
    }

    case 'link:add-each': {
      const [dir] = rest;
      if (!dir) {
        throw new Error('Usage: relie link add-each <dir> [--project <name>] [--prefix <prefix>]');
      }
      return {
        options: {
          project: flags.project ?? null,
          prefix: flags.prefix ?? '',
        },
        args: { dir },
      };
    }

    case 'link:set': {
      const [name] = rest;
      if (!name) {
        throw new Error(
          'Usage: relie link set <name> [--path <path>] [--project <name> | --no-project] [--rename <newName>]',
        );
      }
      if (flags.project !== undefined && flags['no-project']) {
        throw new Error('Cannot use --project and --no-project together');
      }
      return {
        options: {
          path: flags.path,
          project: flags['no-project'] ? null : flags.project,
          clearProject: Boolean(flags['no-project']),
          rename: flags.rename,
        },
        args: { name },
      };
    }

    case 'link:rm': {
      const [name] = rest;
      if (!name) {
        throw new Error('Usage: relie link rm <name>');
      }
      return { options: {}, args: { name } };
    }

    case 'project:list':
      return {
        options: {
          archived: Boolean(flags.archived),
          all: Boolean(flags.all),
          category: flags.category ?? null,
        },
        args: {},
      };

    case 'project:add': {
      const [name] = rest;
      if (!name) {
        throw new Error('Usage: relie project add <name> [--category <cat>] [--tools <a,b>]');
      }
      return {
        options: {
          category: flags.category ?? '',
          tools: parseToolsList(flags.tools),
        },
        args: { name },
      };
    }

    case 'project:set': {
      const [name] = rest;
      if (!name) {
        throw new Error(
          'Usage: relie project set <name> [--category <cat>] [--archived | --unarchived] [--tools <a,b>]',
        );
      }
      if (flags.archived && flags.unarchived) {
        throw new Error('Cannot use --archived and --unarchived together');
      }
      return {
        options: {
          category: flags.category,
          archived: flags.archived ? true : flags.unarchived ? false : undefined,
          tools: flags.tools !== undefined ? parseToolsList(flags.tools) : undefined,
        },
        args: { name },
      };
    }

    case 'project:rename': {
      const [oldName, newName] = rest;
      if (!oldName || !newName) {
        throw new Error('Usage: relie project rename <oldName> <newName>');
      }
      return { options: {}, args: { oldName, newName } };
    }

    case 'project:rm': {
      const [name] = rest;
      if (!name) {
        throw new Error('Usage: relie project rm <name> [--hard]');
      }
      return {
        options: { hard: Boolean(flags.hard) },
        args: { name },
      };
    }

    case 'project:link':
    case 'project:unlink': {
      const [project, ref] = rest;
      if (!project || !ref) {
        throw new Error(
          `Usage: relie project ${subcommand} <project> <ref> [--kind <link|library|project>]`,
        );
      }
      const kind = flags.kind ?? 'link';
      if (!['link', 'library', 'project'].includes(kind)) {
        throw new Error(`Invalid --kind "${kind}". Expected one of: link, library, project`);
      }
      return {
        options: { kind },
        args: { project, ref },
      };
    }

    case 'note:list': {
      let limit = null;
      if (flags.limit !== undefined) {
        limit = parseId(String(flags.limit), 'limit');
      }
      return { options: { limit }, args: {} };
    }

    case 'note:add': {
      const text = flags.text ?? rest.join(' ');
      if (!text.trim()) {
        throw new Error('Usage: relie note add <text...>');
      }
      return { options: {}, args: { text } };
    }

    case 'note:edit': {
      const [rawId, ...textParts] = rest;
      if (!rawId) {
        throw new Error('Usage: relie note edit <id> <text...>');
      }
      const id = parseId(rawId, 'note id');
      const text = flags.text ?? textParts.join(' ');
      if (!text.trim()) {
        throw new Error('Usage: relie note edit <id> <text...>');
      }
      return { options: {}, args: { id, text } };
    }

    case 'note:rm': {
      const [rawId] = rest;
      if (!rawId) {
        throw new Error('Usage: relie note rm <id>');
      }
      return { options: {}, args: { id: parseId(rawId, 'note id') } };
    }

    case 'reminder:list':
      return {
        options: {
          all: Boolean(flags.all),
          archived: Boolean(flags.archived),
          project: flags.project ?? null,
        },
        args: {},
      };

    case 'reminder:add': {
      const title = flags.title ?? rest.join(' ');
      if (!title.trim()) {
        throw new Error(
          'Usage: relie reminder add <title...> [--due <YYYY-MM-DD>] [--time <HH:MM>] [--priority <1|2|3>] [--project <name>]',
        );
      }
      let priority = 2;
      if (flags.priority !== undefined) {
        priority = Number(flags.priority);
        if (![1, 2, 3].includes(priority)) {
          throw new Error(`Invalid --priority "${flags.priority}". Expected 1, 2, or 3`);
        }
      }
      return {
        options: {
          due: flags.due ?? null,
          dueTime: flags.time ?? flags['due-time'] ?? null,
          priority,
          project: flags.project ?? null,
        },
        args: { title },
      };
    }

    case 'reminder:done': {
      const [rawId] = rest;
      if (!rawId) {
        throw new Error('Usage: relie reminder done <id> [--undo]');
      }
      return {
        options: { undo: Boolean(flags.undo) },
        args: { id: parseId(rawId, 'reminder id') },
      };
    }

    case 'reminder:rm': {
      const [rawId] = rest;
      if (!rawId) {
        throw new Error('Usage: relie reminder rm <id>');
      }
      return { options: {}, args: { id: parseId(rawId, 'reminder id') } };
    }

    case 'settings:show': {
      return { options: {}, args: {} };
    }

    case 'settings:set': {
      const defaultAgent = flags['default-agent'];
      const permissionMode = flags['permission-mode'];
      const agyPermissionMode = flags['agy-permission-mode'];
      const codexPermissionMode = flags['codex-permission-mode'];
      const workerPermissionMode = flags['worker-permission-mode'];
      const claudeModel = flags['claude-model'];
      const agyModel = flags['agy-model'];
      const codexModel = flags['codex-model'];
      const codexReasoningEffort = flags['codex-reasoning-effort'];
      const reviewCards = flags['review-cards'];
      if (
        reviewCards === undefined &&
        defaultAgent === undefined &&
        permissionMode === undefined &&
        agyPermissionMode === undefined &&
        codexPermissionMode === undefined &&
        workerPermissionMode === undefined &&
        claudeModel === undefined &&
        agyModel === undefined &&
        codexModel === undefined &&
        codexReasoningEffort === undefined
      ) {
        throw new Error(
          'Usage: relie settings set [--default-agent <none|claude|codex|agy>] [--permission-mode <mode>] [--agy-permission-mode <mode|inherit>] [--codex-permission-mode <mode|inherit>] [--worker-permission-mode <mode|inherit>] [--claude-model <model>] [--agy-model <model>] [--codex-model <model>] [--codex-reasoning-effort <default|low|medium|high|xhigh>] [--review-cards <always|auto|off>]',
        );
      }
      return {
        options: {
          defaultAgent,
          permissionMode,
          agyPermissionMode,
          codexPermissionMode,
          workerPermissionMode,
          claudeModel,
          agyModel,
          codexModel,
          codexReasoningEffort,
          reviewCards,
        },
        args: {},
      };
    }

    case 'memory:list':
      return {
        options: {
          project: flags.project ?? null,
          repo: flags.repo ?? null,
          kind: flags.kind ?? null,
        },
        args: {},
      };

    case 'memory:save': {
      const [key, ...contentParts] = rest;
      const content = contentParts.join(' ');
      if (!key || !content.trim()) {
        throw new Error(
          'Usage: relie memory save <key> <content...> [--project <name>] [--repo <name>] [--kind <kind>]',
        );
      }
      return {
        options: {
          project: flags.project ?? null,
          repo: flags.repo ?? null,
          kind: flags.kind ?? 'memory',
        },
        args: { key, content },
      };
    }

    case 'memory:rm': {
      if (flags.id !== undefined) {
        if (rest.length > 0) {
          throw new Error('Cannot use --id and a positional key together');
        }
        return {
          options: { project: null, repo: null },
          args: { id: parseId(String(flags.id), 'memory id'), key: null },
        };
      }
      const [key] = rest;
      if (!key) {
        throw new Error('Usage: relie memory rm <key> [--project <name>] [--repo <name>] | --id <id>');
      }
      return {
        options: {
          project: flags.project ?? null,
          repo: flags.repo ?? null,
        },
        args: { id: null, key },
      };
    }

    default:
      throw new Error(`Unhandled command: ${command} ${subcommand}`);
  }
}

/**
 * Parse a comma-separated tools flag into a trimmed string array.
 * @param {unknown} raw
 * @returns {string[] | undefined}
 */
function parseToolsList(raw) {
  if (raw === undefined) return undefined;
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

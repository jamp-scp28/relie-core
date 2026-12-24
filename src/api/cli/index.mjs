import { dirname, resolve } from 'node:path';
import { findWorkspace } from '../../domain/paths.mjs';
import { openDb } from '../../infra/db/mod.mjs';
import {
  CLI_COMMANDS,
  CliError,
  HELP_TEXT,
  formatHelp,
  parseArgs,
  parseCliArgs,
  resolveDbPath,
} from './args.mjs';
import { dispatchCommand, executeCommand, isReadOnlyCommand } from './commands.mjs';
import { formatResult } from './format.mjs';

function detectConfigCommand(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') break;
    if (tok.startsWith('-')) {
      if ((tok === '--db' || tok === '--workspace' || tok === '-w') && i + 1 < argv.length) {
        i += 1;
      }
      continue;
    }
    return Object.hasOwn(CLI_COMMANDS, tok) ? tok : null;
  }
  return null;
}

/**
 * Runs the `relie` CLI with the given argv and optional I/O / DB overrides.
 * Returns the process exit code (0 on success, non-zero on error).
 */
export async function runCli(
  argv,
  {
    db: providedDb = null,
    stdout = process.stdout,
    stderr = process.stderr,
    stdin = process.stdin,
    spawn,
    api,
    env = process.env,
    cwd = process.cwd(),
    seenFile,
    signal,
    runWorker,
    workerOpts,
    process: proc,
  } = {},
) {
  let openedDb = null;
  try {
    if (detectConfigCommand(argv)) {
      const parsed = parseArgs(argv);
      if (parsed.help) {
        stdout.write(formatHelp(parsed.command));
        return 0;
      }
      let db = providedDb;
      let workspace = parsed.global.workspace
        ? resolve(cwd, parsed.global.workspace)
        : parsed.global.db
          ? dirname(resolve(cwd, parsed.global.db))
          : findWorkspace({ env, cwd }) || cwd;
      if (!db && parsed.command !== 'settings') {
        const path = resolveDbPath({
          db: parsed.global.db,
          workspace: parsed.global.workspace,
          env,
          cwd,
        });
        const readonly = isReadOnlyCommand([parsed.command, parsed.subcommand], parsed.global);
        openedDb = openDb(path, { readonly });
        db = openedDb;
        workspace = dirname(path);
      }
      const result = executeCommand(parsed, { db, cwd: workspace });
      const output = formatResult(result, { json: parsed.global.json });
      if (output) stdout.write(output.endsWith('\n') ? output : `${output}\n`);
      return 0;
    }

    const parsed = parseCliArgs(argv);
    if (parsed.values.help || parsed.positionals.length === 0) {
      stdout.write(HELP_TEXT);
      return 0;
    }

    let db = providedDb;
    let workspace = parsed.values.workspace ? resolve(cwd, parsed.values.workspace) : cwd;
    if (!db) {
      const path = resolveDbPath({
        db: parsed.values.db,
        workspace: parsed.values.workspace,
        env,
        cwd,
      });
      const readonly = isReadOnlyCommand(parsed.positionals, parsed.values);
      openedDb = openDb(path, { readonly });
      db = openedDb;
      workspace = dirname(path);
    }

    const output = await dispatchCommand(db, parsed, {
      workspace,
      stdin,
      stdout,
      stderr,
      cwd,
      env,
      spawn,
      seenFile,
      api,
      signal,
      runWorker,
      workerOpts,
      process: proc,
    });
    if (output) stdout.write(output);
    return 0;
  } catch (err) {
    if (err instanceof CliError) {
      stderr.write(`${err.message}\n`);
      return err.exitCode;
    }
    stderr.write(`${err?.message ?? String(err)}\n`);
    return 1;
  } finally {
    if (openedDb) {
      openedDb.close();
    }
  }
}

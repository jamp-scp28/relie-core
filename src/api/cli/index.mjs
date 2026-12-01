import { dirname, resolve } from 'node:path';
import { openDb } from '../../infra/db/mod.mjs';
import { CliError, HELP_TEXT, parseCliArgs, resolveDbPath } from './args.mjs';
import { dispatchCommand, isReadOnlyCommand } from './commands.mjs';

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
  } = {},
) {
  let openedDb = null;
  try {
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

    const output = await dispatchCommand(db, parsed, { workspace, stdin, stdout, spawn, seenFile, api });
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

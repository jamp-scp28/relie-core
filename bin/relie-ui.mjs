#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveDbPath } from '../src/api/cli/args.mjs';
import { openDb } from '../src/infra/db/mod.mjs';
import { runCockpit } from '../src/app/cockpit.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const UI_DIR = join(REPO_ROOT, 'ui');
const INK_MARKER = join(UI_DIR, 'node_modules', 'ink', 'package.json');

const VALID_TABS = ['goals', 'sessions', 'board', 'config', 'files'];

const HELP = `Usage: relie-ui [cockpit] [options]

Launches the Ink-based terminal UI for Relie.
On first run, automatically installs UI dependencies in ui/ if needed.
If installation is skipped or fails (e.g. offline/restricted environment),
falls back to the zero-dependency cockpit.

Options:
  -w, --workspace <path>  Workspace directory
      --db <path>         Path to relie SQLite database
      --tab <name>        Initial tab: goals, sessions, board, config, or files (default: goals)
      --no-install        Skip auto-installing ui/ dependencies (use fallback if missing)
  -h, --help              Show this help message
`;

function ensureUiDependencies({ noInstall }) {
  if (existsSync(INK_MARKER)) return true;
  if (noInstall || process.env.RELIE_NO_AUTO_INSTALL === '1') {
    process.stderr.write('Ink UI dependencies not installed and auto-install disabled; falling back to zero-dep cockpit.\n');
    return false;
  }

  process.stderr.write('Ink UI dependencies not found. Installing in ui/ (one-time setup)...\n');
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, ['install', '--no-audit', '--no-fund'], {
    cwd: UI_DIR,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });

  if (res.status === 0 && existsSync(INK_MARKER)) {
    return true;
  }

  process.stderr.write('Could not install Ink UI dependencies; falling back to zero-dep cockpit.\n');
  return false;
}

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      workspace: { type: 'string', short: 'w' },
      db: { type: 'string' },
      tab: { type: 'string', default: 'goals' },
      'no-install': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
  });

  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }

  if (positionals.length > 1 || (positionals.length === 1 && positionals[0] !== 'cockpit')) {
    process.stderr.write(`Unexpected argument(s): ${positionals.join(' ')}\n\n${HELP}`);
    return 2;
  }

  if (!VALID_TABS.includes(values.tab)) {
    process.stderr.write(`Invalid --tab: ${values.tab}. Expected one of: ${VALID_TABS.join(', ')}.\n\n${HELP}`);
    return 2;
  }

  const dbPath = resolveDbPath({
    db: values.db,
    workspace: values.workspace,
    env: process.env,
    cwd: process.cwd(),
  });
  const workspace = values.workspace ? resolve(process.cwd(), values.workspace) : dirname(dbPath);
  const db = openDb(dbPath, { readonly: false });

  try {
    const hasInk = ensureUiDependencies({ noInstall: values['no-install'] });
    if (hasInk) {
      const uiEntry = pathToFileURL(join(UI_DIR, 'index.mjs')).href;
      const { runInkCockpit } = await import(uiEntry);
      await runInkCockpit({ db, workspace, tab: values.tab });
    } else {
      await runCockpit({ db, workspace, tab: values.tab });
    }
    return 0;
  } finally {
    db.close();
  }
}

process.exitCode = await main();

#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveDbPath } from '../src/api/cli/args.mjs';
import { openDb } from '../src/infra/db/mod.mjs';
import { runCockpit } from '../src/app/cockpit.mjs';
import { hostWorker } from '../src/app/worker-host.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const UI_DIR = join(REPO_ROOT, 'ui');
const INK_MARKER = join(UI_DIR, 'node_modules', 'ink', 'package.json');

const VALID_TABS = ['goals', 'sessions', 'config', 'files'];

const HELP = `Usage: relie-ui [cockpit] [options]

Launches the Ink-based terminal UI for Relie.
On first run, installs the dependencies in ui/ (npm install, run by this Node
binary without a shell, package scripts disabled). If that is skipped or fails,
opens the zero-dependency cockpit.

Options:
  -w, --workspace <path>  Workspace directory
      --db <path>         Path to relie SQLite database
      --tab <name>        Initial tab: goals, sessions, config, or files (default: goals)
      --no-install        Do not install missing ui/ dependencies
  -h, --help              Show this help message
`;

function ensureUiDependencies({ noInstall }) {
  if (existsSync(INK_MARKER)) return true;
  if (noInstall || process.env.RELIE_NO_AUTO_INSTALL === '1') return false;

  // npm's JS entry point, next to this Node binary: Node runs it directly, no shell.
  const nodeDir = dirname(process.execPath);
  const npmCli = [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].find((path) => existsSync(path));
  if (!npmCli) return false;

  process.stderr.write('Installing the Ink UI dependencies in ui/ (one-time setup)...\n');
  const res = spawnSync(
    process.execPath,
    [npmCli, 'install', '--no-audit', '--no-fund', '--ignore-scripts'],
    { cwd: UI_DIR, stdio: 'inherit' },
  );
  return res.status === 0 && existsSync(INK_MARKER);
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

  let stopWorker = async () => {};
  try {
    if (ensureUiDependencies({ noInstall: values['no-install'] })) {
      const uiEntry = pathToFileURL(join(UI_DIR, 'index.mjs')).href;
      const { runInkCockpit } = await import(uiEntry);
      stopWorker = hostWorker({ db, workspace });
      await runInkCockpit({ db, workspace, tab: values.tab });
    } else {
      process.stderr.write(`Ink UI not installed (run "npm install" in ${UI_DIR}); using the zero-dependency cockpit.\n`);
      stopWorker = hostWorker({ db, workspace });
      await runCockpit({ db, workspace, tab: values.tab });
    }
    return 0;
  } finally {
    await stopWorker();
    db.close();
  }
}

process.exitCode = await main();

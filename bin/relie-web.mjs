#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { resolveDbPath } from '../src/api/cli/args.mjs';
import { openDb } from '../src/infra/db/mod.mjs';
import { connectApi } from '../src/infra/standalone-api.mjs';
import { hostWorker } from '../src/app/worker-host.mjs';
import { runWeb } from '../web/server/index.mjs';

const HELP = `Usage: relie-web [options]

Serves the Relie tree UI on http://127.0.0.1 and prints a sign-in link.
Zero dependencies; nothing is installed and no browser is launched.

Options:
  -w, --workspace <path>  Workspace directory
      --db <path>         Path to relie SQLite database
  -p, --port <n>          Port (default: a free port)
  -h, --help              Show this help message
`;

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      workspace: { type: 'string', short: 'w' },
      db: { type: 'string' },
      port: { type: 'string', short: 'p' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const port = values.port ? Number(values.port) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write(`Invalid --port: ${values.port}\n`);
    return 2;
  }

  const dbPath = resolveDbPath({ db: values.db, workspace: values.workspace, env: process.env, cwd: process.cwd() });
  const workspace = values.workspace ? resolve(process.cwd(), values.workspace) : dirname(dbPath);
  const db = openDb(dbPath, { readonly: false });
  const api = await connectApi({ db, workspace });
  const stopWorker = hostWorker({ db, workspace });
  const web = await runWeb({ db, workspace, api, port });

  process.stdout.write(`relie-web is running (${api.isStandalone === false ? 'via Relie Desktop' : 'standalone'}).\n`);
  process.stdout.write(`Open: ${web.loginUrl}\n`);
  process.stdout.write('Press Ctrl+C to stop.\n');

  await new Promise((done) => {
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
  process.stdout.write('Stopping...\n');
  await web.close();
  await stopWorker();
  try {
    api.shutdown?.();
  } catch {
    // ignore
  }
  db.close();
  return 0;
}

process.exitCode = await main();

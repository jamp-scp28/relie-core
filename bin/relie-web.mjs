#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { resolveDbPath } from '../src/api/cli/args.mjs';
import { openDb } from '../src/infra/db/mod.mjs';
import { connectApi } from '../src/infra/standalone-api.mjs';
import { hostWorker } from '../src/app/worker-host.mjs';
import { resolveWebConfig, writeWebAccess } from '../web/server/access.mjs';
import { runWeb } from '../web/server/index.mjs';

const HELP = `Usage: relie-web [options]

Serves the Relie Study UI on http://127.0.0.1 and prints a sign-in link.
Reuses the saved port and token in <workspace>/.relie-core/web.json so an
installed PWA stays synced across restarts.

Options:
  -w, --workspace <path>  Workspace directory
      --db <path>         Path to relie SQLite database
  -p, --port <n>          Port (default: saved port or 4317; 0 for random)
  -t, --token <token>     Use a specific auth token for this run
      --new-token         Rotate and save a new persistent auth token
  -h, --help              Show this help message
`;

async function startWithFallback({ db, workspace, api, port, token, isExplicitPort }) {
  try {
    return {
      web: await runWeb({ db, workspace, api, port, token }),
      usedFallbackPort: false,
    };
  } catch (err) {
    if (err?.code === 'EADDRINUSE' && !isExplicitPort && port !== 0) {
      process.stderr.write(`Port ${port} is already in use; starting on a random port instead.\n`);
      return {
        web: await runWeb({ db, workspace, api, port: 0, token }),
        usedFallbackPort: true,
      };
    }
    throw err;
  }
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      workspace: { type: 'string', short: 'w' },
      db: { type: 'string' },
      port: { type: 'string', short: 'p' },
      token: { type: 'string', short: 't' },
      'new-token': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  let explicitPort;
  if (values.port !== undefined) {
    explicitPort = Number(values.port);
    if (!Number.isInteger(explicitPort) || explicitPort < 0 || explicitPort > 65535) {
      process.stderr.write(`Invalid --port: ${values.port}\n`);
      return 2;
    }
  }

  const dbPath = resolveDbPath({ db: values.db, workspace: values.workspace, env: process.env, cwd: process.cwd() });
  const workspace = values.workspace ? resolve(process.cwd(), values.workspace) : dirname(dbPath);
  const config = resolveWebConfig({
    workspace,
    explicitPort,
    explicitToken: values.token,
    newToken: values['new-token'],
    env: process.env,
  });

  const db = openDb(dbPath, { readonly: false });
  const api = await connectApi({ db, workspace });
  const stopWorker = hostWorker({ db, workspace });
  const { web, usedFallbackPort } = await startWithFallback({
    db,
    workspace,
    api,
    port: config.port,
    token: config.token,
    isExplicitPort: config.isExplicitPort,
  });

  const portToSave = !config.isExplicitPort && !usedFallbackPort ? web.port : config.savedPort;
  const tokenToSave = config.shouldPersistToken ? web.token : config.savedToken;
  if (portToSave !== config.savedPort || tokenToSave !== config.savedToken) {
    writeWebAccess(workspace, { port: portToSave, token: tokenToSave });
  }

  process.stdout.write(`relie-web is running (${api.isStandalone === false ? 'via Relie Desktop' : 'standalone'}).\n`);
  process.stdout.write(`App:  ${web.url}/\n`);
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

#!/usr/bin/env node
import { appendFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { hostWorker as defaultHostWorker } from '../src/app/worker-host.mjs';
import { openDb as defaultOpenDb } from '../src/infra/db/mod.mjs';
import { getSetupStatus as defaultGetSetupStatus } from '../src/infra/onboarding.mjs';
import { connectApi as defaultConnectApi } from '../src/infra/standalone-api.mjs';
import { readWebAccess, resolveWebConfig, writeWebAccess } from '../web/server/access.mjs';
import { runWeb as defaultRunWeb } from '../web/server/index.mjs';

const HELP = `Usage: relie-web [options]

Serves the Relie Study UI on http://127.0.0.1 and prints a sign-in link.
Reuses the saved port and token in <workspace>/.relie-core/web.json so an
installed PWA stays synced across restarts. On first run (or with --setup),
starts authenticated setup before opening any workspace database or worker.

Options:
  -w, --workspace <path>  Workspace directory
      --db <path>         Path to relie SQLite database
  -p, --port <n>          Port (default: saved port or 4317; 0 for random)
  -t, --token <token>     Use a specific auth token for this run
      --new-token         Rotate and save a new persistent auth token
      --setup             Open workspace and agent setup before starting Study
  -h, --help              Show this help message
`;

/** Workspace whose `.relie-core/crash.log` receives fatal errors (set once the workspace is known). */
let crashWorkspace = null;

/** Appends one line to `<workspace>/.relie-core/crash.log`; never throws. */
export function logCrash(kind, detail, workspace = crashWorkspace) {
  const line = `${new Date().toISOString()} pid=${process.pid} ${kind}${detail ? `: ${detail}` : ''}\n`;
  process.stderr.write(`relie-web: ${line}`);
  if (!workspace) return;
  try {
    const dir = join(workspace, '.relie-core');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'crash.log'), line);
  } catch {
    // Logging must never mask the original failure.
  }
}

/** Records fatal errors and terminal/console closes that would otherwise end the process silently. */
function installCrashHandlers() {
  const fatal = (kind) => (err) => {
    logCrash(kind, err?.stack ?? err?.message ?? String(err));
    process.exit(1);
  };
  process.on('uncaughtException', fatal('uncaughtException'));
  process.on('unhandledRejection', fatal('unhandledRejection'));
  for (const sig of ['SIGHUP', 'SIGBREAK']) {
    try {
      process.on(sig, () => {
        logCrash(`received ${sig}`);
        process.exit(1);
      });
    } catch {
      // Signal not supported on this platform.
    }
  }
}

async function startWithFallback({
  runWebImpl,
  port,
  isExplicitPort,
  stderr,
  fallbackRef,
  ...rest
}) {
  try {
    return {
      web: await runWebImpl({ ...rest, port }),
      usedFallbackPort: false,
    };
  } catch (err) {
    if (err?.code === 'EADDRINUSE' && !isExplicitPort && port !== 0) {
      stderr.write(`Port ${port} is already in use; starting on a random port instead.\n`);
      if (fallbackRef) fallbackRef.used = true;
      return {
        web: await runWebImpl({ ...rest, port: 0 }),
        usedFallbackPort: true,
      };
    }
    throw err;
  }
}

function waitForShutdown(signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((done) => {
    const onStop = () => {
      process.off('SIGINT', onStop);
      process.off('SIGTERM', onStop);
      signal?.removeEventListener?.('abort', onStop);
      done();
    };
    process.once('SIGINT', onStop);
    process.once('SIGTERM', onStop);
    signal?.addEventListener?.('abort', onStop, { once: true });
  });
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const homeDir = deps.homeDir;
  const onboardingFile = deps.onboardingFile;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const openDbImpl = deps.openDb ?? defaultOpenDb;
  const connectApiImpl = deps.connectApi ?? defaultConnectApi;
  const hostWorkerImpl = deps.hostWorker ?? defaultHostWorker;
  const runWebImpl = deps.runWeb ?? defaultRunWeb;
  const getSetupStatusImpl = deps.getSetupStatus ?? defaultGetSetupStatus;

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        workspace: { type: 'string', short: 'w' },
        db: { type: 'string' },
        port: { type: 'string', short: 'p' },
        token: { type: 'string', short: 't' },
        'new-token': { type: 'boolean', default: false },
        setup: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    stderr.write(`${err.message}\n`);
    return 2;
  }

  const { values } = parsed;
  if (values.help) {
    stdout.write(HELP);
    return 0;
  }

  let explicitPort;
  if (values.port !== undefined) {
    explicitPort = Number(values.port);
    if (!Number.isInteger(explicitPort) || explicitPort < 0 || explicitPort > 65535) {
      stderr.write(`Invalid --port: ${values.port}\n`);
      return 2;
    }
  }

  const setupStatus = getSetupStatusImpl({
    env,
    cwd,
    homeDir,
    file: onboardingFile,
    workspace: values.workspace,
    db: values.db,
    setup: values.setup,
  });

  const config = resolveWebConfig({
    workspace: setupStatus.workspaceValid ? setupStatus.workspace : null,
    explicitPort,
    explicitToken: values.token,
    newToken: values['new-token'],
    env,
  });

  const runtime = {
    db: null,
    api: null,
    stopWorker: async () => {},
    workspace: null,
    workerStarted: false,
  };

  const stopRuntime = async () => {
    const prevStop = runtime.stopWorker;
    runtime.stopWorker = async () => {};
    runtime.workerStarted = false;
    await prevStop();
    try {
      runtime.api?.shutdown?.();
    } catch {
      // ignore
    }
    runtime.api = null;
    if (runtime.db) {
      try {
        runtime.db.close();
      } catch {
        // ignore
      }
      runtime.db = null;
    }
    runtime.workspace = null;
  };

  const persistWorkspaceAccess = (ws, { port, token, usedFallbackPort }) => {
    if (!ws) return;
    const saved = readWebAccess(ws);
    const portToSave = !config.isExplicitPort && !usedFallbackPort ? port : saved.port;
    const tokenToSave = config.shouldPersistToken ? token : saved.token;
    if (portToSave !== saved.port || tokenToSave !== saved.token) {
      writeWebAccess(ws, { port: portToSave, token: tokenToSave });
    }
  };

  const startRuntime = async ({
    workspace: targetWs,
    dbPath: targetDbPath,
    serverPort,
    serverToken,
    usedFallbackPort = false,
  }) => {
    await stopRuntime();
    const db = openDbImpl(targetDbPath, { readonly: false });
    let api = null;
    let stopWorker = async () => {};
    try {
      api = await connectApiImpl({ db, workspace: targetWs });
      stopWorker = hostWorkerImpl({ db, workspace: targetWs });
    } catch (err) {
      try {
        api?.shutdown?.();
      } catch {
        // ignore
      }
      try {
        db.close();
      } catch {
        // ignore
      }
      throw err;
    }

    runtime.db = db;
    runtime.api = api;
    runtime.stopWorker = typeof stopWorker === 'function' ? stopWorker : async () => {};
    runtime.workspace = targetWs;
    crashWorkspace = targetWs;
    runtime.workerStarted = true;

    if (serverPort && serverToken) {
      persistWorkspaceAccess(targetWs, {
        port: serverPort,
        token: serverToken,
        usedFallbackPort,
      });
    }

    return {
      db,
      workspace: targetWs,
      api,
      workerStarted: true,
    };
  };

  const fallbackRef = { used: false };
  let web = null;

  try {
    if (!setupStatus.needsSetup) {
      await startRuntime({
        workspace: setupStatus.workspace,
        dbPath: setupStatus.dbPath,
      });
    }

    const started = await startWithFallback({
      runWebImpl,
      stderr,
      fallbackRef,
      db: runtime.db,
      workspace: setupStatus.needsSetup ? setupStatus.workspace : runtime.workspace,
      api: runtime.api,
      port: config.port,
      token: config.token,
      isExplicitPort: config.isExplicitPort,
      env,
      cwd,
      homeDir,
      onboardingFile,
      cliWorkspace: values.workspace ? resolve(cwd, values.workspace) : undefined,
      cliDb: values.db ? resolve(cwd, values.db) : undefined,
      setup: values.setup,
      allowedRoots: deps.allowedRoots,
      agentTimeoutMs: deps.agentTimeoutMs,
      agentMaxOutputBytes: deps.agentMaxOutputBytes,
      agentSpawn: deps.agentSpawn,
      codexOptions: deps.codexOptions,
      getSetupStatusImpl,
      initializeWorkspaceImpl: deps.initializeWorkspace,
      checkAgentReadinessImpl: deps.checkAgentReadiness,
      saveOnboardingImpl: deps.saveOnboarding,
      onComplete: async ({ workspace: ws, dbPath: dbFile, server }) =>
        startRuntime({
          workspace: ws,
          dbPath: dbFile,
          serverPort: server?.port,
          serverToken: server?.token,
          usedFallbackPort: fallbackRef.used,
        }),
    });

    web = started.web;

    if (!setupStatus.needsSetup && runtime.workspace) {
      persistWorkspaceAccess(runtime.workspace, {
        port: web.port,
        token: web.token,
        usedFallbackPort: started.usedFallbackPort,
      });
    }

    const modeLabel = setupStatus.needsSetup
      ? 'setup required'
      : runtime.api?.isStandalone === false
        ? 'via Relie Desktop'
        : 'standalone';
    stdout.write(`relie-web is running (${modeLabel}).\n`);
    stdout.write(`App:  ${web.url}/\n`);
    stdout.write(`Open: ${web.loginUrl}\n`);
    stdout.write('Press Ctrl+C to stop.\n');

    await deps.onReady?.({
      web,
      setupRequired: setupStatus.needsSetup,
      setupStatus,
      config,
      getRuntime: () => ({ ...runtime }),
    });

    await waitForShutdown(deps.signal);
    stdout.write('Stopping...\n');
    return 0;
  } finally {
    if (web) {
      await web.close();
    }
    await stopRuntime();
  }
}

function isMainEntry() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(entry)).href === import.meta.url;
  }
}

if (isMainEntry()) {
  installCrashHandlers();
  process.exitCode = await main();
}

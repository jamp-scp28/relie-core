import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  checkPipe,
  COMPUTER_USE_PLUGIN_NAME,
  parseCodexDeskConfig,
  probeDesk,
} from '../src/infra/desk-probe.mjs';

function makeFakeSocket(behavior) {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.destroy = () => {
    socket.destroyed = true;
  };
  if (behavior === 'connect') {
    queueMicrotask(() => socket.emit('connect'));
  } else if (behavior === 'error') {
    queueMicrotask(() =>
      socket.emit('error', Object.assign(new Error('pipe missing'), { code: 'ENOENT' })),
    );
  }
  // 'hang' intentionally emits nothing so timeout triggers.
  return socket;
}

const SAMPLE_CONFIG = `
model = "gpt-6.3-astra"

[plugins."computer-use@openai-bundled"]
enabled = true

[plugins."browser@openai-bundled"]
enabled = true

[mcp_servers.node_repl]
args = []
command = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\resources\\cua_node\\bin\\node_repl.exe'
startup_timeout_sec = 120

[mcp_servers.node_repl.env]
SKY_CUA_NATIVE_PIPE = "1"
SKY_CUA_NATIVE_PIPE_DIRECTORY = '\\\\.\\pipe\\codex-computer-use-test-1234'
API_KEY = "super-secret-should-not-leak"

[mcp_servers.other]
command = "npx"
`;

describe('infra/desk-probe', () => {
  it('parses computer-use plugin and node_repl sections without leaking unrelated env secrets', () => {
    const parsed = parseCodexDeskConfig(SAMPLE_CONFIG);
    assert.deepEqual(parsed.plugin, {
      name: COMPUTER_USE_PLUGIN_NAME,
      present: true,
      enabled: true,
    });
    assert.deepEqual(parsed.nodeRepl, {
      present: true,
      command:
        'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\resources\\cua_node\\bin\\node_repl.exe',
      skyNativePipe: true,
      pipeDirectory: '\\\\.\\pipe\\codex-computer-use-test-1234',
    });
    assert.ok(!JSON.stringify(parsed).includes('super-secret-should-not-leak'));
  });

  it('handles double-quoted pipe paths, inline comments, and disabled plugins', () => {
    const raw = `
[plugins.'computer-use@openai-bundled']
enabled = false # turned off

[mcp_servers.node_repl]
command = "C:\\\\tools\\\\node_repl.exe" # note

[mcp_servers.node_repl.env]
SKY_CUA_NATIVE_PIPE = "0"
SKY_CUA_NATIVE_PIPE_DIRECTORY = "\\\\\\\\.\\\\pipe\\\\desk-double"
`;
    const parsed = parseCodexDeskConfig(raw);
    assert.equal(parsed.plugin.present, true);
    assert.equal(parsed.plugin.enabled, false);
    assert.equal(parsed.nodeRepl.present, true);
    assert.equal(parsed.nodeRepl.command, 'C:\\tools\\node_repl.exe');
    assert.equal(parsed.nodeRepl.skyNativePipe, false);
    assert.equal(parsed.nodeRepl.pipeDirectory, '\\\\.\\pipe\\desk-double');
  });

  it('checkPipe handles missing, reachable, unreachable, timeout, and sync throws cleanly', async () => {
    const missing = await checkPipe(null);
    assert.deepEqual(missing, { path: null, reachable: false, status: 'missing', error: null });

    const sockets = [];
    const reachable = await checkPipe('\\\\.\\pipe\\ok', {
      connect: (p) => {
        const s = makeFakeSocket('connect');
        sockets.push({ p, s });
        return s;
      },
    });
    assert.deepEqual(reachable, {
      path: '\\\\.\\pipe\\ok',
      reachable: true,
      status: 'reachable',
      error: null,
    });
    assert.equal(sockets[0].p, '\\\\.\\pipe\\ok');
    assert.equal(sockets[0].s.destroyed, true);

    const errSock = makeFakeSocket('error');
    const unreachable = await checkPipe('\\\\.\\pipe\\nope', {
      connect: () => errSock,
    });
    assert.deepEqual(unreachable, {
      path: '\\\\.\\pipe\\nope',
      reachable: false,
      status: 'unreachable',
      error: 'ENOENT',
    });
    assert.equal(errSock.destroyed, true);

    const hangSock = makeFakeSocket('hang');
    const timedOut = await checkPipe('\\\\.\\pipe\\hang', {
      timeoutMs: 25,
      connect: () => hangSock,
    });
    assert.deepEqual(timedOut, {
      path: '\\\\.\\pipe\\hang',
      reachable: false,
      status: 'timeout',
      error: 'ETIMEDOUT',
    });
    assert.equal(hangSock.destroyed, true);

    const syncErr = await checkPipe('\\\\.\\pipe\\boom', {
      connect: () => {
        throw Object.assign(new Error('bad'), { code: 'EINVAL' });
      },
    });
    assert.equal(syncErr.reachable, false);
    assert.equal(syncErr.status, 'unreachable');
    assert.equal(syncErr.error, 'EINVAL');
  });

  it('probeDesk reuses CODEX_HOME resolution and reports ready when plugin, node_repl, and pipe are healthy', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'relie-desk-probe-'));
    try {
      const codexHome = join(tmp, '.codex');
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, 'config.toml'), SAMPLE_CONFIG, 'utf8');

      // Explicit codexHome
      const explicit = await probeDesk({
        codexHome,
        connect: () => makeFakeSocket('connect'),
      });
      assert.equal(explicit.configFound, true);
      assert.equal(explicit.plugin.enabled, true);
      assert.equal(explicit.nodeRepl.present, true);
      assert.equal(explicit.pipe.reachable, true);
      assert.deepEqual(explicit.engine.codex, {
        configured: true,
        available: true,
        reason: 'ready',
      });
      assert.equal(explicit.ready, true);
      assert.ok(!JSON.stringify(explicit).includes('super-secret-should-not-leak'));

      // env.CODEX_HOME resolution via codex-config.mjs
      const viaEnv = await probeDesk({
        env: { CODEX_HOME: codexHome },
        connect: () => makeFakeSocket('error'),
      });
      assert.equal(viaEnv.codexHome, codexHome);
      assert.equal(viaEnv.engine.codex.configured, true);
      assert.equal(viaEnv.engine.codex.available, false);
      assert.equal(viaEnv.engine.codex.reason, 'pipe_unreachable');
      assert.equal(viaEnv.ready, false);

      // homeDir/.codex fallback via codex-config.mjs
      const viaHome = await probeDesk({
        env: {},
        homeDir: tmp,
        connect: () => makeFakeSocket('connect'),
      });
      assert.equal(viaHome.codexHome, codexHome);
      assert.equal(viaHome.ready, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('probeDesk reports config_missing, plugin_disabled, node_repl_missing, and pipe_missing reasons', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'relie-desk-reasons-'));
    try {
      const missing = await probeDesk({ codexHome: join(tmp, 'does-not-exist') });
      assert.equal(missing.configFound, false);
      assert.equal(missing.engine.codex.reason, 'config_missing');
      assert.equal(missing.ready, false);

      const disabledHome = join(tmp, 'disabled');
      mkdirSync(disabledHome, { recursive: true });
      writeFileSync(
        join(disabledHome, 'config.toml'),
        `[plugins."computer-use@openai-bundled"]\nenabled = false\n`,
        'utf8',
      );
      const disabled = await probeDesk({ codexHome: disabledHome });
      assert.equal(disabled.engine.codex.reason, 'plugin_disabled');

      const noReplHome = join(tmp, 'norepl');
      mkdirSync(noReplHome, { recursive: true });
      writeFileSync(
        join(noReplHome, 'config.toml'),
        `[plugins."computer-use@openai-bundled"]\nenabled = true\n`,
        'utf8',
      );
      const noRepl = await probeDesk({ codexHome: noReplHome });
      assert.equal(noRepl.engine.codex.reason, 'node_repl_missing');

      const noPipeHome = join(tmp, 'nopipe');
      mkdirSync(noPipeHome, { recursive: true });
      writeFileSync(
        join(noPipeHome, 'config.toml'),
        `[plugins."computer-use@openai-bundled"]\nenabled = true\n[mcp_servers.node_repl]\ncommand = "node_repl.exe"\n`,
        'utf8',
      );
      const noPipe = await probeDesk({ codexHome: noPipeHome });
      assert.equal(noPipe.engine.codex.reason, 'pipe_missing');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

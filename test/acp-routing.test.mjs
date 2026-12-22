import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';

import { extractWavePlan } from '../src/domain/batch-plan.mjs';
import { renderConfigView } from '../src/app/views/config.mjs';
import { fieldsFor, saveItem } from '../ui/config-actions.mjs';
import { buildComposerModels, buildModelsMap, listEngineIds, modelSettingKey } from '../src/domain/engines.mjs';
import { buildSettingsItems, readProviderSecrets, writeProviderSecrets, writeWorkspaceSettings } from '../src/infra/settings.mjs';
import { createBatchRunner } from '../src/infra/batch-runner.mjs';
import { getBatch } from '../src/infra/db/batches.mjs';
import { createSession, getSession, getTurns } from '../src/infra/db/sessions.mjs';
import { createAcpClient } from '../src/infra/acp-client.mjs';
import { ensureClaudeAcpInstalled } from '../src/infra/acp-deps.mjs';
import { readMcpServers, resolveMcpConfigPath } from '../src/infra/mcp-config.mjs';
import { clearCooldowns, markEngineCooldown, readQuotaSnapshot, selectRouteForTask } from '../src/infra/quota-router.mjs';
import { buildTurnNote, NEXT_STEPS_RULE, relieCliCommand, WAVE_PLAN_RULE } from '../src/app/turn-note.mjs';
import { buildBatchWakePrompt, formatTaskCommitMessage, proposeBranchName } from '../src/domain/batches.mjs';
import { parseCliArgs } from '../src/api/cli/args.mjs';
import { dispatchCommand } from '../src/api/cli/commands.mjs';
import { buildAcpCommand, buildClaudePreToolUseCommand, createRunner } from '../src/infra/runner.mjs';
import { RELIE_BIN } from '../src/app/windows.mjs';
import { readActivity } from '../src/infra/activity.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeFakeAcpSpawn(responder) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      queueMicrotask(() => child.emit('close', 0));
      return true;
    };

    let buf = '';
    child.stdin.on('data', (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        responder(msg, (reply) => child.stdout.write(`${JSON.stringify(reply)}\n`), child);
      }
    });

    calls.push({ cmd, args, opts, child });
    return child;
  };
  return { spawn, calls };
}

describe('infra/mcp-config', () => {
  it('resolves .mcp.json from repoRoot when cwd is an isolated worktree without .mcp.json', () => {
    const root = mkdtempSync(join(tmpdir(), 'relie-mcp-wt-'));
    const worktree = join(root, 'wt-1');
    const repoRoot = join(root, 'repo');
    mkdirSync(worktree, { recursive: true });
    mkdirSync(repoRoot, { recursive: true });
    const mcpFile = join(repoRoot, '.mcp.json');
    writeFileSync(
      mcpFile,
      JSON.stringify({
        mcpServers: {
          docs: { type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer x' } },
          local: { command: 'node', args: ['server.mjs'], env: { FOO: 'bar' } },
        },
      }),
    );

    try {
      const resolved = resolveMcpConfigPath({ cwd: worktree, repoRoot, workspace: root });
      assert.equal(resolved, mcpFile);
      const servers = readMcpServers(resolved);
      assert.equal(servers.length, 2);
      assert.deepEqual(servers[0], {
        name: 'docs',
        type: 'http',
        url: 'https://mcp.example.com',
        headers: [{ name: 'Authorization', value: 'Bearer x' }],
      });
      assert.deepEqual(servers[1], {
        name: 'local',
        command: 'node',
        args: ['server.mjs'],
        env: [{ name: 'FOO', value: 'bar' }],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('infra/acp-client + agy/claude ACP runner', () => {
  it('resolves claude ACP purely through node.exe when RELIE_CLAUDE_ACP_ENTRY is set', () => {
    const spec = buildAcpCommand('claude', {
      env: { RELIE_CLAUDE_ACP_ENTRY: 'C:\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js' },
    });
    assert.equal(spec.cmd, process.execPath);
    assert.deepEqual(spec.args, ['C:\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js']);
  });

  it('drives agy acp initialize, session/new with mcpServers, set_config_option, permission, and streaming', async () => {
    const root = mkdtempSync(join(tmpdir(), 'relie-acp-'));
    const repoRoot = join(root, 'repo');
    const wt = join(root, 'wt');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(
      join(repoRoot, '.mcp.json'),
      JSON.stringify({ mcpServers: { search: { command: 'node', args: ['mcp.mjs'] } } }),
    );

    try {
      const db = createFixture();
      createSession(db, { id: 's-acp-1', title: 'Agy ACP', engine: 'agy' });
      const seenMethods = [];
      let sawMcpServers = [];

      const { spawn, calls } = makeFakeAcpSpawn((msg, send) => {
        if (msg.method) seenMethods.push(msg.method);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          sawMcpServers = msg.params?.mcpServers ?? [];
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-42' } });
        } else if (msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
        } else if (msg.method === 'session/prompt') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-sess-42',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-1',
                title: 'Edit README.md',
                kind: 'edit',
                locations: [{ path: 'README.md' }],
              },
            },
          });
          send({
            jsonrpc: '2.0',
            id: 999,
            method: 'session/request_permission',
            params: {
              sessionId: 'acp-sess-42',
              toolCall: { toolCallId: 'tc-1', title: 'Read file', rawInput: { path: 'README.md' } },
              options: [{ optionId: 'allow_once', kind: 'allow_once' }],
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-sess-42',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-1',
                title: 'Edit README.md',
                status: 'completed',
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-sess-42',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Refactored via ACP.' } },
            },
          });
          setTimeout(() => {
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }, 25);
        }
      });

      const { readActivity } = await import('../src/infra/activity.mjs');
      let sawWaitingActivity = null;
      const runner = createRunner({
        db,
        workspace: root,
        spawn,
        env: {},
        onPermissionRequest: async () => {
          sawWaitingActivity = readActivity(root, 's-acp-1');
          return { allow: true };
        },
      });

      const res = await runner.send('s-acp-1', 'Run refactor', {
        transport: 'acp',
        cwd: wt,
        repoRoot,
        model: 'gemini-3-flash',
        effort: 'high',
      });

      assert.ok(sawWaitingActivity, 'ACP writes live activity while awaiting permission');
      assert.equal(sawWaitingActivity.waiting, 'Waiting for approval: Read file');
      assert.deepEqual(sawWaitingActivity.bullets, ['Edit README.md']);
      assert.deepEqual(sawWaitingActivity.filesChanged, ['README.md']);
      assert.ok(sawWaitingActivity.logs.some((l) => l.includes('▸ Edit README.md')));
      assert.ok(sawWaitingActivity.logs.some((l) => l.includes('⏳ Waiting for approval: Read file')));
      assert.equal(readActivity(root, 's-acp-1'), null, 'ACP clears activity after turn completes');

      assert.equal(res.status, 'idle');
      assert.equal(res.cliId, 'acp-sess-42');
      assert.equal(calls[0].cmd, 'agy');
      assert.deepEqual(calls[0].args, ['acp']);
      assert.equal(calls[0].opts.cwd, wt);
      assert.deepEqual(seenMethods, [
        'initialize',
        'session/new',
        'session/set_config_option',
        'session/set_config_option',
        'session/prompt',
      ]);
      assert.equal(sawMcpServers.length, 1);
      assert.equal(sawMcpServers[0].name, 'search');
      assert.equal(getSession(db, 's-acp-1').cliId, 'acp-sess-42');
      const turns = getTurns(db, 's-acp-1');
      assert.equal(turns.at(-1).text, 'Refactored via ACP.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('aligns ACP permissionMode for deepseek and agy (including agy bypassPermissions)', async () => {
    const db = createFixture();
    createSession(db, { id: 's-ds-mode', title: 'DeepSeek Mode', engine: 'deepseek' });
    createSession(db, { id: 's-agy-edit', title: 'Agy AcceptEdits', engine: 'agy' });
    createSession(db, { id: 's-agy-bypass', title: 'Agy Bypass', engine: 'agy' });

    const setModes = [];
    const { spawn, calls } = makeFakeAcpSpawn((msg, send) => {
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: `sess-${calls.length}`,
            configOptions: [{ id: 'mode', category: 'mode', type: 'select' }],
          },
        });
      } else if (msg.method === 'session/set_config_option') {
        setModes.push({ callIndex: calls.length - 1, configId: msg.params?.configId, value: msg.params?.value });
        send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
      } else if (msg.method === 'session/prompt') {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
    });

    const runner = createRunner({
      db,
      spawn,
      env: { RELIE_CLAUDE_ACP_ENTRY: '/fake/claude-acp.mjs' },
      allowBypass: true,
    });

    await runner.send('s-ds-mode', 'Hello', { permissionMode: 'acceptEdits' });
    await runner.send('s-agy-edit', 'Edit', { transport: 'acp', permissionMode: 'acceptEdits' });
    await runner.send('s-agy-bypass', 'Bypass', { transport: 'acp', permissionMode: 'bypassPermissions' });

    assert.deepEqual(setModes, [
      { callIndex: 0, configId: 'mode', value: 'acceptEdits' },
      { callIndex: 1, configId: 'mode', value: 'accept-edits' },
    ]);
    assert.deepEqual(calls[1].args, ['acp']);
    assert.deepEqual(calls[2].args, ['acp', '--dangerously-skip-permissions']);
  });

  it('passes Claude PreToolUse settings via _meta.claudeCode.options.extraArgs.settings on ACP session/new and session/load while preserving MCP, Chrome, and other engines', async () => {
    const root = mkdtempSync(join(tmpdir(), 'relie acp hook '));
    const repoRoot = join(root, 'repo');
    const wt = join(root, 'wt');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(
      join(repoRoot, '.mcp.json'),
      JSON.stringify({ mcpServers: { search: { command: 'node', args: ['mcp.mjs'] } } }),
    );
    const db = createFixture();

    try {
      createSession(db, { id: 's-claude-acp', title: 'Claude ACP Hook', engine: 'claude' });
      createSession(db, { id: 's-agy-acp-keep', title: 'Agy ACP Keep', engine: 'agy' });
      createSession(db, { id: 's-ds-acp-keep', title: 'DeepSeek ACP Keep', engine: 'deepseek' });

      const seenSessions = [];
      const { spawn, calls } = makeFakeAcpSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          seenSessions.push({ method: 'session/new', params: msg.params });
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `acp-sess-${seenSessions.length}` } });
        } else if (msg.method === 'session/load') {
          seenSessions.push({ method: 'session/load', params: msg.params });
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } });
        } else if (msg.method === 'session/prompt') {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });

      const runner = createRunner({
        db,
        workspace: root,
        spawn,
        env: { RELIE_CLAUDE_ACP_ENTRY: '/fake/claude-acp.mjs' },
        acpIdleTtlMs: 0,
      });

      // Turn 1 (session/new): Claude ACP with chrome + MCP + dirs
      await runner.send('s-claude-acp', 'Turn 1', {
        transport: 'acp',
        cwd: wt,
        repoRoot,
        dirs: [repoRoot],
        chrome: true,
      });

      // Turn 2 (session/load): cold resume because acpIdleTtlMs=0 evicted the pooled client
      await runner.send('s-claude-acp', 'Turn 2', {
        transport: 'acp',
        cwd: wt,
        repoRoot,
        chrome: true,
      });

      // Other engines: agy and deepseek must not receive claudeCode.options.extraArgs.settings
      await runner.send('s-agy-acp-keep', 'Agy turn', { transport: 'acp', cwd: wt, repoRoot });
      await runner.send('s-ds-acp-keep', 'DeepSeek turn', { cwd: wt, repoRoot });

      assert.equal(calls[0].opts.env.RELIE_SESSION_ID, 's-claude-acp');
      assert.equal(calls[1].opts.env.RELIE_SESSION_ID, 's-claude-acp');

      const expectedHookCmd = buildClaudePreToolUseCommand({ workspace: root });
      assert.equal(
        expectedHookCmd,
        `"${resolve(process.execPath)}" "${resolve(RELIE_BIN)}" hook --engine claude --workspace "${resolve(root)}"`,
      );

      // Verify session/new for Claude
      const newCall = seenSessions[0];
      assert.equal(newCall.method, 'session/new');
      assert.deepEqual(newCall.params._meta?.dirs, [repoRoot]);
      assert.equal(newCall.params.mcpServers?.length, 1);
      assert.equal(newCall.params.mcpServers[0].name, 'search');
      assert.equal(newCall.params._meta?.claudeCode?.options?.extraArgs?.chrome, null);
      const newSettings = JSON.parse(newCall.params._meta?.claudeCode?.options?.extraArgs?.settings);
      assert.equal(newSettings.env?.RELIE_SESSION_ID, 's-claude-acp');
      assert.equal(newSettings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command, expectedHookCmd);
      assert.deepEqual(newSettings.allowedMcpServers.at(-1), { serverCommand: ['node', 'mcp.mjs'] });

      // Verify session/load for Claude
      const loadCall = seenSessions[1];
      assert.equal(loadCall.method, 'session/load');
      assert.equal(loadCall.params.sessionId, 'acp-sess-1');
      assert.equal(loadCall.params.mcpServers?.length, 1);
      assert.equal(loadCall.params._meta?.claudeCode?.options?.extraArgs?.chrome, null);
      const loadSettings = JSON.parse(loadCall.params._meta?.claudeCode?.options?.extraArgs?.settings);
      assert.equal(loadSettings.env?.RELIE_SESSION_ID, 's-claude-acp');
      assert.equal(loadSettings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command, expectedHookCmd);
      assert.deepEqual(loadSettings.allowedMcpServers.at(-1), { serverCommand: ['node', 'mcp.mjs'] });

      // Verify agy and deepseek do not get claudeCode.options.extraArgs.settings
      assert.equal(seenSessions[2].params._meta?.claudeCode, undefined);
      assert.equal(seenSessions[3].params._meta?.claudeCode, undefined);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('infra/quota-router', () => {
  it('selects claude/agy tiers and falls back when primary engine quota is exhausted', () => {
    const db = createFixture();
    const now = 2_000_000;
    db.prepare(
      `INSERT INTO usage_limits (engine, pool, win, remaining, status, resets_at, models, updated_at)
       VALUES ('claude', 'default', '5h', 0, 'exhausted', ?1, '[]', ?2)`,
    ).run(now + 3600, now);

    const snap = readQuotaSnapshot(db, now);
    assert.equal(snap.claude.exhausted, true);

    const searchRoute = selectRouteForTask({ db, task: { role: 'search' }, nowSec: now });
    assert.equal(searchRoute.engine, 'agy');

    const planRoute = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
    assert.equal(planRoute.engine, 'agy');
    assert.equal(planRoute.fallbackUsed, true);
    assert.equal(planRoute.reason, 'quota_fallback:claude->agy');
  });
});

describe('domain/batch-plan JSON + batch-runner recovery', () => {
  it('parses <wave-plan> JSON with engine, model, and role before Markdown fallback', () => {
    const reply = `Here is the plan:
<wave-plan>
[
  { "wave": 1, "task": "Map auth routes", "role": "search", "engine": "agy", "model": "gemini-3-flash", "ownedFiles": ["src/auth.mjs"] },
  { "wave": 2, "task": "Refactor handler", "role": "plan", "ownedFiles": ["src/handler.mjs"] }
]
</wave-plan>`;
    const rows = extractWavePlan(reply);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].engine, 'agy');
    assert.equal(rows[0].model, 'gemini-3-flash');
    assert.equal(rows[0].role, 'search');
  });

  it('reconciles orphaned running tasks on recoverBatches()', () => {
    const db = createFixture();
    const now = new Date().toISOString();
    const bid = Number(
      db
        .prepare(
          `INSERT INTO batches (source_session_id, title, status, created_at, updated_at)
           VALUES ('standalone', 'Restarted batch', 'running', ?1, ?1)`,
        )
        .run(now).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO batch_tasks (batch_id, ord, wave, title, prompt, status, session_id, created_at, updated_at)
       VALUES (?1, 0, 1, 'Orphaned task', 'do work', 'running', 'dead-sess', ?2, ?2)`,
    ).run(bid, now);

    const runner = { send: async () => ({ status: 'idle' }), stop: () => true, sessionIds: () => [] };
    const br = createBatchRunner({ db, runner });
    const touched = br.recoverBatches();
    assert.deepEqual(touched, [bid]);

    const batch = getBatch(db, bid);
    assert.equal(batch.status, 'blocked');
    assert.equal(batch.tasks[0].status, 'failed');
    assert.match(batch.tasks[0].error, /process restart/i);
  });
});

describe('infra/acp-deps + deepseek-acp', () => {
  it('auto-installs claude-agent-acp with node + npm-cli --ignore-scripts when missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relie-acp-deps-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'test', private: true }));
    let spawnArgs = null;
    try {
      const result = ensureClaudeAcpInstalled({
        acpDir: dir,
        env: {},
        spawnSyncFn: (cmd, args, opts) => {
          spawnArgs = { cmd, args, opts };
          const target = join(dir, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist');
          mkdirSync(target, { recursive: true });
          writeFileSync(join(target, 'index.js'), 'export {};\n');
          return { status: 0 };
        },
      });
      assert.ok(result && result.endsWith('index.js'));
      assert.equal(spawnArgs.cmd, process.execPath);
      assert.ok(spawnArgs.args.includes('--ignore-scripts'));
      assert.equal(spawnArgs.opts.shell, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes deepseek through claude-agent-acp on node.exe', () => {
    const spec = buildAcpCommand('deepseek', { env: { RELIE_CLAUDE_ACP_ENTRY: '/fake/claude-acp.mjs' } });
    assert.equal(spec.cmd, process.execPath);
    assert.equal(spec.args[0], '/fake/claude-acp.mjs');
  });

  it('spawns deepseek-acp.mjs directly on node.exe and completes initialize + session/new + set_config_option', async () => {
    const acp = createAcpClient({ cmd: process.execPath, args: [join(process.cwd(), 'src/infra/deepseek-acp.mjs')] });
    try {
      const init = await acp.initialize();
      assert.equal(init.agentInfo.name, 'relie-deepseek-acp');
      const sess = await acp.newSession({ cwd: process.cwd() });
      assert.ok(sess.sessionId.startsWith('ds-'));
      const cfg = await acp.setConfigOption({ sessionId: sess.sessionId, configId: 'model', value: 'deepseek-v4-pro' });
      assert.equal(cfg.configOptions[0].currentValue, 'deepseek-v4-pro');
      const legacy = await acp.setConfigOption({ sessionId: sess.sessionId, configId: 'model', value: 'deepseek-reasoner' });
      assert.equal(legacy.configOptions[0].currentValue, 'deepseek-v4-flash');
    } finally {
      acp.close();
      await acp.exitPromise;
    }
  });
});

describe('domain/engines registry', () => {
  it('includes deepseek defaults and dynamically adds custom engines from models.json overrides', () => {
    const map = buildModelsMap({
      groq: [{ id: 'llama-3.3-70b', label: 'Llama 3.3 70B' }],
    });
    assert.ok(Array.isArray(map.claude));
    assert.ok(Array.isArray(map.agy));
    assert.equal(map.deepseek.length, 2);
    assert.deepEqual(map.groq, [{ id: 'llama-3.3-70b', label: 'Llama 3.3 70B' }]);
    assert.deepEqual(listEngineIds(map), ['claude', 'agy', 'codex', 'deepseek', 'groq']);
    assert.equal(modelSettingKey('deepseek'), 'deepseekModel');
    assert.equal(modelSettingKey('groq'), 'groqModel');

    const composerModels = buildComposerModels(map);
    assert.equal(composerModels.deepseek[0].id, '');
    assert.equal(composerModels.groq[0].id, '');
  });
});

describe('infra/settings + views/config ACP and DeepSeek secrets', () => {
  it('stores deepseekApiKey in secrets/providers.json, masks it in Config, and enables ACP via settings.json', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-cfg-acp-'));
    try {
      writeWorkspaceSettings(ws, { acpMode: 'on', deepseekModel: 'deepseek-v4-pro' });
      writeProviderSecrets(ws, { deepseekApiKey: 'sk-test-secret-9876' });

      assert.equal(readProviderSecrets(ws).deepseekApiKey, 'sk-test-secret-9876');
      const encRaw = readFileSync(join(ws, 'secrets', 'providers.enc.json'), 'utf8');
      assert.ok(!encRaw.includes('sk-test-secret-9876'), 'secret must be encrypted on disk');
      assert.equal(existsSync(join(ws, 'secrets', 'providers.json')), false, 'no plaintext providers.json');

      const items = buildSettingsItems(ws);
      const acpItem = items.find((i) => i.key === 'acpMode');
      const keyItem = items.find((i) => i.key === 'deepseekApiKey');
      assert.equal(acpItem.value, 'on');
      assert.equal(keyItem.value, 'sk-t•••9876');

      const fields = fieldsFor('settings', keyItem);
      assert.equal(fields[0].value, '', 'secret edit field must start empty');
      saveItem({ workspace: ws }, 'settings', keyItem, { deepseekApiKey: 'sk-ui-saved-1111' });
      assert.equal(readProviderSecrets(ws).deepseekApiKey, 'sk-ui-saved-1111');
      writeProviderSecrets(ws, { deepseekApiKey: 'sk-test-secret-9876' });

      const rendered = renderConfigView({ section: 'settings', settings: items });
      assert.ok(rendered.includes('ACP transport: on'));
      assert.ok(rendered.includes('DeepSeek model: deepseek-v4-pro'));
      assert.ok(rendered.includes('DeepSeek API key: sk-t•••9876'));
      assert.ok(!rendered.includes('sk-test-secret-9876'));

      const db = createFixture();
      createSession(db, { id: 's-ws-acp', title: 'Workspace ACP', engine: 'agy' });
      const { spawn, calls } = makeFakeAcpSpawn((msg, send) => {
        if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-ws-1' } });
        else if (msg.method === 'session/prompt') send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
      const runner = createRunner({ db, workspace: ws, spawn, env: {} });
      const res = await runner.send('s-ws-acp', 'Ping');
      assert.equal(res.status, 'idle');
      assert.equal(calls[0].cmd, 'agy');
      assert.deepEqual(calls[0].args, ['acp']);
      assert.equal(calls[0].opts.env.DEEPSEEK_API_KEY, 'sk-test-secret-9876');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('Goal #151 handoff: turn-note rules, branch naming, ACP load clear, routing pairs, and delegate depth', () => {
  it('appends NEXT_STEPS_RULE and WAVE_PLAN_RULE only on /batch-plan turns, and always the full node bin/relie.mjs path', () => {
    const note = buildTurnNote({ prompt: '/batch-plan --auto Plan refactor', includeNextSteps: true });
    assert.ok(note.includes(NEXT_STEPS_RULE));
    assert.ok(note.includes(WAVE_PLAN_RULE));
    assert.ok(note.includes(relieCliCommand()));
    // Ordinary turns aren't nudged into next-steps or wave plans.
    const plain = buildTurnNote({ prompt: 'Plan refactor', includeNextSteps: true });
    assert.ok(!plain.includes(NEXT_STEPS_RULE));
    assert.ok(!plain.includes(WAVE_PLAN_RULE));
    assert.ok(plain.includes(relieCliCommand()));
  });

  it('proposes conventional branch names and commit messages without relie/ prefix', () => {
    assert.equal(
      proposeBranchName({ title: 'PRF-938 wholesale price refactor' }),
      'feature/PRF-938-wholesale-price-refactor',
    );
    assert.equal(
      proposeBranchName({ title: 'Fix login crash on PRF-12' }),
      'fix/PRF-12-login-crash-on',
    );
    assert.equal(
      proposeBranchName({ branch: 'feature/custom-name', title: 'Ignored' }),
      'feature/custom-name',
    );
    assert.equal(
      formatTaskCommitMessage({ title: 'update pricing service', integrationBranch: 'feature/PRF-938-wholesale-price' }),
      'feat(PRF-938): update pricing service',
    );
  });

  it('includes audit & patch instructions in completed wake prompt without merging into base', () => {
    const prompt = buildBatchWakePrompt({
      id: 7,
      title: 'PRF-938 wholesale price',
      status: 'completed',
      baseBranch: 'main',
      integrationBranch: 'feature/PRF-938-wholesale-price',
      integrationWorktree: '/wt/batch-7-int',
      tasks: [{ id: 1, wave: 1, title: 'Task 1', status: 'done' }],
    });
    assert.match(prompt, /Integration worktree: \/wt\/batch-7-int/);
    assert.match(prompt, /Audit and patch instructions:/);
    assert.match(prompt, /do NOT merge into main, do NOT push and do NOT open a PR/);
  });

  it('clears replayed session/load chunks before prompt so resumed ACP replies do not duplicate history', async () => {
    const db = createFixture();
    createSession(db, { id: 's-acp-resume', title: 'Resume ACP', engine: 'agy' });
    db.prepare('UPDATE sessions SET cli_id = ?1 WHERE id = ?2').run('existing-acp-1', 's-acp-resume');

    const { spawn } = makeFakeAcpSpawn((msg, send) => {
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/load') {
        // Simulate history replay chunks during session/load
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'existing-acp-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD HISTORY ' } },
          },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'existing-acp-1' } });
      } else if (msg.method === 'session/prompt') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'existing-acp-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'NEW REPLY' } },
          },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
    });

    const runner = createRunner({ db, spawn, env: {} });
    const res = await runner.send('s-acp-resume', 'Continue', { transport: 'acp' });
    assert.equal(res.status, 'idle');
    const lastTurn = getTurns(db, 's-acp-resume').at(-1);
    assert.equal(lastTurn.text, 'NEW REPLY');
  });

  it('routes matched (engine, model) pairs, treats stale quotas as unknown, honors cooldowns, and excludes deepseek from fallback', () => {
    clearCooldowns();
    const db = createFixture();
    const now = 3_000_000;
    // Stale exhausted row (2 hours old) should be treated as unknown, not exhausted
    db.prepare(
      `INSERT INTO usage_limits (engine, pool, win, remaining, status, resets_at, models, updated_at)
       VALUES ('claude', 'default', '5h', 0, 'exhausted', ?1, '[]', ?2)`,
    ).run(now + 3600, now - 7200);

    const staleRoute = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
    assert.equal(staleRoute.engine, 'claude');
    assert.equal(staleRoute.model, 'opus');
    assert.equal(staleRoute.fallbackUsed, false);

    // Cooldown forces fallback to matched agy model (never giving agy a Claude model from task)
    markEngineCooldown('claude', { durationMs: 60_000, nowMs: now * 1000 });
    const fallbackRoute = selectRouteForTask({ db, task: { role: 'plan' }, nowSec: now });
    assert.equal(fallbackRoute.engine, 'agy');
    assert.equal(fallbackRoute.model, 'claude-opus-5-5-medium');
    assert.equal(fallbackRoute.fallbackUsed, true);
    assert.notEqual(fallbackRoute.engine, 'deepseek');
    clearCooldowns();
  });

  it('enforces RELIE_DELEGATE_DEPTH limit of 1 on relie delegate', async () => {
    const db = createFixture();
    const parsed = parseCliArgs(['delegate', '--role', 'search', 'Find auth routes']);
    await assert.rejects(
      () => dispatchCommand(db, parsed, { env: { RELIE_DELEGATE_DEPTH: '1' } }),
      /Delegation depth limit/,
    );
  });
});

describe('runAcpTurn activity, replay suppression, and handshake timeouts', () => {
  it('emits startup stages, accumulates bullets and filesChanged on tool_call/tool_call_update, and surfaces agent_thought_chunk and stderr', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-act-'));
    try {
      createSession(db, { id: 's-acp-act', title: 'ACP Activity', engine: 'agy' });
      const seenStages = [];
      let midToolActivity = null;
      let afterUpdateActivity = null;
      let thoughtActivity = null;
      let stderrActivity = null;

      const { spawn } = makeFakeAcpSpawn((msg, send, child) => {
        if (msg.method === 'initialize') {
          seenStages.push(readActivity(ws, 's-acp-act')?.activeStep);
          child.stderr.write('warming up acp server\n');
          setTimeout(() => {
            stderrActivity = readActivity(ws, 's-acp-act');
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
          }, 15);
        } else if (msg.method === 'session/new') {
          seenStages.push(readActivity(ws, 's-acp-act')?.activeStep);
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-act-1' } });
        } else if (msg.method === 'session/prompt') {
          seenStages.push(readActivity(ws, 's-acp-act')?.activeStep);

          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-act-1',
              update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'planning...' } },
            },
          });
          thoughtActivity = readActivity(ws, 's-acp-act');

          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-act-1',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-1',
                title: 'Read src/a.mjs',
                kind: 'read',
                locations: [{ path: 'src/a.mjs' }],
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-act-1',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-2',
                title: 'Edit file',
                kind: 'edit',
              },
            },
          });
          midToolActivity = readActivity(ws, 's-acp-act');

          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-act-1',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-2',
                title: 'Edit src/b.mjs',
                status: 'completed',
                locations: [{ path: 'src/b.mjs' }],
                rawInput: { file_path: 'src/b.mjs' },
              },
            },
          });
          afterUpdateActivity = readActivity(ws, 's-acp-act');

          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-act-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } },
            },
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });

      const runner = createRunner({ db, workspace: ws, spawn, env: {} });
      const res = await runner.send('s-acp-act', 'Check files', { transport: 'acp' });
      assert.equal(res.status, 'idle');

      assert.deepEqual(seenStages, ['Initializing ACP…', 'Creating ACP session…', 'Sending prompt…']);
      assert.equal(stderrActivity?.waiting, 'warming up acp server');
      assert.equal(stderrActivity?.activeStep, 'warming up acp server');
      assert.equal(thoughtActivity?.activeStep, 'Thinking…');

      assert.deepEqual(midToolActivity?.bullets, ['Read src/a.mjs', 'Edit file']);
      assert.deepEqual(midToolActivity?.filesChanged, []);

      assert.equal(afterUpdateActivity?.activeStep, 'Edit src/b.mjs');
      assert.deepEqual(afterUpdateActivity?.bullets, ['Read src/a.mjs', 'Edit src/b.mjs']);
      assert.deepEqual(afterUpdateActivity?.filesChanged, ['src/b.mjs']);

      const finalAct = readActivity(ws, 's-acp-act');
      assert.equal(finalAct, null);
      assert.equal(getTurns(db, 's-acp-act').at(-1).text, 'Done!');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('suppresses session/load replay writes to sidecar activity and bullets', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-replay-'));
    try {
      createSession(db, { id: 's-acp-replay', title: 'Replay Suppress', engine: 'agy' });
      db.prepare('UPDATE sessions SET cli_id = ?1 WHERE id = ?2').run('existing-acp-2', 's-acp-replay');

      let duringLoadActivity = null;
      let duringPromptActivity = null;

      const { spawn } = makeFakeAcpSpawn((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/load') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'existing-acp-2',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'old-tc',
                title: 'Old edit',
                kind: 'edit',
                locations: [{ path: 'src/old.mjs' }],
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'existing-acp-2',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD TEXT' } },
            },
          });
          duringLoadActivity = readActivity(ws, 's-acp-replay');
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'existing-acp-2' } });
        } else if (msg.method === 'session/prompt') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'existing-acp-2',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FRESH' } },
            },
          });
          duringPromptActivity = readActivity(ws, 's-acp-replay');
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });

      const runner = createRunner({ db, workspace: ws, spawn, env: {} });
      const res = await runner.send('s-acp-replay', 'Continue', { transport: 'acp' });
      assert.equal(res.status, 'idle');

      assert.equal(duringLoadActivity?.activeStep, 'Resuming ACP session…');
      assert.equal(duringLoadActivity?.partialText ?? '', '');
      assert.deepEqual(duringLoadActivity?.bullets, []);
      assert.deepEqual(duringLoadActivity?.filesChanged, []);

      assert.equal(duringPromptActivity?.partialText, 'FRESH');
      assert.deepEqual(duringPromptActivity?.bullets, []);
      assert.deepEqual(duringPromptActivity?.filesChanged, []);
      assert.equal(getTurns(db, 's-acp-replay').at(-1).text, 'FRESH');
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('times out hung ACP handshake and records an error turn', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-timeout-'));
    try {
      createSession(db, { id: 's-acp-timeout', title: 'ACP Timeout', engine: 'agy' });

      // Never respond to initialize
      const { spawn } = makeFakeAcpSpawn(() => {});

      const runner = createRunner({ db, workspace: ws, spawn, env: {} });
      const res = await runner.send('s-acp-timeout', 'Hello', {
        transport: 'acp',
        handshakeTimeoutMs: 40,
      });

      assert.equal(res.status, 'error');
      assert.equal(readActivity(ws, 's-acp-timeout'), null);
      const lastTurn = getTurns(db, 's-acp-timeout').at(-1);
      assert.match(lastTurn.text, /\[error\].*handshake timed out during initialize/i);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('ACP client pooling, idle eviction, and clean shutdown', () => {
  it('reuses warm ACP client across turns for the same session and closes it on shutdown()', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-pool-warm-'));
    try {
      createSession(db, { id: 's-pool-warm', title: 'Pool Warm', engine: 'agy' });
      const methods = [];
      let closedCount = 0;

      const { spawn, calls } = makeFakeAcpSpawn((msg, send, child) => {
        if (!child._trackedClose) {
          child._trackedClose = true;
          child.on('close', () => {
            closedCount += 1;
          });
        }
        methods.push(msg.method);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-warm-1', configOptions: [{ id: 'mode' }] } });
        } else if (msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          const text = msg.params?.prompt?.[0]?.text ?? '';
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-warm-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Reply:${text}` } },
            },
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });

      const runner = createRunner({ db, workspace: ws, spawn, env: {}, acpIdleTtlMs: 60_000 });
      try {
        const res1 = await runner.send('s-pool-warm', 'First', { transport: 'acp', permissionMode: 'default' });
        assert.equal(res1.status, 'idle');
        assert.equal(calls.length, 1);
        assert.equal(closedCount, 0);

        const res2 = await runner.send('s-pool-warm', 'Second', { transport: 'acp', permissionMode: 'default' });
        assert.equal(res2.status, 'idle');
        assert.equal(calls.length, 1);
        assert.equal(closedCount, 0);

        assert.deepEqual(methods, [
          'initialize',
          'session/new',
          'session/set_config_option',
          'session/prompt',
          'session/prompt',
        ]);
        const turns = getTurns(db, 's-pool-warm');
        assert.equal(turns.at(-3).text, 'Reply:First');
        assert.equal(turns.at(-1).text, 'Reply:Second');
      } finally {
        runner.shutdown();
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(closedCount, 1);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('evicts idle ACP clients after acpIdleTtlMs and cold-starts with session/load on next turn', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-pool-ttl-'));
    try {
      createSession(db, { id: 's-pool-ttl', title: 'Pool TTL', engine: 'agy' });
      const methodsBySpawn = [];
      let closedCount = 0;

      const { spawn, calls } = makeFakeAcpSpawn((msg, send, child) => {
        if (!child._spawnIdx) {
          child._spawnIdx = calls.length;
          methodsBySpawn[child._spawnIdx - 1] = [];
          child.on('close', () => {
            closedCount += 1;
          });
        }
        methodsBySpawn[child._spawnIdx - 1].push(msg.method);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-ttl-1' } });
        } else if (msg.method === 'session/load') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-ttl-1' } });
        } else if (msg.method === 'session/prompt') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-ttl-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
            },
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });

      const runner = createRunner({ db, workspace: ws, spawn, env: {}, acpIdleTtlMs: 35 });
      try {
        await runner.send('s-pool-ttl', 'Turn 1', { transport: 'acp' });
        assert.equal(calls.length, 1);
        assert.equal(closedCount, 0);

        await new Promise((r) => setTimeout(r, 75));
        assert.equal(closedCount, 1);

        await runner.send('s-pool-ttl', 'Turn 2', { transport: 'acp' });
        assert.equal(calls.length, 2);
        assert.deepEqual(methodsBySpawn[0], ['initialize', 'session/new', 'session/prompt']);
        assert.deepEqual(methodsBySpawn[1], ['initialize', 'session/load', 'session/prompt']);
      } finally {
        runner.shutdown();
      }
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('evicts warm ACP client on stop(id) and respawns when spawn config changes', async () => {
    const db = createFixture();
    const ws = mkdtempSync(join(tmpdir(), 'relie-acp-pool-stop-'));
    try {
      createSession(db, { id: 's-pool-a', title: 'Pool A', engine: 'agy' });
      createSession(db, { id: 's-pool-b', title: 'Pool B', engine: 'agy' });
      let closedCount = 0;

      const { spawn, calls } = makeFakeAcpSpawn((msg, send, child) => {
        if (!child._trackedClose) {
          child._trackedClose = true;
          child.on('close', () => {
            closedCount += 1;
          });
        }
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new' || msg.method === 'session/load') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `acp-${calls.length}` } });
        } else if (msg.method === 'session/prompt') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: `acp-${calls.length}`,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
            },
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });

      const runner = createRunner({ db, workspace: ws, spawn, env: {}, acpIdleTtlMs: 60_000 });
      try {
        await runner.send('s-pool-a', 'Hello A', { transport: 'acp', permissionMode: 'default' });
        await runner.send('s-pool-b', 'Hello B', { transport: 'acp', permissionMode: 'default' });
        assert.equal(calls.length, 2);
        assert.equal(closedCount, 0);

        // stop(id) on an idle session closes its pooled ACP client without affecting other sessions
        assert.equal(runner.stop('s-pool-a'), false);
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(closedCount, 1);

        // Changing permissionMode to bypassPermissions changes agy spawn args -> evicts B and respawns
        await runner.send('s-pool-b', 'Bypass B', { transport: 'acp', permissionMode: 'bypassPermissions' });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(calls.length, 3);
        assert.equal(closedCount, 2);
      } finally {
        runner.shutdown();
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(closedCount, 3);
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

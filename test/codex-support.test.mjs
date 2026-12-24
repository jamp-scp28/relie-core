import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { handleHook } from '../src/api/cli/brain-commands.mjs';
import { executeCommand } from '../src/api/cli/config-commands.mjs';
import { parseArgs as parseConfigArgs } from '../src/api/cli/config-args.mjs';
import { planGoal } from '../src/app/autopilot.mjs';
import { runBrainHook } from '../src/app/brain.mjs';
import { resumeCommand } from '../src/app/resume.mjs';
import { formatHookOutput, normalizeHookEngine, normalizeHookInput } from '../src/domain/brain/hooks.mjs';
import { DEFAULT_ENGINES, listEngineIds, modelSettingKey, normalizeEngineId, resolveEngine } from '../src/domain/engines.mjs';
import { parseActivityEvent, readActivity } from '../src/infra/activity.mjs';
import {
  buildCodexMcpConfigArgs,
  formatTomlString,
  formatTomlStringArray,
  readCodexModelsCache,
  resolveCodexBin,
} from '../src/infra/codex-config.mjs';
import { addBrainItem, ensureBrainSchema } from '../src/infra/db/brain.mjs';
import { createSession, getSession, getTurns } from '../src/infra/db/sessions.mjs';
import { buildCodexArgs, buildRunnerCommand, createRunner } from '../src/infra/runner.mjs';
import {
  buildSettingsItems,
  getConfigurableSettings,
  normalizeCodexReasoningEffort,
  readWorkspaceCodexReasoningEffort,
  readWorkspacePermissionMode,
  writeWorkspaceSettings,
} from '../src/infra/settings.mjs';
import { createStandaloneApi, loadWorkspaceModels } from '../src/infra/standalone-api.mjs';
import { saveItem } from '../src/app/config-actions.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdinData = [];
  child.stdinEnded = false;
  child.stdin = {
    write: (chunk) => {
      child.stdinData.push(String(chunk));
    },
    end: (chunk) => {
      if (chunk !== undefined) child.stdinData.push(String(chunk));
      child.stdinEnded = true;
    },
  };
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

describe('infra/codex-config discovery, models cache, and MCP translation', () => {
  it('resolves codex binary via RELIE_CODEX_BIN, PATH, config.toml, WindowsApps, or fallback', () => {
    assert.equal(resolveCodexBin({ RELIE_CODEX_BIN: '/custom/codex' }), '/custom/codex');
    assert.equal(resolveCodexBin({ CODEX_CLI_PATH: '/env/codex' }), '/env/codex');

    const tmp = mkdtempSync(join(tmpdir(), 'relie-codex-bin-'));
    try {
      const pathDir = join(tmp, 'bin');
      mkdirSync(pathDir, { recursive: true });
      const onPath = join(pathDir, 'codex.exe');
      writeFileSync(onPath, '');
      assert.equal(
        resolveCodexBin({ PATH: pathDir }, { platform: 'win32', homeDir: tmp, windowsAppsDir: join(tmp, 'none') }),
        onPath,
      );

      const codexHome = join(tmp, '.codex');
      mkdirSync(codexHome, { recursive: true });
      const cfgBin = join(tmp, 'desktop-codex.exe');
      writeFileSync(cfgBin, '');
      writeFileSync(join(codexHome, 'config.toml'), `CODEX_CLI_PATH = '${cfgBin}'\n`, 'utf8');
      assert.equal(
        resolveCodexBin({ PATH: '' }, { platform: 'win32', homeDir: tmp, windowsAppsDir: join(tmp, 'none') }),
        cfgBin,
      );

      const appsDir = join(tmp, 'WindowsApps');
      const oldPkg = join(appsDir, 'OpenAI.Codex_1.0.0_x64__abc', 'app', 'resources');
      const newPkg = join(appsDir, 'OpenAI.Codex_2.0.0_x64__abc', 'app', 'resources');
      mkdirSync(oldPkg, { recursive: true });
      mkdirSync(newPkg, { recursive: true });
      writeFileSync(join(oldPkg, 'codex.exe'), '');
      writeFileSync(join(newPkg, 'codex.exe'), '');
      assert.equal(
        resolveCodexBin(
          { PATH: '', CODEX_HOME: join(tmp, 'empty-home') },
          { platform: 'win32', homeDir: tmp, windowsAppsDir: appsDir },
        ),
        join(newPkg, 'codex.exe'),
      );

      // Stale CODEX_CLI_PATH: fall back to a package root referenced elsewhere in config.toml.
      const staleHome = join(tmp, 'stale-home');
      mkdirSync(staleHome, { recursive: true });
      const notifyExe = join(appsDir, 'OpenAI.Codex_2.0.0_x64__abc', 'app', 'resources', 'cua', 'notify.exe');
      writeFileSync(
        join(staleHome, 'config.toml'),
        `notify = [ "${notifyExe.replace(/\\/g, '\\\\')}", "turn-ended" ]\n` +
          `CODEX_CLI_PATH = '${join(appsDir, 'OpenAI.Codex_0.9.0_x64__abc', 'app', 'resources', 'codex.exe')}'\n`,
        'utf8',
      );
      assert.equal(
        resolveCodexBin(
          { PATH: '', CODEX_HOME: staleHome },
          { platform: 'win32', homeDir: tmp, windowsAppsDir: join(tmp, 'none') },
        ),
        join(newPkg, 'codex.exe'),
      );

      // Fully stale config.toml after an MSIX update: the app execution aliases in
      // %LOCALAPPDATA%\Microsoft\WindowsApps point at the current package.
      const localApp = join(tmp, 'LocalApp');
      const aliasPkgDir = join(localApp, 'Microsoft', 'WindowsApps', 'OpenAI.Codex_abc');
      mkdirSync(aliasPkgDir, { recursive: true });
      const aliasPath = join(aliasPkgDir, 'codex-core-command-runner.exe');
      writeFileSync(aliasPath, '');
      const allStaleHome = join(tmp, 'all-stale-home');
      mkdirSync(allStaleHome, { recursive: true });
      writeFileSync(
        join(allStaleHome, 'config.toml'),
        `CODEX_CLI_PATH = '${join(appsDir, 'OpenAI.Codex_0.9.0_x64__abc', 'app', 'resources', 'codex.exe')}'\n`,
        'utf8',
      );
      const readlinkSync = (p) => {
        if (p === aliasPath) return join(appsDir, 'OpenAI.Codex_2.0.0_x64__abc', 'app', 'resources', 'codex-command-runner.exe');
        throw Object.assign(new Error('not a link'), { code: 'EINVAL' });
      };
      assert.equal(
        resolveCodexBin(
          { PATH: '', CODEX_HOME: allStaleHome },
          { platform: 'win32', homeDir: tmp, windowsAppsDir: join(tmp, 'none'), localAppDataDir: localApp, readlinkSync },
        ),
        join(newPkg, 'codex.exe'),
      );

      // WindowsApps unreadable (EPERM for non-admins): use the Desktop sandbox copy,
      // but only when its codex-code-mode-host.exe sibling exists (a bare stale copy
      // fails every command with "executable not found").
      const sandboxHome = join(tmp, 'sandbox-home');
      mkdirSync(join(sandboxHome, '.sandbox-bin'), { recursive: true });
      const sandboxBin = join(sandboxHome, '.sandbox-bin', 'codex.exe');
      writeFileSync(sandboxBin, '');
      assert.equal(
        resolveCodexBin(
          { PATH: '', CODEX_HOME: sandboxHome },
          { platform: 'win32', homeDir: tmp, windowsAppsDir: join(tmp, 'none') },
        ),
        'codex',
      );
      writeFileSync(join(sandboxHome, '.sandbox-bin', 'codex-code-mode-host.exe'), '');
      assert.equal(
        resolveCodexBin(
          { PATH: '', CODEX_HOME: sandboxHome },
          { platform: 'win32', homeDir: tmp, windowsAppsDir: join(tmp, 'none') },
        ),
        sandboxBin,
      );

      assert.equal(
        resolveCodexBin(
          { PATH: '', CODEX_HOME: join(tmp, 'empty-home') },
          { platform: 'linux', homeDir: tmp, windowsAppsDir: join(tmp, 'none') },
        ),
        'codex',
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reads visible models from CODEX_HOME/models_cache.json and integrates with loadWorkspaceModels', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'relie-codex-models-'));
    try {
      const codexHome = join(tmp, '.codex');
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(
        join(codexHome, 'models_cache.json'),
        JSON.stringify({
          models: [
            { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list' },
            { slug: 'gpt-reserve', display_name: 'Hidden Model', visibility: 'hide' },
            { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list' },
          ],
        }),
        'utf8',
      );

      const cached = readCodexModelsCache({ env: { CODEX_HOME: codexHome } });
      assert.deepEqual(cached, [
        { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' },
        { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' },
      ]);

      const ws = join(tmp, 'ws');
      mkdirSync(ws, { recursive: true });
      const loaded = loadWorkspaceModels(ws, { readCodexModels: () => cached });
      assert.deepEqual(loaded.codex, cached);

      writeFileSync(
        join(ws, 'models.json'),
        JSON.stringify({ codex: [{ id: 'custom-gpt', label: 'Custom GPT' }] }),
        'utf8',
      );
      const overridden = loadWorkspaceModels(ws, { readCodexModels: () => cached });
      assert.deepEqual(overridden.codex, [{ id: 'custom-gpt', label: 'Custom GPT' }]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('translates workspace .mcp.json into Codex -c mcp_servers.* overrides', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'relie-codex-mcp-'));
    try {
      const mcpPath = join(tmp, '.mcp.json');
      writeFileSync(
        mcpPath,
        JSON.stringify({
          mcpServers: {
            remoteApi: {
              type: 'http',
              url: 'https://example.com/mcp',
              headers: { 'X-Api-Key': 'tok-123' },
            },
            localTool: {
              command: 'node',
              args: ['C:\\tools\\srv.mjs', '--port', '9000'],
              env: { MODE: 'prod' },
            },
          },
        }),
        'utf8',
      );
      const args = buildCodexMcpConfigArgs(mcpPath);
      assert.ok(args.includes('mcp_servers.remoteApi.url="https://example.com/mcp"'));
      assert.ok(args.includes('mcp_servers.remoteApi.http_headers={ X-Api-Key = "tok-123" }'));
      assert.ok(args.includes('mcp_servers.localTool.command="node"'));
      assert.ok(
        args.includes(`mcp_servers.localTool.args=${formatTomlStringArray(['C:\\tools\\srv.mjs', '--port', '9000'])}`),
      );
      assert.ok(args.includes('mcp_servers.localTool.env={ MODE = "prod" }'));
      assert.equal(formatTomlString('a"b\\c'), '"a\\"b\\\\c"');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('domain/engines + infra/settings for codex', () => {
  it('registers codex as a default engine and normalizes chatgpt/openai aliases', () => {
    assert.ok(DEFAULT_ENGINES.includes('codex'));
    assert.equal(normalizeEngineId('chatgpt'), 'codex');
    assert.equal(normalizeEngineId('OpenAI'), 'codex');
    assert.equal(resolveEngine('chatgpt'), 'codex');
    assert.equal(modelSettingKey('chatgpt'), 'codexModel');
    assert.equal(modelSettingKey('codex'), 'codexModel');
    assert.ok(listEngineIds().includes('codex'));
  });

  it('persists codexPermissionMode, codexModel, and codexReasoningEffort via settings, CLI, and config-actions', () => {
    const ws = mkdtempSync(join(tmpdir(), 'relie-codex-settings-'));
    try {
      assert.equal(normalizeCodexReasoningEffort('HIGH'), 'high');
      assert.equal(normalizeCodexReasoningEffort('default'), '');
      assert.throws(() => normalizeCodexReasoningEffort('turbo'), /Invalid Codex reasoning effort/);

      const parsed = parseConfigArgs([
        'settings',
        'set',
        '--codex-permission-mode',
        'acceptEdits',
        '--codex-model',
        'gpt-6.3-astra',
        '--codex-reasoning-effort',
        'high',
      ]);
      const res = executeCommand(parsed, { cwd: ws });
      assert.equal(res.data.codexPermissionMode, 'acceptEdits');
      assert.equal(res.data.codexModel, 'gpt-6.3-astra');
      assert.equal(res.data.codexReasoningEffort, 'high');
      assert.equal(readWorkspacePermissionMode(ws, 'codex'), 'acceptEdits');
      assert.equal(readWorkspaceCodexReasoningEffort(ws), 'high');

      const items = buildSettingsItems(ws);
      const effortItem = items.find((i) => i.key === 'codexReasoningEffort');
      assert.ok(effortItem);
      saveItem({ workspace: ws }, 'settings', effortItem, { codexReasoningEffort: 'xhigh' });
      assert.equal(getConfigurableSettings(ws).codexReasoningEffort, 'xhigh');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('infra/runner + infra/activity for codex', () => {
  it('builds fresh and resumed codex exec args across all permission modes without using ACP', () => {
    const freshAuto = buildCodexArgs({
      model: 'gpt-6.3-astra',
      dirs: ['/repo/a', '/repo/b'],
      permissionMode: 'auto',
      cwd: '/ws',
      reasoningEffort: 'high',
    });
    assert.deepEqual(freshAuto, [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--approve-for-me',
      '-C',
      '/ws',
      '-m',
      'gpt-6.3-astra',
      '-c',
      'model_reasoning_effort="high"',
      '--add-dir',
      '/repo/a',
      '--add-dir',
      '/repo/b',
      '-',
    ]);

    const freshPlan = buildCodexArgs({ permissionMode: 'plan' });
    assert.ok(freshPlan.includes('-s') && freshPlan.includes('read-only'));
    assert.ok(freshPlan.includes('approval_policy="never"'));

    const freshBypass = buildCodexArgs({ permissionMode: 'bypassPermissions' });
    assert.ok(freshBypass.includes('--dangerously-bypass-approvals-and-sandbox'));

    const resumed = buildCodexArgs({
      cliId: 'thread-abc',
      model: 'gpt-6.2-sol',
      dirs: ['/repo/a'],
      permissionMode: 'auto',
    });
    assert.deepEqual(resumed, [
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '-c',
      'approvals_reviewer="auto_review"',
      '-c',
      'sandbox_mode="workspace-write"',
      '-m',
      'gpt-6.2-sol',
      '-c',
      'sandbox_workspace_write.writable_roots=["/repo/a"]',
      'thread-abc',
      '-',
    ]);

    const cmdSpec = buildRunnerCommand('codex', {
      transport: 'acp',
      env: { RELIE_CODEX_BIN: '/bin/codex' },
      permissionMode: 'auto',
    });
    assert.equal(cmdSpec.cmd, '/bin/codex');
    assert.equal(cmdSpec.args[0], 'exec');
  });

  for (const effort of [null, 'xhigh']) {
    it(`streams codex exec JSONL events with ${effort ?? 'workspace'} effort, persists thread_id and ignores ACP mode`, async () => {
      const ws = mkdtempSync(join(tmpdir(), 'relie-codex-run-'));
      const db = createFixture();
      try {
        writeWorkspaceSettings(ws, { acpMode: 'on', codexReasoningEffort: 'medium' });
        createSession(db, { id: 's-codex-1', title: 'Codex test', engine: 'codex', effort });

        const spawns = [];
        const child = makeFakeChild();
        const runner = createRunner({
          db,
          workspace: ws,
          env: { RELIE_CODEX_BIN: '/fake/codex' },
          spawn: (cmd, args, opts) => {
            spawns.push({ cmd, args, opts });
            queueMicrotask(() => {
              child.stdout.emit('data', JSON.stringify({ type: 'thread.started', thread_id: 'thr-999' }) + '\n');
              child.stdout.emit('data', JSON.stringify({ type: 'turn.started' }) + '\n');
              child.stderr.emit('data', 'WARN codex_mcp_startup: MCP server unavailable server_name="meta-ads"\n');
              child.stdout.emit(
                'data',
                JSON.stringify({
                  type: 'item.completed',
                  item: { id: 'i0', type: 'agent_message', text: 'Checking files...', phase: 'commentary' },
                }) + '\n',
              );
              child.stdout.emit(
                'data',
                JSON.stringify({
                  type: 'item.started',
                  item: { id: 'i1', type: 'command_execution', command: 'npm test', status: 'in_progress' },
                }) + '\n',
              );
              const act = readActivity(ws, 's-codex-1');
              assert.equal(act?.phase, 'tool');
              assert.ok(act?.activeStep?.includes('npm test'));
              child.stdout.emit(
                'data',
                JSON.stringify({
                  type: 'item.completed',
                  item: {
                    id: 'i2',
                    type: 'file_change',
                    changes: [{ path: 'src/app.mjs', kind: 'update' }],
                  },
                }) + '\n',
              );
              const act2 = readActivity(ws, 's-codex-1');
              assert.ok(act2?.filesChanged?.includes('src/app.mjs'));
              child.stdout.emit(
                'data',
                JSON.stringify({
                  type: 'item.completed',
                  item: { id: 'i3', type: 'agent_message', text: 'All green!', phase: 'final_answer' },
                }) + '\n',
              );
              child.stdout.emit('data', JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1200, output_tokens: 300, cached_input_tokens: 500 } }) + '\n');
              child.emit('close', 0, null);
            });
            return child;
          },
        });

        const result = await runner.send('s-codex-1', 'Run tests', { note: '\n\nRelie context' });
        assert.equal(result.status, 'idle');
        assert.equal(result.cliId, 'thr-999');
        assert.equal(result.usage.totalTokens, 1500);
        assert.equal(result.usage.outputTokens, 300);
        assert.equal(result.usage.cachedTokens, 500);
        assert.equal(spawns.length, 1);
        assert.equal(spawns[0].cmd, '/fake/codex');
        assert.ok(spawns[0].args.includes(`model_reasoning_effort="${effort ?? 'medium'}"`));
        assert.equal(child.stdinData.join(''), 'Run tests\n\nRelie context');
        assert.equal(child.stdinEnded, true);

        const sess = getSession(db, 's-codex-1');
        assert.equal(sess.cliId, 'thr-999');
        const turns = getTurns(db, 's-codex-1');
        assert.equal(turns.filter((t) => t.role === 'assistant').length, 1);
        assert.equal(turns.find((t) => t.role === 'assistant')?.text, 'All green!');
      } finally {
        db.close();
        rmSync(ws, { recursive: true, force: true });
      }
    });
  }

  it('maps Codex reasoning and turn.failed events in parseActivityEvent', () => {
    const thinking = parseActivityEvent({ type: 'item.started', item: { type: 'reasoning' } });
    assert.equal(thinking?.phase, 'thinking');
    const failed = parseActivityEvent({ type: 'turn.failed', error: { message: '429 rate limit' } });
    assert.equal(failed?.phase, 'waiting');
    assert.match(failed?.activeStep ?? '', /429/);
  });
});

describe('resume, brain hooks, and unattended codex support', () => {
  it('builds codex resume command with --add-dir', () => {
    const spec = resumeCommand(
      { engine: 'codex', cliId: 'thr-123', dirs: ['/a', '/b'] },
      { workspace: '/ws', env: { RELIE_CODEX_BIN: '/opt/codex' } },
    );
    assert.deepEqual(spec, {
      cmd: '/opt/codex',
      args: ['resume', 'thr-123', '--add-dir', '/a', '--add-dir', '/b'],
      cwd: '/ws',
    });
  });

  it('normalizes and formats brain hooks for codex / chatgpt', async () => {
    assert.equal(normalizeHookEngine('chatgpt'), 'codex');
    const norm = normalizeHookInput('chatgpt', {
      hook_event_name: 'UserPromptSubmit',
      thread_id: 'thr-hook-1',
      prompt: 'deploy this',
    });
    assert.equal(norm.engine, 'codex');
    assert.equal(norm.event, 'pre');
    assert.equal(norm.sessionId, 'thr-hook-1');

    const gateOut = formatHookOutput('codex', 'gate', { blocked: true, reason: 'Blocked test' });
    assert.equal(gateOut.decision, 'block');
    assert.equal(gateOut.hookSpecificOutput.permissionDecision, 'deny');

    const db = createFixture();
    try {
      ensureBrainSchema(db);
      addBrainItem(db, {
        kind: 'rule',
        title: 'Always verify Codex constraints',
        body: 'Check CLI help before writing code.',
        triggers: { always: true },
        status: 'approved',
      });
      const preOut = runBrainHook(db, {
        engine: 'codex',
        rawInput: { hook_event_name: 'UserPromptSubmit', thread_id: 'thr-hook-2', prompt: 'Add feature' },
      });
      assert.match(preOut?.hookSpecificOutput?.additionalContext ?? '', /Always verify Codex constraints/);

      const cliOut = await handleHook(
        db,
        ['hook'],
        { engine: 'chatgpt' },
        false,
        {
          stdinText: JSON.stringify({
            hook_event_name: 'UserPromptSubmit',
            thread_id: 'thr-hook-3',
            prompt: 'Add another feature',
          }),
        },
      );
      assert.match(cliOut, /Always verify Codex constraints/);
    } finally {
      db.close();
    }
  });

  it('supports codexUnattended in standalone-api and autopilot planGoal', async () => {
    const db = createFixture();
    try {
      const now = '2026-12-18T00:00:00.000Z';
      db.prepare("INSERT INTO goals (id, title, status, autopilot, created_at) VALUES (1, 'Codex goal', 'open', 1, ?)").run(now);
      db.prepare("INSERT INTO sessions (id, title, engine, status, goal_id, created_at, updated_at) VALUES ('s1', 't', 'codex', 'idle', 1, ?, ?)").run(now, now);
      db.prepare("INSERT INTO proposals (id, session_id, goal_id, kind, text, created_at) VALUES (1, 's1', 1, 'step', 'Run step', ?)").run(now);

      const blockedPlan = planGoal(db, 1, 'open', { allowCodex: false });
      assert.equal(blockedPlan.type, 'pause');

      const allowedPlan = planGoal(db, 1, 'open', { allowCodex: true });
      assert.equal(allowedPlan.type, 'run');

      const fakeRunner = { send: async () => ({ status: 'idle' }), stop: () => false, busy: () => false, sessionIds: () => [] };
      const api = createStandaloneApi({ db, runner: fakeRunner, unattended: { allowCodex: true } });
      const created = await api.createSession({ prompt: 'Hello Codex', engine: 'chatgpt' });
      assert.equal(getSession(db, created.id)?.engine, 'codex');
    } finally {
      db.close();
    }
  });
});

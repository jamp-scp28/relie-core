import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  AGENT_READINESS_STATUSES,
  checkAgentReadiness,
  classifyProbeResult,
  probeAgent,
  redactProbeOutput,
  resolveAgentCommand,
} from '../src/infra/agent-readiness.mjs';

/**
 * Spawns real Node child processes for `.mjs` fake-CLI scripts (keeping `shell: false`),
 * while passing nonexistent binary paths directly to `nodeSpawn` so OS `ENOENT` works naturally.
 */
function makeFakeBinSpawn(fakeScripts) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], opts });
    if (fakeScripts.has(cmd)) {
      return nodeSpawn(process.execPath, [fakeScripts.get(cmd), ...args], opts);
    }
    return nodeSpawn(cmd, args, opts);
  };
  return { spawn, calls };
}

function writeFakeAgentScript(dir, name, source) {
  const filePath = join(dir, `${name}.mjs`);
  writeFileSync(filePath, source, 'utf8');
  return filePath;
}

describe('infra/agent-readiness', () => {
  it('resolves agent commands via buildRunnerCommand and resolveCodexBin and strips nested agent env', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'relie-readiness-resolve-'));
    try {
      const codexPath = join(tmp, 'custom-codex.exe');
      const agyPath = join(tmp, 'custom-agy.exe');
      const claudePath = join(tmp, 'custom-claude.exe');
      writeFileSync(codexPath, '');

      assert.equal(resolveAgentCommand('claude'), 'claude');
      assert.equal(resolveAgentCommand('claude', { env: { RELIE_CLAUDE_BIN: claudePath } }), claudePath);
      assert.equal(resolveAgentCommand('agy', { env: { RELIE_AGY_BIN: agyPath } }), agyPath);
      assert.equal(resolveAgentCommand('codex', { env: { RELIE_CODEX_BIN: codexPath } }), codexPath);
      assert.equal(resolveAgentCommand('chatgpt', { env: { CODEX_CLI_PATH: codexPath } }), codexPath);

      const binDir = join(tmp, 'bin');
      mkdirSync(binDir, { recursive: true });
      const pathCodex = join(binDir, 'codex.exe');
      writeFileSync(pathCodex, '');
      assert.equal(
        resolveAgentCommand('codex', {
          env: { PATH: binDir },
          codexOptions: { platform: 'win32', homeDir: tmp, windowsAppsDir: join(tmp, 'none') },
        }),
        pathCodex,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('redacts tokens, emails, bearer headers, URL secrets, ANSI escapes, and sensitive JSON fields', () => {
    const raw = [
      '\x1b[32mSigned in as alice@example.com\x1b[0m',
      'Authorization: Bearer my-super-secret-bearer-token-123',
      'ANTHROPIC_API_KEY=sk-ant-api03-secretvalue123456',
      'OPENAI_API_KEY=sk-proj-secretvalue1234567890',
      'GH_TOKEN=ghp_1234567890abcdef1234567890abcdef',
      'GOOGLE_API_KEY=AIzaSyDummyKeyValue1234567890abcdef',
      'JWT: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature123456',
      'Callback: https://example.com/auth?code=oauthsecret&token=tok123&ok=1',
      JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        email: 'bob@example.com',
        orgId: '55b91b9f-e392-4212-ba04-9c4b29d8100d',
        orgName: 'Private Org',
        projectsDirectory: 'C:\\Users\\bob\\.claude\\projects',
        configDirectory: 'C:\\Users\\bob\\.claude',
      }),
    ].join('\n');

    const redacted = redactProbeOutput(raw);
    assert.ok(!redacted.includes('\x1b['), 'ANSI codes should be stripped');
    assert.ok(!redacted.includes('alice@example.com'));
    assert.ok(!redacted.includes('bob@example.com'));
    assert.ok(!redacted.includes('my-super-secret-bearer-token-123'));
    assert.ok(!redacted.includes('sk-ant-api03-secretvalue123456'));
    assert.ok(!redacted.includes('sk-proj-secretvalue1234567890'));
    assert.ok(!redacted.includes('ghp_1234567890abcdef1234567890abcdef'));
    assert.ok(!redacted.includes('AIzaSyDummyKeyValue1234567890abcdef'));
    assert.ok(!redacted.includes('signature123456'));
    assert.ok(!redacted.includes('oauthsecret'));
    assert.ok(!redacted.includes('tok123'));
    assert.ok(!redacted.includes('55b91b9f-e392-4212-ba04-9c4b29d8100d'));
    assert.ok(!redacted.includes('Private Org'));
    assert.ok(!redacted.includes('C:\\\\Users\\\\bob'));
    assert.match(redacted, /"loggedIn":true/);
    assert.match(redacted, /"authMethod":"claude\.ai"/);
    assert.match(redacted, /ok=1/);
  });

  it('detects authenticated fake binaries (ready) and redacts output while sanitizing child env', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'relie-readiness-ready-'));
    try {
      const claudeScript = writeFakeAgentScript(
        tmp,
        'fake-claude',
        `
        if (process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT) {
          console.error('nested env leaked');
          process.exit(9);
        }
        if (process.argv.slice(2).join(' ') === 'auth status --json') {
          console.log(JSON.stringify({
            loggedIn: true,
            authMethod: 'claude.ai',
            email: 'claude-user@example.com',
            orgId: 'org-secret-id',
            projectsDirectory: 'C:\\\\Users\\\\secret\\\\.claude\\\\projects',
          }));
          process.exit(0);
        }
        process.exit(2);
        `,
      );
      const codexScript = writeFakeAgentScript(
        tmp,
        'fake-codex',
        `
        if (process.argv.slice(2).join(' ') === 'login status') {
          console.log('Logged in using an API key - sk-proj-secret1234567890abcdef');
          process.exit(0);
        }
        process.exit(2);
        `,
      );
      const agyScript = writeFakeAgentScript(
        tmp,
        'fake-agy',
        `
        if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') {
          process.exit(8);
        }
        if (process.argv.slice(2).join(' ') === 'login --status') {
          console.log('Signed in as agy-user@example.com (Google OAuth).');
          process.exit(0);
        }
        process.exit(2);
        `,
      );

      const { spawn, calls } = makeFakeBinSpawn(
        new Map([
          ['fake-claude', claudeScript],
          ['fake-codex', codexScript],
          ['fake-agy', agyScript],
        ]),
      );

      const report = await checkAgentReadiness({
        spawn,
        env: {
          RELIE_CLAUDE_BIN: 'fake-claude',
          RELIE_CODEX_BIN: 'fake-codex',
          RELIE_AGY_BIN: 'fake-agy',
          CLAUDECODE: '1',
          CLAUDE_CODE_ENTRYPOINT: 'cli',
        },
      });

      assert.equal(report.anyReady, true);
      assert.deepEqual(report.readyAgents, ['claude', 'codex', 'agy']);
      assert.equal(calls.length, 3);
      for (const call of calls) {
        assert.equal(call.opts.shell, false);
        assert.equal(call.opts.env.CLAUDECODE, undefined);
        assert.equal(call.opts.env.CLAUDE_CODE_ENTRYPOINT, undefined);
      }

      assert.equal(report.agents.claude.status, 'ready');
      assert.equal(report.agents.claude.ready, true);
      assert.equal(report.agents.claude.action, null);
      assert.ok(!report.agents.claude.output.includes('claude-user@example.com'));
      assert.ok(!report.agents.claude.output.includes('org-secret-id'));

      assert.equal(report.agents.codex.status, 'ready');
      assert.ok(!report.agents.codex.output.includes('sk-proj-secret1234567890abcdef'));
      assert.match(report.agents.codex.output, /\[REDACTED\]/);

      assert.equal(report.agents.agy.status, 'ready');
      assert.ok(!report.agents.agy.output.includes('agy-user@example.com'));
      assert.match(report.agents.agy.output, /Signed in as \[REDACTED\]/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects unauthenticated fake binaries (login-required) with actionable guidance', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'relie-readiness-unauth-'));
    try {
      const claudeScript = writeFakeAgentScript(
        tmp,
        'fake-claude-unauth',
        `
        console.log(JSON.stringify({ loggedIn: false, authMethod: 'none' }));
        process.exit(1);
        `,
      );
      const codexScript = writeFakeAgentScript(
        tmp,
        'fake-codex-unauth',
        `
        console.error('Not logged in');
        process.exit(1);
        `,
      );
      const agyScript = writeFakeAgentScript(
        tmp,
        'fake-agy-unauth',
        `
        // Real agy login --status exits 1 when signed out.
        process.exit(1);
        `,
      );

      const { spawn } = makeFakeBinSpawn(
        new Map([
          ['fake-claude-unauth', claudeScript],
          ['fake-codex-unauth', codexScript],
          ['fake-agy-unauth', agyScript],
        ]),
      );

      const report = await checkAgentReadiness({
        spawn,
        env: {
          RELIE_CLAUDE_BIN: 'fake-claude-unauth',
          RELIE_CODEX_BIN: 'fake-codex-unauth',
          RELIE_AGY_BIN: 'fake-agy-unauth',
        },
      });

      assert.equal(report.anyReady, false);
      assert.deepEqual(report.readyAgents, []);

      assert.equal(report.agents.claude.status, 'login-required');
      assert.match(report.agents.claude.action, /claude auth login/);

      assert.equal(report.agents.codex.status, 'login-required');
      assert.match(report.agents.codex.action, /codex login/);

      assert.equal(report.agents.agy.status, 'login-required');
      assert.match(report.agents.agy.action, /agy login/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('distinguishes missing executables using real child_process.spawn ENOENT', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'relie-readiness-missing-'));
    try {
      const report = await checkAgentReadiness({
        env: {
          PATH: tmp,
          RELIE_CLAUDE_BIN: join(tmp, 'does-not-exist-claude.exe'),
          RELIE_CODEX_BIN: join(tmp, 'does-not-exist-codex.exe'),
          RELIE_AGY_BIN: join(tmp, 'does-not-exist-agy.exe'),
        },
      });

      assert.equal(report.anyReady, false);
      assert.deepEqual(report.readyAgents, []);
      for (const engine of ['claude', 'codex', 'agy']) {
        assert.equal(report.agents[engine].status, 'missing');
        assert.equal(report.agents[engine].ready, false);
        assert.match(report.agents[engine].summary, /not found/i);
        assert.ok(report.agents[engine].action);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('kills hanging executables after timeoutMs and classifies them as unknown', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'relie-readiness-hang-'));
    try {
      const hangScript = writeFakeAgentScript(
        tmp,
        'fake-hang',
        `
        const t = setInterval(() => {}, 1000);
        // Never exit on its own.
        `,
      );
      const okScript = writeFakeAgentScript(
        tmp,
        'fake-ok',
        `
        console.log('Logged in using ChatGPT');
        process.exit(0);
        `,
      );

      const { spawn } = makeFakeBinSpawn(
        new Map([
          ['fake-hang', hangScript],
          ['fake-ok', okScript],
        ]),
      );

      const started = Date.now();
      const report = await checkAgentReadiness({
        spawn,
        // Allow the healthy Node subprocess to start under parallel suite load.
        // Both hanging probes must still time out within the 5s overall bound.
        timeoutMs: 1500,
        env: {
          RELIE_CLAUDE_BIN: 'fake-hang',
          RELIE_CODEX_BIN: 'fake-ok',
          RELIE_AGY_BIN: 'fake-hang',
        },
      });
      const elapsed = Date.now() - started;

      assert.ok(elapsed < 5000, `Expected bounded probe < 5000ms, got ${elapsed}ms`);
      assert.equal(report.anyReady, true);
      assert.deepEqual(report.readyAgents, ['codex']);

      assert.equal(report.agents.claude.status, 'unknown');
      assert.equal(report.agents.claude.timedOut, true);
      assert.match(report.agents.claude.summary, /timed out/i);

      assert.equal(report.agents.agy.status, 'unknown');
      assert.equal(report.agents.agy.timedOut, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('classifies inconclusive errors, usage errors, non-ENOENT spawn errors, and oversized output safely', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'relie-readiness-unknown-'));
    try {
      const agyFlagErr = writeFakeAgentScript(
        tmp,
        'fake-agy-flag-err',
        `
        console.error('flag provided but not defined: --status');
        process.exit(1);
        `,
      );
      const noisyClaude = writeFakeAgentScript(
        tmp,
        'fake-claude-noisy',
        `
        console.log('x'.repeat(20000));
        console.error('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.secret123456');
        process.exit(2);
        `,
      );

      const { spawn } = makeFakeBinSpawn(
        new Map([
          ['fake-agy-flag-err', agyFlagErr],
          ['fake-claude-noisy', noisyClaude],
        ]),
      );

      const agyRes = await probeAgent('agy', {
        spawn,
        env: { RELIE_AGY_BIN: 'fake-agy-flag-err' },
      });
      assert.equal(agyRes.status, 'unknown');
      assert.equal(agyRes.ready, false);

      const claudeRes = await probeAgent('claude', {
        spawn,
        maxOutputBytes: 512,
        env: { RELIE_CLAUDE_BIN: 'fake-claude-noisy' },
      });
      assert.equal(claudeRes.status, 'unknown');
      assert.equal(claudeRes.truncated, true);
      assert.ok(!claudeRes.output.includes('secret123456'));

      const eaccesSpawn = () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        queueMicrotask(() => {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          child.emit('error', err);
        });
        return child;
      };
      const permRes = await probeAgent('codex', { spawn: eaccesSpawn, env: { RELIE_CODEX_BIN: 'codex' } });
      assert.equal(permRes.status, 'unknown');
      assert.match(permRes.summary, /EACCES/);

      const unsupported = await probeAgent('unknown-engine');
      assert.equal(unsupported.status, 'unknown');
      assert.equal(unsupported.ready, false);

      const pureUnknown = classifyProbeResult('codex', { exitCode: 3, stderr: 'internal failure' }, { cmd: 'codex' });
      assert.equal(pureUnknown.status, 'unknown');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports optional live CLI checks when run against the host environment', async (t) => {
    const report = await checkAgentReadiness({ timeoutMs: 8000 });
    assert.equal(report.list.length, 3);
    for (const item of report.list) {
      assert.ok(
        AGENT_READINESS_STATUSES.includes(item.status),
        `Unexpected status for ${item.engine}: ${item.status}`,
      );
      assert.equal(item.ready, item.status === 'ready');
      assert.ok(typeof item.summary === 'string' && item.summary.length > 0);
      assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(item.output), `Email leaked in ${item.engine} output`);
      assert.ok(!/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/.test(item.output), `Key leaked in ${item.engine} output`);
    }
    t.diagnostic(
      `[live-probe] ${report.list.map((r) => `${r.engine}=${r.status} (${r.durationMs}ms, cmd=${r.command})`).join(' | ')}`,
    );
  });
});

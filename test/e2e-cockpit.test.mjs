import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { getSession, getTurns } from '../src/infra/db/sessions.mjs';
import { createRunner } from '../src/infra/runner.mjs';
import { createStandaloneApi } from '../src/infra/standalone-api.mjs';
import { createFixture } from './fixtures/schema.mjs';

const SOURCE_DB = 'C:\\Users\\jorge\\source\\relie-workspace\\relie.db';

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function copyDbToTemp(srcPath) {
  const dir = mkdtempSync(join(tmpdir(), 'relie-e2e-cockpit-'));
  const destPath = join(dir, 'relie.db');
  copyFileSync(srcPath, destPath);
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${srcPath}${suffix}`)) {
      copyFileSync(`${srcPath}${suffix}`, `${destPath}${suffix}`);
    }
  }
  return { dir, dbPath: destPath };
}

describe('e2e cockpit snapshot', () => {
  it(
    'copies relie.db to a temp dir and renders both sessions and goals tabs',
    { skip: !existsSync(SOURCE_DB) ? `Missing ${SOURCE_DB}` : false },
    () => {
      const { dir, dbPath } = copyDbToTemp(SOURCE_DB);
      try {
        const binPath = resolve(process.cwd(), 'bin', 'relie.mjs');

        const sessionsOut = stripAnsi(
          execFileSync(
            process.execPath,
            ['--no-warnings', binPath, 'cockpit', '--snapshot', '--tab', 'sessions', '--db', dbPath],
            { encoding: 'utf8' },
          ),
        );
        assert.match(sessionsOut, /Relie Cockpit/);
        assert.match(sessionsOut, /Enter chat · R raw CLI/);
        assert.match(sessionsOut, /A approvals/);

        const boardOut = stripAnsi(
          execFileSync(
            process.execPath,
            ['--no-warnings', binPath, 'cockpit', '--snapshot', '--tab', 'goals', '--db', dbPath],
            { encoding: 'utf8' },
          ),
        );
        assert.match(boardOut, /[1: Goals]/);
        assert.doesNotMatch(boardOut, /Proposals|Priorities|Parked/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('e2e standalone approvals', () => {
  it('surfaces a fake claude can_use_tool request for Bash(dotnet build) in listApprovals and finishes the turn when approved', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'relie-e2e-approval-'));
    const fakeClaudePath = join(workspace, 'fake-claude.mjs');
    writeFileSync(
      fakeClaudePath,
      [
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'let requested = false;',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        "  if (!requested && msg.type === 'user') {",
        '    requested = true;',
        '    process.stdout.write(JSON.stringify({',
        "      type: 'control_request',",
        "      request_id: 'req-dotnet-build',",
        '      request: {',
        "        subtype: 'can_use_tool',",
        "        tool_name: 'Bash',",
        "        input: { command: 'dotnet build' },",
        '      },',
        "    }) + '\\n');",
        '    return;',
        '  }',
        "  if (msg.type === 'control_response' && msg.response?.request_id === 'req-dotnet-build') {",
        "    const behavior = msg.response?.response?.behavior;",
        "    if (behavior === 'allow') {",
        '      process.stdout.write(JSON.stringify({',
        "        type: 'assistant',",
        "        message: { content: [{ type: 'text', text: 'Build succeeded.' }] },",
        "      }) + '\\n');",
        '      process.stdout.write(JSON.stringify({',
        "        type: 'result',",
        "        subtype: 'success',",
        '        is_error: false,',
        "        result: 'Build succeeded.',",
        "      }) + '\\n');",
        '      process.exit(0);',
        '    }',
        '    process.exit(1);',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const db = createFixture();
    try {
      const runner = createRunner({
        db,
        workspace,
        spawn: (cmd, args, opts) => {
          assert.equal(cmd, 'claude');
          assert.ok(args.includes('--input-format'));
          assert.ok(args.includes('--permission-prompt-tool'));
          return nodeSpawn(process.execPath, [fakeClaudePath, ...args], opts);
        },
      });
      const api = createStandaloneApi({ db, workspace, runner });

      const created = await api.createSession({ prompt: 'Run dotnet build', engine: 'claude' });
      assert.ok(created?.id);

      const deadline = Date.now() + 5000;
      let approvals = [];
      while (Date.now() < deadline) {
        approvals = await api.listApprovals();
        if (approvals.length > 0) break;
        await delay(25);
      }

      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].sessionId, created.id);
      assert.equal(approvals[0].tool, 'Bash');
      assert.deepEqual(approvals[0].input, { command: 'dotnet build' });

      await api.answerApproval(approvals[0].id, { allow: true });

      const finishDeadline = Date.now() + 5000;
      while (Date.now() < finishDeadline) {
        const sess = getSession(db, created.id);
        const remaining = await api.listApprovals();
        if (sess?.status === 'idle' && remaining.length === 0) break;
        await delay(25);
      }

      assert.equal(getSession(db, created.id)?.status, 'idle');
      assert.deepEqual(await api.listApprovals(), []);
      const turns = getTurns(db, created.id);
      assert.ok(turns.some((t) => t.role === 'assistant' && t.text.includes('Build succeeded.')));
    } finally {
      db.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

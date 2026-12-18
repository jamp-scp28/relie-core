import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createFixture } from './fixtures/schema.mjs';
import { createSession, getSession, listSessions, setCliId } from '../src/infra/db/sessions.mjs';
import { resumeCommand, runResume } from '../src/app/resume.mjs';

function makeFakeSpawn(exitCode = 0) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    queueMicrotask(() => {
      child.emit('exit', exitCode, null);
    });
    return child;
  };
  return { spawn, calls };
}

describe('resumeCommand', () => {
  it('returns claude --resume with --add-dir per dir and cwd=workspace', () => {
    assert.deepEqual(
      resumeCommand(
        {
          engine: 'claude',
          cliId: 'abc-123',
          dirs: ['C:\\repos\\app', 'C:\\repos\\lib'],
        },
        { workspace: 'C:\\workspace' },
      ),
      {
        cmd: 'claude',
        args: ['--resume', 'abc-123', '--add-dir', 'C:\\repos\\app', '--add-dir', 'C:\\repos\\lib'],
        cwd: 'C:\\workspace',
      },
    );
  });

  it('handles claude sessions with empty or missing dirs', () => {
    assert.deepEqual(
      resumeCommand({ engine: 'claude', cliId: 'abc-123' }, { workspace: '/ws' }),
      {
        cmd: 'claude',
        args: ['--resume', 'abc-123'],
        cwd: '/ws',
      },
    );
    assert.deepEqual(
      resumeCommand({ engine: 'claude', cliId: 'abc-123', dirs: ['', null] }),
      {
        cmd: 'claude',
        args: ['--resume', 'abc-123'],
        cwd: null,
      },
    );
  });

  it('returns agy --conversation with cliId, --add-dir per dir and cwd=workspace', () => {
    assert.deepEqual(
      resumeCommand(
        {
          engine: 'agy',
          cliId: 'conv-uuid-1',
          dirs: ['C:\\repos\\app', '', null],
        },
        { workspace: 'C:\\workspace' },
      ),
      {
        cmd: 'agy',
        args: ['--conversation', 'conv-uuid-1', '--add-dir', 'C:\\repos\\app'],
        cwd: 'C:\\workspace',
      },
    );
  });

  it('returns null when session is missing, lacks cliId, or has unsupported engine', () => {
    assert.equal(resumeCommand(null, { workspace: '/ws' }), null);
    assert.equal(resumeCommand({ engine: 'claude', cliId: null }, { workspace: '/ws' }), null);
    assert.equal(resumeCommand({ engine: 'claude', cliId: '' }, { workspace: '/ws' }), null);
    assert.equal(resumeCommand({ engine: 'agy', cliId: null }, { workspace: '/ws' }), null);
    assert.equal(resumeCommand({ engine: 'agy', cliId: '' }, { workspace: '/ws' }), null);
    assert.equal(resumeCommand({ engine: 'codex', cliId: null }, { workspace: '/ws' }), null);
    assert.equal(resumeCommand({ engine: 'codex', cliId: '' }, { workspace: '/ws' }), null);
    assert.equal(resumeCommand({ engine: 'deepseek', cliId: 'c1' }, { workspace: '/ws' }), null);
  });
});

describe('runResume', () => {
  it('passes cwd when workspace is provided and omits it otherwise', async () => {
    const { spawn, calls } = makeFakeSpawn(0);

    await runResume(
      { engine: 'agy', cliId: 'conv-99' },
      { spawn, workspace: 'C:\\workspace' },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'agy');
    assert.deepEqual(calls[0].args, ['--conversation', 'conv-99']);
    assert.equal(calls[0].opts.cwd, 'C:\\workspace');
    assert.equal(calls[0].opts.stdio, 'inherit');
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.windowsHide, false);

    await runResume({ engine: 'claude', cliId: 'c-1', dirs: ['/d1'] }, { spawn });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].args, ['--resume', 'c-1', '--add-dir', '/d1']);
    assert.equal('cwd' in calls[1].opts, false);
  });

  it('strips nested Claude Code env markers from the spawned CLI', async () => {
    const { spawn, calls } = makeFakeSpawn(0);
    const env = { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', ANTHROPIC_API_KEY: 'k' };
    await runResume({ engine: 'claude', cliId: 'c-2' }, { spawn, env });
    assert.deepEqual(calls[0].opts.env, { PATH: '/bin', ANTHROPIC_API_KEY: 'k' });
    assert.equal(env.CLAUDECODE, '1', 'caller env is not mutated');
  });
});

describe('sessions dirs mapping', () => {
  it('maps dirs JSON column in getSession and listSessions', () => {
    const db = createFixture();
    createSession(db, {
      id: 's1',
      title: 'With dirs',
      engine: 'claude',
      now: '2026-01-01T10:00:00Z',
    });
    setCliId(db, 's1', 'cli-1');
    db.prepare('UPDATE sessions SET dirs = ?2 WHERE id = ?1').run(
      's1',
      JSON.stringify(['C:\\repo-a', 'C:\\repo-b']),
    );

    createSession(db, {
      id: 's2',
      title: 'Invalid dirs',
      engine: 'agy',
      now: '2026-01-01T11:00:00Z',
    });
    db.prepare('UPDATE sessions SET dirs = ?2 WHERE id = ?1').run('s2', 'not-json');

    const s1 = getSession(db, 's1');
    assert.deepEqual(s1.dirs, ['C:\\repo-a', 'C:\\repo-b']);
    assert.deepEqual(resumeCommand(s1, { workspace: 'C:\\ws' }), {
      cmd: 'claude',
      args: ['--resume', 'cli-1', '--add-dir', 'C:\\repo-a', '--add-dir', 'C:\\repo-b'],
      cwd: 'C:\\ws',
    });

    const s2 = getSession(db, 's2');
    assert.deepEqual(s2.dirs, []);

    const listed = listSessions(db, { open: true });
    assert.deepEqual(listed.find((s) => s.id === 's1').dirs, ['C:\\repo-a', 'C:\\repo-b']);
    assert.deepEqual(listed.find((s) => s.id === 's2').dirs, []);
  });
});

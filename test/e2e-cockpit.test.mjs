import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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
    'copies relie.db to a temp dir and renders both sessions and board tabs',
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
        assert.match(sessionsOut, /Enter resume/);
        assert.match(sessionsOut, /A approvals/);

        const boardOut = stripAnsi(
          execFileSync(
            process.execPath,
            ['--no-warnings', binPath, 'cockpit', '--snapshot', '--tab', 'board', '--db', dbPath],
            { encoding: 'utf8' },
          ),
        );
        assert.match(boardOut, /Relie Board/);
        assert.match(boardOut, /Goals/);
        assert.match(boardOut, /Proposals/);
        assert.match(boardOut, /Priorities/);
        assert.match(boardOut, /Parked/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

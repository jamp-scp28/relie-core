import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { isReadOnlyCommand } from '../src/api/cli/commands.mjs';
import { runCli } from '../src/api/cli/index.mjs';
import { handleJob } from '../src/api/cli/job-commands.mjs';
import { addGoal } from '../src/infra/db/goals.mjs';
import { addJob, getJob } from '../src/infra/db/jobs.mjs';
import { createFixture } from './fixtures/schema.mjs';

function makeStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    toString() {
      return buf;
    },
  };
}

function makeTtyInput(text, isTTY = true) {
  const stdin = new PassThrough();
  stdin.isTTY = isTTY;
  if (text !== null) {
    stdin.end(text);
  }
  return stdin;
}

async function invoke(db, argv, extra = {}) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runCli(argv, { db, stdout, stderr, ...extra });
  return { code, stdout: stdout.toString(), stderr: stderr.toString() };
}

describe('CLI job commands', () => {
  it('supports job list, add, pause, resume, and rm via handleJob and runCli', async () => {
    const db = createFixture();
    try {
      // Empty list
      const emptyText = await handleJob(db, ['job', 'list'], {}, false);
      assert.equal(emptyText, '(no jobs)\n');
      const emptyJson = await handleJob(db, ['job', 'list'], {}, true);
      assert.deepEqual(JSON.parse(emptyJson), []);

      // Add an unapproved agent job via runCli
      const addRes = await invoke(db, [
        'job',
        'add',
        'daily-digest',
        '--every',
        '60',
        '--prompt',
        'Summarize commits',
        '--project',
        'APP',
        '--json',
      ]);
      assert.equal(addRes.code, 0, addRes.stderr);
      const created = JSON.parse(addRes.stdout);
      assert.equal(created.name, 'daily-digest');
      assert.equal(created.kind, 'agent');
      assert.equal(created.everyMin, 60);
      assert.equal(created.prompt, 'Summarize commits');
      assert.equal(created.project, 'APP');
      assert.equal(created.approved, false);
      assert.equal(created.enabled, true);

      // Add another job without --project
      const addSecond = await invoke(db, [
        'job',
        'add',
        'health-check',
        '--every',
        '15',
        '--prompt',
        'Check status',
      ]);
      assert.equal(addSecond.code, 0, addSecond.stderr);
      assert.match(addSecond.stdout, /Added job #\d+ "health-check" \(every 15m, unapproved\)/);

      // List all jobs (text and --project filter)
      const listAll = await invoke(db, ['job', 'list']);
      assert.equal(listAll.code, 0);
      assert.match(listAll.stdout, /daily-digest \[unapproved, enabled\] \(agent, every 60m\) \(APP\)/);
      assert.match(listAll.stdout, /health-check \[unapproved, enabled\] \(agent, every 15m\)/);

      const listFiltered = await invoke(db, ['job', 'list', '--project', 'app', '--json']);
      assert.equal(listFiltered.code, 0);
      const filtered = JSON.parse(listFiltered.stdout);
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0].name, 'daily-digest');

      // Pause by name (case-insensitive)
      const pauseRes = await invoke(db, ['job', 'pause', 'DAILY-DIGEST', '--json']);
      assert.equal(pauseRes.code, 0, pauseRes.stderr);
      assert.equal(JSON.parse(pauseRes.stdout).enabled, false);
      assert.equal(getJob(db, created.id).enabled, false);

      // Resume by id
      const resumeRes = await invoke(db, ['job', 'resume', String(created.id)]);
      assert.equal(resumeRes.code, 0, resumeRes.stderr);
      assert.match(resumeRes.stdout, /Resumed job #\d+ "daily-digest" \(unapproved\)/);
      assert.equal(getJob(db, created.id).enabled, true);

      // Remove by name
      const rmRes = await invoke(db, ['job', 'rm', 'health-check', '--json']);
      assert.equal(rmRes.code, 0, rmRes.stderr);
      assert.deepEqual(JSON.parse(rmRes.stdout), {
        id: 2,
        name: 'health-check',
        deleted: true,
      });
      assert.equal(getJob(db, 'health-check'), null);
    } finally {
      db.close();
    }
  });

  it('approve requires ctx.stdin.isTTY and a typed yes', async () => {
    const db = createFixture();
    try {
      await handleJob(
        db,
        ['job', 'add', 'nightly', '--every', '1440', '--prompt', 'Run audit'],
        { every: '1440', prompt: 'Run audit' },
        false,
      );

      // Missing stdin / non-TTY stdin must fail without approving
      const noStdin = await invoke(db, ['job', 'approve', 'nightly'], {
        stdin: makeTtyInput('yes\n', false),
      });
      assert.equal(noStdin.code, 1);
      assert.match(noStdin.stderr, /TTY/i);
      assert.equal(getJob(db, 'nightly').approved, false);

      await assert.rejects(
        () => handleJob(db, ['job', 'approve', 'nightly'], {}, false, {}),
        /TTY/i,
      );
      assert.equal(getJob(db, 'nightly').approved, false);

      // TTY present, but user types 'y' instead of 'yes' -> cancelled
      const shortYes = await invoke(db, ['job', 'approve', 'nightly'], {
        stdin: makeTtyInput('y\n', true),
      });
      assert.equal(shortYes.code, 1);
      assert.match(shortYes.stderr, /cancelled/i);
      assert.equal(getJob(db, 'nightly').approved, false);

      // TTY present, user types 'no' -> cancelled
      const noAnswer = await invoke(db, ['job', 'approve', 'nightly'], {
        stdin: makeTtyInput('no\n', true),
      });
      assert.equal(noAnswer.code, 1);
      assert.equal(getJob(db, 'nightly').approved, false);

      // TTY present, EOF without typing yes -> cancelled
      const eofAnswer = await invoke(db, ['job', 'approve', 'nightly'], {
        stdin: makeTtyInput('', true),
      });
      assert.equal(eofAnswer.code, 1);
      assert.equal(getJob(db, 'nightly').approved, false);

      // TTY present, user types 'yes' -> approved
      const ok = await invoke(db, ['job', 'approve', 'nightly'], {
        stdin: makeTtyInput('  yes \n', true),
      });
      assert.equal(ok.code, 0, ok.stderr);
      assert.match(ok.stdout, /Type "yes" to approve:/);
      assert.match(ok.stdout, /Approved job #1 "nightly"/);
      assert.equal(getJob(db, 'nightly').approved, true);
    } finally {
      db.close();
    }
  });

  it('validates arguments, duplicates, missing jobs, and read-only classification', async () => {
    const db = createFixture();
    try {
      // Missing/invalid arguments for add
      await assert.rejects(() => handleJob(db, ['job'], {}, false), /Usage:/);
      await assert.rejects(() => handleJob(db, ['job', 'bogus'], {}, false), /Unknown job subcommand/);
      await assert.rejects(
        () => handleJob(db, ['job', 'add', 'a'], { every: '10' }, false),
        /Usage:/,
      );
      await assert.rejects(
        () => handleJob(db, ['job', 'add', 'a'], { every: '0', prompt: 'p' }, false),
        /Invalid every/,
      );
      await assert.rejects(
        () => handleJob(db, ['job', 'add', 'a'], { every: 'abc', prompt: 'p' }, false),
        /Invalid every/,
      );

      // Duplicate job name
      await handleJob(db, ['job', 'add', 'dup'], { every: '5', prompt: 'p' }, false);
      await assert.rejects(
        () => handleJob(db, ['job', 'add', 'DUP'], { every: '5', prompt: 'p' }, false),
        /already exists/i,
      );

      // Missing job on approve/pause/resume/rm
      for (const sub of ['approve', 'pause', 'resume', 'rm']) {
        await assert.rejects(
          () => handleJob(db, ['job', sub], {}, false),
          /Usage:/,
        );
        await assert.rejects(
          () => handleJob(db, ['job', sub, 'missing'], {}, false, { stdin: makeTtyInput('yes\n', true) }),
          /Job not found: missing/,
        );
      }

      // Read-only classification
      assert.equal(isReadOnlyCommand(['job', 'list']), true);
      assert.equal(isReadOnlyCommand(['job', 'add']), false);
      assert.equal(isReadOnlyCommand(['job', 'approve']), false);
      assert.equal(isReadOnlyCommand(['job', 'pause']), false);
      assert.equal(isReadOnlyCommand(['job', 'resume']), false);
      assert.equal(isReadOnlyCommand(['job', 'rm']), false);

      // Tool jobs without --tool or with non-.mjs tool are rejected; bogus kind rejected
      await assert.rejects(
        () => handleJob(db, ['job', 'add', 't'], { every: '5', kind: 'tool' }, false),
        /Usage:/,
      );
      await assert.rejects(
        () => handleJob(db, ['job', 'add', 't'], { every: '5', kind: 'tool', tool: 'jira.ps1' }, false),
        /\.mjs/i,
      );
      await assert.rejects(
        () => handleJob(db, ['job', 'add', 't'], { every: '5', prompt: 'p', kind: 'bogus' }, false),
        /Unsupported job kind/i,
      );
      addJob(db, { name: 'desktop-sync', kind: 'tool', tool: 'jira.ps1', everyMin: 10 });
      const listed = await handleJob(db, ['job', 'list'], {}, false);
      assert.match(listed, /desktop-sync \[unapproved, enabled\] \(tool, desktop-only, every 10m\)/);
    } finally {
      db.close();
    }
  });

  it('supports tool jobs with --args, --goal, --steps, --ttl-days, job list --goal, and job archive', async () => {
    const db = createFixture();
    try {
      const goalId = addGoal(db, { title: 'Watch PRs', project: 'APP' });
      const addRes = await invoke(db, [
        'job',
        'add',
        'pr-watch',
        '--kind',
        'tool',
        '--tool',
        'gh/watch.mjs',
        '--args',
        '["--repo","acme/app"]',
        '--every',
        '10',
        '--goal',
        String(goalId),
        '--steps',
        'impl,review',
        '--ttl-days',
        '7',
        '--json',
      ]);
      assert.equal(addRes.code, 0, addRes.stderr);
      const job = JSON.parse(addRes.stdout);
      assert.equal(job.kind, 'tool');
      assert.equal(job.tool, 'gh/watch.mjs');
      assert.deepEqual(job.args, ['--repo', 'acme/app']);
      assert.equal(job.goalId, goalId);
      assert.deepEqual(job.stepKeys, ['impl', 'review']);
      assert.ok(typeof job.expiresAt === 'number' && job.expiresAt > Math.floor(Date.now() / 1000));

      const listGoal = await invoke(db, ['job', 'list', '--goal', String(goalId)]);
      assert.equal(listGoal.code, 0, listGoal.stderr);
      assert.match(listGoal.stdout, /pr-watch \[unapproved, enabled\] \(tool, every 10m\) goal:#1/);
      assert.doesNotMatch(listGoal.stdout, /desktop-only/);

      assert.equal(isReadOnlyCommand(['job', 'archive']), false);
      const archRes = await invoke(db, ['job', 'archive', 'pr-watch', '--reason', 'done', '--json']);
      assert.equal(archRes.code, 0, archRes.stderr);
      assert.deepEqual(JSON.parse(archRes.stdout), {
        id: job.id,
        name: 'pr-watch',
        archived: true,
        reason: 'done',
      });
      const after = await invoke(db, ['job', 'list', '--goal', String(goalId), '--json']);
      assert.equal(JSON.parse(after.stdout)[0].archivedReason, 'done');
    } finally {
      db.close();
    }
  });
});

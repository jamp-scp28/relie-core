import { addJob, deleteJob, getJob, listJobs, updateJob } from '../../infra/db/jobs.mjs';
import { CliError } from './args.mjs';

const USAGE =
  'Usage: relie job list|add <name> --every <min> --prompt <text> [--project <name>]|approve <id|name>|pause <id|name>|resume <id|name>|rm <id|name>';

function clip(s, n = 60) {
  const t = String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  const chars = Array.from(t);
  return chars.length > n ? `${chars.slice(0, n).join('')}\u2026` : t;
}

function parsePositiveInt(raw, label) {
  const cleaned = String(raw ?? '').trim();
  if (!/^\d+$/.test(cleaned)) {
    throw new CliError(`Invalid ${label}: ${raw}`);
  }
  const n = Number.parseInt(cleaned, 10);
  if (n < 1) {
    throw new CliError(`Invalid ${label}: must be >= 1`);
  }
  return n;
}

function requireJob(db, key, usage) {
  if (!key) throw new CliError(usage);
  const job = getJob(db, key);
  if (!job) throw new CliError(`Job not found: ${key}`);
  return job;
}

function readLine(stdin) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onError);
      stdin.pause?.();
    };
    const onData = (chunk) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        cleanup();
        resolve(buf.slice(0, nl).replace(/\r$/, ''));
      }
    };
    const onEnd = () => {
      cleanup();
      resolve(buf.replace(/\r$/, ''));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
    stdin.resume?.();
  });
}

function formatJobs(jobs) {
  if (jobs.length === 0) return '(no jobs)\n';
  const lines = jobs.map((j) => {
    const approval = j.approved ? 'approved' : 'unapproved';
    const state = j.enabled ? 'enabled' : 'paused';
    const proj = j.project ? ` (${j.project})` : '';
    const last = j.lastStatus ? ` last:${j.lastStatus}` : '';
    const preview = clip(j.prompt || j.tool || '', 60);
    const kindLabel = j.kind === 'tool' ? 'tool, desktop-only' : j.kind;
    return `#${j.id} ${j.name} [${approval}, ${state}] (${kindLabel}, every ${j.everyMin}m)${proj}${last}${preview ? `  ${preview}` : ''}`;
  });
  return `${lines.join('\n')}\n`;
}

/**
 * Handles `relie job <subcommand>` CLI commands.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string[]} positionals
 * @param {Record<string, unknown>} values
 * @param {boolean} json
 * @param {{ stdin?: NodeJS.ReadableStream & { isTTY?: boolean }, stdout?: { write: (s: string) => void } }} ctx
 */
export async function handleJob(db, positionals, values = {}, json = false, ctx = {}) {
  const sub = positionals[1];
  if (!sub) {
    throw new CliError(USAGE);
  }

  if (sub === 'list') {
    let jobs = listJobs(db);
    if (values.project) {
      const target = String(values.project).toLowerCase();
      jobs = jobs.filter((j) => (j.project ?? '').toLowerCase() === target);
    }
    return json ? JSON.stringify(jobs, null, 2) + '\n' : formatJobs(jobs);
  }

  if (sub === 'add') {
    const requestedKind = values.kind != null ? String(values.kind).trim().toLowerCase() : 'agent';
    if (requestedKind !== 'agent') {
      throw new CliError(
        requestedKind === 'tool'
          ? 'Tool jobs are only supported in Relie Desktop; relie-core only supports agent jobs.'
          : `Unsupported job kind "${values.kind}". relie-core only supports "agent" jobs.`,
      );
    }
    const name = String(positionals[2] ?? '').trim();
    const prompt = String(values.prompt ?? '').trim();
    if (!name || values.every == null || !prompt) {
      throw new CliError('Usage: relie job add <name> --every <min> --prompt <text> [--project <name>]');
    }
    const everyMin = parsePositiveInt(values.every, 'every');
    if (getJob(db, name)) {
      throw new CliError(`Job "${name}" already exists`);
    }
    const id = addJob(db, {
      name,
      project: values.project ?? null,
      kind: 'agent',
      prompt,
      everyMin,
    });
    const job = getJob(db, id);
    if (json) return JSON.stringify(job, null, 2) + '\n';
    const proj = job.project ? ` (${job.project})` : '';
    return `Added job #${job.id} "${job.name}"${proj} (every ${job.everyMin}m, unapproved)\n`;
  }

  if (sub === 'approve') {
    const job = requireJob(db, positionals[2], 'Usage: relie job approve <id|name>');
    if (!ctx.stdin?.isTTY) {
      throw new CliError('Job approval requires an interactive terminal (TTY).');
    }
    const proj = job.project ? `, project: ${job.project}` : '';
    ctx.stdout?.write?.(
      `Approve job #${job.id} "${job.name}" (${job.kind}, every ${job.everyMin}m${proj})?\n` +
        (job.prompt ? `  prompt: ${job.prompt}\n` : '') +
        'Type "yes" to approve: ',
    );
    const answer = await readLine(ctx.stdin);
    if (answer.trim().toLowerCase() !== 'yes') {
      throw new CliError('Job approval cancelled.');
    }
    updateJob(db, job.id, { approved: true });
    const updated = getJob(db, job.id);
    return json
      ? JSON.stringify(updated, null, 2) + '\n'
      : `Approved job #${updated.id} "${updated.name}"\n`;
  }

  if (sub === 'pause') {
    const job = requireJob(db, positionals[2], 'Usage: relie job pause <id|name>');
    updateJob(db, job.id, { enabled: false });
    const updated = getJob(db, job.id);
    return json
      ? JSON.stringify(updated, null, 2) + '\n'
      : `Paused job #${updated.id} "${updated.name}"\n`;
  }

  if (sub === 'resume') {
    const job = requireJob(db, positionals[2], 'Usage: relie job resume <id|name>');
    updateJob(db, job.id, { enabled: true });
    const updated = getJob(db, job.id);
    if (json) return JSON.stringify(updated, null, 2) + '\n';
    const suffix = updated.approved ? '' : ' (unapproved)';
    return `Resumed job #${updated.id} "${updated.name}"${suffix}\n`;
  }

  if (sub === 'rm') {
    const job = requireJob(db, positionals[2], 'Usage: relie job rm <id|name>');
    deleteJob(db, job.id);
    return json
      ? JSON.stringify({ id: job.id, name: job.name, deleted: true }, null, 2) + '\n'
      : `Removed job #${job.id} "${job.name}"\n`;
  }

  throw new CliError(`Unknown job subcommand: ${sub}`);
}

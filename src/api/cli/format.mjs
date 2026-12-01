/** Human-readable text formatters for CLI commands. */

import { summarizeBatch } from '../../domain/batches.mjs';

function clip(s, n = 80) {
  const t = String(s ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  const chars = Array.from(t);
  return chars.length > n ? `${chars.slice(0, n).join('')}\u2026` : t;
}

export function formatTree(tree) {
  if (tree.length === 0) return '(no projects)\n';
  const lines = [];
  for (const cat of tree) {
    lines.push(cat.category);
    for (const proj of cat.projects) {
      const arch = proj.archived ? ' [archived]' : '';
      lines.push(`  ${proj.name}${arch}`);
      for (const s of proj.sessions) {
        const mark = s.status === 'running' ? '\u25cf' : '\u25cb';
        const title = clip(s.shortTitle || s.title, 70);
        lines.push(`    ${mark} ${s.id}  ${title}  (${s.engine}, ${s.status})`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatSessions(sessions) {
  if (sessions.length === 0) return '(no sessions)\n';
  const lines = sessions.map((s) => {
    const proj = s.project ? ` (${s.project})` : '';
    const title = clip(s.shortTitle || s.title, 70);
    return `${s.id}  [${s.status}]  ${s.engine}${proj}  ${title}`;
  });
  return `${lines.join('\n')}\n`;
}

export function formatSession(session, turns) {
  const lines = [
    `id: ${session.id}`,
    `title: ${session.title}`,
    `engine: ${session.engine}`,
    `status: ${session.status}`,
    `project: ${session.project ?? '(none)'}`,
  ];
  if (session.goalId != null) lines.push(`goal: #${session.goalId}`);
  if (session.cliId) lines.push(`cliId: ${session.cliId}`);
  lines.push(`createdAt: ${session.createdAt}`);
  lines.push(`updatedAt: ${session.updatedAt}`);
  if (turns.length > 0) {
    lines.push('turns:');
    for (const t of turns) {
      lines.push(`  [${t.role}] ${clip(t.text, 120)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatGoals(goals) {
  if (goals.length === 0) return '(no goals)\n';
  const lines = goals.map((g) => {
    const proj = g.project ? ` (${g.project})` : '';
    const kind = g.kind === 'group' ? 'group ' : '';
    return `${kind}#${g.id} [${g.status}]${proj}  ${clip(g.title, 80)}`;
  });
  return `${lines.join('\n')}\n`;
}

export function formatGoal(goal, events) {
  const lines = [
    `id: #${goal.id}`,
    `kind: ${goal.kind}`,
    `status: ${goal.status}`,
    `project: ${goal.project ?? '(none)'}`,
    `title: ${goal.title}`,
  ];
  if (goal.doneWhen) lines.push(`doneWhen: ${goal.doneWhen}`);
  if (goal.nonGoals) lines.push(`nonGoals: ${goal.nonGoals}`);
  lines.push(`autopilot: ${goal.autopilot ? 'on' : 'off'}`);
  if (goal.reopenCount > 0) lines.push(`reopenCount: ${goal.reopenCount}`);
  lines.push(`createdAt: ${goal.createdAt}`);
  if (goal.closedAt) lines.push(`closedAt: ${goal.closedAt}`);
  if (events.length > 0) {
    lines.push('events:');
    for (const e of events) {
      lines.push(`  ${e.at.slice(0, 10)} [${e.kind}] ${e.data}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatBoard({ proposals, parked }) {
  const lines = [];
  if (proposals.length === 0 && parked.length === 0) {
    return '(board is empty)\n';
  }
  if (proposals.length > 0) {
    lines.push('proposals:');
    for (const p of proposals) {
      const proj = p.project ? ` (${p.project})` : '';
      const goal = p.goal != null ? ` goal:#${p.goal}` : '';
      lines.push(`  #${p.id} [${p.kind}]${proj}${goal}  ${clip(p.text, 90)}`);
    }
  }
  if (parked.length > 0) {
    lines.push('parked:');
    for (const k of parked) {
      const proj = k.project ? ` (${k.project})` : '';
      lines.push(`  #${k.id}${proj}  ${clip(k.text, 90)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatBatches(batches) {
  if (batches.length === 0) return '(no batches)\n';
  const lines = batches.map((b) => {
    const s = summarizeBatch(b);
    const goal = b.goalId != null ? ` goal:#${b.goalId}` : '';
    const proj = b.project ? ` (${b.project})` : '';
    return `#${b.id} [${b.status}]${goal}${proj}  ${s.completed}/${s.total} (${s.percent}%)  ${clip(b.title, 70)}`;
  });
  return `${lines.join('\n')}\n`;
}

export function formatBatch(batch) {
  const s = summarizeBatch(batch);
  const lines = [
    `id: #${batch.id}`,
    `status: ${batch.status}`,
    `title: ${batch.title}`,
    `project: ${batch.project ?? '(none)'}`,
  ];
  if (batch.goalId != null) lines.push(`goal: #${batch.goalId}`);
  if (batch.baseBranch) lines.push(`baseBranch: ${batch.baseBranch}`);
  if (batch.integrationBranch) lines.push(`integrationBranch: ${batch.integrationBranch}`);
  lines.push(`concurrency: ${batch.maxConcurrency}`);
  lines.push(`progress: ${s.completed}/${s.total} (${s.percent}%)`);
  if (batch.riskTier) lines.push(`riskTier: ${batch.riskTier}`);
  if (Array.isArray(batch.tasks) && batch.tasks.length > 0) {
    lines.push('tasks:');
    for (const t of batch.tasks) {
      const err = t.error ? ` — ${clip(t.error, 60)}` : '';
      lines.push(`  #${t.id} [w${t.wave}] [${t.status}]  ${clip(t.title, 70)}${err}`);
    }
  }
  if (Array.isArray(batch.reviews) && batch.reviews.length > 0) {
    lines.push('reviews:');
    for (const r of batch.reviews) {
      const verdict = r.verdict ? ` (${r.verdict})` : '';
      const profile = r.profile ? ` ${r.profile}` : '';
      lines.push(`  #${r.id} r${r.round} [${r.status}]${verdict}${profile}  ${clip(r.summary, 60)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

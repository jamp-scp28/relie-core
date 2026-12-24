/** Human-readable text formatters for CLI commands. */

import { replyToPlainText } from '../../../web/public/lib/reply-sections.mjs';
import { summarizeBatch } from '../../domain/batches.mjs';
import { visiblePrs } from '../../domain/goal-prs.mjs';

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

export function formatSession(session, turns, { full = false } = {}) {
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
      // Sectioned replies (reviewCards: always) print as labeled sections, not raw tags.
      const text = t.role !== 'user' && String(t.text ?? '').includes('<reply') ? replyToPlainText(t.text) : t.text;
      if (full) {
        const idPart = t.id != null ? `#${t.id} ` : '';
        const authorPart = t.author ? ` (${t.author})` : '';
        lines.push(`  ${idPart}[${t.role}]${authorPart}:`);
        lines.push(String(text ?? ''));
      } else {
        lines.push(`  [${t.role}] ${clip(text, 120)}`);
      }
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

export function formatGoal(goal, events, sessions = []) {
  const lines = [
    `id: #${goal.id}`,
    `kind: ${goal.kind}`,
    `status: ${goal.status}`,
    `project: ${goal.project ?? '(none)'}`,
    `title: ${goal.title}`,
  ];
  if (goal.doneWhen) lines.push(`doneWhen: ${goal.doneWhen}`);
  if (goal.nonGoals) lines.push(`nonGoals: ${goal.nonGoals}`);
  if (goal.rules) lines.push(`rules: ${goal.rules}`);
  lines.push(`autopilot: ${goal.autopilot ? 'on' : 'off'}`);
  if (goal.reopenCount > 0) lines.push(`reopenCount: ${goal.reopenCount}`);
  lines.push(`createdAt: ${goal.createdAt}`);
  if (goal.closedAt) lines.push(`closedAt: ${goal.closedAt}`);
  if (sessions.length > 0) {
    lines.push('sessions:');
    for (const s of sessions) {
      const origin = s.origin ?? 'unknown';
      const title = clip(s.shortTitle || s.title, 70);
      lines.push(`  ${s.id}  [${s.status}]  (${origin})  ${s.engine}  ${title}`);
    }
  }
  if (events.length > 0) {
    lines.push('events:');
    for (const e of events) {
      lines.push(`  ${e.at.slice(0, 10)} [${e.kind}] ${e.data}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatRetros(retros, emptyText = '(no retros)\n') {
  if (!Array.isArray(retros) || retros.length === 0) return emptyText;
  const lines = retros.map((r) => {
    const scope = [];
    if (r.loopId != null) scope.push(`loop:#${r.loopId}`);
    if (r.goalId != null) scope.push(`goal:#${r.goalId}`);
    if (r.project) scope.push(`project:${r.project}`);
    const scopePart = scope.length > 0 ? ` (${scope.join(', ')})` : '';
    const summary = r.summary ? ` — ${clip(r.summary, 80)}` : '';
    return `#${r.id} [${r.status}] ${r.title || 'Retro'}${scopePart}${summary}`;
  });
  return `${lines.join('\n')}\n`;
}

export function formatRetro(retro) {
  const lines = [
    `id: #${retro.id}`,
    `status: ${retro.status}`,
  ];
  if (retro.outcome) lines.push(`outcome: ${retro.outcome}`);
  if (retro.title) lines.push(`title: ${retro.title}`);
  if (retro.loopId != null) lines.push(`loop: #${retro.loopId}`);
  if (retro.goalId != null) lines.push(`goal: #${retro.goalId}`);
  if (retro.project) lines.push(`project: ${retro.project}`);
  if (retro.sessionId) lines.push(`session: ${retro.sessionId}`);
  if (retro.summary) lines.push(`summary: ${retro.summary}`);

  const analysis = retro.metrics?.analysis;
  if (analysis && typeof analysis === 'object') {
    const counts = [
      `gaps=${analysis.gaps?.length ?? 0}`,
      `bugs=${analysis.bugs?.length ?? 0}`,
      `interventions=${analysis.interventions?.length ?? 0}`,
      `wentWell=${analysis.wentWell?.length ?? 0}`,
    ];
    lines.push(`analysis: ${counts.join(', ')}`);
  }

  const proposal = retro.metrics?.proposal;
  if (proposal && typeof proposal === 'object') {
    const adds = proposal.entries?.add?.length ?? 0;
    const edits = proposal.entries?.edit?.length ?? 0;
    const retires = proposal.entries?.retire?.length ?? 0;
    lines.push(`proposal: +${adds} add, ${edits} edit, ${retires} retire`);
  }

  lines.push(`createdAt: ${retro.createdAt}`);
  lines.push(`updatedAt: ${retro.updatedAt}`);
  return `${lines.join('\n')}\n`;
}

export function formatRetroEvidence(digests, retroId) {
  if (!Array.isArray(digests) || digests.length === 0) {
    return `(no evidence digests for retro #${retroId})\n`;
  }
  return `${digests.map((d) => d.digestText || JSON.stringify(d.digest)).join('\n\n')}\n`;
}

export function formatGoalFacts(facts, goalId) {
  const entries = Array.isArray(facts)
    ? facts
    : facts && typeof facts === 'object'
      ? Object.entries(facts).map(([jobName, value]) => ({ jobName, facts: value }))
      : [];
  if (entries.length === 0) {
    return goalId != null ? `(no facts for goal #${goalId})\n` : '(no facts)\n';
  }
  const lines = entries.map((f) => {
    const val = typeof f.facts === 'string' ? f.facts : JSON.stringify(f.facts);
    const ts = f.updatedAt ? ` (${f.updatedAt})` : '';
    return `${f.jobName}: ${clip(val, 100)}${ts}`;
  });
  return `${lines.join('\n')}\n`;
}

export function formatGoalRounds(rounds, goalId) {
  if (!Array.isArray(rounds) || rounds.length === 0) {
    return goalId != null ? `(no rounds for goal #${goalId})\n` : '(no rounds)\n';
  }
  const lines = rounds.map((r) => {
    const step = r.stepKey ? ` step:${r.stepKey}` : '';
    const outcome = r.outcome && typeof r.outcome === 'object'
      ? ` ${r.outcome.passed ? 'passed' : `new=${r.outcome.findings?.new ?? 0}, important=${r.outcome.findings?.important ?? 0}`}${r.outcome.head ? ` head:${r.outcome.head}` : ''}`
      : '';
    const ts = r.createdAt ? ` (${r.createdAt})` : '';
    return `${r.cycleId} r${r.round}${step}${outcome}${ts}`;
  });
  return `${lines.join('\n')}\n`;
}

/**
 * Groups visible goal PRs so any stack (shared non-empty `stackKey` with >1 PR or `layerCount > 1`)
 * is represented as a single entry.
 */
export function groupGoalPrEntries(prs) {
  const list = visiblePrs(prs);
  const entries = [];
  const stacks = new Map();

  for (const pr of list) {
    const key = typeof pr.stackKey === 'string' ? pr.stackKey.trim() : '';
    if (key) {
      let group = stacks.get(key);
      if (!group) {
        group = [];
        stacks.set(key, group);
        entries.push({ kind: 'stack', stackKey: key, layers: group });
      }
      group.push(pr);
    } else {
      entries.push({ kind: 'single', pr });
    }
  }

  return entries.map((entry) => {
    if (entry.kind !== 'stack') return entry;
    const layers = [...entry.layers].sort((a, b) => Number(a.layerIndex ?? 0) - Number(b.layerIndex ?? 0));
    const isStack = layers.length > 1 || layers.some((l) => Number(l.layerCount ?? 1) > 1);
    return isStack ? { kind: 'stack', stackKey: entry.stackKey, layers } : { kind: 'single', pr: layers[0] };
  });
}

export function formatGoalPrs(prs, goalId) {
  const entries = groupGoalPrEntries(prs);
  if (entries.length === 0) {
    return goalId != null ? `(no PRs for goal #${goalId})\n` : '(no PRs)\n';
  }
  const lines = entries.map((entry) => {
    if (entry.kind === 'stack') {
      const count = entry.layers.length;
      const refs = entry.layers
        .map((l) => (l.number != null ? `#${l.number}` : l.branch || l.url || '?'))
        .join(', ');
      const states = [...new Set(entry.layers.map((l) => l.state || 'open'))].join('/');
      const repo = entry.layers[0]?.repo ? `${entry.layers[0].repo} ` : '';
      return `[stack:${entry.stackKey}] ${repo}(${count} layer(s): ${refs}) [${states}]`;
    }
    const pr = entry.pr;
    const num = pr.number != null ? `#${pr.number} ` : '';
    const repo = pr.repo ? `${pr.repo} ` : '';
    const branch = pr.branch ? `${pr.branch}` : '';
    const url = pr.url ? `  ${pr.url}` : '';
    return `${repo}${num}${branch} [${pr.state || 'open'}]${url}`.trim();
  });
  return `${lines.join('\n')}\n`;
}

export function formatRetroIssues(issues) {
  if (!Array.isArray(issues) || issues.length === 0) {
    return '(no retro issues)\n';
  }
  const lines = issues.map((issue) => {
    const scope = [];
    if (issue.retroId != null) scope.push(`retro:#${issue.retroId}`);
    if (issue.loopId != null) scope.push(`loop:#${issue.loopId}`);
    if (issue.goalId != null) scope.push(`goal:#${issue.goalId}`);
    if (issue.area) scope.push(`area:${issue.area}`);
    const scopePart = scope.length > 0 ? ` (${scope.join(', ')})` : '';
    const sev = issue.severity ? `/${issue.severity}` : '';
    return `#${issue.id} [${issue.status}${sev}] ${issue.title}${scopePart}`;
  });
  return `${lines.join('\n')}\n`;
}

export function formatRetroAutoApplies(autoApplies) {
  if (!Array.isArray(autoApplies) || autoApplies.length === 0) {
    return '(no retro auto-applies)\n';
  }
  const lines = autoApplies.map((row) => {
    const before = row.revisionBefore ?? row.fromRevision;
    const after = row.revisionAfter ?? row.toRevision;
    const rev = after != null ? ` r${before ?? '?'}->r${after}` : '';
    const ts = row.createdAt ? ` (${row.createdAt})` : '';
    return `#${row.id} [${row.status}] retro:#${row.retroId} loop:#${row.loopId}${rev}${ts}`;
  });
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
    const auto = b.autonomy === 'auto' ? ' [auto]' : '';
    const pr = b.finish === 'pr' ? ' [pr]' : '';
    return `#${b.id} [${b.status}]${auto}${pr}${goal}${proj}  ${s.completed}/${s.total} (${s.percent}%)  ${clip(b.title, 70)}`;
  });
  return `${lines.join('\n')}\n`;
}

export function formatBatch(batch) {
  const s = summarizeBatch(batch);
  const lines = [
    `id: #${batch.id}`,
    `status: ${batch.status}`,
    `autonomy: ${batch.autonomy ?? 'manual'}`,
    `finish: ${batch.finish === 'pr' ? 'pr (push + open a pull request)' : 'merge (into base)'}`,
    `title: ${batch.title}`,
    `project: ${batch.project ?? '(none)'}`,
  ];
  if (batch.prUrl) lines.push(`pr: ${batch.prUrl}`);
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

/**
 * Format any value as pretty-printed JSON.
 * @param {unknown} data
 * @returns {string}
 */
export function formatJson(data) {
  return JSON.stringify(data, null, 2);
}

/**
 * Format a list of registered folder links.
 * @param {Array<{ name: string, path: string, project?: string | null, projects?: string[] }>} links
 * @returns {string}
 */
export function formatLinks(links) {
  if (!Array.isArray(links) || links.length === 0) {
    return '(no links)';
  }
  return links
    .map((link) => {
      const name = `@${String(link.name).replace(/^@/, '')}`;
      const projects = Array.isArray(link.projects)
        ? link.projects
        : link.project
          ? [link.project]
          : [];
      const tag = projects.length > 0 ? ` [${projects.join(', ')}]` : '';
      return `${name} -> ${link.path}${tag}`;
    })
    .join('\n');
}

/**
 * Format a list of projects.
 * @param {Array<{ name: string, category?: string, archived?: boolean, tools?: string[] }>} projects
 * @returns {string}
 */
export function formatProjects(projects) {
  if (!Array.isArray(projects) || projects.length === 0) {
    return '(no projects)';
  }
  return projects
    .map((proj) => {
      const cat = proj.category ? ` [${proj.category}]` : '';
      const arch = proj.archived ? ' (archived)' : '';
      const tools = Array.isArray(proj.tools) && proj.tools.length > 0 ? ` (${proj.tools.join(', ')})` : '';
      return `${proj.name}${cat}${arch}${tools}`;
    })
    .join('\n');
}

/**
 * Format a list of notes (first line as title).
 * @param {Array<{ id: number, text: string, updatedAt?: string }>} notes
 * @returns {string}
 */
export function formatNotes(notes) {
  if (!Array.isArray(notes) || notes.length === 0) {
    return '(no notes)';
  }
  return notes
    .map((note) => {
      const firstLine = String(note.text ?? '').split(/\r?\n/)[0].trim() || '(empty note)';
      const ts = note.updatedAt ? ` (${note.updatedAt})` : '';
      return `#${note.id} ${firstLine}${ts}`;
    })
    .join('\n');
}

/**
 * Format a list of reminders/tasks.
 * @param {Array<{ id: number, title: string, due?: string | null, dueTime?: string | null, doneAt?: string | null, project?: string | null, priority?: number, archived?: boolean }>} reminders
 * @returns {string}
 */
export function formatReminders(reminders) {
  if (!Array.isArray(reminders) || reminders.length === 0) {
    return '(no reminders)';
  }
  return reminders
    .map((rem) => {
      const check = rem.doneAt ? '[x]' : '[ ]';
      const when = [rem.due, rem.dueTime].filter(Boolean).join(' ');
      const whenPart = when ? ` (${when})` : '';
      const projPart = rem.project ? ` [${rem.project}]` : '';
      const archPart = rem.archived ? ' (archived)' : '';
      return `#${rem.id} ${check} ${rem.title}${whenPart}${projPart}${archPart}`;
    })
    .join('\n');
}

/**
 * Format a list of memories.
 * @param {Array<{ id: number, key: string, content: string, kind?: string, project?: string | null, repo?: string | null }>} memories
 * @returns {string}
 */
export function formatMemories(memories) {
  if (!Array.isArray(memories) || memories.length === 0) {
    return '(no memories)';
  }
  return memories
    .map((m) => {
      const scope = m.repo
        ? `repo:${m.repo}`
        : m.project
          ? `project:${m.project}`
          : 'global';
      const kindTag = m.kind && m.kind !== 'memory' ? ` [${m.kind}]` : '';
      return `#${m.id} (${scope})${kindTag} ${m.key}: ${m.content}`;
    })
    .join('\n');
}

/**
 * Format a CLI command result object for display.
 * @param {{ kind: string, data: any }} result
 * @param {{ json?: boolean }} [options]
 * @returns {string}
 */
export function formatResult(result, { json = false } = {}) {
  if (json) {
    return formatJson(result?.data ?? result);
  }

  if (!result || typeof result !== 'object') {
    return String(result ?? '');
  }

  const { kind, data } = result;
  switch (kind) {
    case 'link:list':
      return formatLinks(data);
    case 'link:add':
      return `Added link @${data.name} -> ${data.path}${data.project ? ` [${data.project}]` : ''}`;
    case 'link:add-each': {
      const added = data.added?.length ?? 0;
      const skipped = data.skipped?.length ?? 0;
      return `Added ${added} link(s) from ${data.dir}${skipped > 0 ? ` (${skipped} skipped)` : ''}`;
    }
    case 'link:set':
      return `Updated link @${data.name} -> ${data.path}`;
    case 'link:rm':
      return `Removed link @${data.name}`;

    case 'project:list':
      return formatProjects(data);
    case 'project:add':
      return `Added project ${data.name}${data.category ? ` [${data.category}]` : ''}`;
    case 'project:set':
      return `Updated project ${data.name}`;
    case 'project:rename':
      return `Renamed project ${data.oldName} -> ${data.newName}`;
    case 'project:rm':
      return `${data.hard ? 'Purged' : 'Removed'} project ${data.name}`;
    case 'project:link':
      return `Linked ${data.kind}:${data.ref} to project ${data.project}`;
    case 'project:unlink':
      return `Unlinked ${data.kind}:${data.ref} from project ${data.project}`;

    case 'note:list':
      return formatNotes(data);
    case 'note:add':
      return `Added note #${data.id}`;
    case 'note:edit':
      return `Updated note #${data.id}`;
    case 'note:rm':
      return `Removed note #${data.id}`;

    case 'reminder:list':
      return formatReminders(data);
    case 'reminder:add':
      return `Added reminder #${data.id}: ${data.title}`;
    case 'reminder:done':
      return data.done
        ? `Completed reminder #${data.id}`
        : `Reopened reminder #${data.id}`;
    case 'reminder:rm':
      return `Removed reminder #${data.id}`;

    case 'settings:show':
    case 'settings:set': {
      const agyVal = data.agyPermissionMode
        ? data.agyPermissionMode
        : `inherit (${data.effectiveAgyPermissionMode})`;
      const codexVal = data.codexPermissionMode
        ? data.codexPermissionMode
        : `inherit (${data.effectiveCodexPermissionMode ?? data.permissionMode})`;
      const workerVal = data.workerPermissionMode
        ? data.workerPermissionMode
        : `inherit (${data.effectiveWorkerPermissionMode})`;
      const lines = [
        `defaultAgent: ${data.defaultAgent || '(none)'}`,
        `permissionMode: ${data.permissionMode}`,
        `agyPermissionMode: ${agyVal}`,
        `codexPermissionMode: ${codexVal}`,
        `workerPermissionMode: ${workerVal}`,
        `claudeModel: ${data.claudeModel || '(CLI default)'}`,
        `agyModel: ${data.agyModel || '(CLI default)'}`,
        `codexModel: ${data.codexModel || '(CLI default)'}`,
        `codexReasoningEffort: ${data.codexReasoningEffort || '(CLI default)'}`,
        `reviewCards: ${data.reviewCards || 'auto'}`,
      ];
      return kind === 'settings:set'
        ? `Updated settings:\n${lines.map((l) => `  ${l}`).join('\n')}`
        : lines.join('\n');
    }
    case 'memory:list':
      return formatMemories(data);
    case 'memory:save': {
      const scope = data.repo
        ? `repo:${data.repo}`
        : data.project
          ? `project:${data.project}`
          : 'global';
      return `Saved memory #${data.id} (${scope}) ${data.key}`;
    }
    case 'memory:rm':
      return data.id != null
        ? `Removed memory #${data.id}`
        : `Removed memory "${data.key}"`;

    default:
      return formatJson(data);
  }
}

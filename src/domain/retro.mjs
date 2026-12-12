/**
 * Pure domain rules for loop retrospectives: prompt construction (IDs only,
 * never transcripts), `<loop-revision>` parsing, and proposal validation
 * against default hard stops and template/playbook caps.
 */

import { DEFAULT_HARD_STOPS, hardStopKey } from './coordinator.mjs';

const ANALYSIS_BLOCK_RE = /<loop-analysis\b[^>]*>([\s\S]*?)<\/loop-analysis>/gi;
const REVISION_BLOCK_RE = /<loop-revision\b[^>]*>([\s\S]*?)<\/loop-revision>/gi;
const CONSECUTIVE_FAILURE_EXPR_RE =
  /^consecutive[_\s-]*failures\s*(>=|>|=)\s*(\d+)$/i;
const REMOVAL_PREFIX_RE = /^(?:!|-|remove\s+|drop\s+|disable\s+|skip\s+|no\s+)/i;

/**
 * Built-in instructions for the loop retrospective session (formerly the `/loop-retro` skill).
 * A workspace can override them with `<workspace>/plugins/loops/skills/loop-retro/SKILL.md`.
 */
export const LOOP_RETRO_INSTRUCTIONS = `# Loop Retrospective (\`/loop-retro\`)

Review recent executions of a loop template and propose targeted, evidence-backed revisions to the template and its playbook entries.

## 1. Start From The Digests, Then Inspect On Demand

The retrospective prompt contains a **digest per goal** (launches by origin, human interventions, resume notes, errors, conflicts, and the highest-signal sessions) plus the IDs of the sessions it kept. Full transcripts are intentionally omitted. Interventions marked \`probably-human\` come from sessions where the author was not recorded; treat them as likely, not certain.

When you need to verify what happened in a run:
- Inspect a goal, its events and its sessions with the \`goal show <id>\` command listed in the Observation Window (add \`--json\` for structured output)
- Read full session turns with the \`session <id> --full\` command listed in the Observation Window

Focus on sessions that failed, paused on unexpected hard stops, retried repeatedly, or drifted from \`doneWhen\`.

## 2. Hard-Stop & Cap Guardrails

- **Default hard stops are immutable:** Never remove or weaken \`merge\`, \`prod release\`, \`coursework submit/post\`, \`delete\`, \`goal close\`, or \`2 consecutive failures\`.
- **Loopless targets:** When no loop template is present, propose playbook \`entries\` only (do not propose template edits).
- **Stay within caps:**
  - \`steps\`: max 12 steps, max 600 chars per step prompt
  - \`hardStops\`: max 20 stops
  - \`summary\` / \`doneWhen\`: max 500 chars each
  - \`entries\`: max 20 active entries total and max 4000 total chars across active entries; max 400 chars per entry; per retro max 5 \`add\`, 5 \`edit\`, 5 \`retire\`
  - \`changes\`: max 10 change justifications
- **Prefer pruning over bloat:** Retire or edit stale/redundant entries before adding new ones.
- **No evidence, no change:** Every entry in \`changes\` must cite specific goal/session IDs observed in the window. If no revision is warranted, leave fields unchanged and emit empty \`entries\` diffs and \`changes: []\`.

## 3. Output Format (\`<loop-analysis>\` then \`<loop-revision>\`)

First emit a \`<loop-analysis>\` block containing valid JSON with \`gaps\`, \`bugs\`, \`interventions\`, and \`wentWell\` (each item grounded with session/turn evidence), then end your response with a single \`<loop-revision>\` block containing valid JSON:

\`\`\`xml
<loop-revision>
{
  "summary": "Brief summary of findings and proposed edits",
  "steps": [
    { "id": "plan", "prompt": "Concise step prompt" }
  ],
  "doneWhen": "Updated completion criteria",
  "hardStops": [
    "merge",
    "prod release",
    "coursework submit/post",
    "delete",
    "goal close",
    "2 consecutive failures"
  ],
  "entries": {
    "add": [
      { "title": "Short rule", "content": "Actionable guidance", "kind": "lesson" }
    ],
    "edit": [
      { "id": "existing-id", "title": "Refined rule", "content": "Updated guidance" }
    ],
    "retire": ["obsolete-id"]
  },
  "changes": [
    {
      "id": "c1",
      "area": "steps",
      "why": "Why this change fixes an observed failure mode",
      "evidence": ["goal:42", "session:s-108"]
    }
  ],
  "issues": [
    {
      "title": "Short issue title",
      "body": "Details of the recurring or systemic issue",
      "area": "tooling"
    }
  ]
}
</loop-revision>
\`\`\``;

export const RETRO_CAPS = Object.freeze({
  maxSteps: 12,
  maxStepPromptChars: 600,
  maxHardStops: 20,
  maxSummaryChars: 500,
  maxDoneWhenChars: 500,
  maxEntries: 20,
  maxEntryChars: 400,
  maxEntriesChars: 4000,
  maxEntryAdds: 5,
  maxEntryEdits: 5,
  maxEntryRetires: 5,
  maxChanges: 10,
});

const DEFAULT_STOP_ID_BY_KEY = new Map([
  ['merge', 'merge'],
  ['git_merge', 'merge'],
  ['prod_release', 'prod_release'],
  ['prod_deploy', 'prod_release'],
  ['prod_deployment', 'prod_release'],
  ['production_release', 'prod_release'],
  ['production_deploy', 'prod_release'],
  ['production_deployment', 'prod_release'],
  ['promote', 'prod_release'],
  ['promote_to_prod', 'prod_release'],
  ['coursework_submit_post', 'coursework_submit_post'],
  ['coursework_submit', 'coursework_submit_post'],
  ['coursework_post', 'coursework_submit_post'],
  ['delete', 'delete'],
  ['rm', 'delete'],
  ['goal_close', 'goal_close'],
  ['close_goal', 'goal_close'],
  ['consecutive_failures_2', 'consecutive_failures_2'],
  ['2_consecutive_failures', 'consecutive_failures_2'],
  ['two_consecutive_failures', 'consecutive_failures_2'],
  ['consecutive_failures', 'consecutive_failures_2'],
]);

const DEFAULT_STOP_BY_ID = new Map(DEFAULT_HARD_STOPS.map((stop) => [stop.id, stop]));

function stripCodeFences(raw) {
  const trimmed = String(raw ?? '').trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Trims a retro summary exceeding `maxChars` and appends `"…"`.
 * @param {unknown} value
 * @param {number} [maxChars]
 * @returns {string}
 */
export function trimSummary(value, maxChars = RETRO_CAPS.maxSummaryChars) {
  const text = cleanString(value);
  if (!text) return '';
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return '…';
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function normalizeIdToken(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim().replace(/^#/, '');
    return trimmed || null;
  }
  return null;
}

function pushUnique(list, seen, value) {
  const id = normalizeIdToken(value);
  if (!id || seen.has(id)) return;
  seen.add(id);
  list.push(id);
}

function extractWindowIds(window) {
  const goalIds = [];
  const seenGoals = new Set();
  const sessionIds = [];
  const seenSessions = new Set();

  if (!window) {
    return { goalIds, sessionIds };
  }

  const collectRun = (item) => {
    if (!item || typeof item !== 'object') return;
    pushUnique(goalIds, seenGoals, item.goalId ?? item.goal_id ?? item.goal?.id);
    pushUnique(sessionIds, seenSessions, item.sessionId ?? item.session_id ?? item.session?.id);
    if (Array.isArray(item.sessionIds ?? item.session_ids)) {
      for (const sid of item.sessionIds ?? item.session_ids) {
        pushUnique(sessionIds, seenSessions, sid);
      }
    }
  };

  if (Array.isArray(window)) {
    for (const item of window) collectRun(item);
    return { goalIds, sessionIds };
  }

  if (typeof window !== 'object') {
    return { goalIds, sessionIds };
  }

  const rawGoalIds = Array.isArray(window.goalIds ?? window.goal_ids)
    ? window.goalIds ?? window.goal_ids
    : [];
  for (const id of rawGoalIds) {
    pushUnique(goalIds, seenGoals, id);
  }

  const rawGoals = Array.isArray(window.goals) ? window.goals : [];
  for (const goal of rawGoals) {
    if (goal && typeof goal === 'object') {
      pushUnique(goalIds, seenGoals, goal.id ?? goal.goalId ?? goal.goal_id);
      if (Array.isArray(goal.sessionIds ?? goal.session_ids)) {
        for (const sid of goal.sessionIds ?? goal.session_ids) {
          pushUnique(sessionIds, seenSessions, sid);
        }
      }
      if (Array.isArray(goal.sessions)) {
        for (const sess of goal.sessions) {
          pushUnique(
            sessionIds,
            seenSessions,
            sess && typeof sess === 'object' ? sess.id ?? sess.sessionId ?? sess.session_id : sess,
          );
        }
      }
    } else {
      pushUnique(goalIds, seenGoals, goal);
    }
  }

  const rawSessionIds = Array.isArray(window.sessionIds ?? window.session_ids)
    ? window.sessionIds ?? window.session_ids
    : [];
  for (const id of rawSessionIds) {
    pushUnique(sessionIds, seenSessions, id);
  }

  const rawSessions = Array.isArray(window.sessions) ? window.sessions : [];
  for (const session of rawSessions) {
    if (session && typeof session === 'object') {
      pushUnique(sessionIds, seenSessions, session.id ?? session.sessionId ?? session.session_id);
      pushUnique(goalIds, seenGoals, session.goalId ?? session.goal_id);
    } else {
      pushUnique(sessionIds, seenSessions, session);
    }
  }

  const rawRuns = Array.isArray(window.runs ?? window.items) ? window.runs ?? window.items : [];
  for (const item of rawRuns) {
    collectRun(item);
  }

  return { goalIds, sessionIds };
}

function formatTargetSection(target) {
  const lines = ['## Target'];
  if (typeof target === 'string' && target.trim()) {
    lines.push(`- target: ${target.trim()}`);
    return lines.join('\n');
  }
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    lines.push('- (unspecified)');
    return lines.join('\n');
  }

  const safeFields = [
    ['type', target.type ?? target.kind],
    ['id', target.id],
    ['name', target.name],
    ['project', target.project],
    ['repo', target.repo],
    ['goalId', target.goalId ?? target.goal_id],
    ['templateId', target.templateId ?? target.template_id],
    ['loopId', target.loopId ?? target.loop_id],
    ['scope', target.scope],
    ['reason', target.reason],
  ];

  for (const [label, value] of safeFields) {
    if (value === null || value === undefined) continue;
    const str = String(value).trim();
    if (str) lines.push(`- ${label}: ${str}`);
  }

  if (lines.length === 1) {
    lines.push('- (unspecified)');
  }
  return lines.join('\n');
}

function formatStepLine(step, index) {
  if (typeof step === 'string') {
    return `  ${index + 1}. ${step.trim()}`;
  }
  if (step && typeof step === 'object') {
    const id = cleanString(step.id ?? step.key);
    const title = cleanString(step.title);
    const prompt = cleanString(step.prompt ?? step.description ?? step.text);
    const label = [id, title].filter(Boolean).join(' / ');
    if (label && prompt) return `  ${index + 1}. [${label}] ${prompt}`;
    if (label) return `  ${index + 1}. [${label}]`;
    if (prompt) return `  ${index + 1}. ${prompt}`;
  }
  return `  ${index + 1}. ${String(step)}`;
}

function formatHardStopLabel(stop) {
  if (typeof stop === 'string') return stop.trim();
  if (stop && typeof stop === 'object') {
    const label = cleanString(stop.label ?? stop.id ?? stop.effect);
    const desc = cleanString(stop.description);
    if (label && desc) return `${label} (${desc})`;
    return label || desc;
  }
  return '';
}

function formatTemplateSection(template) {
  const lines = ['## Current Loop Template'];
  if (!template || typeof template !== 'object') {
    lines.push('- (none)');
    return lines.join('\n');
  }

  if (template.id != null) lines.push(`- id: ${template.id}`);
  if (cleanString(template.name)) lines.push(`- name: ${cleanString(template.name)}`);
  if (cleanString(template.description)) {
    lines.push(`- description: ${cleanString(template.description)}`);
  }
  if (cleanString(template.doneWhen ?? template.done_when)) {
    lines.push(`- doneWhen: ${cleanString(template.doneWhen ?? template.done_when)}`);
  }

  const steps = Array.isArray(template.steps) ? template.steps : [];
  if (steps.length > 0) {
    lines.push('- steps:');
    steps.forEach((step, idx) => {
      lines.push(formatStepLine(step, idx));
    });
  } else {
    lines.push('- steps: (none)');
  }

  const customStops = Array.isArray(template.hardStops ?? template.hard_stops)
    ? (template.hardStops ?? template.hard_stops).map(formatHardStopLabel).filter(Boolean)
    : [];
  lines.push(
    `- defaultHardStops (cannot be removed): ${DEFAULT_HARD_STOPS.map((s) => s.label).join(', ')}`,
  );
  lines.push(
    `- customHardStops: ${customStops.length > 0 ? customStops.join(', ') : '(none)'}`,
  );

  return lines.join('\n');
}

function formatEntryLine(entry, idx) {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    return trimmed ? `- [${idx + 1}] ${trimmed}` : '';
  }
  if (!entry || typeof entry !== 'object') return '';
  const id = entry.id ?? entry.key ?? idx + 1;
  const kind = cleanString(entry.kind ?? entry.category ?? entry.area);
  const status = cleanString(entry.status);
  const retired = entry.retired === true || status === 'retired' || status === 'archived';
  const title = cleanString(entry.title ?? entry.key);
  const body = cleanString(entry.content ?? entry.text ?? entry.body ?? entry.lesson ?? entry.summary);
  const tags = [kind, retired ? 'retired' : status].filter(Boolean).join('/');
  const tagPart = tags ? ` (${tags})` : '';
  const text = title && body && title !== body ? `${title}: ${body}` : title || body;
  if (!text) return '';
  return `- [${id}]${tagPart} ${text}`;
}

function formatEntriesSection(entries) {
  const lines = ['## Current Playbook Entries'];
  const list = Array.isArray(entries) ? entries.map(formatEntryLine).filter(Boolean) : [];
  if (list.length === 0) {
    lines.push('- (none)');
  } else {
    lines.push(...list);
  }
  return lines.join('\n');
}

function formatWindowSection(window, cliCommand = 'relie') {
  const cli = cleanString(cliCommand) || 'relie';
  const { goalIds, sessionIds } = extractWindowIds(window);
  const lines = [
    '## Observation Window',
    'Only the kept sessions are listed (each digest says how many were omitted); transcripts are omitted.',
    'Inspect specific records on demand with:',
    `- \`${cli} goal show <id>\``,
    `- \`${cli} session <id> --full\``,
  ];

  if (window && typeof window === 'object' && !Array.isArray(window)) {
    const meta = [];
    if (window.label) meta.push(`label=${String(window.label).trim()}`);
    if (window.since) meta.push(`since=${String(window.since).trim()}`);
    if (window.until) meta.push(`until=${String(window.until).trim()}`);
    if (window.from) meta.push(`from=${String(window.from).trim()}`);
    if (window.to) meta.push(`to=${String(window.to).trim()}`);
    if (window.limit != null) meta.push(`limit=${window.limit}`);
    if (window.days != null) meta.push(`days=${window.days}`);
    if (window.omittedSessions) meta.push(`omittedSessions=${window.omittedSessions}`);
    if (meta.length > 0) {
      lines.push(`- window: ${meta.join(', ')}`);
    }
  }

  lines.push('### Goal IDs');
  if (goalIds.length === 0) {
    lines.push('- (none)');
  } else {
    for (const id of goalIds) {
      lines.push(`- ${id}`);
    }
  }

  lines.push('### Session IDs');
  if (sessionIds.length === 0) {
    lines.push('- (none)');
  } else {
    for (const id of sessionIds) {
      lines.push(`- ${id}`);
    }
  }

  return lines.join('\n');
}

function formatDigestsSection(digests) {
  const list = Array.isArray(digests)
    ? digests.map((d) => cleanString(d)).filter(Boolean)
    : [];
  if (list.length === 0) return '';
  return ['## Session Digests', ...list].join('\n');
}

/**
 * Builds the retrospective prompt for revising a loop template and/or its playbook entries.
 * Lists goal and session IDs only (never transcripts) alongside `<cliCommand> goal show <id>`
 * and `<cliCommand> session <id> --full` commands for on-demand inspection.
 *
 * @param {{
 *   target?: string | Record<string, unknown> | null,
 *   template?: Record<string, unknown> | null,
 *   entries?: Array<unknown>,
 *   window?: Record<string, unknown> | Array<unknown> | null,
 *   digests?: string[],
 *   cliCommand?: string,
 *   skillText?: string | null,
 * }} [params]
 * @returns {string}
 */
export function buildRetroPrompt({
  target = null,
  template = null,
  entries = [],
  window = null,
  digests = [],
  cliCommand = 'relie',
  skillText = '',
} = {}) {
  const cli = cleanString(cliCommand) || 'relie';
  const hasTemplate = Boolean(template && typeof template === 'object');

  const introLines = [
    'You are running a loop retrospective.',
    hasTemplate
      ? 'Review the target loop template, current playbook entries, and the observation window of goal and session IDs.'
      : 'Review the target, current playbook entries, and the observation window of goal and session IDs. Because this is a loopless target (no loop template), propose playbook entries only.',
    `Use \`${cli} goal show <id>\` and \`${cli} session <id> --full\` to read full turns when you need details for specific IDs.`,
  ];

  const sections = [introLines.join(' ')];

  const cleanSkill = cleanString(skillText);
  if (cleanSkill) {
    sections.push(`## Retro Skill\n${cleanSkill}`);
  }

  sections.push(formatTargetSection(target));
  sections.push(formatTemplateSection(template));
  sections.push(formatEntriesSection(entries));
  sections.push(formatWindowSection(window, cli));

  const digestsSection = formatDigestsSection(digests);
  if (digestsSection) {
    sections.push(digestsSection);
  }

  const guardrailLines = [
    '## Guardrails & Caps',
    `- Never remove default hard stops: ${DEFAULT_HARD_STOPS.map((s) => s.label).join(', ')}.`,
    `- Caps: maxSteps=${RETRO_CAPS.maxSteps}, maxStepPromptChars=${RETRO_CAPS.maxStepPromptChars}, maxHardStops=${RETRO_CAPS.maxHardStops}, maxSummaryChars=${RETRO_CAPS.maxSummaryChars}, maxDoneWhenChars=${RETRO_CAPS.maxDoneWhenChars}, maxEntries=${RETRO_CAPS.maxEntries}, maxEntryChars=${RETRO_CAPS.maxEntryChars}, maxEntriesChars=${RETRO_CAPS.maxEntriesChars}, maxEntryAdds=${RETRO_CAPS.maxEntryAdds}, maxEntryEdits=${RETRO_CAPS.maxEntryEdits}, maxEntryRetires=${RETRO_CAPS.maxEntryRetires}, maxChanges=${RETRO_CAPS.maxChanges}.`,
  ];
  if (!hasTemplate) {
    guardrailLines.push(
      '- Loopless target: propose playbook `entries` only (do not propose template `steps`, `doneWhen`, or `hardStops`).',
    );
  }
  sections.push(guardrailLines.join('\n'));

  sections.push(
    [
      '## Analysis Format',
      'First, emit a `<loop-analysis>` JSON block before `<loop-revision>` covering `gaps`, `bugs`, `interventions`, and `wentWell`, with each item grounded in session/turn evidence:',
      '<loop-analysis>',
      '{',
      '  "gaps": [',
      '    { "summary": "Missing or unclear instruction", "evidence": [{ "sessionId": "s-1", "turn": 3 }] }',
      '  ],',
      '  "bugs": [',
      '    { "summary": "Observed tool or code bug", "evidence": [{ "sessionId": "s-1", "turn": 5 }] }',
      '  ],',
      '  "interventions": [',
      '    { "summary": "Human intervention or hard-stop pause", "evidence": [{ "sessionId": "s-2", "turn": 2 }] }',
      '  ],',
      '  "wentWell": [',
      '    { "summary": "Effective pattern to preserve", "evidence": [{ "sessionId": "s-3", "turn": 4 }] }',
      '  ]',
      '}',
      '</loop-analysis>',
    ].join('\n'),
  );

  const revisionLines = [
    '## Revision Format',
    hasTemplate
      ? 'After `<loop-analysis>`, respond with a single `<loop-revision>` block containing valid JSON:'
      : 'After `<loop-analysis>`, respond with a single `<loop-revision>` block containing valid JSON proposing playbook `entries` only (omit `steps`, `doneWhen`, and `hardStops`):',
    '<loop-revision>',
    '{',
    '  "summary": "Brief summary of retrospective findings and proposed changes",',
  ];
  if (hasTemplate) {
    revisionLines.push(
      '  "steps": [{ "id": "plan", "prompt": "Step instruction" }],',
      '  "doneWhen": "Updated completion condition",',
      '  "hardStops": ["merge", "prod release", "coursework submit/post", "delete", "goal close", "2 consecutive failures"],',
    );
  }
  revisionLines.push(
    '  "entries": {',
    '    "add": [{ "title": "Short rule title", "content": "Concise guidance", "kind": "lesson" }],',
    '    "edit": [{ "id": "entry-id", "title": "Updated title", "content": "Updated guidance" }],',
    '    "retire": ["obsolete-entry-id"]',
    '  },',
    '  "changes": [',
    '    { "id": "c1", "area": "entries", "why": "Reason grounded in runs", "evidence": ["goal:1", "session:s-1"] }',
    '  ],',
    '  "issues": [',
    '    { "title": "Short issue title", "body": "Systemic or recurring issue details", "area": "tooling" }',
    '  ]',
    '}',
    '</loop-revision>',
  );
  sections.push(revisionLines.join('\n'));

  return sections.join('\n\n');
}

function normalizeSteps(raw) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return raw;
  const out = [];
  for (const step of raw) {
    if (typeof step === 'string') {
      const trimmed = step.trim();
      if (trimmed) out.push(trimmed);
    } else if (step && typeof step === 'object' && !Array.isArray(step)) {
      out.push({ ...step });
    }
  }
  return out;
}

function normalizeHardStops(raw) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return raw;
  const out = [];
  for (const stop of raw) {
    if (typeof stop === 'string') {
      const trimmed = stop.trim();
      if (trimmed) out.push(trimmed);
    } else if (stop && typeof stop === 'object' && !Array.isArray(stop)) {
      out.push({ ...stop });
    }
  }
  return out;
}

function normalizeAddEntry(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { content: trimmed } : null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return { ...raw };
}

function normalizeEditEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return { ...raw };
}

function normalizeRetireEntry(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...raw };
  }
  return null;
}

function normalizeEntriesDiff(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { add: [], edit: [], retire: [] };
  }
  const addRaw = Array.isArray(raw.add) ? raw.add : [];
  const editRaw = Array.isArray(raw.edit)
    ? raw.edit
    : Array.isArray(raw.update)
      ? raw.update
      : [];
  const retireRaw = Array.isArray(raw.retire)
    ? raw.retire
    : Array.isArray(raw.remove)
      ? raw.remove
      : Array.isArray(raw.delete)
        ? raw.delete
        : [];

  return {
    add: addRaw.map(normalizeAddEntry).filter(Boolean),
    edit: editRaw.map(normalizeEditEntry).filter(Boolean),
    retire: retireRaw.map(normalizeRetireEntry).filter((v) => v !== null),
  };
}

function normalizeEvidence(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (typeof item === 'number' && Number.isFinite(item)) return String(item);
        if (item && typeof item === 'object') {
          const ref = item.ref ?? item.id ?? item.sessionId ?? item.goalId;
          if (typeof ref === 'string' || typeof ref === 'number') return String(ref).trim();
        }
        return '';
      })
      .filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [raw.trim()];
  }
  return [];
}

function normalizeChanges(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  raw.forEach((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const idRaw = item.id;
    const id =
      typeof idRaw === 'string' && idRaw.trim()
        ? idRaw.trim()
        : typeof idRaw === 'number' && Number.isFinite(idRaw)
          ? String(idRaw)
          : `c${idx + 1}`;
    const area = cleanString(item.area ?? item.section ?? '');
    const why = cleanString(item.why ?? item.reason ?? '');
    const evidence = normalizeEvidence(item.evidence);
    out.push({ id, area, why, evidence });
  });
  return out;
}

function normalizeIssues(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push({ title: trimmed, body: '', area: '' });
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const title = cleanString(item.title ?? item.summary ?? item.name ?? '');
    const body = cleanString(item.body ?? item.description ?? item.detail ?? item.content ?? '');
    const area = cleanString(item.area ?? item.category ?? item.scope ?? '');
    if (!title && !body) continue;
    out.push({
      title: title || body.slice(0, 80),
      body,
      area,
    });
  }
  return out;
}

function parseJsonTagBlock(text, blockRe, tagName) {
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, error: 'Empty or missing retro output', raw: null, parsed: null };
  }

  const matches = [...text.matchAll(blockRe)];
  if (matches.length === 0) {
    return { ok: false, error: `Missing <${tagName}> block`, raw: null, parsed: null };
  }

  const rawInner = matches[matches.length - 1][1];
  const cleaned = stripCodeFences(rawInner);
  if (!cleaned) {
    return { ok: false, error: `Empty <${tagName}> block`, raw: rawInner, parsed: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Invalid JSON in <${tagName}> block: ${msg}`,
      raw: rawInner,
      parsed: null,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `<${tagName}> must be a JSON object`,
      raw: rawInner,
      parsed: null,
    };
  }

  return { ok: true, error: null, raw: rawInner, parsed };
}

function normalizeAnalysisEvidenceEntry(entry) {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    return trimmed || null;
  }
  if (typeof entry === 'number' && Number.isFinite(entry)) {
    return String(entry);
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const sessionId = cleanString(entry.sessionId ?? entry.session_id ?? entry.session ?? '');
    const turnRaw =
      entry.turn ?? entry.turnIndex ?? entry.turn_index ?? entry.turnNumber ?? entry.turn_number;
    const turn =
      typeof turnRaw === 'number' && Number.isFinite(turnRaw)
        ? turnRaw
        : typeof turnRaw === 'string' && turnRaw.trim()
          ? turnRaw.trim()
          : null;
    if (sessionId || turn !== null) {
      return {
        ...(sessionId ? { sessionId } : {}),
        ...(turn !== null ? { turn } : {}),
      };
    }
    const ref = entry.ref ?? entry.id ?? entry.goalId ?? entry.goal_id;
    if (typeof ref === 'string' || (typeof ref === 'number' && Number.isFinite(ref))) {
      const str = String(ref).trim();
      return str || null;
    }
  }
  return null;
}

function normalizeAnalysisEvidence(raw, item = null) {
  const list = Array.isArray(raw)
    ? raw
    : raw !== undefined && raw !== null
      ? [raw]
      : [];
  const out = list.map(normalizeAnalysisEvidenceEntry).filter((v) => v !== null);
  if (out.length > 0 || !item || typeof item !== 'object') {
    return out;
  }
  const fallback = normalizeAnalysisEvidenceEntry(item);
  return fallback !== null ? [fallback] : [];
}

function normalizeAnalysisItems(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push({ summary: trimmed, evidence: [] });
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const summary = cleanString(
      item.summary ?? item.description ?? item.title ?? item.text ?? item.message ?? '',
    );
    const evidence = normalizeAnalysisEvidence(item.evidence, item);
    out.push({ summary, evidence });
  }
  return out;
}

function failAnalysis(error, raw = null) {
  return {
    ok: false,
    gaps: [],
    bugs: [],
    interventions: [],
    wentWell: [],
    error,
    raw,
    data: null,
  };
}

/**
 * Fail-safe parser for `<loop-analysis>...</loop-analysis>` JSON blocks.
 * Never throws; returns `{ ok: false, error, ... }` when missing or malformed.
 *
 * @param {string | null | undefined} text
 */
export function parseRetroAnalysis(text) {
  const block = parseJsonTagBlock(text, ANALYSIS_BLOCK_RE, 'loop-analysis');
  if (!block.ok) {
    return failAnalysis(block.error, block.raw);
  }

  const { parsed, raw } = block;
  const gaps = normalizeAnalysisItems(parsed.gaps);
  const bugs = normalizeAnalysisItems(parsed.bugs);
  const interventions = normalizeAnalysisItems(parsed.interventions);
  const wentWell = normalizeAnalysisItems(
    parsed.wentWell !== undefined ? parsed.wentWell : parsed.went_well,
  );

  return {
    ok: true,
    gaps,
    bugs,
    interventions,
    wentWell,
    error: null,
    raw,
    data: parsed,
  };
}

function failProposal(error, raw = null) {
  return {
    ok: false,
    summary: '',
    steps: null,
    doneWhen: null,
    hardStops: null,
    entries: { add: [], edit: [], retire: [] },
    changes: [],
    issues: [],
    error,
    raw,
    data: null,
  };
}

/**
 * Fail-safe parser for `<loop-revision>...</loop-revision>` JSON blocks.
 * Never throws; returns `{ ok: false, error, ... }` when missing or malformed.
 *
 * @param {string | null | undefined} text
 */
export function parseRetroProposal(text) {
  const block = parseJsonTagBlock(text, REVISION_BLOCK_RE, 'loop-revision');
  if (!block.ok) {
    return failProposal(block.error, block.raw);
  }

  const { parsed, raw } = block;
  const summary = trimSummary(parsed.summary, RETRO_CAPS.maxSummaryChars);
  const steps = normalizeSteps(parsed.steps);
  const doneWhenRaw = parsed.doneWhen !== undefined ? parsed.doneWhen : parsed.done_when;
  const doneWhen =
    doneWhenRaw === undefined || doneWhenRaw === null
      ? null
      : typeof doneWhenRaw === 'string'
        ? doneWhenRaw.trim()
        : String(doneWhenRaw);
  const hardStopsRaw = parsed.hardStops !== undefined ? parsed.hardStops : parsed.hard_stops;
  const hardStops = normalizeHardStops(hardStopsRaw);
  const entries = normalizeEntriesDiff(parsed.entries);
  const changes = normalizeChanges(parsed.changes);
  const issues = normalizeIssues(parsed.issues);

  return {
    ok: true,
    summary,
    steps,
    doneWhen,
    hardStops,
    entries,
    changes,
    issues,
    error: null,
    raw,
    data: parsed,
  };
}

function defaultStopIdFor(stop) {
  if (stop == null) return null;

  if (typeof stop === 'object' && !Array.isArray(stop)) {
    if (stop.enabled === false || stop.disabled === true || stop.removed === true || stop.remove) {
      return null;
    }
    if (typeof stop.id === 'string' && DEFAULT_STOP_BY_ID.has(stop.id.trim())) {
      return stop.id.trim();
    }
    const candidate = stop.effect ?? stop.id ?? stop.label;
    if (typeof candidate === 'string') {
      return defaultStopIdFor(candidate);
    }
    return null;
  }

  if (typeof stop !== 'string') return null;
  const trimmed = stop.trim();
  if (!trimmed) return null;
  if (REMOVAL_PREFIX_RE.test(trimmed)) return null;

  const failureMatch = CONSECUTIVE_FAILURE_EXPR_RE.exec(trimmed);
  if (failureMatch) {
    const op = failureMatch[1];
    const threshold = Number.parseInt(failureMatch[2], 10);
    // Weakening the threshold above 2 (e.g. `>= 5`) does not satisfy the 2-failure default stop.
    const satisfiesTwo =
      (op === '>=' && threshold <= 2) ||
      (op === '>' && threshold < 2) ||
      (op === '=' && threshold <= 2);
    return satisfiesTwo ? 'consecutive_failures_2' : null;
  }

  const key = hardStopKey(trimmed);
  if (key && DEFAULT_STOP_ID_BY_KEY.has(key)) {
    return DEFAULT_STOP_ID_BY_KEY.get(key);
  }

  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (slug && DEFAULT_STOP_ID_BY_KEY.has(slug)) {
    return DEFAULT_STOP_ID_BY_KEY.get(slug);
  }

  return null;
}

function explicitRemovedDefaultStop(stop) {
  if (typeof stop === 'string') {
    const trimmed = stop.trim();
    if (!REMOVAL_PREFIX_RE.test(trimmed)) return null;
    const stripped = trimmed.replace(REMOVAL_PREFIX_RE, '').trim();
    return defaultStopIdFor(stripped);
  }
  if (stop && typeof stop === 'object' && !Array.isArray(stop)) {
    const action = cleanString(stop.action ?? stop.op).toLowerCase();
    const isRemoval =
      stop.enabled === false ||
      stop.disabled === true ||
      stop.removed === true ||
      Boolean(stop.remove) ||
      action === 'remove' ||
      action === 'delete' ||
      action === 'disable';
    if (!isRemoval) return null;
    const target = stop.remove ?? stop.stop ?? stop.id ?? stop.label ?? stop.effect;
    return defaultStopIdFor(typeof target === 'string' ? target : { id: target });
  }
  return null;
}

function stepPromptLength(step) {
  if (typeof step === 'string') return step.trim().length;
  if (step && typeof step === 'object') {
    const text = cleanString(step.prompt ?? step.description ?? step.text ?? step.title);
    return text.length;
  }
  return String(step ?? '').length;
}

function entryKey(entry) {
  if (typeof entry === 'string' || typeof entry === 'number') {
    return String(entry).trim();
  }
  if (entry && typeof entry === 'object') {
    const raw = entry.id ?? entry.key ?? entry.entryId ?? entry.entry_id;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  }
  return null;
}

function entryCharLength(entry) {
  if (typeof entry === 'string') return entry.trim().length;
  if (!entry || typeof entry !== 'object') return 0;
  const title = cleanString(entry.title);
  const body = cleanString(entry.content ?? entry.text ?? entry.body ?? entry.lesson ?? entry.summary);
  if (title && body && title !== body) return title.length + body.length;
  return (title || body).length;
}

function isRetiredEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const status = cleanString(entry.status).toLowerCase();
  return entry.retired === true || status === 'retired' || status === 'archived';
}

/**
 * Validates a parsed (or raw) loop revision proposal against the current template/entries
 * and caps (`RETRO_CAPS`, overridable via `current.caps` or `opts.caps`).
 * Rejects removing any default hard stop present in `current` (or explicitly disabling/removing
 * a default hard stop) and rejects breaking any cap.
 *
 * @param {{
 *   template?: Record<string, unknown> | null,
 *   hardStops?: unknown[],
 *   entries?: unknown[],
 *   caps?: Partial<typeof RETRO_CAPS>,
 * } | null | undefined} current
 * @param {ReturnType<typeof parseRetroProposal> | Record<string, unknown> | null | undefined} proposal
 * @param {{ caps?: Partial<typeof RETRO_CAPS> }} [opts]
 * @returns {{ ok: boolean, valid: boolean, errors: string[], reason: string | null }}
 */
export function validateProposal(current, proposal, opts = {}) {
  const errors = [];

  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    errors.push('Proposal must be an object');
    return { ok: false, valid: false, errors, reason: errors[0] };
  }

  if (proposal.ok === false) {
    errors.push(cleanString(proposal.error) || 'Proposal failed to parse');
    return { ok: false, valid: false, errors, reason: errors[0] };
  }

  const caps = {
    ...RETRO_CAPS,
    ...(current?.caps && typeof current.caps === 'object' ? current.caps : null),
    ...(opts?.caps && typeof opts.caps === 'object' ? opts.caps : null),
  };

  const currentTemplate =
    current?.template && typeof current.template === 'object' ? current.template : current;
  const currentHardStops = Array.isArray(currentTemplate?.hardStops ?? currentTemplate?.hard_stops)
    ? (currentTemplate.hardStops ?? currentTemplate.hard_stops)
    : [];

  // 1. Default hard stops cannot be removed.
  const requiredDefaultIds = [];
  for (const stop of currentHardStops) {
    const id = defaultStopIdFor(stop);
    if (id && !requiredDefaultIds.includes(id)) {
      requiredDefaultIds.push(id);
    }
  }

  const proposalHardStops =
    proposal.hardStops !== undefined ? proposal.hardStops : proposal.hard_stops;

  if (proposalHardStops !== undefined && proposalHardStops !== null) {
    if (!Array.isArray(proposalHardStops)) {
      errors.push('hardStops must be an array');
    } else {
      const keptDefaultIds = new Set();
      for (const stop of proposalHardStops) {
        const removedId = explicitRemovedDefaultStop(stop);
        if (removedId) {
          const label = DEFAULT_STOP_BY_ID.get(removedId)?.label ?? removedId;
          errors.push(`Cannot remove default hard stop: ${label}`);
        }
        const id = defaultStopIdFor(stop);
        if (id) keptDefaultIds.add(id);
      }

      for (const requiredId of requiredDefaultIds) {
        if (!keptDefaultIds.has(requiredId)) {
          const label = DEFAULT_STOP_BY_ID.get(requiredId)?.label ?? requiredId;
          errors.push(`Cannot remove default hard stop: ${label}`);
        }
      }

      if (proposalHardStops.length > caps.maxHardStops) {
        errors.push(`hardStops count (${proposalHardStops.length}) exceeds cap (${caps.maxHardStops})`);
      }
    }
  }

  const explicitRemovals = proposal.removeHardStops ?? proposal.data?.removeHardStops;
  if (Array.isArray(explicitRemovals)) {
    for (const item of explicitRemovals) {
      const id = defaultStopIdFor(item);
      if (id) {
        const label = DEFAULT_STOP_BY_ID.get(id)?.label ?? id;
        errors.push(`Cannot remove default hard stop: ${label}`);
      }
    }
  }

  // 2. Steps caps.
  if (proposal.steps !== undefined && proposal.steps !== null) {
    if (!Array.isArray(proposal.steps)) {
      errors.push('steps must be an array');
    } else {
      if (proposal.steps.length > caps.maxSteps) {
        errors.push(`steps count (${proposal.steps.length}) exceeds cap (${caps.maxSteps})`);
      }
      proposal.steps.forEach((step, idx) => {
        const len = stepPromptLength(step);
        if (len > caps.maxStepPromptChars) {
          errors.push(
            `step #${idx + 1} length (${len}) exceeds cap (${caps.maxStepPromptChars})`,
          );
        }
      });
    }
  }

  // 3. Summary & doneWhen caps.
  const summary = cleanString(proposal.summary);
  if (summary.length > caps.maxSummaryChars) {
    errors.push(`summary length (${summary.length}) exceeds cap (${caps.maxSummaryChars})`);
  }

  const doneWhenRaw = proposal.doneWhen !== undefined ? proposal.doneWhen : proposal.done_when;
  if (doneWhenRaw !== undefined && doneWhenRaw !== null) {
    const doneWhen = cleanString(doneWhenRaw);
    if (doneWhen.length > caps.maxDoneWhenChars) {
      errors.push(`doneWhen length (${doneWhen.length}) exceeds cap (${caps.maxDoneWhenChars})`);
    }
  }

  // 4. Entries diff & total active entries caps.
  const diff = normalizeEntriesDiff(proposal.entries);
  if (diff.add.length > caps.maxEntryAdds) {
    errors.push(`entries.add count (${diff.add.length}) exceeds cap (${caps.maxEntryAdds})`);
  }
  if (diff.edit.length > caps.maxEntryEdits) {
    errors.push(`entries.edit count (${diff.edit.length}) exceeds cap (${caps.maxEntryEdits})`);
  }
  if (diff.retire.length > caps.maxEntryRetires) {
    errors.push(
      `entries.retire count (${diff.retire.length}) exceeds cap (${caps.maxEntryRetires})`,
    );
  }

  const activeEntries = new Map();
  const currentEntries = Array.isArray(current?.entries) ? current.entries : [];
  currentEntries.forEach((entry, idx) => {
    if (isRetiredEntry(entry)) return;
    const id = entryKey(entry) ?? `__idx_${idx}`;
    activeEntries.set(id, entry);
  });

  for (const retired of diff.retire) {
    const id = entryKey(retired);
    if (id) activeEntries.delete(id);
  }

  diff.edit.forEach((edited, idx) => {
    const len = entryCharLength(edited);
    if (len > caps.maxEntryChars) {
      errors.push(
        `entries.edit #${idx + 1} length (${len}) exceeds cap (${caps.maxEntryChars})`,
      );
    }
    const id = entryKey(edited);
    if (id && activeEntries.has(id)) {
      const prev = activeEntries.get(id);
      activeEntries.set(id, prev && typeof prev === 'object' ? { ...prev, ...edited } : edited);
    }
  });

  diff.add.forEach((added, idx) => {
    const len = entryCharLength(added);
    if (len > caps.maxEntryChars) {
      errors.push(`entries.add #${idx + 1} length (${len}) exceeds cap (${caps.maxEntryChars})`);
    }
  });

  const resultingCount = activeEntries.size + diff.add.length;
  if (resultingCount > caps.maxEntries) {
    errors.push(`resulting entries count (${resultingCount}) exceeds cap (${caps.maxEntries})`);
  }

  let resultingChars = 0;
  for (const entry of activeEntries.values()) {
    resultingChars += entryCharLength(entry);
  }
  for (const added of diff.add) {
    resultingChars += entryCharLength(added);
  }
  if (resultingChars > caps.maxEntriesChars) {
    errors.push(
      `resulting entries total chars (${resultingChars}) exceeds cap (${caps.maxEntriesChars})`,
    );
  }

  // 5. Changes list cap.
  if (Array.isArray(proposal.changes) && proposal.changes.length > caps.maxChanges) {
    errors.push(`changes count (${proposal.changes.length}) exceeds cap (${caps.maxChanges})`);
  }

  const uniqueErrors = Array.from(new Set(errors));
  return {
    ok: uniqueErrors.length === 0,
    valid: uniqueErrors.length === 0,
    errors: uniqueErrors,
    reason: uniqueErrors.length > 0 ? uniqueErrors.join('; ') : null,
  };
}

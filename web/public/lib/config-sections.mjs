/**
 * Pure configuration section metadata, row summaries, form descriptors, item keys,
 * and form value serialization for relie-web.
 *
 * Covers: links, projects, loops (with structured steps: optional id + prompt),
 * settings, notes, reminders, playbook, memories, read-only plans, and jobs.
 *
 * Pure browser-safe ESM: no DOM, no fetch, no Node built-ins.
 */

const PLAYBOOK_KINDS = Object.freeze(['rule', 'pitfall', 'decision', 'reference']);
const PLAYBOOK_STATUSES = Object.freeze(['active', 'retired']);
const JOB_KINDS = Object.freeze(['agent', 'tool']);

const PLAYBOOK_KIND_OPTIONS = Object.freeze([
  Object.freeze({ value: 'rule', label: 'Rule' }),
  Object.freeze({ value: 'pitfall', label: 'Pitfall' }),
  Object.freeze({ value: 'decision', label: 'Standing decision' }),
  Object.freeze({ value: 'reference', label: 'Reference' }),
]);

const PLAYBOOK_STATUS_OPTIONS = Object.freeze([
  Object.freeze({ value: 'active', label: 'Active' }),
  Object.freeze({ value: 'retired', label: 'Retired' }),
]);

const JOB_KIND_OPTIONS = Object.freeze([
  Object.freeze({ value: 'agent', label: 'Agent' }),
  Object.freeze({ value: 'tool', label: 'Tool (Desktop-only)' }),
]);

export const CONFIG_SECTIONS = Object.freeze([
  Object.freeze({
    id: 'links',
    label: 'Links',
    singular: 'Link',
    description: 'Named @repo shortcuts pointing to local directories.',
    emptyText: 'No links configured yet.',
    canAdd: true,
    canEdit: true,
    canDelete: true,
    readOnly: false,
    canToggle: false,
    canEvaluate: false,
  }),
  Object.freeze({
    id: 'projects',
    label: 'Projects',
    singular: 'Project',
    description: 'Project metadata, categories, tools, and archive state.',
    emptyText: 'No projects configured yet.',
    canAdd: true,
    canEdit: true,
    canDelete: true,
    readOnly: false,
    canToggle: false,
    canRetro: true,
  }),
  Object.freeze({
    id: 'loops',
    label: 'Loops',
    singular: 'Loop',
    description: 'Reusable step templates the coordinator runs on goals.',
    emptyText: 'No loop templates yet.',
    canAdd: true,
    canEdit: true,
    canDelete: true,
    readOnly: false,
    canToggle: false,
    canRetro: true,
    canRevisions: true,
  }),
  Object.freeze({
    id: 'jobs',
    label: 'Jobs',
    singular: 'Job',
    description: 'Scheduled background jobs that run agent prompts or plugin tools on an interval.',
    emptyText: 'No scheduled jobs yet.',
    canAdd: true,
    canEdit: true,
    canDelete: true,
    readOnly: false,
    canToggle: true,
    canEvaluate: false,
  }),
  Object.freeze({
    id: 'settings',
    label: 'Settings',
    singular: 'Setting',
    description: 'Workspace defaults for agents, permission modes, models, ACP, setup, and provider keys.',
    emptyText: 'No settings available.',
    canAdd: false,
    canEdit: true,
    canDelete: false,
    readOnly: false,
    canToggle: true,
    canReopenSetup: true,
    canEvaluate: false,
  }),
  Object.freeze({
    id: 'notes',
    label: 'Notes',
    singular: 'Note',
    description: 'Quick plain-text workspace notes; the first line acts as the title.',
    emptyText: 'No notes yet.',
    canAdd: true,
    canEdit: true,
    canDelete: true,
    readOnly: false,
    canToggle: false,
    canEvaluate: false,
  }),
  Object.freeze({
    id: 'reminders',
    label: 'Reminders',
    singular: 'Reminder',
    description: 'Tasks, deadlines, and scheduled reminders.',
    emptyText: 'No reminders yet.',
    canAdd: true,
    canEdit: true,
    canDelete: true,
    readOnly: false,
    canToggle: true,
    canEvaluate: false,
  }),
  Object.freeze({
    id: 'playbook',
    label: 'Playbook',
    singular: 'Playbook entry',
    description: 'Scoped rules and pitfalls fed back into future runs.',
    emptyText: 'No playbook entries recorded yet.',
    canAdd: true,
    canEdit: true,
    canDelete: true,
    readOnly: false,
    canToggle: false,
    canRetire: true,
  }),
  Object.freeze({
    id: 'memories',
    label: 'Memories',
    singular: 'Memory',
    description: 'Persistent key/value knowledge scoped to a repo, project, or globally.',
    emptyText: 'No memories stored yet.',
    canAdd: true,
    canEdit: true,
    canDelete: true,
    readOnly: false,
    canToggle: false,
    canEvaluate: false,
  }),
  Object.freeze({
    id: 'brain',
    label: 'Brain',
    singular: 'Brain item',
    description: 'Local learning brain: correction inbox, distill it or re-learn a goal (deduped), rules, and gates.',
    emptyText: 'No brain items yet.',
    canAdd: true,
    canEdit: true,
    canDelete: true,
    readOnly: false,
    canToggle: false,
    canRetire: true,
  }),
  Object.freeze({
    id: 'plans',
    label: 'Plans',
    singular: 'Plan',
    description: 'Saved wave-based batch plans waiting to launch (read-only here).',
    emptyText: 'No batch plans waiting to launch.',
    canAdd: false,
    canEdit: false,
    canDelete: false,
    readOnly: true,
    canToggle: false,
    canEvaluate: false,
  }),
]);

export const SETTINGS_REOPEN_SETUP_ACTION = Object.freeze({
  id: 'reopen-setup',
  label: 'Reopen setup',
  title: 'Reopen workspace and agent setup',
});

export const VOICE_ISLAND_RELEASE_URL =
  'https://github.com/jamp-scp28/relie-core/releases/latest';

export const VOICE_STT_PROVIDERS = Object.freeze(['groq', 'deepseek']);
export const VOICE_TTS_PROVIDERS = Object.freeze(['windows', 'groq', 'deepseek']);

export const VOICE_STT_OPTIONS = Object.freeze([
  Object.freeze({ value: 'groq', label: 'Groq (cloud)' }),
  Object.freeze({ value: 'deepseek', label: 'DeepSeek (cloud)' }),
]);

export const VOICE_TTS_OPTIONS = Object.freeze([
  Object.freeze({ value: 'windows', label: 'Windows (local)' }),
  Object.freeze({ value: 'groq', label: 'Groq (cloud)' }),
  Object.freeze({ value: 'deepseek', label: 'DeepSeek (cloud)' }),
]);

export const VOICE_SETTINGS_DEFAULTS = Object.freeze({
  stt: 'groq',
  tts: 'windows',
  voice: '',
  groqConfigured: false,
  deepseekConfigured: false,
  sessionId: '',
  listenMode: 'ptt',
});

const VOICE_QUERY_KEYWORDS = Object.freeze([
  'voice',
  'island',
  'stt',
  'tts',
  'speech',
  'speak',
  'transcribe',
  'groq',
  'deepseek',
  'windows',
  'push-to-talk',
  'push to talk',
  'ptt',
  'session',
  'bind',
  'download',
  'release',
  'audio',
  'microphone',
  'mic',
  'key',
]);

const SECTION_BY_ID = new Map(CONFIG_SECTIONS.map((sec) => [sec.id, sec]));

function resolveSectionId(section) {
  if (section && typeof section === 'object' && typeof section.id === 'string') {
    return section.id;
  }
  return typeof section === 'string' ? section : '';
}

function assertSection(section) {
  const id = resolveSectionId(section);
  if (!SECTION_BY_ID.has(id)) {
    throw new Error(`Unknown config section: ${String(section)}`);
  }
  return id;
}

function clip(text, max = 120) {
  const single = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!single || max <= 0) return '';
  if (single.length <= max) return single;
  return max > 1 ? `${single.slice(0, max - 1).trimEnd()}…` : single.slice(0, max);
}

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

function linkProjectOf(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.project != null && String(item.project).trim() !== '') {
    return String(item.project).trim();
  }
  if (Array.isArray(item.projects) && item.projects.length > 0) {
    return String(item.projects[0] ?? '').trim();
  }
  return '';
}

function formatSettingDisplay(item) {
  if (item.kind === 'secret') {
    return item.value ? String(item.value) : '(not set)';
  }
  if (item.kind === 'enum' && (item.value === '' || item.value == null)) {
    if (item.emptyLabel) return String(item.emptyLabel);
    if (item.key === 'defaultAgent' && !item.effective) return 'none';
    return `inherit (${item.effective || 'auto'})`;
  }
  if (item.value === '' || item.value == null) {
    return '(CLI default)';
  }
  return String(item.value);
}

function formatStepBrief(step) {
  if (typeof step === 'string') return step.trim();
  if (step && typeof step === 'object') {
    const id = String(step.id ?? step.key ?? '').trim();
    if (id) return id;
    const prompt = String(step.prompt ?? step.title ?? step.text ?? '').trim();
    if (prompt) return clip(prompt, 32);
  }
  return '';
}

function normalizeStepsForForm(steps) {
  if (!Array.isArray(steps)) return [];
  const out = [];
  for (const step of steps) {
    if (step == null) continue;
    if (typeof step === 'string') {
      out.push({ id: '', prompt: step });
    } else if (typeof step === 'object' && !Array.isArray(step)) {
      const id = step.id != null ? String(step.id) : step.key != null ? String(step.key) : '';
      const prompt =
        step.prompt != null
          ? String(step.prompt)
          : step.text != null
            ? String(step.text)
            : step.description != null
              ? String(step.description)
              : '';
      out.push({ id, prompt });
    }
  }
  return out;
}

function serializeLoopSteps(raw) {
  if (raw === undefined || raw === null || raw === '') return [];

  let entries;
  if (Array.isArray(raw)) {
    entries = raw;
  } else if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return [];
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('Loop steps must be an array or valid JSON array');
    }
    if (!Array.isArray(parsed)) {
      throw new Error('Loop steps must be an array');
    }
    entries = parsed;
  } else {
    throw new Error('Loop steps must be an array');
  }

  const out = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry == null) continue;
    if (typeof entry === 'string') {
      const prompt = entry.trim();
      if (!prompt) continue;
      out.push({ prompt });
      continue;
    }
    if (typeof entry === 'object' && !Array.isArray(entry)) {
      const id = entry.id != null ? String(entry.id).trim() : '';
      const prompt = entry.prompt != null ? String(entry.prompt).trim() : '';
      if (!id && !prompt) continue;
      if (!prompt) {
        throw new Error(`Loop step ${i + 1}${id ? ` ("${id}")` : ''} requires a prompt`);
      }
      out.push(id ? { id, prompt } : { prompt });
      continue;
    }
    throw new Error(`Invalid loop step at index ${i}`);
  }
  return out;
}

function parseStringList(raw, label) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) {
    return raw.map((entry) => String(entry ?? '').trim()).filter(Boolean);
  }
  if (typeof raw !== 'string') {
    throw new Error(`${label} must be an array or string`);
  }
  const text = raw.trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Invalid ${label} JSON array`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`Invalid ${label}: expected JSON array`);
    }
    return parsed.map((entry) => String(entry ?? '').trim()).filter(Boolean);
  }
  const parts = /\r?\n/.test(text) ? text.split(/\r?\n/) : text.split(',');
  return parts.map((entry) => entry.trim()).filter(Boolean);
}

function parseOptionalString(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  return trimmed ? trimmed : null;
}

function parseBool(raw, label = 'value') {
  if (typeof raw === 'boolean') return raw;
  if (raw === 1 || raw === '1' || raw === 'true' || raw === 'on') return true;
  if (raw === 0 || raw === '0' || raw === 'false' || raw === 'off' || raw === '') return false;
  throw new Error(`Invalid boolean ${label}: ${String(raw)}`);
}

function parsePriority(raw, fallback = 2) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`Invalid priority: ${String(raw)}`);
  }
  return num;
}

function parseOptionalPositiveInt(raw, label) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  if (!text) return null;
  const num = Number(text);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return num;
}

/**
 * Returns a stable string identifier for `item` within `section`, or `''` if unavailable.
 *
 * @param {string | { id: string }} section
 * @param {Record<string, any> | null | undefined} item
 * @returns {string}
 */
export function itemKeyFor(section, item) {
  if (!item || typeof item !== 'object') return '';
  const id = resolveSectionId(section);

  switch (id) {
    case 'links':
      return item.name != null ? String(item.name).trim().replace(/^@+/, '') : '';
    case 'projects':
      return item.name != null ? String(item.name).trim() : '';
    case 'loops':
      if (item.id != null) return String(item.id);
      return item.name != null ? String(item.name).trim() : '';
    case 'settings':
      return item.key != null ? String(item.key) : '';
    case 'notes':
    case 'reminders':
    case 'playbook':
    case 'brain':
      return item.id != null ? String(item.id) : '';
    case 'memories':
      if (item.id != null) return String(item.id);
      return item.key != null
        ? `${item.project ?? ''}:${item.repo ?? ''}:${String(item.key).trim()}`
        : '';
    case 'plans':
      if (item.id != null) return String(item.id);
      return item.sessionId ? `plan:${String(item.sessionId)}` : '';
    case 'jobs':
      if (item.id != null) return String(item.id);
      return item.name != null ? String(item.name).trim() : '';
    default:
      return item.id != null
        ? String(item.id)
        : item.key != null
          ? String(item.key)
          : item.name != null
            ? String(item.name)
            : '';
  }
}

/**
 * Produces a display summary `{ title, subtitle, meta, badges }` for a row in `section`.
 *
 * @param {string | { id: string }} section
 * @param {Record<string, any> | null | undefined} item
 * @returns {{ title: string, subtitle: string, meta: string, badges: string[] }}
 */
export function sectionRowSummary(section, item) {
  if (!item || typeof item !== 'object') {
    return { title: '(empty)', subtitle: '', meta: '', badges: [] };
  }
  const id = resolveSectionId(section);

  switch (id) {
    case 'links': {
      const cleanName = item.name ? String(item.name).trim().replace(/^@+/, '') : '';
      const title = cleanName ? `@${cleanName}` : '(unnamed)';
      const subtitle = item.path ? String(item.path) : '(no path)';
      const projects = item.project
        ? [String(item.project)]
        : Array.isArray(item.projects)
          ? item.projects.map(String).filter(Boolean)
          : [];
      const badges = projects.map((p) => `@${p}`);
      const meta = projects.length > 0 ? badges.join(', ') : 'unmapped';
      return { title, subtitle, meta, badges };
    }

    case 'projects': {
      const title = item.name ? String(item.name) : '(unnamed)';
      const category = item.category ? String(item.category).trim() : 'Uncategorized';
      const tools = Array.isArray(item.tools) ? item.tools.map(String).filter(Boolean) : [];
      const subtitle = tools.length > 0 ? `${category} · ${tools.join(', ')}` : category;
      const badges = [];
      if (item.category) badges.push(String(item.category).trim());
      if (item.archived) badges.push('archived');
      if (tools.length > 0) badges.push(plural(tools.length, 'tool', 'tools'));
      const meta = item.archived ? 'archived' : category;
      return { title, subtitle, meta, badges };
    }

    case 'loops': {
      const title = item.name ? String(item.name) : '(unnamed)';
      const steps = Array.isArray(item.steps) ? item.steps : [];
      const stepCount = Array.isArray(item.steps)
        ? steps.length
        : typeof item.steps === 'number' && Number.isFinite(item.steps)
          ? item.steps
          : 0;
      const hardStops = Array.isArray(item.hardStops) ? item.hardStops.filter(Boolean) : [];
      const stepLabel = plural(stepCount, 'step', 'steps');
      const stepPreview = steps.map(formatStepBrief).filter(Boolean).join(' → ');
      const subtitle = item.description
        ? clip(item.description, 120)
        : stepPreview
          ? clip(stepPreview, 120)
          : item.doneWhen
            ? clip(`Done when: ${item.doneWhen}`, 120)
            : '';
      const badges = [stepLabel];
      if (hardStops.length > 0) {
        badges.push(plural(hardStops.length, 'hard stop', 'hard stops'));
      }
      if (item.revision != null) {
        badges.push(`r${item.revision}`);
      }
      return { title, subtitle, meta: stepLabel, badges };
    }

    case 'settings': {
      const title = item.label ? String(item.label) : item.key ? String(item.key) : '(setting)';
      const displayValue = formatSettingDisplay(item);
      const subtitle = item.hint ? String(item.hint) : String(item.key ?? '');
      const badges = [displayValue];
      if (item.kind === 'secret') badges.push('secret');
      return { title, subtitle, meta: displayValue, badges };
    }

    case 'notes': {
      const lines = String(item.text ?? item.title ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const title = lines[0] ? clip(lines[0], 100) : '(empty note)';
      const subtitle = lines.length > 1 ? clip(lines.slice(1).join(' '), 120) : '';
      const badges = item.project ? [`@${item.project}`] : [];
      const meta = item.id != null ? `#${item.id}` : '';
      return { title, subtitle, meta, badges };
    }

    case 'reminders': {
      const isDone = item.doneAt != null ? Boolean(item.doneAt) : item.enabled === false;
      const title = item.title ?? item.text ?? '(untitled)';
      const schedule =
        (typeof item.schedule === 'string' && item.schedule.trim()) ||
        [item.due, item.dueTime].filter(Boolean).join(' ');
      const priority = `P${item.priority ?? 2}`;
      const subParts = [];
      if (schedule) subParts.push(schedule);
      if (item.project) subParts.push(`@${item.project}`);
      const badges = [isDone ? 'done' : 'open', priority];
      if (item.archived) badges.push('archived');
      const meta = schedule || (isDone ? 'done' : 'open');
      return { title: String(title), subtitle: subParts.join(' · '), meta, badges };
    }

    case 'playbook': {
      const kind = item.kind ? String(item.kind) : 'rule';
      const status = item.status ? String(item.status) : 'active';
      const title = item.title ? String(item.title) : '(untitled)';
      const scopeParts = [];
      if (item.repo) scopeParts.push(`repo:${item.repo}`);
      else if (item.project) scopeParts.push(`project:${item.project}`);
      if (item.stepKey) scopeParts.push(`step:${item.stepKey}`);
      if (item.goalId != null) scopeParts.push(`goal #${item.goalId}`);
      if (item.loopId != null) scopeParts.push(`loop #${item.loopId}`);
      const subtitle = clip(item.body || item.retiredReason || scopeParts.join(' · '), 120);
      const badges = [kind, status];
      if (item.repo) badges.push(`repo:${item.repo}`);
      else if (item.project) badges.push(`project:${item.project}`);
      if (item.stepKey) badges.push(`step:${item.stepKey}`);
      return { title, subtitle, meta: `${kind}/${status}`, badges };
    }

    case 'brain': {
      const badges = [];
      if (item.kind) badges.push(String(item.kind));
      if (item.status) badges.push(String(item.status));
      if (item.project) badges.push(`project:${item.project}`);
      if (item.repo) badges.push(`repo:${item.repo}`);
      if (item.goalId != null) badges.push(`goal:#${item.goalId}`);
      if (item.loopId != null) badges.push(`loop:#${item.loopId}`);
      if (item.stepKey) badges.push(`step:${item.stepKey}`);
      if (badges.length <= 2) badges.push('global');
      const trig = item.triggers && typeof item.triggers === 'object' ? item.triggers : {};
      if (trig.always === true) badges.push('always');
      // Show what approving a draft will retire, so dedup is visible before it happens.
      const replaces = [trig.supersedesItemId, ...(Array.isArray(trig.supersedesItemIds) ? trig.supersedesItemIds : [])]
        .filter((v) => v != null && Number(v) !== Number(item.id));
      if (replaces.length > 0 && String(item.status ?? '') !== 'retired') {
        badges.push(`replaces ${[...new Set(replaces.map(Number))].map((n) => `B#${n}`).join(', ')}`);
      }
      const meta = [];
      if (trig.rootCause) meta.push(`why: ${clip(trig.rootCause, 140)}`);
      if (item.status === 'retired' && item.retiredReason) meta.push(String(item.retiredReason));
      if (item.useCount != null) meta.push(`uses:${item.useCount}`);
      if (item.tokenEst != null) meta.push(`~${item.tokenEst}t`);
      return {
        title: `[B#${item.id ?? '?'}] ${item.title || '(untitled)'}`,
        subtitle: item.body || item.applies || '',
        badges,
        meta: meta.join(' · '),
      };
    }

    case 'memories': {
      const scope = item.repo
        ? `repo:${item.repo}`
        : item.project
          ? `project:${item.project}`
          : 'global';
      const title = item.key ? String(item.key) : '(unnamed)';
      const subtitle = clip(item.content ?? '', 120);
      const badges = [scope];
      if (item.kind && item.kind !== 'memory') badges.push(String(item.kind));
      return { title, subtitle, meta: scope, badges };
    }

    case 'plans': {
      const title = item.title ? String(item.title) : '(untitled plan)';
      const tasks = Array.isArray(item.tasks) ? item.tasks : [];
      const taskLabel = plural(tasks.length, 'task', 'tasks');
      const subParts = [];
      if (item.goalId != null) subParts.push(`Goal #${item.goalId}`);
      if (item.project) subParts.push(`@${item.project}`);
      if (item.sessionId) subParts.push(`Session ${item.sessionId}`);
      const badges = ['read-only', taskLabel];
      if (item.autonomy) badges.push(String(item.autonomy));
      return { title, subtitle: subParts.join(' · '), meta: taskLabel, badges };
    }

    case 'jobs': {
      const title = item.name ? String(item.name) : '(unnamed)';
      const kind = item.kind ? String(item.kind) : 'agent';
      const everyNum =
        item.everyMin != null && item.everyMin !== '' && Number.isFinite(Number(item.everyMin))
          ? Number(item.everyMin)
          : null;
      const everyLabel = everyNum != null ? `every ${everyNum} min` : '';
      const isEnabled = item.enabled !== false;
      const isApproved = Boolean(item.approved);
      const approvalLabel = isApproved ? 'approved' : 'unapproved';
      const stateLabel = isEnabled ? 'enabled' : 'paused';
      const lastStatus =
        item.lastStatus != null && String(item.lastStatus).trim() !== ''
          ? String(item.lastStatus).trim()
          : '';
      const previewSource =
        kind === 'tool' ? item.tool || item.prompt || '' : item.prompt || item.tool || '';
      const preview = clip(previewSource, 80);

      const subParts = [];
      if (everyLabel) subParts.push(everyLabel);
      if (item.project) subParts.push(`@${item.project}`);
      if (lastStatus) subParts.push(`last: ${lastStatus}`);
      if (preview) subParts.push(preview);

      const badges = [kind];
      if (everyLabel) badges.push(everyLabel);
      badges.push(approvalLabel, stateLabel);
      if (lastStatus) badges.push(`last: ${lastStatus}`);
      if (item.project) badges.push(`@${item.project}`);

      const metaParts = [kind];
      if (everyLabel) metaParts.push(everyLabel);
      metaParts.push(approvalLabel);
      if (!isEnabled) metaParts.push('paused');
      if (lastStatus) metaParts.push(`last: ${lastStatus}`);

      return {
        title,
        subtitle: subParts.join(' · '),
        meta: metaParts.join(' · '),
        badges,
      };
    }

    default: {
      const title = String(item.name ?? item.title ?? item.key ?? '(item)');
      return { title, subtitle: '', meta: '', badges: [] };
    }
  }
}

/**
 * Returns form field descriptors for adding (`item = null`) or editing (`item`)
 * an entry in `section`.
 *
 * Returns `[]` for read-only `plans` and for `settings` when `item` is null (edit-only).
 * Throws on unknown section, invalid non-object item, or a setting item without a key.
 *
 * @param {string | { id: string }} section
 * @param {Record<string, any> | null | undefined} [item=null]
 * @returns {Array<Record<string, any>>}
 */
export function sectionFormFields(section, item = null) {
  const id = assertSection(section);
  if (item != null && (typeof item !== 'object' || Array.isArray(item))) {
    throw new Error('Item must be an object or null');
  }

  switch (id) {
    case 'links':
      return [
        {
          key: 'name',
          label: 'Name',
          type: 'text',
          required: true,
          value: item?.name ? String(item.name).trim().replace(/^@+/, '') : '',
          placeholder: 'e.g. relie-core',
        },
        {
          key: 'path',
          label: 'Path',
          type: 'text',
          required: true,
          value: item?.path ? String(item.path) : '',
          placeholder: 'Local directory path',
        },
        {
          key: 'project',
          label: 'Project',
          type: 'text',
          required: false,
          value: linkProjectOf(item),
          placeholder: 'Optional project name',
        },
      ];

    case 'projects': {
      const fields = [
        {
          key: 'name',
          label: 'Name',
          type: 'text',
          required: true,
          value: item?.name ? String(item.name) : '',
          placeholder: 'Project name',
        },
        {
          key: 'category',
          label: 'Category',
          type: 'text',
          required: false,
          value: item?.category ? String(item.category) : '',
          placeholder: 'e.g. Work, Personal',
        },
        {
          key: 'tools',
          label: 'Tools',
          type: 'text',
          required: false,
          value: Array.isArray(item?.tools)
            ? item.tools.join(', ')
            : item?.tools
              ? String(item.tools)
              : '',
          placeholder: 'Comma-separated, e.g. git, node',
        },
      ];
      if (item != null) {
        fields.push({
          key: 'archived',
          label: 'Archived',
          type: 'checkbox',
          required: false,
          value: Boolean(item.archived),
        });
      }
      return fields;
    }

    case 'loops':
      return [
        {
          key: 'name',
          label: 'Name',
          type: 'text',
          required: true,
          value: item?.name ? String(item.name) : '',
          placeholder: 'e.g. release-checklist',
        },
        {
          key: 'description',
          label: 'Description',
          type: 'textarea',
          required: false,
          value: item?.description ? String(item.description) : '',
          placeholder: 'When to use this loop template',
        },
        {
          key: 'steps',
          label: 'Steps',
          type: 'steps',
          required: false,
          value: normalizeStepsForForm(item?.steps),
          itemFields: [
            {
              key: 'id',
              label: 'Step ID',
              type: 'text',
              required: false,
              placeholder: 'Optional step id (e.g. plan)',
            },
            {
              key: 'prompt',
              label: 'Prompt',
              type: 'textarea',
              required: true,
              placeholder: 'Instruction for the coordinator on this step',
            },
          ],
        },
        {
          key: 'doneWhen',
          label: 'Done when',
          type: 'text',
          required: false,
          value: item?.doneWhen ? String(item.doneWhen) : '',
          placeholder: 'Condition for considering the loop complete',
        },
        {
          key: 'hardStops',
          label: 'Hard stops',
          type: 'textarea',
          required: false,
          value: Array.isArray(item?.hardStops)
            ? item.hardStops.map(String).join('\n')
            : item?.hardStops != null
              ? String(item.hardStops)
              : '',
          placeholder: 'One hard stop per line',
        },
      ];

    case 'settings': {
      if (!item) return [];
      if (typeof item.key !== 'string' || !item.key.trim()) {
        throw new Error('Setting item must have a key');
      }
      const label = item.label ? String(item.label) : item.key;
      const hint = item.hint ? String(item.hint) : '';

      if (item.kind === 'enum' || Array.isArray(item.options)) {
        const rawOptions = Array.isArray(item.options) ? item.options : [];
        const emptyFallback = item.emptyLabel
          ? String(item.emptyLabel)
          : item.key === 'defaultAgent' && !item.effective
            ? 'none'
            : `inherit (${item.effective || 'auto'})`;
        return [
          {
            key: item.key,
            label,
            type: 'select',
            required: false,
            value: item.value != null ? String(item.value) : '',
            options: rawOptions.map((opt) => {
              if (opt && typeof opt === 'object') {
                const val = opt.value != null ? String(opt.value) : '';
                const optLabel = opt.label != null ? String(opt.label) : (val === '' ? emptyFallback : val);
                return { value: val, label: optLabel };
              }
              const val = String(opt);
              return {
                value: val,
                label: val === '' ? emptyFallback : val,
              };
            }),
            hint,
          },
        ];
      }

      if (item.kind === 'secret') {
        return [
          {
            key: item.key,
            label,
            type: 'password',
            required: false,
            value: '',
            maskedValue: item.value ? String(item.value) : '',
            placeholder: item.value
              ? `Current: ${item.value} (leave blank to clear)`
              : 'Enter secret value',
            hint,
          },
        ];
      }

      return [
        {
          key: item.key,
          label,
          type: 'text',
          required: false,
          value: item.value != null ? String(item.value) : '',
          placeholder: '(CLI default)',
          hint,
        },
      ];
    }

    case 'notes':
      return [
        {
          key: 'text',
          label: 'Text',
          type: 'textarea',
          required: true,
          value: item?.text != null ? String(item.text) : '',
          placeholder: 'First line becomes the note title',
        },
      ];

    case 'reminders': {
      const fields = [
        {
          key: 'title',
          label: 'Title',
          type: 'text',
          required: true,
          value: item?.title ? String(item.title) : '',
          placeholder: 'What to remember',
        },
        {
          key: 'due',
          label: 'Due date',
          type: 'date',
          required: false,
          value: item?.due ? String(item.due) : '',
          placeholder: 'YYYY-MM-DD',
        },
        {
          key: 'dueTime',
          label: 'Due time',
          type: 'time',
          required: false,
          value: item?.dueTime ? String(item.dueTime) : '',
          placeholder: 'HH:MM',
        },
        {
          key: 'priority',
          label: 'Priority',
          type: 'number',
          required: false,
          min: 0,
          max: 4,
          value: item?.priority != null ? String(item.priority) : '2',
          placeholder: '0–4 (default 2)',
        },
        {
          key: 'project',
          label: 'Project',
          type: 'text',
          required: false,
          value: item?.project ? String(item.project) : '',
          placeholder: 'Optional project name',
        },
      ];
      if (item != null) {
        const isDone = item.doneAt != null ? Boolean(item.doneAt) : item.enabled === false;
        fields.push({
          key: 'done',
          label: 'Completed',
          type: 'checkbox',
          required: false,
          value: isDone,
        });
      }
      return fields;
    }

    case 'playbook':
      return [
        {
          key: 'title',
          label: 'Title',
          type: 'text',
          required: true,
          value: item?.title ? String(item.title) : '',
          placeholder: 'Short rule or pitfall title',
        },
        {
          key: 'kind',
          label: 'Kind',
          type: 'select',
          required: true,
          value: item?.kind ? String(item.kind) : 'rule',
          options: PLAYBOOK_KIND_OPTIONS.map((o) => ({ ...o })),
        },
        {
          key: 'status',
          label: 'Status',
          type: 'select',
          required: true,
          value: item?.status ? String(item.status) : 'active',
          options: PLAYBOOK_STATUS_OPTIONS.map((o) => ({ ...o })),
        },
        {
          key: 'body',
          label: 'Body',
          type: 'textarea',
          required: false,
          value:
            item?.body != null
              ? String(item.body)
              : item?.content != null
                ? String(item.content)
                : '',
          placeholder: 'Guidance, rule, or pitfall details',
        },
        {
          key: 'project',
          label: 'Project',
          type: 'text',
          required: false,
          value: item?.project ? String(item.project) : '',
          placeholder: 'Optional project scope',
        },
        {
          key: 'repo',
          label: 'Repo',
          type: 'text',
          required: false,
          value: item?.repo ? String(item.repo) : '',
          placeholder: 'Optional repo scope',
        },
        {
          key: 'stepKey',
          label: 'Step key',
          type: 'text',
          required: false,
          value: item?.stepKey ? String(item.stepKey) : '',
          placeholder: 'Optional loop step key',
        },
        {
          key: 'goalId',
          label: 'Goal ID',
          type: 'number',
          required: false,
          min: 1,
          value: item?.goalId != null ? String(item.goalId) : '',
          placeholder: 'Optional goal number',
        },
        {
          key: 'loopId',
          label: 'Loop ID',
          type: 'number',
          required: false,
          min: 1,
          value: item?.loopId != null ? String(item.loopId) : '',
          placeholder: 'Optional loop template ID',
        },
      ];

    case 'brain':
      return [
        { key: 'title', label: 'Title', type: 'text', required: true, value: item?.title ?? '' },
        {
          key: 'kind',
          label: 'Kind',
          type: 'select',
          value: item?.kind ?? 'rule',
          options: [
            { value: 'rule', label: 'Rule' },
            { value: 'gotcha', label: 'Gotcha' },
            { value: 'check', label: 'Check (Gate)' },
            { value: 'note', label: 'Note' },
            { value: 'postmortem', label: 'Postmortem' },
            { value: 'decision', label: 'Decision' },
            { value: 'reference', label: 'Reference' },
          ],
        },
        {
          key: 'status',
          label: 'Status',
          type: 'select',
          value: item?.status ?? 'approved',
          options: [
            { value: 'approved', label: 'Approved' },
            { value: 'inbox', label: 'Inbox' },
            { value: 'retired', label: 'Retired' },
          ],
        },
        { key: 'body', label: 'Body', type: 'textarea', value: item?.body ?? '' },
        { key: 'applies', label: 'Applies when', type: 'text', value: item?.applies ?? '' },
        { key: 'doesNotApply', label: 'Does not apply when', type: 'text', value: item?.doesNotApply ?? '' },
        { key: 'project', label: 'Project (optional)', type: 'text', value: item?.project ?? '' },
        { key: 'repo', label: 'Repo (optional)', type: 'text', value: item?.repo ?? '' },
      ];

    case 'memories':
      return [
        {
          key: 'key',
          label: 'Key',
          type: 'text',
          required: true,
          value: item?.key ? String(item.key) : '',
          placeholder: 'Unique key within scope, e.g. test-cmd',
        },
        {
          key: 'content',
          label: 'Content',
          type: 'textarea',
          required: true,
          value: item?.content != null ? String(item.content) : '',
          placeholder: 'Fact, preference, or convention to remember',
        },
        {
          key: 'kind',
          label: 'Kind',
          type: 'text',
          required: false,
          value: item?.kind ? String(item.kind) : 'memory',
          placeholder: 'e.g. memory, fact, preference',
        },
        {
          key: 'project',
          label: 'Project',
          type: 'text',
          required: false,
          value: item?.project ? String(item.project) : '',
          placeholder: 'Optional project scope',
        },
        {
          key: 'repo',
          label: 'Repo',
          type: 'text',
          required: false,
          value: item?.repo ? String(item.repo) : '',
          placeholder: 'Optional repo scope',
        },
      ];

    case 'plans':
      return [];

    case 'jobs':
      return [
        {
          key: 'name',
          label: 'Name',
          type: 'text',
          required: true,
          value: item?.name ? String(item.name) : '',
          placeholder: 'e.g. nightly-audit',
        },
        {
          key: 'project',
          label: 'Project',
          type: 'text',
          required: false,
          value: item?.project ? String(item.project) : '',
          placeholder: 'Optional project name',
        },
        {
          key: 'kind',
          label: 'Kind',
          type: 'select',
          required: true,
          value: item?.kind ? String(item.kind) : 'agent',
          options: JOB_KIND_OPTIONS.map((o) => ({ ...o })),
        },
        {
          key: 'prompt',
          label: 'Prompt',
          type: 'textarea',
          required: false,
          value: item?.prompt != null ? String(item.prompt) : '',
          placeholder: 'Prompt to run when kind is agent',
        },
        {
          key: 'tool',
          label: 'Tool ref',
          type: 'text',
          required: false,
          value: item?.tool ? String(item.tool) : '',
          placeholder: 'Desktop-only tool reference when kind is tool',
        },
        {
          key: 'args',
          label: 'Args',
          type: 'text',
          required: false,
          value: Array.isArray(item?.args)
            ? item.args.join(', ')
            : item?.args != null
              ? String(item.args)
              : '',
          placeholder: 'Comma-separated or JSON array, e.g. --dry-run, --limit=10',
        },
        {
          key: 'everyMin',
          label: 'Every (min)',
          type: 'number',
          required: true,
          min: 1,
          value: item?.everyMin != null ? String(item.everyMin) : '',
          placeholder: 'Interval in minutes (e.g. 60)',
        },
        {
          key: 'outDir',
          label: 'Output dir',
          type: 'text',
          required: false,
          value: item?.outDir ? String(item.outDir) : '',
          placeholder: 'Optional output directory path',
        },
        {
          key: 'enabled',
          label: 'Enabled',
          type: 'checkbox',
          required: false,
          value: item?.enabled !== false,
        },
        {
          key: 'approved',
          label: 'Approved',
          type: 'checkbox',
          required: false,
          value: Boolean(item?.approved),
        },
      ];
  }
}

/**
 * Validates and normalizes raw form values for `section` into an API-ready payload.
 * Throws a descriptive `Error` for read-only sections (`plans`), unknown sections,
 * or invalid/missing required fields.
 *
 * @param {string | { id: string }} section
 * @param {Record<string, any>} values
 * @param {Record<string, any> | null | undefined} [item=null]
 * @returns {Record<string, any>}
 */
export function serializeFormValues(section, values, item = null) {
  const id = assertSection(section);
  if (id === 'plans') {
    throw new Error('Plans are read-only');
  }
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('Form values must be an object');
  }
  if (item != null && (typeof item !== 'object' || Array.isArray(item))) {
    throw new Error('Item must be an object or null');
  }

  switch (id) {
    case 'links': {
      const name = String(values.name ?? '').trim().replace(/^@+/, '');
      if (!name) throw new Error('Link name is required');
      const path = String(values.path ?? '').trim();
      if (!path) throw new Error('Link path is required');
      const project = parseOptionalString(values.project);
      return { name, path, project };
    }

    case 'projects': {
      const name = String(values.name ?? '').trim();
      if (!name) throw new Error('Project name is required');
      const category = values.category != null ? String(values.category).trim() : '';
      const tools = parseStringList(values.tools, 'tools');
      const out = { name, category, tools };
      if (values.archived !== undefined) {
        out.archived = parseBool(values.archived, 'archived');
      }
      return out;
    }

    case 'loops': {
      const name = String(values.name ?? '').trim();
      if (!name) throw new Error('Loop name is required');
      const description = values.description != null ? String(values.description).trim() : '';
      const steps = serializeLoopSteps(values.steps);
      const doneWhen = values.doneWhen != null ? String(values.doneWhen).trim() : '';
      const hardStops = parseStringList(values.hardStops, 'hardStops');
      return { name, description, steps, doneWhen, hardStops };
    }

    case 'settings': {
      if (item && typeof item.key === 'string' && item.key.trim()) {
        const settingKey = item.key.trim();
        const hasKey = Object.prototype.hasOwnProperty.call(values, settingKey);
        const hasValue = Object.prototype.hasOwnProperty.call(values, 'value');
        if (!hasKey && !hasValue) {
          throw new Error(`Missing value for setting "${settingKey}"`);
        }
        const raw = hasKey ? values[settingKey] : values.value;
        const cleaned = raw == null ? '' : String(raw).trim();
        if ((item.kind === 'enum' || Array.isArray(item.options)) && Array.isArray(item.options)) {
          const allowedValues = item.options.map((opt) =>
            opt && typeof opt === 'object' ? String(opt.value ?? '') : String(opt),
          );
          if (!allowedValues.includes(cleaned)) {
            throw new Error(
              `Invalid value "${cleaned}" for setting "${settingKey}"`,
            );
          }
        }
        return { [settingKey]: cleaned };
      }

      const entries = Object.entries(values);
      if (entries.length === 0) {
        throw new Error('Setting values cannot be empty');
      }
      const out = {};
      for (const [k, v] of entries) {
        out[k] = v == null ? '' : String(v).trim();
      }
      return out;
    }

    case 'notes': {
      const text = typeof values.text === 'string' ? values.text.trim() : '';
      if (!text) throw new Error('Note text is required');
      return { text };
    }

    case 'reminders': {
      const title = typeof values.title === 'string' ? values.title.trim() : '';
      if (!title) throw new Error('Reminder title is required');
      const due = parseOptionalString(values.due);
      const dueTime = parseOptionalString(values.dueTime);
      const priority = parsePriority(values.priority, item?.priority ?? 2);
      const project = parseOptionalString(values.project);
      const out = { title, due, dueTime, priority, project };
      if (values.done !== undefined) {
        out.done = parseBool(values.done, 'done');
      }
      if (values.archived !== undefined) {
        out.archived = parseBool(values.archived, 'archived');
      }
      return out;
    }

    case 'playbook': {
      const title = typeof values.title === 'string' ? values.title.trim() : '';
      if (!title) throw new Error('Playbook title is required');
      const kind = parseOptionalString(values.kind) ?? 'rule';
      if (!PLAYBOOK_KINDS.includes(kind)) {
        throw new Error(
          `Invalid playbook kind "${kind}": expected one of ${PLAYBOOK_KINDS.join(', ')}`,
        );
      }
      const status = parseOptionalString(values.status) ?? 'active';
      if (!PLAYBOOK_STATUSES.includes(status)) {
        throw new Error(
          `Invalid playbook status "${status}": expected one of ${PLAYBOOK_STATUSES.join(', ')}`,
        );
      }
      const rawBody =
        values.body !== undefined
          ? values.body
          : values.content !== undefined
            ? values.content
            : '';
      const body = rawBody != null ? String(rawBody).trim() : '';
      const project = parseOptionalString(values.project);
      const repo = parseOptionalString(values.repo);
      const stepKey = parseOptionalString(values.stepKey);
      const goalId = parseOptionalPositiveInt(values.goalId, 'Goal ID');
      const loopId = parseOptionalPositiveInt(values.loopId, 'Loop ID');
      return { title, kind, status, body, project, repo, stepKey, goalId, loopId };
    }

    case 'brain': {
      const title = typeof values.title === 'string' ? values.title.trim() : '';
      if (!title) throw new Error('Brain item title is required');
      const kind = parseOptionalString(values.kind) ?? 'rule';
      const status = parseOptionalString(values.status) ?? 'approved';
      const body = values.body != null ? String(values.body).trim() : '';
      const applies = parseOptionalString(values.applies) ?? '';
      const doesNotApply = parseOptionalString(values.doesNotApply) ?? '';
      const project = parseOptionalString(values.project);
      const repo = parseOptionalString(values.repo);
      return { title, kind, status, body, applies, doesNotApply, project, repo };
    }

    case 'memories': {
      const key = typeof values.key === 'string' ? values.key.trim() : '';
      if (!key) throw new Error('Memory key is required');
      const content = typeof values.content === 'string' ? values.content.trim() : '';
      if (!content) throw new Error('Memory content is required');
      const kind = parseOptionalString(values.kind) ?? 'memory';
      const project = parseOptionalString(values.project);
      const repo = parseOptionalString(values.repo);
      return { key, content, kind, project, repo };
    }

    case 'jobs': {
      const name = typeof values.name === 'string' ? values.name.trim() : '';
      if (!name) throw new Error('Job name is required');
      const project = parseOptionalString(values.project);
      const kind = parseOptionalString(values.kind) ?? 'agent';
      if (!JOB_KINDS.includes(kind)) {
        throw new Error(
          `Invalid job kind "${kind}": expected one of ${JOB_KINDS.join(', ')}`,
        );
      }
      const prompt = parseOptionalString(values.prompt);
      const tool = parseOptionalString(values.tool);
      const args = parseStringList(values.args, 'args');
      const everyMin = parseOptionalPositiveInt(values.everyMin, 'Job interval (everyMin)');
      if (everyMin == null) {
        throw new Error('Job interval (everyMin) is required');
      }
      const outDir = parseOptionalString(values.outDir);
      const enabled =
        values.enabled !== undefined
          ? parseBool(values.enabled, 'enabled')
          : item
            ? item.enabled !== false
            : true;
      const approved =
        values.approved !== undefined
          ? parseBool(values.approved, 'approved')
          : Boolean(item?.approved);
      return { name, project, kind, prompt, tool, args, everyMin, outDir, enabled, approved };
    }
  }
}

/** Banner text after a brain distill / re-learn run (pure, so it is testable). */
export function formatDistillNotice(r = {}, { goalId = null, engine = 'claude', autoApprove = false } = {}) {
  const created = Array.isArray(r.created) ? r.created.length : 0;
  const updated = Array.isArray(r.updated) ? r.updated.length : 0;
  const retired = Array.isArray(r.retired) ? r.retired.length : 0;
  const scan =
    goalId != null
      ? `Re-learned goal #${goalId}: ${Array.isArray(r.newCases) ? r.newCases.length : 0} missed pushback(s) found, ${r.reopenedCases ?? 0} past case(s) reopened. `
      : '';
  if (!r.distilledCases) {
    return goalId != null
      ? `${scan}Nothing to learn from yet.`
      : 'No pending correction cases in the inbox to distill.';
  }
  const mode = autoApprove ? 'live now' : 'drafts below; approving one retires what it replaces';
  const parts = [`${created} new`, `${updated} improved`];
  if (retired) parts.push(`${retired} replaced`);
  return `${scan}Distilled ${r.distilledCases} case(s) via ${r.engine ?? engine}: ${parts.join(', ')} (${mode}).`;
}

/** Banner text after a portable brain export (pure, so it is testable). */
export function formatBrainExportNotice({ count = 0, scope = 'global' } = {}) {
  const n = Number(count) || 0;
  if (n <= 0) {
    return 'No approved brain items to export.';
  }
  const scopeLabel =
    scope === 'all' ? 'all, incl. goal-scoped' : scope === 'global' ? 'global' : String(scope);
  return `Exported ${n} brain item${n === 1 ? '' : 's'} (${scopeLabel}).`;
}

/** Banner text after a portable brain import or dry-run preview (pure, so it is testable). */
export function formatBrainImportNotice(result = {}, { dryRun = false } = {}) {
  const r = result && typeof result === 'object' ? result : {};
  const imported = Number(r.imported ?? 0) || 0;
  const review = Number(r.review ?? 0) || 0;
  const skipped = Number(r.skipped ?? 0) || 0;
  const total = Number(r.total ?? imported + review + skipped) || 0;
  if (total <= 0) {
    return dryRun ? 'Preview: no brain items to import.' : 'No brain items to import.';
  }
  const prefix = dryRun ? 'Preview: ' : 'Imported: ';
  const parts = [`${imported} new`];
  if (review > 0) parts.push(`${review} to review (goal-scoped → inbox)`);
  if (skipped > 0) parts.push(`${skipped} duplicate${skipped === 1 ? '' : 's'}`);
  return `${prefix}${parts.join(', ')}`;
}

/**
 * Normalizes a `/api/voice/settings` response into the safe flat contract.
 * Never retains write-only key fields.
 *
 * @param {Record<string, any> | null | undefined} raw
 */
export const VOICE_LISTEN_MODES = Object.freeze(['ptt', 'live']);

export function normalizeVoiceSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawStt = typeof src.stt === 'string' ? src.stt.trim().toLowerCase() : '';
  const rawTts = typeof src.tts === 'string' ? src.tts.trim().toLowerCase() : '';
  const rawListen = typeof src.listenMode === 'string' ? src.listenMode.trim().toLowerCase() : '';
  return {
    stt: VOICE_STT_PROVIDERS.includes(rawStt) ? rawStt : VOICE_SETTINGS_DEFAULTS.stt,
    tts: VOICE_TTS_PROVIDERS.includes(rawTts) ? rawTts : VOICE_SETTINGS_DEFAULTS.tts,
    voice: typeof src.voice === 'string' ? src.voice.trim() : '',
    groqConfigured: Boolean(src.groqConfigured),
    deepseekConfigured: Boolean(src.deepseekConfigured),
    sessionId: typeof src.sessionId === 'string' ? src.sessionId.trim() : '',
    listenMode: VOICE_LISTEN_MODES.includes(rawListen) ? rawListen : 'ptt',
  };
}

/**
 * Checks whether a response object looks like a `/api/voice/settings` payload.
 *
 * @param {any} raw
 */
export function isVoiceSettingsPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return (
    'stt' in raw ||
    'tts' in raw ||
    'voice' in raw ||
    'groqConfigured' in raw ||
    'deepseekConfigured' in raw ||
    'sessionId' in raw
  );
}

/**
 * Builds and validates a partial `POST /api/voice/settings` payload.
 * Write-only keys (`groqKey`, `deepseekKey`) are omitted when undefined and
 * passed as `''` only when explicitly cleared.
 *
 * @param {Record<string, any>} patch
 */
export function buildVoiceSettingsPatch(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Voice settings patch must be an object');
  }
  const out = {};

  if (patch.stt !== undefined) {
    const stt = String(patch.stt ?? '').trim().toLowerCase();
    if (!VOICE_STT_PROVIDERS.includes(stt)) {
      throw new Error(`Invalid STT provider "${stt}": expected ${VOICE_STT_PROVIDERS.join(' or ')}`);
    }
    out.stt = stt;
  }

  if (patch.tts !== undefined) {
    const tts = String(patch.tts ?? '').trim().toLowerCase();
    if (!VOICE_TTS_PROVIDERS.includes(tts)) {
      throw new Error(`Invalid TTS provider "${tts}": expected ${VOICE_TTS_PROVIDERS.join(', ')}`);
    }
    out.tts = tts;
  }

  if (patch.voice !== undefined) {
    out.voice = String(patch.voice ?? '').trim();
  }

  if (patch.sessionId !== undefined) {
    out.sessionId = String(patch.sessionId ?? '').trim();
  }

  if (patch.listenMode !== undefined) {
    const mode = String(patch.listenMode ?? '').trim().toLowerCase();
    if (!VOICE_LISTEN_MODES.includes(mode)) {
      throw new Error(`Invalid listen mode "${mode}": expected ${VOICE_LISTEN_MODES.join(' or ')}`);
    }
    out.listenMode = mode;
  }

  if (patch.groqKey !== undefined) {
    out.groqKey = String(patch.groqKey ?? '').trim();
  }

  if (patch.deepseekKey !== undefined) {
    out.deepseekKey = String(patch.deepseekKey ?? '').trim();
  }

  return out;
}

/**
 * Returns provider-specific placeholder and hint text for the voice name input.
 *
 * @param {string} tts
 * @returns {{ placeholder: string, hint: string }}
 */
export function voiceHintForProvider(tts) {
  const provider = String(tts ?? '').trim().toLowerCase();
  if (provider === 'groq') {
    return {
      placeholder: 'e.g. autumn (blank = Groq default)',
      hint: 'Groq cloud voice name. Leave blank to use the provider default.',
    };
  }
  if (provider === 'deepseek') {
    return {
      placeholder: 'e.g. stella (blank = DeepSeek default)',
      hint: 'DeepSeek cloud voice name. Leave blank to use the provider default.',
    };
  }
  return {
    placeholder: 'e.g. Microsoft Zira Desktop (blank = system default)',
    hint: 'Windows local SAPI voice name. Leave blank to use the Windows default voice.',
  };
}

/**
 * Formats a session record from `/api/sessions` for the Island session selector.
 *
 * @param {Record<string, any> | null | undefined} session
 * @returns {string}
 */
export function formatVoiceSessionOption(session) {
  if (!session || typeof session !== 'object') return '';
  const id = String(session.id ?? '').trim();
  const title = clip(session.shortTitle || session.title || id || '(unnamed session)', 56);
  const meta = [];
  if (session.project) meta.push(`@${String(session.project).trim()}`);
  if (session.status && session.status !== 'idle') meta.push(String(session.status).trim());
  const shortId = id.length > 10 ? id.slice(0, 8) : id;
  if (shortId && !title.includes(shortId)) meta.push(shortId);
  return meta.length > 0 ? `${title} (${meta.join(' · ')})` : title;
}

/**
 * Returns true if the Settings search query should include the Voice & Island panel.
 *
 * @param {string} query
 * @returns {boolean}
 */
export function matchesVoiceSettingsQuery(query) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return true;
  return VOICE_QUERY_KEYWORDS.some((kw) => kw.includes(needle) || needle.includes(kw));
}

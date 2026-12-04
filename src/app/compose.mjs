import { emptyInput, inputKey, renderInputLines, renderSuggestions } from './input.mjs';
import { historyPicker, historyPickerKey, renderHistoryPicker } from './history.mjs';

/**
 * The cockpit's New-session composer: prompt (with /skill and @mention completion),
 * engine, model, project and an optional `goal:` line. Pure: keys in, state out.
 */

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
};

export const ENGINES = ['claude', 'agy', 'deepseek'];
export const AUTO_PROJECT = '';
const GOAL_RE = /^\s*goal:\s*/i;

/**
 * Creates composer state.
 * `projects`: project names; `preferProject` (e.g. the highlighted row's project) is listed right after "auto".
 * `project`: project name to pre-select (defaults to "auto" unless `goalId` is set with `preferProject`).
 * `models`: { claude: [{id,label}], agy: [...] } from the Relie API ("" = the CLI's default is always first).
 */
export function newComposer({
  engine = 'claude',
  model = '',
  projects = [],
  project = null,
  preferProject = null,
  models = {},
  text = '',
  goalId = null,
  goalLabel = '',
  draft = null,
} = {}) {
  const hasDraft = Boolean(draft && typeof draft === 'object');
  const draftHasProject = hasDraft && 'project' in draft;
  const effectiveEngine = hasDraft && draft.engine !== undefined ? draft.engine : engine;
  const effectiveModel = hasDraft && draft.model !== undefined ? draft.model : model;
  const effectiveProject = draftHasProject ? draft.project : project;
  const effectiveText = hasDraft && draft.text != null ? String(draft.text) : text;

  const resolvedEngine = ENGINES.includes(effectiveEngine) ? effectiveEngine : 'claude';
  const mergedModels = {
    claude: [{ id: '', label: 'Default (CLI)' }, ...(models.claude ?? [])],
    agy: [{ id: '', label: 'Default (CLI)' }, ...(models.agy ?? [])],
    deepseek: [{ id: '', label: 'Default (deepseek-chat)' }, ...(models.deepseek ?? [])],
  };
  const modelList = mergedModels[resolvedEngine] ?? [];
  const wantedModel = effectiveModel ?? '';
  const matchedModelIdx = wantedModel ? modelList.findIndex((m) => m.id === wantedModel) : 0;
  const modelIdx = matchedModelIdx >= 0 ? matchedModelIdx : 0;

  const prefer = preferProject ?? effectiveProject ?? null;
  const rest = [...new Set(projects.filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const ordered = prefer ? [prefer, ...rest.filter((p) => p.toLowerCase() !== prefer.toLowerCase())] : rest;
  const allProjects = [AUTO_PROJECT, ...ordered];
  let projectIdx = 0;
  if (effectiveProject) {
    const idx = allProjects.findIndex((p) => p.toLowerCase() === effectiveProject.toLowerCase());
    if (idx >= 0) projectIdx = idx;
  } else if (goalId != null && preferProject && !draftHasProject) {
    projectIdx = 1;
  }
  return {
    input: emptyInput(effectiveText),
    engine: resolvedEngine,
    models: mergedModels,
    modelIdx,
    projects: allProjects,
    projectIdx,
    goalId: goalId ?? null,
    goalLabel: goalLabel ?? '',
    history: null,
    error: '',
  };
}

/**
 * Extracts a restorable draft `{ text, engine, model, project }` from composer state,
 * or `null` when the prompt text is empty/cleared.
 */
export function extractDraft(c) {
  const text = c?.input?.text ?? '';
  if (!String(text).trim()) return null;
  const project = currentProject(c);
  return {
    text,
    engine: c.engine,
    model: currentModel(c).id,
    project: project === AUTO_PROJECT ? null : project,
  };
}

export function currentModel(c) {
  const list = c.models[c.engine] ?? [];
  return list[Math.min(c.modelIdx, list.length - 1)] ?? { id: '', label: 'Default (CLI)' };
}

export function currentProject(c) {
  return c.projects[c.projectIdx] ?? AUTO_PROJECT;
}

/** The goal title when the prompt starts with `goal:`, else null. */
export function goalTitle(text) {
  const s = String(text ?? '');
  if (!GOAL_RE.test(s)) return null;
  const rest = s.replace(GOAL_RE, '');
  return rest.trim() || '';
}

export function toggleGoal(text) {
  const s = String(text ?? '');
  return GOAL_RE.test(s) ? s.replace(GOAL_RE, '') : `goal: ${s.trimStart()}`;
}

/**
 * Handles one keypress. Returns { state, launch?, cancel? }.
 * launch = { prompt, engine, model, project } (model "" = default, project null = let Relie file it).
 */
export function composeKey(c, str, key = {}, sources = {}) {
  if (c.history) {
    const res = historyPickerKey(c.history, str, key);
    if (res.cancel) return { state: { ...c, history: null } };
    if (res.pick !== undefined) {
      return { state: { ...c, input: { ...c.input, text: res.pick, sel: 0 }, history: null, error: '' } };
    }
    return { state: { ...c, history: res.state } };
  }
  const name = key?.name;
  if (key?.ctrl && name === 'r') {
    return { state: { ...c, history: historyPicker(sources.history ?? []), error: '' } };
  }
  if (key?.ctrl && name === 'e') {
    const engine = ENGINES[(ENGINES.indexOf(c.engine) + 1) % ENGINES.length];
    return { state: { ...c, engine, modelIdx: 0, error: '' } };
  }
  if (key?.ctrl && name === 'o') {
    const n = (c.models[c.engine] ?? []).length || 1;
    const step = key.shift ? -1 : 1;
    return { state: { ...c, modelIdx: (c.modelIdx + step + n) % n, error: '' } };
  }
  if (key?.ctrl && name === 'p') {
    const n = c.projects.length || 1;
    const step = key.shift ? -1 : 1;
    return { state: { ...c, projectIdx: (c.projectIdx + step + n) % n, error: '' } };
  }
  if (key?.ctrl && name === 'g') {
    if (c.goalId != null) {
      return { state: { ...c, goalId: null, goalLabel: '', error: '' } };
    }
    return { state: { ...c, input: { ...c.input, text: toggleGoal(c.input.text), sel: 0 }, error: '' } };
  }

  const res = inputKey(c.input, str, key, sources);
  const next = { ...c, input: res.state };
  if (res.cancel) return { state: next, cancel: true };
  if (res.submit !== undefined) {
    const prompt = res.submit;
    const title = goalTitle(prompt);
    if (c.goalId == null && (!prompt || title === '')) {
      return { state: { ...next, error: title === '' ? 'Write the goal after "goal:"' : 'Type what the agent should do' } };
    }
    const project = currentProject(c);
    return {
      state: next,
      launch: {
        ...(c.goalId != null ? { goalId: c.goalId } : {}),
        prompt,
        engine: c.engine,
        model: currentModel(c).id,
        project: project === AUTO_PROJECT ? null : project,
      },
    };
  }
  return { state: res.handled ? { ...next, error: '' } : next };
}

function row(label, value, hint) {
  return `  ${ANSI.dim}${label.padEnd(8)}${ANSI.reset} ${value}  ${ANSI.dim}${hint}${ANSI.reset}`;
}

/** Full-screen composer frame. */
export function renderComposer(c, { width = 80, sources = {}, status = '' } = {}) {
  const w = Math.max(40, width || 80);
  const model = currentModel(c);
  const project = currentProject(c);
  const title = goalTitle(c.input.text);
  const lines = [
    `${ANSI.bold}Relie Cockpit${ANSI.reset}  ${ANSI.bold}${ANSI.cyan}New session${ANSI.reset}`,
    '',
    row('Engine', `${ANSI.bold}${c.engine}${ANSI.reset}`, 'Ctrl+E'),
    row('Model', `${ANSI.bold}${model.label || model.id}${ANSI.reset}`, 'Ctrl+O (Shift: back)'),
    row(
      'Project',
      project === AUTO_PROJECT ? `${ANSI.bold}auto${ANSI.reset} ${ANSI.dim}(Relie files it)${ANSI.reset}` : `${ANSI.bold}${project}${ANSI.reset}`,
      'Ctrl+P (Shift: back)',
    ),
    row(
      'Goal',
      c.goalId != null
        ? `${ANSI.green}#${c.goalId}${c.goalLabel ? ` ${c.goalLabel}` : ''}${ANSI.reset}`
        : title === null
          ? `${ANSI.dim}none${ANSI.reset}`
          : `${ANSI.green}${title || '…'}${ANSI.reset}`,
      c.goalId != null ? 'Ctrl+G detaches' : 'Ctrl+G toggles "goal:"',
    ),
    '',
    ...(c.history ? [renderHistoryPicker(c.history, { width: w })] : []),
    ...renderInputLines(c.input, {
      width: w,
      placeholder:
        c.goalId != null
          ? `Instructions for goal #${c.goalId} (or Enter to continue)  /skill  @repo`
          : 'What should the agent do?  /skill  @repo  (Ctrl+G = start a goal)',
    }),
    ...renderSuggestions(c.input, sources, { width: w }),
    '',
  ];
  if (c.error) lines.push(`${ANSI.yellow}${c.error}${ANSI.reset}`);
  if (status) lines.push(`${ANSI.yellow}${status}${ANSI.reset}`);
  lines.push(`${ANSI.dim}Enter launch · Alt+V/Ctrl+V paste image · Ctrl+R history · Esc cancel · Ctrl+U clear · Ctrl+W delete word${ANSI.reset}`);
  return lines.join('\n');
}

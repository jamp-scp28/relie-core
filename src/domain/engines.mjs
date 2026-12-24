/**
 * Pure, config-driven Engine & Model Registry shared across CLI, Study composer,
 * batch views, API clients, and the quota router.
 */

export const DEFAULT_ENGINES = Object.freeze(['claude', 'agy', 'codex', 'deepseek']);

export const DEFAULT_MODELS = Object.freeze({
  claude: Object.freeze([
    Object.freeze({ id: 'sonnet', label: 'Sonnet' }),
    Object.freeze({ id: 'opus', label: 'Opus' }),
    Object.freeze({ id: 'haiku', label: 'Haiku' }),
  ]),
  agy: Object.freeze([]),
  codex: Object.freeze([]),
  deepseek: Object.freeze([
    Object.freeze({ id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash' }),
    Object.freeze({ id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' }),
  ]),
});

export const DEFAULT_MODEL_LABELS = Object.freeze({
  claude: 'Default (CLI)',
  agy: 'Default (CLI)',
  codex: 'Default (CLI)',
  deepseek: 'Default (deepseek-v4-flash)',
});

const ENGINE_ALIASES = Object.freeze({
  chatgpt: 'codex',
  openai: 'codex',
});

/** Normalizes user-facing engine names/aliases (e.g. `chatgpt` -> `codex`). */
export function normalizeEngineId(engine) {
  if (typeof engine !== 'string') return '';
  const clean = engine.trim().toLowerCase();
  if (!clean) return '';
  return ENGINE_ALIASES[clean] ?? clean;
}

/** Normalizes a raw `[{ id, label }]` list, cloning objects and falling back cleanly. */
export function normalizeModelList(list, fallback = []) {
  if (!Array.isArray(list)) return fallback.map((m) => ({ ...m }));
  const out = [];
  for (const item of list) {
    if (item && typeof item.id === 'string' && item.id.trim() !== '') {
      const id = item.id.trim();
      const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id;
      out.push({ id, label });
    }
  }
  return out;
}

/**
 * Returns the ordered list of available engine IDs, combining `DEFAULT_ENGINES`
 * with any extra engine keys present in a `models` map or `engines` config.
 */
export function listEngineIds(modelsOrEngines = null) {
  const seen = new Set(DEFAULT_ENGINES);
  const out = [...DEFAULT_ENGINES];
  if (Array.isArray(modelsOrEngines)) {
    for (const id of modelsOrEngines) {
      if (typeof id === 'string' && id.trim() && !seen.has(id.trim())) {
        seen.add(id.trim());
        out.push(id.trim());
      }
    }
  } else if (modelsOrEngines && typeof modelsOrEngines === 'object') {
    for (const id of Object.keys(modelsOrEngines)) {
      if (typeof id === 'string' && id.trim() && !seen.has(id.trim())) {
        seen.add(id.trim());
        out.push(id.trim());
      }
    }
  }
  return out;
}

/** Resolves an engine ID against `listEngineIds(models)`, falling back safely. */
export function resolveEngine(engine, { models = null, fallback = 'claude' } = {}) {
  const valid = listEngineIds(models);
  const normalized = normalizeEngineId(engine);
  return normalized && valid.includes(normalized) ? normalized : fallback;
}

/** Returns the settings key Relie uses for an engine's default model. */
export function modelSettingKey(engine) {
  const clean = normalizeEngineId(engine);
  if (!clean) return null;
  if (clean === 'claude') return 'claudeModel';
  if (clean === 'agy') return 'agyModel';
  if (clean === 'codex') return 'codexModel';
  return `${clean}Model`;
}

/**
 * Builds a complete `{ [engine]: [{ id, label }] }` map from `DEFAULT_MODELS`
 * plus any workspace `models.json` overrides (including custom engines).
 */
export function buildModelsMap(overrides = null) {
  const engineIds = listEngineIds(overrides);
  const out = {};
  for (const id of engineIds) {
    const fallback = DEFAULT_MODELS[id] ?? [];
    out[id] = overrides && Object.prototype.hasOwnProperty.call(overrides, id)
      ? normalizeModelList(overrides[id], fallback)
      : normalizeModelList(null, fallback);
  }
  return out;
}

/**
 * Prepends the `{ id: '', label: 'Default (...)' }` entry for every engine
 * in `models` so composer and batch-draft selectors stay uniform.
 */
export function buildComposerModels(models = {}) {
  const engineIds = listEngineIds(models);
  const out = {};
  for (const id of engineIds) {
    const defaultLabel = DEFAULT_MODEL_LABELS[id] || 'Default (CLI)';
    const entries = Array.isArray(models?.[id]) ? models[id] : [];
    out[id] = [{ id: '', label: defaultLabel }, ...entries];
  }
  return out;
}

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Default permission mode when neither the session nor workspace settings specify one.
 * `auto` lets the CLI's classifier approve routine actions so only risky ones reach Approvals.
 */
export const DEFAULT_PERMISSION_MODE = 'auto';

export const PERMISSION_MODES = Object.freeze([
  'auto',
  'acceptEdits',
  'bypassPermissions',
  'plan',
]);

export const AGY_PERMISSION_MODES = Object.freeze([
  '',
  'bypassPermissions',
  'acceptEdits',
  'auto',
  'plan',
]);

export const WORKER_PERMISSION_MODES = Object.freeze([
  '',
  'auto',
  'acceptEdits',
  'plan',
]);

/**
 * Returns true if the given permission mode string means bypass / skip-permissions mode.
 */
export function isBypassPermissionMode(mode) {
  if (typeof mode !== 'string') return false;
  const trimmed = mode.trim();
  return (
    trimmed === 'bypassPermissions' ||
    trimmed === 'bypass' ||
    trimmed === 'dangerous' ||
    trimmed === 'dangerously-skip-permissions'
  );
}

/**
 * Normalizes a permission mode string to its canonical value, or throws on invalid input.
 */
export function normalizePermissionMode(value, { allowEmpty = false, allowBypass = true } = {}) {
  if (value === null || value === undefined) {
    if (allowEmpty) return '';
    throw new Error(`Invalid permission mode: ${String(value)}`);
  }
  const raw = String(value).trim();
  if (raw === '' || raw.toLowerCase() === 'inherit' || raw.toLowerCase() === 'default') {
    if (allowEmpty) return '';
  }
  if (raw === 'auto') return 'auto';
  if (raw === 'plan') return 'plan';
  if (raw === 'acceptEdits' || raw === 'accept-edits') return 'acceptEdits';
  if (isBypassPermissionMode(raw)) {
    if (!allowBypass) {
      const allowed = allowEmpty ? ['inherit', ...WORKER_PERMISSION_MODES.filter(Boolean)] : WORKER_PERMISSION_MODES.filter(Boolean);
      throw new Error(`Bypass permission mode is not allowed here. Expected one of: ${allowed.join(', ')}`);
    }
    return 'bypassPermissions';
  }
  const baseModes = allowBypass ? PERMISSION_MODES : WORKER_PERMISSION_MODES.filter(Boolean);
  const allowed = allowEmpty ? ['inherit', ...baseModes] : baseModes;
  throw new Error(`Invalid permission mode "${raw}". Expected one of: ${allowed.join(', ')}`);
}

/**
 * Reads `<workspace>/settings.json` and returns a plain object (or `{}` if missing/invalid).
 */
export function readWorkspaceSettings(workspace) {
  if (!workspace) return {};
  try {
    const parsed = JSON.parse(readFileSync(join(workspace, 'settings.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Merges `patch` into `<workspace>/settings.json` while preserving all unrelated keys.
 * Returns the merged settings object.
 */
export function writeWorkspaceSettings(workspace, patch = {}) {
  if (!workspace) {
    throw new Error('Workspace path is required to save settings');
  }
  const filePath = join(workspace, 'settings.json');
  const existing = readWorkspaceSettings(workspace);
  const next = { ...existing };
  for (const [key, value] of Object.entries(patch || {})) {
    if (value === undefined) continue;
    next[key] = value;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

/**
 * Resolves the workspace-configured permission mode for an engine (`claude` or `agy`).
 * Returns null if no mode is configured in `<workspace>/settings.json`.
 */
export function readWorkspacePermissionMode(workspace, engine = null) {
  const parsed = readWorkspaceSettings(workspace);
  if (engine === 'agy') {
    if (typeof parsed.agyPermissionMode === 'string' && parsed.agyPermissionMode.trim().length > 0) {
      return parsed.agyPermissionMode.trim();
    }
    if (parsed.agyDangerouslySkipPermissions === true) {
      return 'bypassPermissions';
    }
  }
  const mode = parsed.permissionMode;
  return typeof mode === 'string' && mode.trim().length > 0 ? mode.trim() : null;
}

/**
 * Resolves the effective permission mode for unattended Claude worker turns.
 * Inherits `permissionMode` when `workerPermissionMode` is unset, and clamps bypass to `auto`.
 */
export function resolveUnattendedClaudePermissionMode(workspace, override = null) {
  const raw = readWorkspaceSettings(workspace);
  const configured =
    typeof override === 'string' && override.trim().length > 0
      ? override.trim()
      : typeof raw.workerPermissionMode === 'string' && raw.workerPermissionMode.trim().length > 0
        ? raw.workerPermissionMode.trim()
        : typeof raw.permissionMode === 'string' && raw.permissionMode.trim().length > 0
          ? raw.permissionMode.trim()
          : DEFAULT_PERMISSION_MODE;
  return isBypassPermissionMode(configured) ? DEFAULT_PERMISSION_MODE : configured;
}

/**
 * Returns the configurable runner settings for display in the Config TUI and CLI.
 */
export function getConfigurableSettings(workspace) {
  const raw = readWorkspaceSettings(workspace);
  const permissionMode =
    typeof raw.permissionMode === 'string' && raw.permissionMode.trim().length > 0
      ? raw.permissionMode.trim()
      : DEFAULT_PERMISSION_MODE;
  let agyPermissionMode = '';
  if (typeof raw.agyPermissionMode === 'string' && raw.agyPermissionMode.trim().length > 0) {
    agyPermissionMode = raw.agyPermissionMode.trim();
  } else if (raw.agyDangerouslySkipPermissions === true) {
    agyPermissionMode = 'bypassPermissions';
  }
  const workerPermissionMode =
    typeof raw.workerPermissionMode === 'string' && raw.workerPermissionMode.trim().length > 0
      ? raw.workerPermissionMode.trim()
      : '';
  const effectiveWorkerPermissionMode = resolveUnattendedClaudePermissionMode(workspace);
  return {
    permissionMode,
    agyPermissionMode,
    workerPermissionMode,
    effectiveClaudePermissionMode: permissionMode,
    effectiveAgyPermissionMode: agyPermissionMode || permissionMode,
    effectiveWorkerPermissionMode,
    claudeModel: typeof raw.claudeModel === 'string' ? raw.claudeModel : '',
    agyModel: typeof raw.agyModel === 'string' ? raw.agyModel : '',
  };
}

/**
 * Builds the list of editable rows for the Config TUI `settings` section.
 */
export function buildSettingsItems(workspace) {
  const s = getConfigurableSettings(workspace);
  return [
    {
      key: 'permissionMode',
      label: 'Permission mode',
      kind: 'enum',
      value: s.permissionMode,
      options: PERMISSION_MODES,
      hint: isBypassPermissionMode(s.permissionMode)
        ? 'auto-approves all tools (dangerous)'
        : 'default for claude & agy sessions',
    },
    {
      key: 'agyPermissionMode',
      label: 'Agy permission mode',
      kind: 'enum',
      value: s.agyPermissionMode,
      options: AGY_PERMISSION_MODES,
      effective: s.effectiveAgyPermissionMode,
      hint: isBypassPermissionMode(s.effectiveAgyPermissionMode)
        ? 'passes --dangerously-skip-permissions to agy'
        : s.agyPermissionMode
          ? `passes --mode ${s.agyPermissionMode === 'acceptEdits' ? 'accept-edits' : s.agyPermissionMode} to agy`
          : `inherits Permission mode (${s.permissionMode})`,
    },
    {
      key: 'workerPermissionMode',
      label: 'Worker permission mode',
      kind: 'enum',
      value: s.workerPermissionMode,
      options: WORKER_PERMISSION_MODES,
      effective: s.effectiveWorkerPermissionMode,
      hint: s.workerPermissionMode
        ? 'overrides Permission mode for unattended worker'
        : isBypassPermissionMode(s.permissionMode)
          ? `clamps Permission mode (${s.permissionMode}) to ${s.effectiveWorkerPermissionMode}`
          : `inherits Permission mode (${s.effectiveWorkerPermissionMode})`,
    },
    {
      key: 'claudeModel',
      label: 'Claude model',
      kind: 'string',
      value: s.claudeModel,
      hint: 'default model for new claude sessions',
    },
    {
      key: 'agyModel',
      label: 'Agy model',
      kind: 'string',
      value: s.agyModel,
      hint: 'default model for new agy sessions',
    },
  ];
}

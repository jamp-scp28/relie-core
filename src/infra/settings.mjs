import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { normalizeEngineId } from '../domain/engines.mjs';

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

export const CODEX_PERMISSION_MODES = Object.freeze([
  '',
  'bypassPermissions',
  'acceptEdits',
  'auto',
  'plan',
]);

export const CODEX_REASONING_EFFORTS = Object.freeze([
  '',
  'low',
  'medium',
  'high',
  'xhigh',
]);

export const ACP_MODES = Object.freeze(['off', 'on']);

/**
 * Interactive review cards (`<review>` v1) in agent replies:
 * - `always`: every human chat reply and loop coordinator turn ends with a review card
 * - `auto`: the agent decides when a card helps (default)
 * - `off`: agents are never asked for review cards
 */
export const REVIEW_CARD_MODES = Object.freeze(['always', 'auto', 'off']);
export const DEFAULT_REVIEW_CARD_MODE = 'auto';

/** Normalizes a review card mode, accepting `all`/`on` → always and `partial` → auto. Returns null if invalid. */
export function normalizeReviewCardMode(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'all' || v === 'on') return 'always';
  if (v === 'partial' || v === 'agent' || v === 'default' || v === '') return 'auto';
  return REVIEW_CARD_MODES.includes(v) ? v : null;
}

/**
 * Reads `reviewCards` from `<workspace>/settings.json` (default `auto`).
 */
export function readReviewCardMode(workspace) {
  const raw = readWorkspaceSettings(workspace).reviewCards;
  return (raw == null ? null : normalizeReviewCardMode(raw)) ?? DEFAULT_REVIEW_CARD_MODE;
}

/**
 * Normalizes and deduplicates a list of approved desk apps by `app` id.
 * Entries are kept as `{ app, displayName, addedAt }` and never added automatically.
 */
function normalizeDeskApprovedApps(apps, { fillAddedAt = false } = {}) {
  if (!Array.isArray(apps)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of apps) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const app = typeof entry.app === 'string' ? entry.app.trim() : '';
    if (!app) continue;
    const key = app.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const displayName =
      typeof entry.displayName === 'string' && entry.displayName.trim()
        ? entry.displayName.trim()
        : app;
    const rawAddedAt = typeof entry.addedAt === 'string' ? entry.addedAt.trim() : '';
    const addedAt = rawAddedAt || (fillAddedAt ? new Date().toISOString() : '');
    out.push({ app, displayName, addedAt });
  }
  return out;
}

/**
 * Reads `deskApprovedApps` from `<workspace>/settings.json`.
 * Returns deduped `[{ app, displayName, addedAt }]` kept as "always".
 */
export function readDeskApprovedApps(workspace) {
  const raw = readWorkspaceSettings(workspace).deskApprovedApps;
  return normalizeDeskApprovedApps(raw, { fillAddedAt: false });
}

/**
 * Persists `deskApprovedApps` to `<workspace>/settings.json` (deduped by `app` id),
 * preserving all unrelated settings. Only call in response to an explicit user action.
 */
export function writeDeskApprovedApps(workspace, apps) {
  if (!Array.isArray(apps)) {
    throw new TypeError('deskApprovedApps must be an array');
  }
  const normalized = normalizeDeskApprovedApps(apps, { fillAddedAt: true });
  writeWorkspaceSettings(workspace, { deskApprovedApps: normalized });
  return normalized;
}

export const WORKER_PERMISSION_MODES = Object.freeze([
  '',
  'auto',
  'acceptEdits',
  'plan',
]);

export const DEFAULT_AGENT_OPTIONS = Object.freeze([
  '',
  'claude',
  'codex',
  'agy',
]);

/**
 * Normalizes the Study default agent setting (`''` for none, or `claude|codex|agy`).
 */
export function normalizeDefaultAgent(value) {
  if (value === null || value === undefined) return '';
  const raw = String(value).trim();
  if (!raw || raw.toLowerCase() === 'none' || raw.toLowerCase() === 'default') return '';
  const normalized = normalizeEngineId(raw);
  if (DEFAULT_AGENT_OPTIONS.includes(normalized)) return normalized;
  throw new Error(
    `Invalid default agent "${raw}". Expected one of: none, ${DEFAULT_AGENT_OPTIONS.filter(Boolean).join(', ')}`,
  );
}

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
 * Normalizes a Codex reasoning effort setting (`''` for CLI default, or `low|medium|high|xhigh`).
 */
export function normalizeCodexReasoningEffort(value) {
  if (value === null || value === undefined) return '';
  const raw = String(value).trim().toLowerCase();
  if (raw === '' || raw === 'default' || raw === 'inherit') return '';
  if (CODEX_REASONING_EFFORTS.includes(raw)) return raw;
  throw new Error(
    `Invalid Codex reasoning effort "${raw}". Expected one of: default, ${CODEX_REASONING_EFFORTS.filter(Boolean).join(', ')}`,
  );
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

function deriveHostSecretKey(masterKeyHex) {
  let user = 'relie';
  try {
    user = userInfo().username || 'relie';
  } catch {
    // Ignore restricted userInfo environments.
  }
  const salt = `relie-core:${hostname()}:${user}`;
  return scryptSync(Buffer.from(masterKeyHex, 'hex'), salt, 32);
}

function loadOrCreateMasterKey(secretsDir) {
  const keyPath = join(secretsDir, '.master.key');
  if (existsSync(keyPath)) {
    const existing = readFileSync(keyPath, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) return existing;
  }
  mkdirSync(secretsDir, { recursive: true });
  const generated = randomBytes(32).toString('hex');
  writeFileSync(keyPath, `${generated}
`, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

/**
 * Reads provider secrets from `<workspace>/secrets/providers.enc.json` (AES-256-GCM),
 * falling back to legacy plaintext `<workspace>/secrets/providers.json` if present.
 */
export function readProviderSecrets(workspace) {
  if (!workspace) return {};
  const encPath = join(workspace, 'secrets', 'providers.enc.json');
  const keyPath = join(workspace, 'secrets', '.master.key');
  if (existsSync(encPath) && existsSync(keyPath)) {
    try {
      const payload = JSON.parse(readFileSync(encPath, 'utf8'));
      if (payload?.v === 1 && payload.iv && payload.tag && payload.data) {
        const masterHex = readFileSync(keyPath, 'utf8').trim();
        const key = deriveHostSecretKey(masterHex);
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
        decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
        const plain = Buffer.concat([
          decipher.update(Buffer.from(payload.data, 'base64')),
          decipher.final(),
        ]).toString('utf8');
        const parsed = JSON.parse(plain);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      }
    } catch {
      return {};
    }
  }
  try {
    const parsed = JSON.parse(readFileSync(join(workspace, 'secrets', 'providers.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Encrypts and persists `patch` into `<workspace>/secrets/providers.enc.json` (AES-256-GCM, 0600)
 * and removes any legacy plaintext `secrets/providers.json`.
 */
export function writeProviderSecrets(workspace, patch = {}) {
  if (!workspace) {
    throw new Error('Workspace path is required to save provider secrets');
  }
  const secretsDir = join(workspace, 'secrets');
  const encPath = join(secretsDir, 'providers.enc.json');
  const legacyPath = join(secretsDir, 'providers.json');
  const existing = readProviderSecrets(workspace);
  const next = { ...existing };
  for (const [key, value] of Object.entries(patch || {})) {
    if (value === undefined) continue;
    if (value === '') {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  const masterHex = loadOrCreateMasterKey(secretsDir);
  const key = deriveHostSecretKey(masterHex);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(next), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  };
  writeFileSync(encPath, `${JSON.stringify(envelope, null, 2)}
`, { encoding: 'utf8', mode: 0o600 });
  if (existsSync(legacyPath)) {
    try {
      rmSync(legacyPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
  return next;
}

export function maskSecret(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const v = value.trim();
  if (v.length <= 8) return '••••';
  return `${v.slice(0, 4)}•••${v.slice(-4)}`;
}

export function readWorkspaceAcpMode(workspace) {
  const raw = readWorkspaceSettings(workspace);
  return raw.acpMode === 'on' ? 'on' : 'off';
}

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
  if (engine === 'codex') {
    if (typeof parsed.codexPermissionMode === 'string' && parsed.codexPermissionMode.trim().length > 0) {
      return parsed.codexPermissionMode.trim();
    }
  }
  const mode = parsed.permissionMode;
  return typeof mode === 'string' && mode.trim().length > 0 ? mode.trim() : null;
}

export function readWorkspaceCodexReasoningEffort(workspace) {
  const raw = readWorkspaceSettings(workspace);
  if (typeof raw.codexReasoningEffort !== 'string') return '';
  const clean = raw.codexReasoningEffort.trim().toLowerCase();
  return CODEX_REASONING_EFFORTS.includes(clean) ? clean : '';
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
 * Reads stacked-PR settings from `<workspace>/settings.json`.
 * Returns `{ enabled, maxFiles }` with defaults `{ enabled: false, maxFiles: 30 }`.
 */
export function readStackSettings(workspace) {
  const settings = readWorkspaceSettings(workspace);
  const rawMax = Number(settings.stackMaxFiles);
  return {
    enabled: settings.stackedPrs === true,
    maxFiles: Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 30,
  };
}

export const DEFAULT_RETRO_SETTINGS = Object.freeze({
  retroGoals: 3,
  retroMaxSessions: 25,
  retroMaxChars: 12000,
  retroIncludeRelated: true,
  retroAutoOnClose: true,
  retroSteeringThreshold: 5,
  retroAutoApply: true,
});

function positiveIntSetting(value, fallback) {
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

/**
 * Reads `maxParallelGoals` from `<workspace>/settings.json`,
 * returning an integer clamped to 1..8 (1 when missing or invalid).
 */
export function readMaxParallelGoals(workspace) {
  return Math.min(8, positiveIntSetting(readWorkspaceSettings(workspace).maxParallelGoals, 1));
}

/**
 * Reads retrospective settings from `<workspace>/settings.json`.
 */
export function readRetroSettings(workspace) {
  const settings = readWorkspaceSettings(workspace);
  return {
    retroGoals: positiveIntSetting(settings.retroGoals, DEFAULT_RETRO_SETTINGS.retroGoals),
    retroMaxSessions: positiveIntSetting(settings.retroMaxSessions, DEFAULT_RETRO_SETTINGS.retroMaxSessions),
    retroMaxChars: positiveIntSetting(settings.retroMaxChars, DEFAULT_RETRO_SETTINGS.retroMaxChars),
    retroIncludeRelated:
      typeof settings.retroIncludeRelated === 'boolean'
        ? settings.retroIncludeRelated
        : DEFAULT_RETRO_SETTINGS.retroIncludeRelated,
    retroAutoOnClose:
      typeof settings.retroAutoOnClose === 'boolean'
        ? settings.retroAutoOnClose
        : DEFAULT_RETRO_SETTINGS.retroAutoOnClose,
    retroSteeringThreshold: positiveIntSetting(
      settings.retroSteeringThreshold,
      DEFAULT_RETRO_SETTINGS.retroSteeringThreshold,
    ),
    retroAutoApply:
      typeof settings.retroAutoApply === 'boolean'
        ? settings.retroAutoApply
        : DEFAULT_RETRO_SETTINGS.retroAutoApply,
  };
}

export const DEFAULT_DELEGATION_POLICY = Object.freeze({
  maxDepth: 2,
  maxConcurrentChildren: 3,
  maxTotalCostUsd: null,
  allowedRoles: Object.freeze(['search', 'plan', 'execute', 'review']),
  allowNestedEscalation: true,
});

export const DEFAULT_BUDGET_POLICY = Object.freeze({
  maxCostUsd: null,
  maxTokens: null,
  maxDurationMs: null,
  maxRetries: 2,
  reserveThreshold: 0.05,
  staleQuotaMs: 30 * 60 * 1000,
});

export const DEFAULT_ADAPTIVE_SETTINGS = Object.freeze({
  adaptiveEnabled: true,
  adaptiveStrictBudget: true,
});

function nonNegativeIntOrNull(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function nonNegativeNumberOrNull(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Reads delegation policy settings from `<workspace>/settings.json`.
 */
export function readDelegationSettings(workspace) {
  const settings = readWorkspaceSettings(workspace);
  const raw = settings.delegation && typeof settings.delegation === 'object' && !Array.isArray(settings.delegation)
    ? settings.delegation
    : {};
  const maxDepthRaw = raw.maxDepth ?? settings.delegateMaxDepth;
  const maxConcRaw = raw.maxConcurrentChildren ?? settings.delegateMaxConcurrency;
  const maxCostRaw = raw.maxTotalCostUsd ?? settings.delegateMaxCostUsd;
  const rolesRaw = raw.allowedRoles ?? settings.delegateAllowedRoles;
  const escRaw = raw.allowNestedEscalation ?? settings.delegateAllowNestedEscalation;

  const allowedRoles = Array.isArray(rolesRaw)
    ? [...new Set(rolesRaw.map((r) => String(r ?? '').trim().toLowerCase()).filter(Boolean))]
    : [...DEFAULT_DELEGATION_POLICY.allowedRoles];

  return {
    maxDepth: Math.min(10, nonNegativeIntOrNull(maxDepthRaw, DEFAULT_DELEGATION_POLICY.maxDepth)),
    maxConcurrentChildren: Math.min(
      20,
      positiveIntSetting(maxConcRaw, DEFAULT_DELEGATION_POLICY.maxConcurrentChildren),
    ),
    maxTotalCostUsd: nonNegativeNumberOrNull(maxCostRaw, DEFAULT_DELEGATION_POLICY.maxTotalCostUsd),
    allowedRoles: allowedRoles.length > 0 ? allowedRoles : [...DEFAULT_DELEGATION_POLICY.allowedRoles],
    allowNestedEscalation:
      typeof escRaw === 'boolean' ? escRaw : DEFAULT_DELEGATION_POLICY.allowNestedEscalation,
  };
}

/**
 * Reads budget and quota-freshness policy settings from `<workspace>/settings.json`.
 * Preserves the existing 5% reserve and 30-minute freshness defaults.
 */
export function readBudgetSettings(workspace) {
  const settings = readWorkspaceSettings(workspace);
  const raw = settings.budget && typeof settings.budget === 'object' && !Array.isArray(settings.budget)
    ? settings.budget
    : {};
  const reserveRaw = nonNegativeNumberOrNull(
    raw.reserveThreshold ?? settings.quotaReserveThreshold,
    DEFAULT_BUDGET_POLICY.reserveThreshold,
  );
  const staleRaw = nonNegativeIntOrNull(
    raw.staleQuotaMs ?? settings.quotaStaleMs,
    DEFAULT_BUDGET_POLICY.staleQuotaMs,
  );
  return {
    maxCostUsd: nonNegativeNumberOrNull(raw.maxCostUsd ?? settings.budgetMaxCostUsd, DEFAULT_BUDGET_POLICY.maxCostUsd),
    maxTokens: nonNegativeIntOrNull(raw.maxTokens ?? settings.budgetMaxTokens, DEFAULT_BUDGET_POLICY.maxTokens),
    maxDurationMs: nonNegativeIntOrNull(
      raw.maxDurationMs ?? settings.budgetMaxDurationMs,
      DEFAULT_BUDGET_POLICY.maxDurationMs,
    ),
    maxRetries: nonNegativeIntOrNull(raw.maxRetries ?? settings.budgetMaxRetries, DEFAULT_BUDGET_POLICY.maxRetries),
    reserveThreshold: Math.min(1, reserveRaw),
    staleQuotaMs: staleRaw,
  };
}

/**
 * Reads adaptive learning policy toggles from `<workspace>/settings.json`.
 */
export function readAdaptiveSettings(workspace) {
  const settings = readWorkspaceSettings(workspace);
  const raw = settings.adaptive && typeof settings.adaptive === 'object' && !Array.isArray(settings.adaptive)
    ? settings.adaptive
    : {};
  return {
    adaptiveEnabled:
      typeof (raw.enabled ?? settings.adaptiveEnabled) === 'boolean'
        ? (raw.enabled ?? settings.adaptiveEnabled)
        : DEFAULT_ADAPTIVE_SETTINGS.adaptiveEnabled,
    adaptiveStrictBudget:
      typeof (raw.strictBudget ?? settings.adaptiveStrictBudget) === 'boolean'
        ? (raw.strictBudget ?? settings.adaptiveStrictBudget)
        : DEFAULT_ADAPTIVE_SETTINGS.adaptiveStrictBudget,
  };
}

/**
 * Returns the configurable runner settings for display in the web configuration and CLI.
 */
export function getConfigurableSettings(workspace) {
  const raw = readWorkspaceSettings(workspace);
  const stack = readStackSettings(workspace);
  const retro = readRetroSettings(workspace);
  const delegation = readDelegationSettings(workspace);
  const budget = readBudgetSettings(workspace);
  const adaptive = readAdaptiveSettings(workspace);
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
  const codexPermissionMode =
    typeof raw.codexPermissionMode === 'string' && raw.codexPermissionMode.trim().length > 0
      ? raw.codexPermissionMode.trim()
      : '';
  const codexReasoningEffort =
    typeof raw.codexReasoningEffort === 'string' && CODEX_REASONING_EFFORTS.includes(raw.codexReasoningEffort.trim().toLowerCase())
      ? raw.codexReasoningEffort.trim().toLowerCase()
      : '';
  const workerPermissionMode =
    typeof raw.workerPermissionMode === 'string' && raw.workerPermissionMode.trim().length > 0
      ? raw.workerPermissionMode.trim()
      : '';
  const effectiveWorkerPermissionMode = resolveUnattendedClaudePermissionMode(workspace);
  const defaultAgent =
    typeof raw.defaultAgent === 'string' && DEFAULT_AGENT_OPTIONS.includes(normalizeEngineId(raw.defaultAgent))
      ? normalizeEngineId(raw.defaultAgent)
      : '';
  return {
    defaultAgent,
    permissionMode,
    agyPermissionMode,
    codexPermissionMode,
    workerPermissionMode,
    effectiveClaudePermissionMode: permissionMode,
    effectiveAgyPermissionMode: agyPermissionMode || permissionMode,
    effectiveCodexPermissionMode: codexPermissionMode || permissionMode,
    effectiveWorkerPermissionMode,
    acpMode: raw.acpMode === 'on' ? 'on' : 'off',
    reviewCards: readReviewCardMode(workspace),
    claudeModel: typeof raw.claudeModel === 'string' ? raw.claudeModel : '',
    agyModel: typeof raw.agyModel === 'string' ? raw.agyModel : '',
    codexModel: typeof raw.codexModel === 'string' ? raw.codexModel : '',
    codexReasoningEffort,
    deepseekModel: typeof raw.deepseekModel === 'string' ? raw.deepseekModel : '',
    stackedPrs: stack.enabled,
    stackMaxFiles: stack.maxFiles,
    ...retro,
    ...adaptive,
    delegation,
    budget,
  };
}

/**
 * Builds the list of editable rows for the web configuration `settings` section.
 */
export function buildSettingsItems(workspace) {
  const s = getConfigurableSettings(workspace);
  const secrets = readProviderSecrets(workspace);
  return [
    {
      key: 'defaultAgent',
      label: 'Default agent',
      kind: 'enum',
      value: s.defaultAgent,
      options: DEFAULT_AGENT_OPTIONS,
      emptyLabel: 'none',
      hint: s.defaultAgent
        ? `default coding agent for Study (${s.defaultAgent})`
        : 'default coding agent for Study (none selected)',
    },
    {
      key: 'permissionMode',
      label: 'Permission mode',
      kind: 'enum',
      value: s.permissionMode,
      options: PERMISSION_MODES,
      hint: isBypassPermissionMode(s.permissionMode)
        ? 'auto-approves all tools (dangerous)'
        : 'default for claude, agy & codex sessions',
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
      key: 'codexPermissionMode',
      label: 'Codex permission mode',
      kind: 'enum',
      value: s.codexPermissionMode,
      options: CODEX_PERMISSION_MODES,
      effective: s.effectiveCodexPermissionMode,
      hint: isBypassPermissionMode(s.effectiveCodexPermissionMode)
        ? 'passes --dangerously-bypass-approvals-and-sandbox to codex'
        : s.codexPermissionMode
          ? s.codexPermissionMode === 'plan'
            ? 'passes -s read-only to codex'
            : s.codexPermissionMode === 'acceptEdits'
              ? 'passes -s workspace-write to codex'
              : 'passes --approve-for-me to codex'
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
    {
      key: 'codexModel',
      label: 'Codex model',
      kind: 'string',
      value: s.codexModel,
      hint: 'default model for new codex (ChatGPT) sessions',
    },
    {
      key: 'codexReasoningEffort',
      label: 'Codex reasoning effort',
      kind: 'enum',
      value: s.codexReasoningEffort,
      options: CODEX_REASONING_EFFORTS,
      hint: s.codexReasoningEffort
        ? `passes model_reasoning_effort="${s.codexReasoningEffort}" to codex`
        : 'uses codex config.toml default',
    },
    {
      key: 'deepseekModel',
      label: 'DeepSeek model',
      kind: 'string',
      value: s.deepseekModel,
      hint: 'default model for new deepseek sessions',
    },
    {
      key: 'acpMode',
      label: 'ACP transport',
      kind: 'enum',
      value: s.acpMode,
      options: ACP_MODES,
      hint: 'route claude & agy through ACP stdio (node.exe / agy acp)',
    },
    {
      key: 'reviewCards',
      label: 'Review cards',
      kind: 'enum',
      value: s.reviewCards,
      options: REVIEW_CARD_MODES,
      hint: s.reviewCards === 'always'
        ? 'every chat reply and loop checkpoint ends with an interactive review card'
        : s.reviewCards === 'off'
          ? 'agents are never asked for review cards (plain Markdown only)'
          : 'the agent adds an interactive review card only when it helps',
    },
    {
      key: 'deepseekApiKey',
      label: 'DeepSeek API key',
      kind: 'secret',
      value: maskSecret(secrets.deepseekApiKey),
      hint: 'encrypted in secrets/providers.enc.json (AES-256-GCM)',
    },
    {
      key: 'stackedPrs',
      label: 'Stacked PRs',
      kind: 'boolean',
      value: s.stackedPrs,
      hint: 'split large batch plans into sequential stacked PR waves',
    },
    {
      key: 'stackMaxFiles',
      label: 'Stack max files',
      kind: 'number',
      value: s.stackMaxFiles,
      hint: 'max files per wave when stacked PRs is enabled (default 30)',
    },
    {
      key: 'azureDevOpsPat',
      label: 'Azure DevOps PAT',
      kind: 'secret',
      value: maskSecret(secrets.azureDevOpsPat),
      hint: 'encrypted in secrets/providers.enc.json (AES-256-GCM)',
    },
  ];
}

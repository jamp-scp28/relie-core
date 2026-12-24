/**
 * Pure domain rules for look-only desk control sessions ([R1] [R3] [R6]).
 *
 * Defines the allowed read-only helper methods, builds the text-first safety
 * note appended to desk turns, and gates engine availability against an
 * optional readiness/helper probe. Contains no I/O or shell execution.
 */
import { normalizeEngineId } from './engines.mjs';

export const DESK_LOOK_ONLY_METHODS = Object.freeze([
  'list_apps',
  'list_windows',
  'get_window',
  'get_window_state',
]);

export const DESK_FORBIDDEN_INPUT_METHODS = Object.freeze([
  'click',
  'click_element',
  'type_text',
  'paste',
  'scroll',
  'drag',
  'move',
  'press_key',
  'set_value',
  'select_text',
  'perform_secondary_action',
  'activate_window',
  'launch_app',
]);

const DESK_SAFETY_BANS = Object.freeze([
  'No elevated, admin, or UIAccess targets (integrity level gate).',
  'Stop immediately when a UAC prompt is visible.',
  'Refuse lock screen targets (LockApp.exe).',
  'Require explicit per-app user approval (approvalRequest) before inspecting a window; never auto-approve or bypass it.',
  'Never target terminals, the Run dialog, password managers (e.g., 1password-browsersupport), or security apps, and never use the Win key.',
  'Respect physical Escape aborts (exit code 130 or "stopped by the user with the physical Escape key") and stop all further desk calls in that turn.',
]);

function normalizeApprovedApps(approvedApps) {
  if (!Array.isArray(approvedApps)) return [];
  const seen = new Set();
  const out = [];
  for (const item of approvedApps) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
  }
  return out;
}

/**
 * Builds the per-turn instruction note for a desk-control session.
 * Currently only supports `mode: 'look'` (read-only, text-first observation).
 */
export function deskNote({ mode = 'look', approvedApps = [] } = {}) {
  if (mode !== 'look') {
    throw new TypeError(`Unsupported desk mode: ${String(mode)} (only "look" is allowed)`);
  }

  const apps = normalizeApprovedApps(approvedApps);
  const appsLine =
    apps.length > 0
      ? `Approved apps for this session: ${apps.join(', ')}. Only inspect these apps; ask for approval before accessing any other app.`
      : 'Approved apps for this session: none yet. Request explicit user approval before calling get_window_state on any app.';

  return [
    'Desk control (look-only mode):',
    `- Allowed methods only: ${DESK_LOOK_ONLY_METHODS.join(', ')}.`,
    '- Text-first observation: call get_window_state with include_text: true and include_screenshot: false unless text is insufficient (e.g., images, charts, canvas, or missing accessibility text).',
    '- Forbidden actions: never click, type, scroll, drag, press_key, or set_value (also never call click_element, type_text, paste, move, select_text, perform_secondary_action, activate_window, launch_app, or any desktop_* input method).',
    '- Observe apps only through the Computer Use tools. Never run shell commands, scripts or process listings to inspect apps or windows.',
    '- If Computer Use is unavailable (for example the native pipe is missing), stop and tell the user to start Codex Desktop; do not answer from another source.',
    `- ${appsLine}`,
    '- Safety bans (rea-skydive/REPORT.md §5):',
    ...DESK_SAFETY_BANS.map((rule) => `  - ${rule}`),
  ].join('\n');
}

function readProbeReason(probe) {
  if (!probe || typeof probe !== 'object') return '';
  if (typeof probe.reason === 'string' && probe.reason.trim()) return probe.reason.trim();
  if (typeof probe.error === 'string' && probe.error.trim()) return probe.error.trim();
  return '';
}

function evaluateProbe(probe) {
  if (probe == null) return { state: 'unprobed', reason: '' };
  if (typeof probe === 'boolean') {
    return { state: probe ? 'ok' : 'fail', reason: '' };
  }
  if (typeof probe !== 'object') {
    return { state: 'unprobed', reason: '' };
  }

  const reason = readProbeReason(probe);
  if (
    probe.supported === false ||
    probe.available === false ||
    probe.ok === false ||
    (typeof probe.status === 'string' && probe.status !== 'ready')
  ) {
    return { state: 'fail', reason };
  }

  if (
    probe.supported === true ||
    probe.available === true ||
    probe.ok === true ||
    probe.status === 'ready'
  ) {
    return { state: 'ok', reason };
  }

  return { state: 'unprobed', reason };
}

/**
 * Evaluates whether `engine` can run desk-control turns given an optional `probe`.
 * Returns `{ engine, supported, reason }`.
 */
export function deskEngineStatus(engine, probe = null) {
  const normalized = normalizeEngineId(engine);
  if (!normalized) {
    return { engine: '', supported: false, reason: 'No engine specified for desk control.' };
  }

  const probed = evaluateProbe(probe);

  if (normalized === 'codex') {
    if (probed.state === 'fail') {
      return {
        engine: 'codex',
        supported: false,
        reason: probed.reason || 'Desk helper probe failed for codex.',
      };
    }
    if (probed.state === 'ok') {
      return {
        engine: 'codex',
        supported: true,
        reason: probed.reason || 'Codex computer-use is available.',
      };
    }
    return {
      engine: 'codex',
      supported: true,
      reason: probed.reason || 'Codex includes bundled computer-use configuration (not probed).',
    };
  }

  // Non-codex engines (e.g. claude, agy) have no default desk helper wired in relie-core
  // unless a probe explicitly reports desk support.
  if (probe && typeof probe === 'object' && probe.supported === true) {
    return {
      engine: normalized,
      supported: true,
      reason: probed.reason || `Desk control probe reported ${normalized} as supported.`,
    };
  }

  return {
    engine: normalized,
    supported: false,
    reason:
      probed.reason ||
      `${normalized} does not have a wired desk-control transport yet; use codex.`,
  };
}

/** Permission mode a delegated child inherits from its coordinator. No imports: shared by CLI and API. */

export const READ_ONLY_PERMISSION_MODES = Object.freeze(['plan', 'read-only', 'readonly']);

export function isReadOnlyPermissionMode(mode) {
  return typeof mode === 'string' && READ_ONLY_PERMISSION_MODES.includes(mode.trim().toLowerCase());
}

/**
 * The parent's explicit mode, or null so the child gets its engine's workspace default, the same
 * setting the coordinator gets for that engine. A parent that is read-only, explicitly or through its
 * own workspace default (`parentDefault`), always yields plan: delegating never escapes read-only.
 */
export function inheritedPermissionMode(parent, { parentDefault = null } = {}) {
  const mode = typeof parent?.permissionMode === 'string' ? parent.permissionMode.trim() : '';
  if (isReadOnlyPermissionMode(mode || parentDefault)) return 'plan';
  return mode || null;
}

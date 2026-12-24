/**
 * pool/machine-kind.mjs — "is this sandbox on the user's own machine?"
 *
 * Kept apart from manager.mjs so the cloud-only subsystems that hook the exec
 * lifecycle (env-capture, dir-sync) can ask without importing the whole pool
 * (manager.mjs imports env-capture/restore; a direct import back would be a
 * cycle). Lazy import for the same reason.
 */
let _getActive = null;

export function isLocalMachineSandbox(sandboxId) {
  try {
    if (!_getActive) return false;
    return _getActive(sandboxId)?.machineKind === "local";
  } catch {
    return false;
  }
}

/** Which /workspace a sandbox has: members of one project share it, each with a sandbox of their own. */
export function workspaceKeyOf(sandboxId) {
  let entry = null;
  try { entry = _getActive?.(sandboxId); } catch { /* unknown: on its own */ }
  if (entry?.workspaceMode !== "user") return sandboxId;
  // A personal workspace is recorded as either `user:<id>` or nothing (manager.mjs ownerSlotOf).
  return !entry.workspaceOwner || entry.workspaceOwner === entry.userId ? `user:${entry.userId}` : entry.workspaceOwner;
}

/** Called once by pool/manager.mjs at module init to wire the lookup. */
export function _bindActiveLookup(fn) {
  _getActive = fn;
}

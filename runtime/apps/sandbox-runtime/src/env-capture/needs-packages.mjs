/**
 * Does this command have to wait until the user's packages are back in a new sandbox?
 * Looking around does not: with a heavy set, the first `ls` would otherwise take minutes.
 */
import { isReadOnlyCommand } from "../../../../packages/ava-local-protocol/src/shell-policy.mjs";

export function needsPackages(kind, payload = {}) {
  // A set-up command of the caller says so itself (Rabi's engine: exec-target.mjs makeAlias); it has 15 seconds.
  if (kind.startsWith("file_") || payload.needs_packages === false) return false;
  const command = kind === "bash" ? payload.command || "" : "";
  // `which x` and `pip list` only read too, but their answer is about the packages.
  return !isReadOnlyCommand(command) || /\b(?:python|pip|uv|node|npm|npx|pnpm|yarn|which|whereis|type|command)/.test(command);
}

/**
 * pool/allocate-options.mjs — what POST /v1/sandboxes may ask for, per caller
 * (contract 1.1): which runtime(s), and how big a sandbox.
 *
 * Pure functions over the request body and the caller; the route calls them
 * before anything is allocated, so a refusal here costs nothing.
 */
import { SandboxError } from "../shared/error.mjs";
import { RUNTIME_NAME_RE } from "../shared/callers.mjs";

/** At most this many fallbacks: a longer list is a retry loop, not a preference. */
export const MAX_RUNTIME_FALLBACKS = 4;

const badRequest = (reason, message, extra = {}) => new SandboxError("bad_request", message, 400, { reason, ...extra });

/**
 * The runtimes this allocation may land on, in order (primary, then the
 * fallbacks), or null when the request names none: null is "the deployment
 * default, exactly as before runtimes existed".
 *
 *   · `runtime` / `runtime_fallback` with a `machine` → 400 (a machine decides its backend)
 *   · a malformed name or list → 400
 *   · a name no runtime is registered under → 400 runtime_unknown
 *   · a namespaced caller asking for a runtime outside its `runtimes` list (or,
 *     without one, anything but the deployment default) → 403 runtime_not_allowed.
 *     The shared token may use every registered runtime.
 */
export function runtimeCandidates(body, { caller = null, isKnown, defaultName }) {
  const runtime = body?.runtime ?? undefined;
  const fallback = body?.runtime_fallback ?? undefined;
  if (body?.machine != null && (runtime !== undefined || fallback !== undefined)) {
    throw badRequest("runtime_with_machine", "runtime cannot be combined with machine: the machine decides the backend");
  }
  if (runtime !== undefined && (typeof runtime !== "string" || !RUNTIME_NAME_RE.test(runtime))) {
    throw badRequest("invalid_runtime", `runtime must be a runtime name (${RUNTIME_NAME_RE})`);
  }
  if (fallback !== undefined) {
    if (!Array.isArray(fallback) || fallback.length > MAX_RUNTIME_FALLBACKS
      || fallback.some((f) => typeof f !== "string" || !RUNTIME_NAME_RE.test(f))) {
      throw badRequest("invalid_runtime", `runtime_fallback must be an array of at most ${MAX_RUNTIME_FALLBACKS} runtime names`);
    }
  }
  const named = runtime !== undefined || (fallback !== undefined && fallback.length > 0);
  const list = [runtime ?? defaultName, ...(fallback || [])];
  if (new Set(list).size !== list.length) throw badRequest("invalid_runtime", "a runtime appears twice in runtime + runtime_fallback");
  for (const name of list) {
    if (!isKnown(name)) {
      throw new SandboxError("runtime_unknown", `runtime "${name}" is not available on this deployment`, 400, { reason: "runtime_unknown", runtime: name });
    }
  }
  if (caller) {
    const allowed = caller.runtimes ?? [defaultName];
    for (const name of list) {
      if (!allowed.includes(name)) {
        throw new SandboxError("forbidden", `caller ${caller.id} may not use runtime "${name}"`, 403, {
          reason: "runtime_not_allowed", runtime: name, allowed: [...allowed],
        });
      }
    }
  }
  return named ? list : null;
}

/** A requested quota field counts only as a positive number (cube/docker.mjs resolveQuotaField's rule). */
const explicit = (v) => Number.isFinite(Number(v)) && Number(v) > 0 && v !== null && v !== "" && typeof v !== "boolean";

/**
 * Apply a caller's limits.per_sandbox to the request's `resource_quota`
 * ({ cpus, memMb, pids }, the shape the backends read).
 *
 *   · an explicit request above the cap → 400 quota_exceeds_caller_limit
 *   · no explicit request → the deployment default, lowered to the cap
 *
 * Returned unchanged (same object, same absence) when the caller has no
 * per-sandbox cap, which is always the case for the shared token.
 * `defaults` is { cpus, memoryMb } as pool/policy.mjs resourceDefaults gives
 * them (0 = the operator chose "unlimited"; the cap then applies as is).
 */
export function applyCallerQuota(resourceQuota, caller, defaults) {
  const cap = caller?.limits?.perSandbox;
  if (!cap || (cap.cpus == null && cap.memoryMb == null)) return resourceQuota;
  const rq = resourceQuota && typeof resourceQuota === "object" && !Array.isArray(resourceQuota) ? { ...resourceQuota } : {};
  for (const [field, limit, deployment, name] of [
    ["cpus", cap.cpus, defaults?.cpus, "cpus"],
    ["memMb", cap.memoryMb, defaults?.memoryMb, "memory_mb"],
  ]) {
    if (limit == null) continue;
    if (explicit(rq[field])) {
      if (Number(rq[field]) > limit) {
        throw new SandboxError("bad_request", `resource_quota.${field} ${rq[field]} exceeds this caller's per-sandbox limit (${name} ${limit})`, 400, {
          reason: "quota_exceeds_caller_limit", field, requested: Number(rq[field]), limit,
        });
      }
      continue;
    }
    const d = Number(deployment);
    rq[field] = Number.isFinite(d) && d > 0 ? Math.min(d, limit) : limit;
  }
  return rq;
}

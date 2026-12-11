/**
 * contract/capabilities.mjs — the body of GET /v1/capabilities.
 *
 * Answers "what am I talking to, and what may I do here" for ONE caller: the
 * service and contract version, this caller's id, namespace and limits, the
 * runtimes it may allocate on, and which features it can use.
 *
 * `features` is derived, not typed in: each route-backed feature asks the real
 * route table (`matchRoute`) whether the route exists and the caller allowlist
 * (`isNamespacedRoute`) whether this caller may reach it, so removing a route
 * or taking it off the allowlist flips the answer without anyone remembering
 * this file. It names no tenant: nothing here comes from the pool.
 */
import { SERVICE_NAME, SERVICE_VERSION, CONTRACT_VERSION } from "./version.mjs";
import { callerIdOf } from "../shared/callers.mjs";

/** Route-backed features: the route a caller would call to use each one. */
export const FEATURE_PROBES = Object.freeze({
  terminals: ["POST", "/v1/sandboxes/_/terminals"],
  processes: ["POST", "/v1/sandboxes/_/processes"],
  agents: ["POST", "/v1/sandboxes/_/agents"],
  snapshots: ["POST", "/v1/sandboxes/_/snapshot"],
  workspace_files: ["GET", "/v1/users/_/workspace/file"],
  // Contract 1.3: the workspace write / delete take If-None-Match / If-Match and every
  // listing / stat / write reply carries a version token (`etag`) — workspace/versioned.mjs.
  workspace_conditional: ["POST", "/v1/users/_/workspace/file"],
  relay: ["GET", "/v1/relay/connect"],
  egress_proxy: ["POST", "/v1/egress/tickets"],
});

/** The runtimes this caller may allocate on (the shared token: all of them). */
export function runtimesForCaller(caller, runtimes) {
  if (!caller) return runtimes;
  const allowed = caller.runtimes ?? runtimes.filter((r) => r.default).map((r) => r.name);
  return runtimes.filter((r) => allowed.includes(r.name));
}

export function buildCapabilities({
  caller = null, runtimes, instance = null, build = null,
  matchRoute, isNamespacedRoute, userS3Enabled = false, egress = { enabled: false, url: null },
}) {
  const reach = ([method, path]) => Boolean(matchRoute(method, path)) && (!caller || isNamespacedRoute(path));
  const visible = runtimesForCaller(caller, runtimes);
  const features = {};
  for (const [name, probe] of Object.entries(FEATURE_PROBES)) features[name] = reach(probe);
  // The workspace routes exist either way; without the per-user store they answer 400 not_applicable.
  features.workspace_files = features.workspace_files && userS3Enabled === true;
  features.workspace_conditional = features.workspace_conditional && userS3Enabled === true;
  // Contract 1.2: the ticket route exists everywhere; without EGRESS_PROXY_ENABLED it answers 501.
  features.egress_proxy = features.egress_proxy && egress?.enabled === true;
  // This caller's lifecycle events go to its own signed webhook (the shared
  // token's go to SANDBOX_LIFECYCLE_CALLBACK_URL, which is not this feature).
  features.caller_webhooks = Boolean(caller?.webhook);
  // There is more than one runtime THIS caller may choose from.
  features.runtime_selection = visible.length > 1;
  const per = caller?.limits?.perSandbox;
  return {
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    contract: CONTRACT_VERSION,
    build,
    instance,
    caller: { id: callerIdOf(caller), namespace: caller ? caller.namespace : "" },
    runtimes: visible.map((r) => ({ name: r.name, default: r.default === true, available: r.available === true, reason: r.reason ?? null })),
    features,
    // Contract 1.2: where a browser opens the Wisp WebSocket (with a ticket from POST /v1/egress/tickets).
    egress_proxy: {
      enabled: features.egress_proxy,
      url: features.egress_proxy ? egress.url ?? null : null,
      // Tickets with `reusable: true` (reconnect with the same URL) and DELETE /v1/egress/tickets/:jti.
      reusable_tickets: features.egress_proxy && egress.reusableTickets === true,
    },
    limits: {
      max_sandboxes: caller?.limits?.maxSandboxes ?? null,
      per_sandbox: { cpus: per?.cpus ?? null, memory_mb: per?.memoryMb ?? null },
    },
  };
}

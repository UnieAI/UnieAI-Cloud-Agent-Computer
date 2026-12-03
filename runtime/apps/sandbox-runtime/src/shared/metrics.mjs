/**
 * shared/metrics.mjs — per-caller, per-runtime counters for GET /metrics.
 *
 * Every label value comes from a CLOSED set, never from a request:
 *   caller  — `legacy` or an id configured in CAC_CALLERS (callerIdOf / callerIdForEntry)
 *   runtime — a registered runtime name, `ssh`/`relay`, or `unknown`
 *   outcome — created | reused | refused
 * A user, session or tenant id never becomes a label: it would make the
 * series unbounded and print tenants on a page.
 *
 * These series are served only to the operator token (server.mjs /metrics):
 * the configured caller ids say which products use this deployment and how
 * much, which is not for an unauthenticated port. The public reply stays
 * `sandbox_active_total` alone, byte for byte as before.
 */

export const ALLOCATION_OUTCOMES = Object.freeze(["created", "reused", "refused"]);

const allocations = new Map(); // "caller\0runtime\0outcome" -> count

export function recordAllocation({ caller, runtime, outcome }) {
  if (!ALLOCATION_OUTCOMES.includes(outcome)) return;
  const key = `${caller}\u0000${runtime}\u0000${outcome}`;
  allocations.set(key, (allocations.get(key) || 0) + 1);
}

// ── Egress proxy (egress/proxy.mjs, contract 1.2) ──────────────────────────
// caller is `legacy`, a configured caller id (from a ticket WE signed), or
// `unknown` (refused before a ticket was verified). Every other label is one
// of the closed sets below; a host, port, address or user never is.

export const EGRESS_UPGRADE_OUTCOMES = Object.freeze([
  "accepted", "disabled", "bad_handshake", "origin_not_allowed", "origin_mismatch", "ticket_missing", "ticket_invalid",
  "ticket_expired", "ticket_replayed", "ticket_revoked", "user_session_cap", "capacity",
]);
export const EGRESS_CONNECT_DECISIONS = Object.freeze([
  "allowed", "blocked_private", "blocked_operator", "blocked_name", "blocked_port", "blocked_ipv6",
  "blocked_udp", "blocked_other", "invalid", "unresolved", "stream_cap", "connect_failed",
]);
export const EGRESS_CLOSE_REASONS = Object.freeze([
  "client_closed", "idle_timeout", "session_expired", "byte_limit_up", "byte_limit_down", "protocol_error", "shutdown", "replaced", "revoked",
]);

const egressUpgrades = new Map();  // "caller\0outcome"
const egressConnects = new Map();  // "caller\0decision"
const egressCloses = new Map();    // "caller\0reason"
const egressBytes = new Map();     // "caller\0direction"

function bump(map, key, n = 1) {
  map.set(key, (map.get(key) || 0) + n);
}

export function recordEgressUpgrade({ caller, outcome }) {
  if (EGRESS_UPGRADE_OUTCOMES.includes(outcome)) bump(egressUpgrades, `${caller}\u0000${outcome}`);
}

export function recordEgressConnect({ caller, decision }) {
  if (EGRESS_CONNECT_DECISIONS.includes(decision)) bump(egressConnects, `${caller}\u0000${decision}`);
}

export function recordEgressSessionClose({ caller, reason }) {
  if (EGRESS_CLOSE_REASONS.includes(reason)) bump(egressCloses, `${caller}\u0000${reason}`);
}

export function recordEgressBytes({ caller, direction, bytes }) {
  if ((direction === "up" || direction === "down") && Number.isFinite(bytes) && bytes > 0) bump(egressBytes, `${caller}\u0000${direction}`, bytes);
}

/** Test/diagnostic: one counter's value. */
export function egressCounter(kind, caller, label) {
  const map = { upgrades: egressUpgrades, connects: egressConnects, closes: egressCloses, bytes: egressBytes }[kind];
  return map?.get(`${caller}\u0000${label}`) || 0;
}

export function _resetMetricsForTests() {
  allocations.clear();
  egressUpgrades.clear();
  egressConnects.clear();
  egressCloses.clear();
  egressBytes.clear();
}

function renderPairs(out, name, help, type, labels, map) {
  out += `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n`;
  for (const [key, n] of [...map].sort(([a], [b]) => a.localeCompare(b))) {
    const vals = key.split("\u0000");
    out += `${name}{${labels.map((l, i) => `${l}="${lv(vals[i])}"`).join(",")}} ${n}\n`;
  }
  return out;
}

/** The egress series (operator token only, like the rest of the attributed series). `active`: Map caller → open sessions. */
export function renderEgressMetrics(active = new Map()) {
  let out = "";
  out = renderPairs(out, "egress_sessions_active", "Open egress proxy sessions by caller", "gauge", ["caller"], active);
  out = renderPairs(out, "egress_upgrades_total", "Egress WebSocket upgrades by caller and outcome", "counter", ["caller", "outcome"], egressUpgrades);
  out = renderPairs(out, "egress_connects_total", "Egress CONNECT decisions by caller and decision", "counter", ["caller", "decision"], egressConnects);
  out = renderPairs(out, "egress_session_closes_total", "Egress sessions closed by caller and reason", "counter", ["caller", "reason"], egressCloses);
  out = renderPairs(out, "egress_bytes_total", "Egress payload bytes by caller and direction (up = to the internet)", "counter", ["caller", "direction"], egressBytes);
  return out;
}

/** A label value as Prometheus text wants it (the sets are closed, this is belt and braces). */
function lv(v) {
  return String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/**
 * The attributed series. `active` is listActive(); `callerOf(entry)` and
 * `runtimeOf(entry)` map an entry onto the closed label sets.
 */
export function renderAttributedMetrics(active, { callerOf, runtimeOf }) {
  const byPair = new Map();
  for (const e of active) {
    const key = `${callerOf(e)}\u0000${runtimeOf(e)}`;
    byPair.set(key, (byPair.get(key) || 0) + 1);
  }
  let out = "# HELP sandbox_active Active sandboxes by caller and runtime\n# TYPE sandbox_active gauge\n";
  for (const [key, n] of [...byPair].sort(([a], [b]) => a.localeCompare(b))) {
    const [caller, runtime] = key.split("\u0000");
    out += `sandbox_active{caller="${lv(caller)}",runtime="${lv(runtime)}"} ${n}\n`;
  }
  out += "# HELP sandbox_allocations_total Allocation requests by caller, runtime and outcome\n# TYPE sandbox_allocations_total counter\n";
  for (const [key, n] of [...allocations].sort(([a], [b]) => a.localeCompare(b))) {
    const [caller, runtime, outcome] = key.split("\u0000");
    out += `sandbox_allocations_total{caller="${lv(caller)}",runtime="${lv(runtime)}",outcome="${lv(outcome)}"} ${n}\n`;
  }
  return out;
}

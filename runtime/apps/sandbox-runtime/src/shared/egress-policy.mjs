/**
 * shared/egress-policy.mjs — who a sandbox may open outbound connections to.
 *
 * Pure policy, no I/O: intended for a network proxy (or any NetBackend-shaped
 * connector) that opens sockets on a sandbox's behalf FROM THE SERVICE HOST.
 * Unfiltered, such a connector puts the sandbox on our side of every firewall —
 * next to the object store, the databases, the engine and the cloud metadata
 * endpoint. So the default is no network at all, and even an "allow" never
 * reaches our own networks.
 *
 * Rules:
 *   · no policy, or `egress_deny`       → no network (`networkEnabled: false`)
 *   · `egress_allow`                    → outbound TCP to public IPv4 only
 *   · `{ default: "deny", allow: [..] }` → only IPs a lookup of an allowed name
 *                                          returned FOR THIS SANDBOX (capped, expiring)
 *   · always, whatever the policy says: loopback, RFC1918, link-local (incl.
 *     169.254.169.254), CGNAT, 0.0.0.0/8, multicast, reserved and documentation
 *     ranges, plus any operator-supplied deny CIDRs (`parseDenyCidrs`), are refused
 *   · the decision is taken on the destination IP at CONNECT time, so a name
 *     that re-resolves to a private address (DNS rebinding) or a client that
 *     skips DNS and dials an IP directly gets the same answer
 *   · UDP flows are refused (DNS is served by `lookup`, not by UDP)
 *   · an unrecognised policy value is refused (400), never read as "allow"
 *     (same direction as cube/docker.mjs normalizeNetworkPolicy)
 *
 * Used by the Wisp egress proxy (egress/proxy.mjs, contract 1.2): one gate per
 * session, `{ kind: "open" }` or the ticket's allowlist.
 */

import { SandboxError } from "./error.mjs";

/** Ranges no sandbox may ever reach, whatever its policy says. */
export const ALWAYS_DENIED_CIDRS = Object.freeze([
  "0.0.0.0/8",          // "this network"
  "10.0.0.0/8",         // RFC1918
  "100.64.0.0/10",      // CGNAT (RFC6598)
  "127.0.0.0/8",        // loopback
  "169.254.0.0/16",     // link-local, incl. 169.254.169.254 (cloud metadata)
  "172.16.0.0/12",      // RFC1918
  "192.0.0.0/24",       // IETF protocol assignments
  "192.0.2.0/24",       // TEST-NET-1
  "192.88.99.0/24",     // 6to4 relay anycast (deprecated)
  "192.168.0.0/16",     // RFC1918
  "198.18.0.0/15",      // benchmarking (RFC2544)
  "198.51.100.0/24",    // TEST-NET-2
  "203.0.113.0/24",     // TEST-NET-3
  "224.0.0.0/4",        // multicast
  "240.0.0.0/4",        // reserved, incl. 255.255.255.255
]);

/** Strict dotted quad → 32-bit unsigned number, or null. No shorthand, no leading zeros, no hex. */
export function parseIPv4(text) {
  const s = String(text ?? "");
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

/** "a.b.c.d/n" → { base, mask, text }. Throws on anything else. */
export function parseCidr(text) {
  const s = String(text ?? "").trim();
  const m = s.match(/^([0-9.]+)\/([0-9]{1,2})$/);
  const ip = m ? parseIPv4(m[1]) : null;
  const bits = m ? Number(m[2]) : NaN;
  if (ip === null || !(bits >= 0 && bits <= 32)) throw new Error(`not an IPv4 CIDR: ${JSON.stringify(s)}`);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { base: (ip & mask) >>> 0, mask, text: s };
}

export function ipInCidr(ipNum, cidr) {
  return ((ipNum & cidr.mask) >>> 0) === cidr.base;
}

/** Validate the operator's extra deny list. Throws (config error) on a malformed entry. */
export function parseDenyCidrs(list) {
  return (Array.isArray(list) ? list : []).map((c) => parseCidr(c));
}

const ALWAYS = ALWAYS_DENIED_CIDRS.map((c) => parseCidr(c));

const NAME_RE = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const MAX_ALLOW_PATTERNS = 64;

/** The closed default. */
export const NETWORK_NONE = Object.freeze({ kind: "none" });

/**
 * The caller's `networkPolicy` → `{ kind: "none" }` | `{ kind: "open" }` |
 * `{ kind: "allowlist", patterns }`. Unrecognised → SandboxError 400.
 */
export function normalizeEgressPolicy(value) {
  if (value === undefined || value === null) return NETWORK_NONE;
  if (typeof value === "string") {
    const raw = value.trim().toLowerCase();
    if (!raw || raw === "egress_deny") return NETWORK_NONE;
    if (raw === "egress_allow") return Object.freeze({ kind: "open" });
    throw new SandboxError("bad_request", `network_policy ${JSON.stringify(value)} is not recognised (egress_deny | egress_allow | { default: "deny", allow: [names] })`, 400);
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    const unknown = keys.filter((k) => k !== "default" && k !== "allow");
    if (unknown.length) throw new SandboxError("bad_request", `network_policy has unknown field(s): ${unknown.join(", ")}`, 400);
    if (value.default !== "deny") throw new SandboxError("bad_request", 'network_policy.default must be "deny"', 400);
    if (!Array.isArray(value.allow)) throw new SandboxError("bad_request", "network_policy.allow must be a list of host names", 400);
    if (value.allow.length > MAX_ALLOW_PATTERNS) throw new SandboxError("bad_request", `network_policy.allow has more than ${MAX_ALLOW_PATTERNS} names`, 400);
    const patterns = [];
    for (const entry of value.allow) {
      const name = String(entry ?? "").trim().toLowerCase().replace(/\.$/, "");
      // An IP literal is not a name: "allow this IP" would bypass the
      // "only what a lookup of an allowed name returned" rule. Refuse it.
      if (!NAME_RE.test(name) || parseIPv4(name) !== null) {
        throw new SandboxError("bad_request", `network_policy.allow entry ${JSON.stringify(entry)} is not a host name (example.org or *.example.org)`, 400);
      }
      patterns.push(name);
    }
    if (patterns.length === 0) return NETWORK_NONE;
    return Object.freeze({ kind: "allowlist", patterns: Object.freeze([...new Set(patterns)]) });
  }
  throw new SandboxError("bad_request", "network_policy must be a string or { default, allow }", 400);
}

/** `*.x.org` matches any name ending in `.x.org` (not `x.org` itself); anything else matches exactly. */
export function nameMatches(pattern, name) {
  const n = String(name ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!n) return false;
  if (pattern.startsWith("*.")) return n.endsWith(pattern.slice(1)) && n.length > pattern.length - 1;
  return n === pattern;
}

/**
 * The per-sandbox decision maker.
 *
 * @param {{ policy: object, denyCidrs?: Array<{base:number,mask:number}>, maxAllowedIps?: number, allowTtlMs?: number, now?: () => number }} opts
 */
export function createEgressGate({ policy = NETWORK_NONE, denyCidrs = [], maxAllowedIps = 256, allowTtlMs = 10 * 60_000, now = Date.now } = {}) {
  const deny = [...ALWAYS, ...denyCidrs];
  /** ip (string) → expiresAt. Insertion order = age, so the oldest is evicted first. */
  const resolved = new Map();

  function denied(ipNum) {
    return deny.some((c) => ipInCidr(ipNum, c));
  }

  function remember(ip) {
    resolved.delete(ip);
    resolved.set(ip, now() + allowTtlMs);
    while (resolved.size > maxAllowedIps) resolved.delete(resolved.keys().next().value);
  }

  function lookupAllowed(name) {
    if (policy.kind === "open") return true;
    if (policy.kind === "allowlist") return policy.patterns.some((p) => nameMatches(p, name));
    return false;
  }

  return {
    policy,
    /** false → the sandbox gets no network at all. */
    networkEnabled: policy.kind !== "none",

    /** May the sandbox resolve this name? */
    lookupAllowed,

    /**
     * A lookup of an allowed name answered `ips`: keep the ones the sandbox may
     * use (public IPv4), remember them for this sandbox (allowlist mode), and
     * return them. Private answers are dropped here AND refused at connect.
     */
    recordLookup(name, ips) {
      if (!lookupAllowed(name)) return [];
      const out = [];
      for (const ip of Array.isArray(ips) ? ips : []) {
        const n = parseIPv4(ip);
        if (n === null || denied(n)) continue;
        out.push(ip);
        if (policy.kind === "allowlist") remember(ip);
      }
      return out;
    },

    /** The connect-time decision. `host` is what the sandbox dialled. */
    checkConnect(host) {
      const n = parseIPv4(host);
      if (n === null) return { allow: false, reason: "not_an_ipv4_address" };
      if (ALWAYS.some((c) => ipInCidr(n, c))) return { allow: false, reason: "private_or_reserved" };
      if (denyCidrs.some((c) => ipInCidr(n, c))) return { allow: false, reason: "operator_denied" };
      if (policy.kind === "none") return { allow: false, reason: "network_disabled" };
      if (policy.kind === "open") return { allow: true, reason: "egress_allow" };
      const exp = resolved.get(host);
      if (exp !== undefined && exp > now()) return { allow: true, reason: "resolved_from_allowed_name" };
      if (exp !== undefined) resolved.delete(host);
      return { allow: false, reason: "not_resolved_from_allowed_name" };
    },

    /** UDP is never carried (DNS goes through lookup). */
    checkUdp() {
      return { allow: false, reason: "udp_not_allowed" };
    },

    /** Test/diagnostic: how many IPs this sandbox currently may reach in allowlist mode. */
    allowedIpCount() {
      return resolved.size;
    },
  };
}

function refusedConnection(ev, reason) {
  // The backend contract: report the failure through onClose, asynchronously.
  queueMicrotask(() => {
    const err = new Error(`egress denied (${reason})`);
    err.code = "ECONNREFUSED";
    try { ev?.onClose?.(err); } catch { /* the client is gone */ }
  });
  return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
}

/**
 * Wrap a NetBackend (`{ connect(addr, ev), lookup(name), close?() }`; a fake in
 * tests) with the gate. The wrapper has no `udp` and no `ping` method, so a
 * connector built on it carries TCP only.
 *
 * @param {{ connect: Function, lookup: Function, close?: Function }} inner
 * @param {ReturnType<typeof createEgressGate>} gate
 * @param {{ onDecision?: (d: object) => void }} [opts]
 */
export function wrapNetBackend(inner, gate, { onDecision = () => {} } = {}) {
  return {
    async lookup(name) {
      if (!gate.lookupAllowed(name)) {
        onDecision({ op: "lookup", name, allow: false, reason: "name_not_allowed" });
        const err = new Error(`lookup refused: ${name}`);
        err.code = "ENOTFOUND";
        throw err;
      }
      const ips = gate.recordLookup(name, await inner.lookup(name));
      onDecision({ op: "lookup", name, allow: ips.length > 0, reason: ips.length ? "ok" : "no_public_address", ips });
      if (!ips.length) {
        const err = new Error(`no usable address for ${name}`);
        err.code = "ENOTFOUND";
        throw err;
      }
      return ips;
    },
    connect(addr, ev) {
      const host = String(addr?.host ?? "");
      const port = Number(addr?.port);
      const d = gate.checkConnect(host);
      onDecision({ op: "connect", host, port, allow: d.allow, reason: d.reason });
      if (!d.allow) return refusedConnection(ev, d.reason);
      return inner.connect(addr, ev);
    },
    close() {
      try { inner.close?.(); } catch { /* best-effort */ }
    },
  };
}

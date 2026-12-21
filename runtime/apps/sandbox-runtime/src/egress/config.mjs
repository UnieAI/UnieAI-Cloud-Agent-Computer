/**
 * egress/config.mjs — the Wisp egress proxy's configuration (contract 1.2).
 *
 * The proxy lets a browser-hosted VM (Rabi's "browser computer": a Linux guest
 * compiled to WebAssembly, npm `unkernel`) reach the internet. Browsers cannot
 * open TCP sockets, so the guest's TCP is carried over one WebSocket in the
 * Wisp protocol, and THIS process opens the real sockets. That puts the guest
 * on our side of every firewall, which is why the feature is OFF by default and
 * every value below is parsed strictly: a typo must fail the boot, never turn
 * into "no limit" or "any origin".
 *
 * Read lazily from the environment (tests set env before importing the server)
 * and cached for process.env. `assertEgressConfig()` runs at boot.
 */
import { parseSwitch } from "../config.mjs";
import { parseDenyCidrs } from "../shared/egress-policy.mjs";

/** Shortest accepted EGRESS_TICKET_SECRET (characters). */
export const TICKET_SECRET_MIN_LENGTH = 32;

/** The smallest WebSocket message the proxy must accept: unkernel packs DATA up to 64 KiB + the 5-byte Wisp header. */
export const MIN_MESSAGE_BYTES = 65_536 + 5;

/** Integer settings: [env name, default, min, max]. */
const INTS = {
  ticketTtlSec: ["EGRESS_TICKET_TTL_SEC", 60, 5, 600],
  ticketMaxTtlSec: ["EGRESS_TICKET_MAX_TTL_SEC", 300, 5, 3600],
  maxSessionSec: ["EGRESS_PROXY_MAX_SESSION_SEC", 3600, 1, 86_400],
  idleTimeoutSec: ["EGRESS_PROXY_IDLE_TIMEOUT_SEC", 300, 1, 86_400],
  connectTimeoutSec: ["EGRESS_PROXY_CONNECT_TIMEOUT_SEC", 10, 1, 120],
  maxStreams: ["EGRESS_PROXY_MAX_STREAMS", 64, 1, 4096],
  maxBytesUp: ["EGRESS_PROXY_MAX_BYTES_UP", 1_073_741_824, 1, Number.MAX_SAFE_INTEGER],
  maxBytesDown: ["EGRESS_PROXY_MAX_BYTES_DOWN", 4_294_967_296, 1, Number.MAX_SAFE_INTEGER],
  maxSessionsPerUser: ["EGRESS_PROXY_MAX_SESSIONS_PER_USER", 4, 1, 1000],
  maxSessions: ["EGRESS_PROXY_MAX_SESSIONS", 256, 1, 100_000],
  streamBufferPackets: ["EGRESS_PROXY_STREAM_BUFFER_PACKETS", 32, 1, 1024],
  maxMessageBytes: ["EGRESS_PROXY_MAX_MESSAGE_BYTES", 131_072, MIN_MESSAGE_BYTES, 16_777_216],
};

function parseInt(env, [name, fallback, min, max], errors) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const s = String(raw).trim();
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    errors.push(`${name}=${JSON.stringify(String(raw))} must be a whole number from ${min} to ${max}`);
    return fallback;
  }
  return n;
}

/** "https://a.example, https://b.example:8443" → exact origins; "*" → any. */
function parseOrigins(raw, errors) {
  const s = String(raw ?? "").trim();
  if (!s) return { any: false, list: [] };
  if (s === "*") return { any: true, list: [] };
  const list = [];
  for (const part of s.split(",").map((x) => x.trim()).filter(Boolean)) {
    let u;
    try { u = new URL(part); } catch { u = null; }
    // An origin is scheme://host[:port] and nothing else: a path, a trailing
    // slash or credentials would never equal a browser's Origin header, so the
    // entry would silently match nothing.
    if (!u || !/^https?:$/.test(u.protocol) || u.origin !== part) {
      errors.push(`EGRESS_PROXY_ALLOWED_ORIGINS: ${JSON.stringify(part)} is not an origin (scheme://host[:port], no path, no trailing slash), or use "*"`);
      continue;
    }
    list.push(u.origin);
  }
  return { any: false, list };
}

function parsePorts(raw, name, errors) {
  const s = String(raw ?? "").trim();
  if (!s) return [];
  const out = [];
  for (const p of s.split(",").map((x) => x.trim()).filter(Boolean)) {
    const n = /^\d+$/.test(p) ? Number(p) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > 65535) errors.push(`${name}: ${JSON.stringify(p)} is not a port (1-65535)`);
    else out.push(n);
  }
  return out;
}

/**
 * Parse the proxy's configuration. Returns `{ enabled, ..., errors }`; any
 * error refuses the boot (assertEgressConfig) — also while the feature is off,
 * so a broken value is found before someone turns it on.
 */
export function parseEgressConfig(env = process.env) {
  const errors = [];
  const sw = parseSwitch(env, "EGRESS_PROXY_ENABLED", false);
  if (sw.error) errors.push(sw.error);
  const out = { enabled: sw.value === true };
  for (const [key, spec] of Object.entries(INTS)) out[key] = parseInt(env, spec, errors);
  if (out.ticketTtlSec > out.ticketMaxTtlSec) errors.push("EGRESS_TICKET_TTL_SEC must not exceed EGRESS_TICKET_MAX_TTL_SEC");

  out.origins = parseOrigins(env.EGRESS_PROXY_ALLOWED_ORIGINS, errors);
  out.denyPorts = parsePorts(env.EGRESS_PROXY_DENY_PORTS ?? "25", "EGRESS_PROXY_DENY_PORTS", errors);
  try {
    const raw = String(env.EGRESS_PROXY_DENY_CIDRS ?? "").trim();
    out.denyCidrs = parseDenyCidrs(raw ? raw.split(",").map((x) => x.trim()).filter(Boolean) : []);
  } catch (err) {
    errors.push(`EGRESS_PROXY_DENY_CIDRS: ${err.message}`);
    out.denyCidrs = [];
  }

  const url = String(env.EGRESS_PROXY_PUBLIC_URL ?? "").trim();
  out.publicUrl = null;
  if (url) {
    let u = null;
    try { u = new URL(url); } catch { u = null; }
    if (!u || !/^wss?:$/.test(u.protocol) || !u.pathname.endsWith("/") || u.search || u.hash || u.username || u.password) {
      errors.push(`EGRESS_PROXY_PUBLIC_URL=${JSON.stringify(url)} must be a ws:// or wss:// URL whose path ends in "/" (Wisp clients need the trailing slash), without query, fragment or credentials`);
    } else {
      out.publicUrl = u.toString();
    }
  }

  // The ticket key. Deliberately its OWN secret, not SANDBOX_JWT_SECRET or
  // SANDBOX_IDENTITY_SECRET: a JWT signed with SANDBOX_JWT_SECRET authenticates
  // a CALLER on every route (shared/auth.mjs verifyInternalToken), and
  // SANDBOX_IDENTITY_SECRET is shared with copilot-v2, which can then mint
  // identities. Tickets are handed to browsers; signing them with either key
  // would put a token of the same family as an API credential into every tab.
  // This one never leaves this process: CAC both mints and verifies.
  const secret = String(env.EGRESS_TICKET_SECRET ?? "");
  out.ticketSecret = secret || null;
  if (out.enabled) {
    if (!out.publicUrl && !errors.some((e) => e.startsWith("EGRESS_PROXY_PUBLIC_URL"))) {
      errors.push("EGRESS_PROXY_ENABLED=on requires EGRESS_PROXY_PUBLIC_URL (the wss:// URL browsers connect to)");
    }
    if (secret.trim().length < TICKET_SECRET_MIN_LENGTH) {
      errors.push(`EGRESS_PROXY_ENABLED=on requires EGRESS_TICKET_SECRET of at least ${TICKET_SECRET_MIN_LENGTH} characters`);
    }
    for (const other of ["SANDBOX_INTERNAL_TOKEN", "SANDBOX_JWT_SECRET", "SANDBOX_IDENTITY_SECRET"]) {
      const v = String(env[other] ?? "");
      if (secret && v && v === secret) errors.push(`EGRESS_TICKET_SECRET must not equal ${other}: one key per purpose`);
    }
  }
  out.errors = errors;
  return Object.freeze(out);
}

let cached = null;

/** The configuration for process.env (cached), or for an explicit env (tests). */
export function egressConfig(env = process.env) {
  if (env !== process.env) return parseEgressConfig(env);
  if (!cached) cached = parseEgressConfig(env);
  return cached;
}

/** Tests change env between files only; within a process this resets the cache. */
export function _resetEgressConfigForTests() {
  cached = null;
}

/** Boot check: throws with every problem at once. */
export function assertEgressConfig(env = process.env) {
  const c = egressConfig(env);
  if (c.errors.length) throw new Error(`egress proxy config: ${c.errors.join("; ")}`);
  return c;
}

/**
 * egress/proxy.mjs — the Wisp egress proxy (contract 1.2): tickets, the
 * WebSocket endpoint, and one Wisp v1 server per session, TCP only.
 *
 *   POST /v1/egress/tickets   (caller key)  → { ticket, url, expires_at, ... }
 *   GET  /v1/egress/wisp/?ticket=…  (WebSocket upgrade; the ticket is the credential)
 *
 * Every outbound connection is decided HERE, on this host, at connect time:
 *
 *   1. the name is resolved by this process (IPv4 only; IPv6 is refused),
 *   2. each ADDRESS the lookup returned goes through shared/egress-policy.mjs:
 *      loopback, RFC1918, link-local (169.254.169.254, cloud metadata), CGNAT,
 *      multicast, reserved and documentation ranges and the operator's
 *      EGRESS_PROXY_DENY_CIDRS are refused whatever the ticket says; with a
 *      ticket allowlist only names on it are resolved at all,
 *   3. the socket is opened to THAT address (no second lookup), so a name that
 *      re-resolves to a private address between check and connect (DNS
 *      rebinding) cannot slip through.
 *
 * Memory is bounded both ways. Towards the internet: Wisp credits per stream
 * (EGRESS_PROXY_STREAM_BUFFER_PACKETS), a stream that ignores them is closed
 * (0x49), and when a session's unflushed upload passes SESSION_UP_BUFFER_BYTES
 * the WebSocket is not read until it drains. Towards the browser: when the
 * WebSocket's socket stops draining, every TCP socket of the session is paused
 * until it does.
 *
 * SINGLE PROCESS: the ticket replay set, the per-user session counts and the
 * global cap live in this process's memory (like relay/registry.mjs). Behind
 * several replicas each one would count on its own and accept a ticket once.
 */
import crypto from "node:crypto";
import dns from "node:dns";
import net from "node:net";

import { egressConfig } from "./config.mjs";
import { mintTicket, verifyTicket, createReplayGuard, TicketError } from "./tickets.mjs";
import { acceptWebSocket, handshakeProblem, refuseUpgrade, WS_CLOSE } from "./websocket.mjs";
import {
  CLOSE_REASON, PACKET, STREAM_TYPE, WispProtocolError, decodePacket, encodeClose, encodeContinue, encodeData,
} from "./wisp-codec.mjs";
import { createEgressGate, normalizeEgressPolicy, parseIPv4 } from "../shared/egress-policy.mjs";
import { SandboxError } from "../shared/error.mjs";
import { log } from "../shared/log.mjs";
import { LEGACY_CALLER_ID, NS_SEP, stripNsId } from "../shared/callers.mjs";
import { recordEgressBytes, recordEgressConnect, recordEgressSessionClose, recordEgressUpgrade } from "../shared/metrics.mjs";

/** The WebSocket path (Wisp clients keep the trailing slash). */
export const WISP_PATH_RE = /^\/v1\/egress\/wisp\/?$/;
/** Sec-WebSocket-Protocol carrying the ticket: `cac-egress.ticket.<ticket>`; plain `cac-egress` is echoed back. */
export const TICKET_PROTOCOL_PREFIX = "cac-egress.ticket.";
export const PLAIN_PROTOCOL = "cac-egress";

/** Refused CONNECTs logged one by one per session; after that only counted (metrics) and summarised at close. */
const DENIED_LOG_LIMIT = 100;
/** Unflushed client→internet bytes of one session above which the WebSocket is not read. */
export const SESSION_UP_BUFFER_BYTES = 16 * 1024 * 1024;
/** A stream with more unflushed DATA packets than this many times its credit ignored flow control. */
const CREDIT_ABUSE_FACTOR = 4;
/** Largest DATA payload sent to the browser in one packet. */
const MAX_DOWN_CHUNK = 65_536;

const MINT_FIELDS = ["user_id", "ttl_sec", "policy", "limits", "origin", "reusable"];
const JTI_RE = /^[A-Za-z0-9_-]{16,64}$/;
const POLICY_FIELDS = ["allow", "ports"];
/** Ticket limit field → [claim key, config key]. A ticket may only LOWER the operator's maximum. */
const LIMIT_FIELDS = {
  max_streams: ["streams", "maxStreams"],
  max_bytes_up: ["up", "maxBytesUp"],
  max_bytes_down: ["down", "maxBytesDown"],
  max_session_sec: ["life", "maxSessionSec"],
  idle_timeout_sec: ["idle", "idleTimeoutSec"],
};

// ── test seam ───────────────────────────────────────────────────────────────
//
// The integration tests need a TCP echo server, and a test box only has one
// on 127.0.0.1, which the policy refuses (rightly). The seam is a JS function,
// not configuration: no environment variable, file or request can reach it,
// only code that imports this module and calls it — and the only callers are
// *.test.mjs files (scripts/self-check.mjs `egress-test-seam` fails the check
// if any other file names it).
//
// It does not touch the policy. `resolve` replaces the DNS lookup (so a test
// can make a name resolve to 127.0.0.1 or 169.254.169.254 and watch the policy
// refuse it); `redirect` maps an exact `ip:port` the policy has ALREADY
// ALLOWED (a public address such as 1.2.3.4) to where the socket physically
// goes (the echo server). Every decision is taken on the address the policy
// saw; only the last hop moves.
let testHooks = null;

export function _setEgressTestHooks({ resolve = null, redirect = {} } = {}) {
  testHooks = { resolve, redirect: new Map(Object.entries(redirect)) };
  log("warn", "egress.test_hooks_installed", { redirect: [...testHooks.redirect.keys()] });
}

export function _clearEgressTestHooks() {
  testHooks = null;
}

// ── state (single process) ──────────────────────────────────────────────────
const sessions = new Set();
const perUser = new Map(); // internal user key → open sessions
let replay = createReplayGuard();
/**
 * Reusable tickets this process has seen: jti → { ns, deadline (ms, absolute),
 * up, down (bytes, cumulative over every session of the ticket), session }.
 * Lost on restart: the byte totals start again from 0 (docs/integrating.md).
 */
const reusableRecords = new Map();
/** Revocations: jti → [{ ns ("*" = operator: every namespace), until (ms) }]. */
const revocations = new Map();
/**
 * When this process started. A reusable ticket never opened before its
 * first-connect deadline (`exp`) is refused — but only a process that was
 * already running when the ticket was minted can know it was never opened.
 * One minted before a restart is accepted on signature + absolute lifetime.
 */
let processStartMs = Date.now();

export function _resetEgressForTests({ restart = false } = {}) {
  for (const s of [...sessions]) s.close("shutdown", WS_CLOSE.GOING_AWAY);
  sessions.clear();
  perUser.clear();
  replay = createReplayGuard();
  reusableRecords.clear();
  revocations.clear();
  if (restart) processStartMs = Date.now();
}

function sweepTicketState(now = Date.now()) {
  for (const [jti, r] of reusableRecords) if (r.deadline <= now && !r.session) reusableRecords.delete(jti);
  for (const [jti, list] of revocations) {
    const live = list.filter((e) => e.until > now);
    if (live.length) revocations.set(jti, live); else revocations.delete(jti);
  }
}

function isRevoked(claims, now = Date.now()) {
  return (revocations.get(claims.jti) || []).some((e) => e.until > now && (e.ns === "*" || e.ns === (claims.ns || "")));
}

/** For /v1/capabilities. */
export function egressStatus() {
  const c = egressConfig();
  const enabled = c.enabled === true && c.errors.length === 0;
  return { enabled, url: c.enabled ? c.publicUrl : null, reusableTickets: enabled };
}

/** Open sessions by caller id, for /metrics. */
export function egressActiveByCaller() {
  const out = new Map();
  for (const s of sessions) out.set(s.callerId, (out.get(s.callerId) || 0) + 1);
  return out;
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function bad(message, reason = "bad_request") {
  return new SandboxError("bad_request", message, 400, { reason });
}

function onlyFields(obj, allowed, where) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw bad(`${where}: unknown field "${k}" (allowed: ${allowed.join(", ")})`, "unknown_field");
}

/**
 * POST /v1/egress/tickets. `body` is the door's body: for a namespaced caller
 * `user_id` is already `<ns>--<id>` (shared/callers.mjs namespaceBody).
 */
export function mintEgressTicket({ caller = null, body }) {
  const cfg = egressConfig();
  if (!cfg.enabled) throw new SandboxError("egress_proxy_disabled", "the egress proxy is not enabled on this deployment (EGRESS_PROXY_ENABLED)", 501);
  if (!isPlainObject(body)) throw bad("body must be a JSON object");
  onlyFields(body, MINT_FIELDS, "body");

  const rawUser = body.user_id;
  if (typeof rawUser !== "string" || !rawUser.trim() || rawUser.length > 512 || /[\u0000-\u001f]/.test(rawUser)) {
    throw bad("user_id is required (a non-empty string)", "user_id_required");
  }
  const sub = caller ? stripNsId(caller, rawUser) : rawUser;
  const ns = caller ? caller.namespace : "";

  let ttl = cfg.ticketTtlSec;
  if (body.ttl_sec !== undefined) {
    if (!Number.isSafeInteger(body.ttl_sec) || body.ttl_sec < 1 || body.ttl_sec > cfg.ticketMaxTtlSec) {
      throw bad(`ttl_sec must be a whole number from 1 to ${cfg.ticketMaxTtlSec}`, "ttl_out_of_range");
    }
    ttl = body.ttl_sec;
  }

  const pol = {};
  if (body.policy !== undefined) {
    if (!isPlainObject(body.policy)) throw bad("policy must be an object");
    onlyFields(body.policy, POLICY_FIELDS, "policy");
    if (body.policy.allow !== undefined) {
      if (!Array.isArray(body.policy.allow) || body.policy.allow.length === 0) {
        throw bad("policy.allow must be a non-empty list of host names (leave it out for the public internet)", "bad_allowlist");
      }
      const norm = normalizeEgressPolicy({ default: "deny", allow: body.policy.allow }); // throws 400 on a bad name
      pol.allow = [...norm.patterns];
    }
    if (body.policy.ports !== undefined) {
      const p = body.policy.ports;
      if (!Array.isArray(p) || p.length === 0 || p.length > 64 || !p.every((x) => Number.isInteger(x) && x >= 1 && x <= 65535)) {
        throw bad("policy.ports must be a non-empty list (at most 64) of ports 1-65535", "bad_ports");
      }
      pol.ports = [...new Set(p)].sort((a, b) => a - b);
    }
  }

  // Optional: bind the ticket to the one page origin that will use it. Then the
  // upgrade must carry exactly this Origin (a missing one is refused too), on
  // top of EGRESS_PROXY_ALLOWED_ORIGINS.
  let org = null;
  if (body.origin !== undefined) {
    let u = null;
    try { u = typeof body.origin === "string" ? new URL(body.origin) : null; } catch { u = null; }
    if (!u || !/^https?:$/.test(u.protocol) || u.origin !== body.origin) {
      throw bad("origin must be one origin, scheme://host[:port], with no path or trailing slash", "bad_origin");
    }
    if (!cfg.origins.any && !cfg.origins.list.includes(u.origin)) {
      throw bad(`origin ${u.origin} is not in this deployment's EGRESS_PROXY_ALLOWED_ORIGINS`, "origin_not_allowed");
    }
    org = u.origin;
  }

  // Reusable: unkernel's wispBackend reconnects with the SAME URL, so a one-use
  // ticket leaves the guest offline after the first disconnect. Only with an
  // origin binding: a ticket that can be opened again and again must at least
  // be useless outside the page it was minted for.
  if (body.reusable !== undefined && typeof body.reusable !== "boolean") throw bad("reusable must be true or false", "bad_reusable");
  const reusable = body.reusable === true;
  if (reusable && !org) throw bad("a reusable ticket must be bound to an origin (origin)", "reusable_requires_origin");

  const lim = {};
  const given = body.limits === undefined ? {} : body.limits;
  if (!isPlainObject(given)) throw bad("limits must be an object");
  onlyFields(given, Object.keys(LIMIT_FIELDS), "limits");
  for (const [field, [claim, cfgKey]] of Object.entries(LIMIT_FIELDS)) {
    const max = cfg[cfgKey];
    const v = given[field];
    if (v === undefined) { lim[claim] = max; continue; }
    if (!Number.isSafeInteger(v) || v < 1) throw bad(`limits.${field} must be a positive whole number`, "bad_limit");
    if (v > max) throw bad(`limits.${field} ${v} exceeds this deployment's maximum ${max}`, "limit_exceeds_maximum");
    lim[claim] = v;
  }

  const { ticket, claims } = mintTicket({
    secret: cfg.ticketSecret, sub, ns, cid: caller ? caller.id : LEGACY_CALLER_ID, ttlSec: ttl, policy: pol, limits: lim, origin: org, reusable,
  });
  return {
    ticket,
    jti: claims.jti,
    url: cfg.publicUrl,
    expires_at: new Date(claims.exp * 1000).toISOString(),
    reusable,
    reusable_until: reusable ? new Date((claims.iat + lim.life) * 1000).toISOString() : null,
    origin: org,
    policy: { allow: pol.allow ?? null, ports: pol.ports ?? null },
    session: {
      max_streams: lim.streams, max_bytes_up: lim.up, max_bytes_down: lim.down,
      max_session_sec: lim.life, idle_timeout_sec: lim.idle,
    },
  };
}

function headerValue(req, name) {
  const v = req.headers[name];
  return Array.isArray(v) ? v.join(",") : v;
}

/** The ticket from `?ticket=` or `Sec-WebSocket-Protocol: cac-egress.ticket.<t>`; and the protocol to echo. */
function ticketOf(req, url) {
  const offered = String(headerValue(req, "sec-websocket-protocol") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const fromProto = offered.find((p) => p.startsWith(TICKET_PROTOCOL_PREFIX));
  const fromQuery = url.searchParams.get("ticket");
  // A browser fails the handshake when it offered protocols and none comes back.
  const echo = offered.length ? (offered.includes(PLAIN_PROTOCOL) ? PLAIN_PROTOCOL : fromProto || offered[0]) : null;
  return { ticket: fromQuery || (fromProto ? fromProto.slice(TICKET_PROTOCOL_PREFIX.length) : null), echo };
}

function originAllowed(cfg, origin) {
  if (origin === undefined) return true; // not a browser: the ticket is the whole credential
  if (cfg.origins.any) return true;
  return cfg.origins.list.includes(String(origin));
}

function refuse(socket, status, code, message, { caller = "unknown", outcome, extra } = {}) {
  recordEgressUpgrade({ caller, outcome });
  log("warn", "egress.upgrade_refused", { caller_id: caller, reason: outcome, status });
  refuseUpgrade(socket, status, code, message, extra);
}

/**
 * The server's "upgrade" handler for the egress path. server.mjs routes only
 * WISP_PATH_RE here and destroys every other upgrade.
 */
export function handleEgressUpgrade(req, socket, head, url) {
  const cfg = egressConfig();
  socket.on("error", () => { /* refusals and resets: nothing to do */ });
  if (!cfg.enabled) return refuse(socket, 501, "egress_proxy_disabled", "the egress proxy is not enabled", { outcome: "disabled" });
  const problem = handshakeProblem(req);
  if (problem) return refuse(socket, 400, "bad_handshake", `not a WebSocket upgrade (${problem})`, { outcome: "bad_handshake" });
  const origin = req.headers.origin;
  if (!originAllowed(cfg, origin)) return refuse(socket, 403, "origin_not_allowed", "this Origin may not use the egress proxy", { outcome: "origin_not_allowed" });

  const { ticket, echo } = ticketOf(req, url);
  if (!ticket) return refuse(socket, 401, "ticket_missing", "a ticket is required (?ticket=…)", { outcome: "ticket_missing" });
  let claims;
  try {
    claims = verifyTicket(ticket, { secret: cfg.ticketSecret });
  } catch (err) {
    const reason = err instanceof TicketError ? err.reason : "ticket_malformed";
    const outcome = reason === "ticket_expired" ? "ticket_expired" : "ticket_invalid";
    return refuse(socket, 401, reason, "the ticket is not valid", { outcome });
  }
  const callerId = typeof claims.cid === "string" && claims.cid ? claims.cid : "unknown";
  const userKey = claims.ns ? `${claims.ns}${NS_SEP}${claims.sub}` : claims.sub;

  // A ticket bound to an origin opens only from exactly that page (not from a
  // client without Origin either). Checked before consuming, like the caps.
  if (typeof claims.org === "string" && claims.org && origin !== claims.org) {
    return refuse(socket, 403, "origin_mismatch", "this ticket was minted for another origin", { caller: callerId, outcome: "origin_mismatch" });
  }

  sweepTicketState();
  if (isRevoked(claims)) {
    return refuse(socket, 401, "ticket_revoked", "this ticket was revoked", { caller: callerId, outcome: "ticket_revoked" });
  }

  const isReusable = claims.ru === 1;
  let record = null;
  if (isReusable) {
    // verifyTicket checked the absolute end (iat + lim.life); here: the first open.
    record = reusableRecords.get(claims.jti) || null;
    const neverOpenedHere = !record;
    // `iat` is whole seconds: a ticket from the second this process started counts as ours (fail closed).
    if (neverOpenedHere && Date.now() / 1000 >= claims.exp && processStartMs < (claims.iat + 1) * 1000) {
      return refuse(socket, 401, "ticket_expired", "this ticket was never opened before its first-connect deadline", { caller: callerId, outcome: "ticket_expired" });
    }
    // One session per ticket. A new connection REPLACES the old one: unkernel
    // reconnects as soon as IT sees the socket closed, which can be before this
    // side notices (a half-open TCP connection lingers until the idle timeout);
    // refusing would leave the guest offline, retrying every 5 s, until then.
    if (record?.session && !record.session.closed) record.session.close("replaced", WS_CLOSE.NORMAL);
  }

  // Capacity before consuming: a refused open leaves the ticket usable until it expires.
  if (sessions.size >= cfg.maxSessions) {
    return refuse(socket, 503, "egress_capacity", "the egress proxy is at capacity", { caller: callerId, outcome: "capacity", extra: { "retry-after": "5" } });
  }
  if ((perUser.get(userKey) || 0) >= cfg.maxSessionsPerUser) {
    return refuse(socket, 429, "egress_user_session_cap", `this user already has ${cfg.maxSessionsPerUser} egress sessions`, { caller: callerId, outcome: "user_session_cap" });
  }
  if (!isReusable && !replay.consume(claims.jti, claims.exp)) {
    return refuse(socket, 401, "ticket_replayed", "this ticket was already used", { caller: callerId, outcome: "ticket_replayed" });
  }
  if (isReusable && !record) {
    record = { ns: claims.ns || "", deadline: (claims.iat + claims.lim.life) * 1000, up: 0, down: 0, session: null };
    reusableRecords.set(claims.jti, record);
  }

  const ws = acceptWebSocket(req, socket, head, { maxMessageBytes: cfg.maxMessageBytes, protocol: echo });
  recordEgressUpgrade({ caller: callerId, outcome: "accepted" });
  const session = new EgressSession({ ws, claims, cfg, userKey, callerId, origin: origin ?? null, record });
  if (record) record.session = session;
  session.start();
  return session;
}

/**
 * DELETE /v1/egress/tickets/:jti. Closes the ticket's open session and refuses
 * every later open until any ticket could have ended. The operator token
 * revokes in every namespace; a namespaced caller only in its own (a jti of
 * another namespace is not touched, and the answer is the same either way, so
 * it says nothing about whether that jti exists).
 */
export function revokeEgressTicket({ caller = null, jti }) {
  const cfg = egressConfig();
  if (!cfg.enabled) throw new SandboxError("egress_proxy_disabled", "the egress proxy is not enabled on this deployment (EGRESS_PROXY_ENABLED)", 501);
  if (typeof jti !== "string" || !JTI_RE.test(jti)) throw bad("not a ticket id (jti)", "bad_jti");
  const now = Date.now();
  sweepTicketState(now);
  const ns = caller ? caller.namespace : "*";
  // No ticket outlives iat + max_session_sec, and iat ≤ now.
  const until = now + (cfg.maxSessionSec + cfg.ticketMaxTtlSec) * 1000;
  const list = (revocations.get(jti) || []).filter((e) => e.ns !== ns);
  list.push({ ns, until });
  revocations.set(jti, list);
  let closed = 0;
  for (const s of [...sessions]) {
    if (s.claims.jti === jti && (ns === "*" || (s.claims.ns || "") === ns)) {
      s.close("revoked", WS_CLOSE.POLICY);
      closed++;
    }
  }
  log("info", "egress.ticket_revoked", { caller_id: caller ? caller.id : LEGACY_CALLER_ID, jti, closed_sessions: closed });
  return { jti, revoked: true, closed_sessions: closed };
}

/** Close every session (process shutdown). */
export function closeAllEgressSessions(reason = "shutdown") {
  for (const s of [...sessions]) s.close(reason, WS_CLOSE.GOING_AWAY);
}

// c-ares (dns.Resolver), not dns.lookup: getaddrinfo runs on libuv's small
// thread pool, which this whole process shares with fs. A guest asking for a
// thousand slow names must not stall the file API. It also means /etc/hosts is
// not consulted: a name means what DNS says.
const resolver = new dns.promises.Resolver({ timeout: 3_000, tries: 2 });

function lookupV4(name) {
  return resolver.resolve4(name);
}

const HOST_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,62})(?:\.[a-z0-9_](?:[a-z0-9_-]{0,62}))*$/;

/** Map a connect error to a Wisp CLOSE reason. */
function closeReasonFor(err) {
  switch (err?.code) {
    case "ECONNREFUSED": return CLOSE_REASON.CONNECTION_REFUSED;
    case "EHOSTUNREACH": case "ENETUNREACH": case "ENOTFOUND": case "EAI_AGAIN": return CLOSE_REASON.UNREACHABLE;
    case "ETIMEDOUT": return CLOSE_REASON.CONNECT_TIMEOUT;
    default: return CLOSE_REASON.NETWORK_ERROR;
  }
}

/** egress-policy reasons → the closed `decision` label set. */
function decisionLabel(reason) {
  switch (reason) {
    case "private_or_reserved": return "blocked_private";
    case "operator_denied": return "blocked_operator";
    case "name_not_allowed": case "not_resolved_from_allowed_name": case "ip_literal_with_allowlist": return "blocked_name";
    case "port_not_allowed": return "blocked_port";
    case "ipv6_not_supported": return "blocked_ipv6";
    default: return "blocked_other";
  }
}

/** Exported for the flow-control unit test (egress/flow-control.test.mjs), which drives it with a fake socket. */
export class EgressSession {
  constructor({ ws, claims, cfg, userKey, callerId, origin, record = null }) {
    this.id = crypto.randomBytes(6).toString("hex");
    this.ws = ws;
    this.cfg = cfg;
    this.claims = claims;
    this.userKey = userKey;
    this.callerId = callerId;
    this.origin = origin;
    this.lim = claims.lim || {};
    this.credits = cfg.streamBufferPackets;
    this.ports = Array.isArray(claims.pol?.ports) ? new Set(claims.pol.ports) : null;
    this.gate = createEgressGate({
      policy: Array.isArray(claims.pol?.allow) ? normalizeEgressPolicy({ default: "deny", allow: claims.pol.allow }) : normalizeEgressPolicy("egress_allow"),
      denyCidrs: cfg.denyCidrs,
    });
    this.streams = new Map();
    this.bytesUp = 0;
    this.bytesDown = 0;
    // The byte caps count against `acct`: this session alone, or for a reusable
    // ticket every session it has opened (so reconnecting does not reset them).
    this.record = record;
    this.acct = record || { up: 0, down: 0 };
    this.pendingUp = 0;
    this.downPaused = false;
    this.opened = 0;
    this.denied = 0;
    this.startedAt = Date.now();
    this.lastActivity = this.startedAt;
    this.closed = false;
  }

  start() {
    sessions.add(this);
    perUser.set(this.userKey, (perUser.get(this.userKey) || 0) + 1);
    log("info", "egress.session_open", {
      session: this.id, caller_id: this.callerId, user: this.userKey, origin: this.origin,
      reusable: Boolean(this.record), jti: this.claims.jti,
      allowlist: Array.isArray(this.claims.pol?.allow) ? this.claims.pol.allow.length : null,
      limits: this.lim,
    });
    this.ws.on("message", (buf) => this.onMessage(buf));
    this.ws.on("close", () => this.close("client_closed"));
    this.ws.on("drain", () => this.resumeDown());
    // Wisp v1: the connection opens with a CONTINUE on stream 0 carrying the per-stream buffer.
    this.ws.send(encodeContinue(0, this.credits));
    // A reusable ticket's sessions end at the ticket's ABSOLUTE end; any other
    // session lives lim.life from its open.
    const lifeMs = this.record
      ? Math.max(1, this.record.deadline - Date.now())
      : Math.max(1, Number(this.lim.life) || this.cfg.maxSessionSec) * 1000;
    this.lifeTimer = setTimeout(() => this.close("session_expired", WS_CLOSE.POLICY), lifeMs);
    this.lifeTimer.unref?.();
    this.armIdle();
  }

  armIdle() {
    const idleMs = Math.max(1, Number(this.lim.idle) || this.cfg.idleTimeoutSec) * 1000;
    clearTimeout(this.idleTimer);
    const wait = Math.max(10, this.lastActivity + idleMs - Date.now());
    this.idleTimer = setTimeout(() => {
      if (this.closed) return;
      if (Date.now() - this.lastActivity >= idleMs) this.close("idle_timeout", WS_CLOSE.POLICY);
      else this.armIdle();
    }, wait);
    this.idleTimer.unref?.();
  }

  touch() {
    this.lastActivity = Date.now();
  }

  close(reason, wsCode = WS_CLOSE.NORMAL) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.lifeTimer);
    clearTimeout(this.idleTimer);
    const limitClose = reason === "byte_limit_up" || reason === "byte_limit_down" || reason === "session_expired" || reason === "idle_timeout" || reason === "revoked";
    for (const st of [...this.streams.values()]) {
      this.closeStream(st, limitClose ? CLOSE_REASON.THROTTLED : CLOSE_REASON.VOLUNTARY, { notify: reason !== "client_closed" });
    }
    sessions.delete(this);
    if (this.record && this.record.session === this) this.record.session = null;
    const n = (perUser.get(this.userKey) || 1) - 1;
    if (n > 0) perUser.set(this.userKey, n); else perUser.delete(this.userKey);
    try { this.ws.close(wsCode, reason); } catch { /* gone */ }
    recordEgressSessionClose({ caller: this.callerId, reason });
    log("info", "egress.session_close", {
      session: this.id, caller_id: this.callerId, user: this.userKey, reason,
      duration_ms: Date.now() - this.startedAt, bytes_up: this.bytesUp, bytes_down: this.bytesDown,
      streams_opened: this.opened, connects_denied: this.denied,
    });
  }

  sendPacket(buf) {
    // Not gated on this.closed: close() still sends each stream's CLOSE before the WebSocket's.
    const ok = this.ws.send(buf);
    if (!ok) this.pauseDown();
    return ok;
  }

  pauseDown() {
    if (this.downPaused) return;
    this.downPaused = true;
    for (const st of this.streams.values()) st.socket?.pause();
  }

  resumeDown() {
    if (!this.downPaused || this.closed) return;
    this.downPaused = false;
    for (const st of this.streams.values()) st.socket?.resume();
  }

  onMessage(buf) {
    if (this.closed) return;
    let pkt;
    try {
      pkt = decodePacket(buf, { maxBytes: this.cfg.maxMessageBytes });
    } catch (err) {
      if (err instanceof WispProtocolError) {
        log("warn", "egress.protocol_error", { session: this.id, caller_id: this.callerId, message: err.message });
        return this.close("protocol_error", WS_CLOSE.PROTOCOL_ERROR);
      }
      throw err;
    }
    switch (pkt.type) {
      case PACKET.CONNECT: return this.onConnect(pkt);
      case PACKET.DATA: return this.onData(pkt);
      case PACKET.CLOSE: {
        const st = this.streams.get(pkt.streamId);
        if (st) this.closeStream(st, pkt.reason, { notify: false });
        return;
      }
      case PACKET.CONTINUE: return; // server → client only in v1; nothing to do
      case PACKET.INFO: return;     // Wisp v2 extension negotiation: this server is v1
      default:
        log("warn", "egress.protocol_error", { session: this.id, caller_id: this.callerId, message: `unknown packet type 0x${pkt.type.toString(16)}` });
        return this.close("protocol_error", WS_CLOSE.PROTOCOL_ERROR);
    }
  }

  refuseConnect(streamId, closeReason, decision, { host = null, port = null, ip = null, reason = decision } = {}) {
    this.denied++;
    recordEgressConnect({ caller: this.callerId, decision });
    // A guest can CONNECT as fast as it likes; the log must not be its megaphone.
    if (this.denied <= DENIED_LOG_LIMIT) log("info", "egress.connect_denied", { session: this.id, caller_id: this.callerId, host, port, ip, decision, reason });
    else if (this.denied === DENIED_LOG_LIMIT + 1) log("warn", "egress.connect_denied_suppressed", { session: this.id, caller_id: this.callerId, after: DENIED_LOG_LIMIT });
    this.sendPacket(encodeClose(streamId, closeReason));
  }

  onConnect(pkt) {
    this.touch();
    const { streamId, streamType, port, hostname } = pkt;
    if (streamId === 0) {
      log("warn", "egress.protocol_error", { session: this.id, caller_id: this.callerId, message: "CONNECT on stream 0" });
      return this.close("protocol_error", WS_CLOSE.PROTOCOL_ERROR);
    }
    const existing = this.streams.get(streamId);
    if (existing) {
      this.closeStream(existing, CLOSE_REASON.INVALID_INFO, { notify: false });
      return this.refuseConnect(streamId, CLOSE_REASON.INVALID_INFO, "invalid", { host: hostname, port, reason: "stream_id_in_use" });
    }
    if (streamType === STREAM_TYPE.UDP) return this.refuseConnect(streamId, CLOSE_REASON.BLOCKED, "blocked_udp", { host: hostname, port, reason: "udp_not_allowed" });
    if (streamType !== STREAM_TYPE.TCP) return this.refuseConnect(streamId, CLOSE_REASON.INVALID_INFO, "invalid", { host: hostname, port, reason: "unknown_stream_type" });
    if (this.streams.size >= (Number(this.lim.streams) || this.cfg.maxStreams)) {
      return this.refuseConnect(streamId, CLOSE_REASON.THROTTLED, "stream_cap", { host: hostname, port });
    }
    const st = this.newStream(streamId, hostname, port);
    st.timer = setTimeout(() => {
      if (st.closed || st.connected) return;
      this.closeStream(st, CLOSE_REASON.CONNECT_TIMEOUT);
      recordEgressConnect({ caller: this.callerId, decision: "connect_failed" });
      log("info", "egress.connect_failed", { session: this.id, caller_id: this.callerId, host: st.host, port: st.port, ip: st.ip, reason: "timeout" });
    }, this.cfg.connectTimeoutSec * 1000);
    st.timer.unref?.();
    this.decide(hostname, port).then((d) => {
      if (st.closed || this.closed) return;
      if (!d.allow) {
        clearTimeout(st.timer);
        this.dropStream(st);
        return this.refuseConnect(streamId, d.closeReason, d.decision, { host: hostname, port, ip: d.ip ?? null, reason: d.reason });
      }
      st.ip = d.ip;
      this.openSocket(st);
    }, (err) => {
      if (st.closed || this.closed) return;
      clearTimeout(st.timer);
      this.dropStream(st);
      this.refuseConnect(streamId, CLOSE_REASON.NETWORK_ERROR, "connect_failed", { host: hostname, port, reason: err?.message || "decide_failed" });
    });
  }

  /** A stream's state, registered. Its socket comes later (openSocket). */
  newStream(id, host, port) {
    const st = {
      id, host, port, ip: null, socket: null, queue: [], pendingBytes: 0,
      unacked: 0, advertised: this.credits, sinceContinue: 0, closed: false, connected: false, timer: null,
    };
    this.streams.set(id, st);
    this.opened++;
    return st;
  }

  /**
   * The policy decision for one CONNECT: `{ allow, ip, closeReason, decision, reason }`.
   * Never connects; resolves the name at most once.
   */
  async decide(hostname, port) {
    const deny = (closeReason, reason, ip = null) => ({ allow: false, closeReason, decision: reason === "invalid_target" ? "invalid" : reason === "unresolved" ? "unresolved" : decisionLabel(reason), reason, ip });
    const host = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return deny(CLOSE_REASON.INVALID_INFO, "invalid_target");
    if (this.cfg.denyPorts.includes(port) || (this.ports && !this.ports.has(port))) return deny(CLOSE_REASON.BLOCKED, "port_not_allowed");
    if (host.includes(":") || host.startsWith("[")) return deny(CLOSE_REASON.BLOCKED, "ipv6_not_supported");

    if (parseIPv4(host) !== null) {
      // With an allowlist the ticket names HOSTS; an address dialled directly
      // names none, so it is refused outright (also on a port a name was used
      // on). unkernel's wispBackend sends the NAME for the placeholder
      // addresses its own lookup hands out (198.18.0.0/15), so it is not
      // affected; a client with its own lookup that sends addresses is.
      if (this.gate.policy.kind === "allowlist") return deny(CLOSE_REASON.BLOCKED, "ip_literal_with_allowlist", host);
      // An address dialled directly: the same connect-time rule as a resolved one.
      const d = this.gate.checkConnect(host);
      if (!d.allow) return deny(CLOSE_REASON.BLOCKED, d.reason, host);
      return { allow: true, ip: host, decision: "allowed", reason: d.reason };
    }
    if (!HOST_RE.test(host) || host.length > 253) return deny(CLOSE_REASON.INVALID_INFO, "invalid_target");
    if (!this.gate.lookupAllowed(host)) return deny(CLOSE_REASON.BLOCKED, "name_not_allowed");

    let ips;
    try {
      const resolve = testHooks?.resolve || lookupV4;
      ips = await resolve(host);
    } catch {
      return deny(CLOSE_REASON.UNREACHABLE, "unresolved");
    }
    ips = (Array.isArray(ips) ? ips : []).filter((ip) => parseIPv4(ip) !== null);
    if (!ips.length) return deny(CLOSE_REASON.UNREACHABLE, "unresolved");
    // Every address is judged; the socket goes to the first permitted one, by address.
    const permitted = this.gate.recordLookup(host, ips);
    const target = permitted[0];
    if (!target) {
      const why = this.gate.checkConnect(ips[0]);
      return deny(CLOSE_REASON.BLOCKED, why.reason === "not_resolved_from_allowed_name" ? "private_or_reserved" : why.reason, ips[0]);
    }
    // The same connect-time check on the exact address the socket will use.
    const final = this.gate.checkConnect(target);
    if (!final.allow) return deny(CLOSE_REASON.BLOCKED, final.reason, target);
    return { allow: true, ip: target, decision: "allowed", reason: final.reason };
  }

  /** Forget a stream that never got a socket (no CLOSE sent: the caller sends its own). */
  dropStream(st) {
    st.closed = true;
    this.streams.delete(st.id);
    this.pendingUp -= st.pendingBytes;
    st.pendingBytes = 0;
    st.queue = [];
    this.maybeResumeUp();
  }

  openSocket(st) {
    recordEgressConnect({ caller: this.callerId, decision: "allowed" });
    log("debug", "egress.connect", { session: this.id, caller_id: this.callerId, host: st.host, port: st.port, ip: st.ip });
    let dial = { host: st.ip, port: st.port };
    const moved = testHooks?.redirect.get(`${st.ip}:${st.port}`);
    if (moved) {
      const i = moved.lastIndexOf(":");
      dial = { host: moved.slice(0, i), port: Number(moved.slice(i + 1)) };
    }
    // By address: no second lookup between the decision and the socket.
    const socket = net.connect({ ...dial, family: 4, noDelay: true });
    st.socket = socket;
    if (this.downPaused) socket.pause();
    socket.once("connect", () => {
      st.connected = true;
      clearTimeout(st.timer);
    });
    socket.on("data", (chunk) => this.onTcpData(st, chunk));
    socket.on("error", (err) => { st.error = err; });
    socket.on("close", () => {
      if (st.closed) return;
      clearTimeout(st.timer);
      if (!st.connected) {
        recordEgressConnect({ caller: this.callerId, decision: "connect_failed" });
        log("info", "egress.connect_failed", { session: this.id, caller_id: this.callerId, host: st.host, port: st.port, ip: st.ip, reason: st.error?.code || "closed" });
      }
      this.closeStream(st, st.error ? closeReasonFor(st.error) : CLOSE_REASON.VOLUNTARY);
    });
    const queued = st.queue;
    st.queue = [];
    for (const b of queued) this.writeUp(st, b);
  }

  onData(pkt) {
    const st = this.streams.get(pkt.streamId);
    if (!st) return; // a stream already closed on our side: the client has not seen the CLOSE yet
    const n = pkt.payload.length;
    this.touch();
    this.bytesUp += n;
    this.acct.up += n;
    recordEgressBytes({ caller: this.callerId, direction: "up", bytes: n });
    if (this.acct.up > (Number(this.lim.up) || this.cfg.maxBytesUp)) return this.close("byte_limit_up", WS_CLOSE.POLICY);
    st.unacked++;
    st.sinceContinue++;
    if (st.unacked > this.credits * CREDIT_ABUSE_FACTOR) {
      log("warn", "egress.flow_control_violation", { session: this.id, caller_id: this.callerId, host: st.host, port: st.port, unacked: st.unacked });
      return this.closeStream(st, CLOSE_REASON.THROTTLED);
    }
    st.pendingBytes += n;
    this.pendingUp += n;
    if (this.pendingUp > SESSION_UP_BUFFER_BYTES) this.ws.pauseReading();
    if (!st.socket) st.queue.push(pkt.payload);
    else this.writeUp(st, pkt.payload);
  }

  writeUp(st, buf) {
    const n = buf.length;
    st.socket.write(buf, () => {
      if (st.closed) return;
      st.unacked--;
      st.pendingBytes -= n;
      this.pendingUp -= n;
      this.maybeResumeUp();
      this.maybeContinue(st);
    });
  }

  maybeResumeUp() {
    if (this.pendingUp <= SESSION_UP_BUFFER_BYTES / 2) this.ws.resumeReading();
  }

  /**
   * Tell the client how many more packets this stream takes. Called on every
   * write callback (a packet reached the kernel). The client's own count is
   * (last advertised − packets since); once that is down to half or less,
   * advertise the room there really is: credit − packets not yet flushed. A
   * target that does not read keeps packets unflushed, so the room stays 0 and
   * the client stops: that is the backpressure.
   */
  maybeContinue(st) {
    if (st.closed || this.closed) return;
    const clientLeft = st.advertised - st.sinceContinue;
    if (clientLeft > Math.floor(this.credits / 2)) return;
    const room = this.credits - st.unacked;
    if (room <= Math.max(0, clientLeft)) return;
    st.advertised = room;
    st.sinceContinue = 0;
    this.sendPacket(encodeContinue(st.id, room));
  }

  onTcpData(st, chunk) {
    if (st.closed || this.closed) return;
    this.touch();
    this.bytesDown += chunk.length;
    this.acct.down += chunk.length;
    recordEgressBytes({ caller: this.callerId, direction: "down", bytes: chunk.length });
    if (this.acct.down > (Number(this.lim.down) || this.cfg.maxBytesDown)) return this.close("byte_limit_down", WS_CLOSE.POLICY);
    for (let o = 0; o < chunk.length; o += MAX_DOWN_CHUNK) this.sendPacket(encodeData(st.id, chunk.subarray(o, o + MAX_DOWN_CHUNK)));
  }

  closeStream(st, reason, { notify = true } = {}) {
    if (st.closed) return;
    st.closed = true;
    clearTimeout(st.timer);
    this.streams.delete(st.id);
    this.pendingUp -= st.pendingBytes;
    st.pendingBytes = 0;
    st.queue = [];
    try { st.socket?.destroy(); } catch { /* gone */ }
    if (notify) this.sendPacket(encodeClose(st.id, reason));
    if (!this.closed) this.maybeResumeUp();
  }
}

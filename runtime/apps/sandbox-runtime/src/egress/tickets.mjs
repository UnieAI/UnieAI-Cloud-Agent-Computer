/**
 * egress/tickets.mjs — the one-use ticket that opens one egress proxy session.
 *
 * A caller's SERVER mints a ticket (POST /v1/egress/tickets, with its key) and
 * hands it to its user's browser, which opens the Wisp WebSocket with it.
 * Browsers cannot set headers on a WebSocket, so the ticket travels in the
 * query string (or in Sec-WebSocket-Protocol): it must be useless to anyone
 * who reads it later. Hence:
 *
 *   · short: `exp` is the deadline to OPEN the socket (default 60 s), not the
 *     session's lifetime (that is `lim.life`, counted from the open);
 *   · single use: its `jti` is remembered until `exp`, and a second open is
 *     refused (`ticket_replayed`). In memory — ONE process, like the relay
 *     registry: behind several replicas a ticket could be used once per
 *     replica. Run the proxy on one instance, or put the set in a shared store.
 *   · bound: to the user (`sub`, raw id) and the caller's namespace (`ns`), so
 *     per-user caps count `<ns>--<sub>` and two callers' "u1" never meet; and
 *     to the policy and limits the caller asked for, which the browser cannot
 *     change without breaking the signature.
 *
 * Format: the JWT compact form, HS256, `typ: "cac-egress"`, `aud: "cac-egress"`.
 *   header  { "alg": "HS256", "typ": "cac-egress" }
 *   payload { "v": 1, "aud": "cac-egress", "jti", "iat", "exp",
 *             "sub", "ns", "cid", "pol": { "allow"?: [...], "ports"?: [...] },
 *             "lim": { "streams", "up", "down", "life", "idle" }, "org"?: "<origin>" }
 *   `org` (optional): the page origin the ticket was minted for; the upgrade's
 *   Origin header must then equal it exactly.
 *   `ru: 1` (optional, requires `org`): REUSABLE. unkernel's wispBackend
 *   reconnects with the same URL, so such a ticket may open sessions again
 *   (one at a time, egress/proxy.mjs) until its ABSOLUTE end, iat + lim.life.
 *   `exp` then only bounds the first open (enforced by the proxy, which knows
 *   whether it saw one); this function checks the absolute end.
 * Signed with EGRESS_TICKET_SECRET (egress/config.mjs explains why it is not
 * SANDBOX_JWT_SECRET). Verification is strict: the header must be exactly
 * HS256 (no "none", no algorithm switching), `aud` and `v` must match, `exp`
 * must be present.
 */
import crypto from "node:crypto";

export const TICKET_AUD = "cac-egress";
export const TICKET_VERSION = 1;
const HEADER = Object.freeze({ alg: "HS256", typ: "cac-egress" });

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const B64U_RE = /^[A-Za-z0-9_-]+$/;

function sign(secret, input) {
  return crypto.createHmac("sha256", secret).update(input).digest("base64url");
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * @param {{ secret: string, sub: string, ns: string, cid: string, ttlSec: number,
 *           policy: { allow?: string[], ports?: number[] }, limits: object, now?: number }} o
 * @returns {{ ticket: string, claims: object }}
 */
export function mintTicket({ secret, sub, ns = "", cid, ttlSec, policy = {}, limits, origin = null, reusable = false, now = Date.now() }) {
  if (reusable && !origin) throw new Error("mintTicket: a reusable ticket must be bound to an origin");
  if (!secret) throw new Error("mintTicket: no secret");
  const iat = Math.floor(now / 1000);
  const claims = {
    v: TICKET_VERSION,
    aud: TICKET_AUD,
    jti: b64u(crypto.randomBytes(16)),
    iat,
    exp: iat + ttlSec,
    sub,
    ns,
    cid,
    pol: policy,
    lim: limits,
    ...(origin ? { org: origin } : {}),
    ...(reusable ? { ru: 1 } : {}),
  };
  const input = `${b64u(JSON.stringify(HEADER))}.${b64u(JSON.stringify(claims))}`;
  return { ticket: `${input}.${sign(secret, input)}`, claims };
}

export class TicketError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/** Verify signature and shape; returns the claims or throws TicketError(reason). Does NOT consume it. */
export function verifyTicket(token, { secret, now = Date.now() }) {
  if (!secret) throw new TicketError("ticket_secret_unset");
  if (typeof token !== "string" || !token) throw new TicketError("ticket_missing");
  if (token.length > 8192) throw new TicketError("ticket_malformed");
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => B64U_RE.test(p))) throw new TicketError("ticket_malformed");
  const [h, p, s] = parts;
  if (!safeEqual(sign(secret, `${h}.${p}`), s)) throw new TicketError("ticket_bad_signature");
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  } catch {
    throw new TicketError("ticket_malformed");
  }
  if (header?.alg !== HEADER.alg || header?.typ !== HEADER.typ) throw new TicketError("ticket_malformed");
  if (!claims || typeof claims !== "object" || claims.aud !== TICKET_AUD || claims.v !== TICKET_VERSION) throw new TicketError("ticket_wrong_audience");
  if (!Number.isSafeInteger(claims.exp) || typeof claims.jti !== "string" || !claims.jti || typeof claims.sub !== "string" || !claims.sub) {
    throw new TicketError("ticket_malformed");
  }
  if (claims.ru !== undefined) {
    if (claims.ru !== 1 || typeof claims.org !== "string" || !claims.org || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.lim?.life)) {
      throw new TicketError("ticket_malformed");
    }
    if (now / 1000 >= claims.iat + claims.lim.life) throw new TicketError("ticket_expired");
    return claims;
  }
  if (now / 1000 >= claims.exp) throw new TicketError("ticket_expired");
  return claims;
}

/**
 * The replay set: jti → exp (seconds). Single process (see the file header).
 * Entries leave once their ticket would be refused as expired anyway.
 */
export function createReplayGuard({ now = Date.now, maxEntries = 1_000_000 } = {}) {
  const used = new Map();
  let lastSweep = 0;
  function sweep() {
    const t = now();
    if (t - lastSweep < 1_000 && used.size < maxEntries) return;
    lastSweep = t;
    const sec = t / 1000;
    for (const [jti, exp] of used) if (sec >= exp) used.delete(jti);
  }
  return {
    /** true the first time a jti is seen; false after (a replay), or when the set is full (fail closed). */
    consume(jti, exp) {
      sweep();
      if (used.has(jti)) return false;
      if (used.size >= maxEntries) return false;
      used.set(jti, exp);
      return true;
    },
    size: () => used.size,
    clear: () => used.clear(),
  };
}

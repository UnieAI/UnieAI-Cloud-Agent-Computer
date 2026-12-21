import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { mintTicket, verifyTicket, createReplayGuard, TicketError } from "./tickets.mjs";
import { parseEgressConfig, TICKET_SECRET_MIN_LENGTH } from "./config.mjs";

const SECRET = "s".repeat(40);
const LIM = { streams: 4, up: 100, down: 100, life: 60, idle: 30 };
const mint = (o = {}) => mintTicket({ secret: SECRET, sub: "u1", ns: "rabi", cid: "rabi", ttlSec: 60, policy: {}, limits: LIM, ...o });
const reason = (fn) => { try { fn(); return null; } catch (e) { assert.ok(e instanceof TicketError, String(e)); return e.reason; } };

test("a minted ticket verifies and carries what it was minted with", () => {
  const { ticket, claims } = mint({ policy: { allow: ["example.org"], ports: [443] } });
  const v = verifyTicket(ticket, { secret: SECRET });
  assert.deepEqual(v, claims);
  assert.equal(v.aud, "cac-egress");
  assert.equal(v.exp - v.iat, 60);
  assert.deepEqual(v.pol, { allow: ["example.org"], ports: [443] });
  assert.notEqual(mint().claims.jti, mint().claims.jti, "every ticket has its own jti");
});

test("verification refuses: wrong key, tampered payload or signature, expired, other algorithms, other audiences", () => {
  const { ticket } = mint();
  const [h, p, s] = ticket.split(".");
  assert.equal(reason(() => verifyTicket(ticket, { secret: "x".repeat(40) })), "ticket_bad_signature");
  // A MIDDLE character: the last base64url character also carries padding bits (CLAUDE.md, base64-tamper).
  const mid = (str) => { const i = Math.floor(str.length / 2); return `${str.slice(0, i)}${str[i] === "A" ? "B" : "A"}${str.slice(i + 1)}`; };
  assert.equal(reason(() => verifyTicket(`${h}.${p}.${mid(s)}`, { secret: SECRET })), "ticket_bad_signature");
  assert.equal(reason(() => verifyTicket(`${h}.${mid(p)}.${s}`, { secret: SECRET })), "ticket_bad_signature");
  assert.equal(reason(() => verifyTicket(mint({ now: Date.now() - 61_000 }).ticket, { secret: SECRET })), "ticket_expired");
  assert.equal(reason(() => verifyTicket("", { secret: SECRET })), "ticket_missing");
  assert.equal(reason(() => verifyTicket("a.b", { secret: SECRET })), "ticket_malformed");
  assert.equal(reason(() => verifyTicket("a.b.c=", { secret: SECRET })), "ticket_malformed");

  // Correctly signed, but not our header / audience: refused anyway.
  const forge = (header, claims) => {
    const input = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
    return `${input}.${crypto.createHmac("sha256", SECRET).update(input).digest("base64url")}`;
  };
  const good = { v: 1, aud: "cac-egress", jti: "j", iat: 1, exp: Math.floor(Date.now() / 1000) + 60, sub: "u", ns: "", cid: "legacy", pol: {}, lim: LIM };
  assert.equal(reason(() => verifyTicket(forge({ alg: "none", typ: "cac-egress" }, good), { secret: SECRET })), "ticket_malformed");
  assert.equal(reason(() => verifyTicket(forge({ alg: "HS256", typ: "JWT" }, good), { secret: SECRET })), "ticket_malformed");
  assert.equal(reason(() => verifyTicket(forge({ alg: "HS256", typ: "cac-egress" }, { ...good, aud: "sandbox-runtime" }), { secret: SECRET })), "ticket_wrong_audience");
  assert.equal(reason(() => verifyTicket(forge({ alg: "HS256", typ: "cac-egress" }, { ...good, exp: undefined }), { secret: SECRET })), "ticket_malformed");
  assert.ok(verifyTicket(forge({ alg: "HS256", typ: "cac-egress" }, good), { secret: SECRET }));
});

test("reusable tickets: exp does not end them, iat + lim.life does; never without an origin", () => {
  const t0 = Date.now();
  const { ticket } = mint({ reusable: true, origin: "https://app.example", ttlSec: 60, now: t0 }); // LIM.life = 60
  assert.equal(verifyTicket(ticket, { secret: SECRET, now: t0 + 30_000 }).ru, 1, "within its absolute life");
  const late = mint({ reusable: true, origin: "https://app.example", ttlSec: 5, limits: { ...LIM, life: 120 }, now: t0 });
  assert.ok(verifyTicket(late.ticket, { secret: SECRET, now: t0 + 60_000 }), "past exp (5 s), inside life (120 s)");
  assert.equal(reason(() => verifyTicket(late.ticket, { secret: SECRET, now: t0 + 121_000 })), "ticket_expired");
  assert.throws(() => mint({ reusable: true }), /origin/);
  const forge = (claims) => {
    const input = `${Buffer.from(JSON.stringify({ alg: "HS256", typ: "cac-egress" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
    return `${input}.${crypto.createHmac("sha256", SECRET).update(input).digest("base64url")}`;
  };
  const base = { v: 1, aud: "cac-egress", jti: "j", iat: Math.floor(t0 / 1000), exp: Math.floor(t0 / 1000) + 60, sub: "u", ns: "", cid: "legacy", pol: {}, lim: LIM };
  assert.equal(reason(() => verifyTicket(forge({ ...base, ru: 1 }), { secret: SECRET })), "ticket_malformed", "ru without org");
  assert.equal(reason(() => verifyTicket(forge({ ...base, ru: true, org: "https://a.example" }), { secret: SECRET })), "ticket_malformed", "ru must be exactly 1");
});

test("the replay guard: once per jti, forgotten after expiry, full means refuse", () => {
  let t = 1_000_000;
  const g = createReplayGuard({ now: () => t, maxEntries: 2 });
  assert.equal(g.consume("a", 1_010), true);
  assert.equal(g.consume("a", 1_010), false, "a second use is a replay");
  assert.equal(g.consume("b", 1_010), true);
  assert.equal(g.consume("c", 1_010), false, "full: fail closed rather than forget a live ticket");
  t = 1_011_000; // past both expiries
  assert.equal(g.consume("c", 1_020), true);
  assert.equal(g.size(), 1);
});

test("config: off by default; on requires a URL and its own long secret; strict values", () => {
  const off = parseEgressConfig({});
  assert.equal(off.enabled, false);
  assert.deepEqual(off.errors, []);
  assert.deepEqual(off.denyPorts, [25]);
  assert.equal(off.ticketTtlSec, 60);

  const on = { EGRESS_PROXY_ENABLED: "on", EGRESS_PROXY_PUBLIC_URL: "wss://egress.example/v1/egress/wisp/", EGRESS_TICKET_SECRET: "k".repeat(TICKET_SECRET_MIN_LENGTH) };
  assert.deepEqual(parseEgressConfig(on).errors, []);
  const errs = (env) => parseEgressConfig(env).errors.join(" | ");
  assert.match(errs({ ...on, EGRESS_TICKET_SECRET: "" }), /requires EGRESS_TICKET_SECRET/);
  assert.match(errs({ ...on, EGRESS_TICKET_SECRET: "short" }), /at least 32/);
  assert.match(errs({ ...on, SANDBOX_JWT_SECRET: on.EGRESS_TICKET_SECRET }), /must not equal SANDBOX_JWT_SECRET/);
  assert.match(errs({ ...on, SANDBOX_INTERNAL_TOKEN: on.EGRESS_TICKET_SECRET }), /must not equal SANDBOX_INTERNAL_TOKEN/);
  assert.match(errs({ ...on, EGRESS_PROXY_PUBLIC_URL: "" }), /requires EGRESS_PROXY_PUBLIC_URL/);
  assert.match(errs({ ...on, EGRESS_PROXY_PUBLIC_URL: "https://x.example/" }), /ws:\/\/ or wss:\/\//);
  assert.match(errs({ ...on, EGRESS_PROXY_PUBLIC_URL: "wss://x.example/wisp" }), /ends in "\/"/);
  assert.match(errs({ EGRESS_PROXY_ENABLED: "true" }), /must be "on" or "off"/);
  assert.match(errs({ EGRESS_PROXY_MAX_STREAMS: "0" }), /EGRESS_PROXY_MAX_STREAMS/);
  assert.match(errs({ EGRESS_PROXY_MAX_STREAMS: "ten" }), /EGRESS_PROXY_MAX_STREAMS/);
  assert.match(errs({ EGRESS_PROXY_MAX_MESSAGE_BYTES: "1024" }), /EGRESS_PROXY_MAX_MESSAGE_BYTES/);
  assert.match(errs({ EGRESS_PROXY_ALLOWED_ORIGINS: "https://a.example/" }), /not an origin/);
  assert.match(errs({ EGRESS_PROXY_DENY_CIDRS: "10.0.0.0" }), /EGRESS_PROXY_DENY_CIDRS/);
  assert.match(errs({ EGRESS_PROXY_DENY_PORTS: "70000" }), /not a port/);
  assert.match(errs({ EGRESS_TICKET_TTL_SEC: "400" }), /must not exceed/);
  assert.deepEqual(parseEgressConfig({ EGRESS_PROXY_ALLOWED_ORIGINS: "https://a.example, http://b.example:8080" }).origins, { any: false, list: ["https://a.example", "http://b.example:8080"] });
  assert.deepEqual(parseEgressConfig({ EGRESS_PROXY_ALLOWED_ORIGINS: "*" }).origins, { any: true, list: [] });
  assert.deepEqual(parseEgressConfig({ EGRESS_PROXY_DENY_PORTS: "" }).denyPorts, []);
});

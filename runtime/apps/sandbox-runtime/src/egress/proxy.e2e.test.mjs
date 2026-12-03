/**
 * egress/proxy.e2e.test.mjs — the Wisp egress proxy end to end (contract 1.2).
 *
 * The REAL server.mjs (route table, door, the "upgrade" handler) on an
 * ephemeral port, driven by a real WebSocket client (Node's global WebSocket)
 * and, where a test needs to misbehave or stop reading, by raw sockets.
 * Targets are real TCP servers on 127.0.0.1.
 *
 * 127.0.0.1 is exactly what the policy must refuse, so the tests reach their
 * targets through the test seam (`_setEgressTestHooks`, see egress/proxy.mjs):
 * names resolve to PUBLIC addresses (1.2.3.x) that the policy allows, and only
 * the final socket is redirected to the local server. The policy itself is not
 * touched: the deny tests make names resolve to 127.0.0.1 / 169.254.169.254 /
 * 10.x and watch them refused — with the target listening on that very address
 * and port, so "refused" cannot be "nothing was there".
 */
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const STUDIO_KEY = "studio-egress-e2e-key";
const OTHER_KEY = "other-egress-e2e-key";
const SECRET = "egress-e2e-ticket-secret-0123456789abcdef";
const PUBLIC_URL = "wss://egress.example/v1/egress/wisp/";
const ORIGIN = "https://app.example";
const OTHER_ORIGIN = "https://other.example";

process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "legacy-egress-e2e-token";
process.env.SANDBOX_ENFORCE_OWNERSHIP = "";
process.env.CAC_CALLERS = JSON.stringify([
  { id: "studio", namespace: "studio", key_sha256: sha(STUDIO_KEY) },
  { id: "other", namespace: "other", key_sha256: sha(OTHER_KEY) },
]);
process.env.EGRESS_PROXY_ENABLED = "on";
process.env.EGRESS_PROXY_PUBLIC_URL = PUBLIC_URL;
process.env.EGRESS_TICKET_SECRET = SECRET;
process.env.EGRESS_PROXY_ALLOWED_ORIGINS = `${ORIGIN},${OTHER_ORIGIN}`;
process.env.EGRESS_PROXY_STREAM_BUFFER_PACKETS = "4";
process.env.EGRESS_PROXY_MAX_SESSIONS_PER_USER = "2";
process.env.EGRESS_PROXY_CONNECT_TIMEOUT_SEC = "1";

import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";

const { server, matchRoute } = await import("../server.mjs");
const { _setEgressTestHooks, _clearEgressTestHooks, _resetEgressForTests } = await import("./proxy.mjs");
const { _resetEgressConfigForTests } = await import("./config.mjs");
const { mintTicket } = await import("./tickets.mjs");
const { egressCounter, _resetMetricsForTests } = await import("../shared/metrics.mjs");
const { CLOSE_REASON, PACKET, STREAM_TYPE, decodePacket, encodeClose, encodeConnect, encodeData } = await import("./wisp-codec.mjs");

server.listen(0, "127.0.0.1");
await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
const PORT = server.address().port;
const BASE = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}`;
const LEGACY = process.env.SANDBOX_INTERNAL_TOKEN;

// ── local targets ────────────────────────────────────────────────────────────
function target(onConn) {
  const s = net.createServer((sock) => { s.connections++; s.sockets.add(sock); sock.on("close", () => { s.sockets.delete(sock); s.closed++; }); sock.on("error", () => {}); onConn(sock, s); });
  s.connections = 0; s.closed = 0; s.sockets = new Set();
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r(s)));
}
const echo = await target((sock) => sock.pipe(sock));
const sink = await target((sock, s) => { sock.pause(); s.current = sock; s.received = 0; sock.on("data", (c) => { s.received += c.length; }); });
const talker = await target((sock) => { sock.end("hello"); });
const firehose = await target((sock, s) => {
  s.written = 0;
  const chunk = Buffer.alloc(65_536, 0x61);
  const pump = () => { while (!sock.destroyed && sock.write(chunk)) s.written += chunk.length; if (!sock.destroyed) s.written += chunk.length; };
  sock.on("drain", pump);
  pump();
});
const pE = echo.address().port;

const RESOLVE = {
  "echo.test": ["1.2.3.4"], "other.test": ["1.2.3.4"], "sink.test": ["1.2.3.5"], "talk.test": ["1.2.3.6"], "fire.test": ["1.2.3.7"],
  "loop.test": ["127.0.0.1"], "meta.test": ["169.254.169.254"], "priv.test": ["10.0.0.5"], "cgnat.test": ["100.64.1.1"],
  "mixed.test": ["127.0.0.1", "1.2.3.4"],
};
let rebindCalls = 0;
function hooks() {
  _setEgressTestHooks({
    resolve: async (name) => {
      if (name === "hang.test") return new Promise(() => {});
      if (name === "rebind.test") return rebindCalls++ === 0 ? ["1.2.3.4"] : ["127.0.0.1"];
      if (RESOLVE[name]) return RESOLVE[name];
      throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    },
    redirect: {
      "1.2.3.4:7": `127.0.0.1:${pE}`, "1.2.3.4:8": `127.0.0.1:${pE}`, "1.2.3.4:25": `127.0.0.1:${pE}`,
      "1.2.3.5:7": `127.0.0.1:${sink.address().port}`, "1.2.3.6:7": `127.0.0.1:${talker.address().port}`,
      "1.2.3.7:7": `127.0.0.1:${firehose.address().port}`,
    },
  });
}
hooks();

afterEach(() => _resetEgressForTests());
after(() => {
  _resetEgressForTests();
  _clearEgressTestHooks();
  for (const s of [echo, sink, talker, firehose]) { for (const k of s.sockets) k.destroy(); s.close(); }
  server.close();
});

// ── helpers ──────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms = 3000, what = "condition") {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await sleep(5);
  }
}

async function post(path, key, body) {
  const res = await fetch(`${BASE}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
}
async function mint(body = {}, key = LEGACY) {
  const r = await post("/v1/egress/tickets", key, { user_id: "u1", ...body });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.ticket;
}

/** A raw upgrade request: the HTTP status (and body) when refused, 101 when accepted, "destroyed" when cut. */
function rawUpgrade(path, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1", port: PORT, path, method: "GET",
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"), ...headers },
    });
    req.on("upgrade", (res, sock) => { sock.destroy(); resolve({ status: res.statusCode, headers: res.headers }); });
    req.on("response", (res) => { let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => { let j = null; try { j = JSON.parse(b); } catch { /* */ } resolve({ status: res.statusCode, json: j }); }); });
    req.on("error", (err) => resolve({ status: "destroyed", code: err.code }));
    req.end();
  });
}

/** A Wisp client on the real WebSocket client. */
async function wisp(ticket, { origin = null, viaProtocol = false } = {}) {
  const url = viaProtocol ? `${WS}/v1/egress/wisp/` : `${WS}/v1/egress/wisp/?ticket=${encodeURIComponent(ticket)}`;
  const ws = new WebSocket(url, { protocols: viaProtocol ? ["cac-egress", `cac-egress.ticket.${ticket}`] : [], headers: origin ? { origin } : {} });
  ws.binaryType = "arraybuffer";
  const packets = [];
  const c = { ws, packets, closed: null, credit: new Map() };
  ws.onmessage = (e) => {
    const p = decodePacket(Buffer.from(e.data));
    packets.push(p);
    if (p.type === PACKET.CONTINUE) c.credit.set(p.streamId, p.bufferRemaining);
  };
  ws.onclose = (e) => { c.closed = { code: e.code, reason: e.reason }; };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error("websocket failed")); });
  await until(() => packets.length > 0, 2000, "the initial CONTINUE");
  c.initial = packets[0];
  c.connect = (id, hostname, port, type = STREAM_TYPE.TCP) => { c.credit.set(id, c.initial.bufferRemaining); ws.send(encodeConnect(id, { type, port, hostname })); };
  c.data = (id, bytes) => { c.credit.set(id, (c.credit.get(id) ?? 0) - 1); ws.send(encodeData(id, Buffer.from(bytes))); };
  c.received = (id) => Buffer.concat(packets.filter((p) => p.type === PACKET.DATA && p.streamId === id).map((p) => p.payload));
  c.closeOf = (id) => packets.find((p) => p.type === PACKET.CLOSE && p.streamId === id);
  c.waitClose = async (id, ms = 3000) => { await until(() => c.closeOf(id), ms, `CLOSE on stream ${id}`); return c.closeOf(id).reason; };
  c.end = () => { try { ws.close(); } catch { /* */ } };
  return c;
}

// ── routes and contract ──────────────────────────────────────────────────────
test("the routes exist; a plain GET on the WebSocket path answers 426", async () => {
  assert.ok(matchRoute("POST", "/v1/egress/tickets"));
  assert.ok(matchRoute("GET", "/v1/egress/wisp/"));
  const r = await fetch(`${BASE}/v1/egress/wisp/`);
  assert.equal(r.status, 426);
});

test("tickets: shape, capabilities, and what a caller may not ask for", async () => {
  const r = await post("/v1/egress/tickets", LEGACY, { user_id: "u1", ttl_sec: 30, policy: { allow: ["Example.org", "*.cdn.example"], ports: [443, 80] }, limits: { max_streams: 3 } });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json), ["ticket", "jti", "url", "expires_at", "reusable", "reusable_until", "origin", "policy", "session"]);
  assert.equal(r.json.reusable, false);
  assert.equal(r.json.reusable_until, null);
  assert.equal(r.json.origin, null);
  assert.equal(r.json.url, PUBLIC_URL);
  assert.deepEqual(r.json.policy, { allow: ["example.org", "*.cdn.example"], ports: [80, 443] });
  assert.equal(r.json.session.max_streams, 3);
  const left = Date.parse(r.json.expires_at) - Date.now();
  assert.ok(left > 25_000 && left <= 30_000, `expires in ${left} ms`);
  const claims = JSON.parse(Buffer.from(r.json.ticket.split(".")[1], "base64url").toString());
  assert.deepEqual([claims.sub, claims.ns, claims.cid], ["u1", "", "legacy"]);

  const s = await post("/v1/egress/tickets", STUDIO_KEY, { user_id: "u1" });
  assert.equal(s.status, 200, "a namespaced caller may mint");
  const sc = JSON.parse(Buffer.from(s.json.ticket.split(".")[1], "base64url").toString());
  assert.deepEqual([sc.sub, sc.ns, sc.cid], ["u1", "studio", "studio"], "its namespace is bound into the ticket");
  assert.equal(s.json.session.max_bytes_up, 1_073_741_824);

  for (const [body, reason] of [
    [{}, "user_id_required"],
    [{ user_id: "u1", ttl_sec: 3600 }, "ttl_out_of_range"],
    [{ user_id: "u1", policy: { allow: [] } }, "bad_allowlist"],
    [{ user_id: "u1", policy: { allow: ["10.0.0.1"] } }, null],
    [{ user_id: "u1", policy: { ports: [0] } }, "bad_ports"],
    [{ user_id: "u1", limits: { max_streams: 100_000 } }, "limit_exceeds_maximum"],
    [{ user_id: "u1", limits: { max_stream: 1 } }, "unknown_field"],
    [{ user_id: "u1", policy: { deny: [] } }, "unknown_field"],
    [{ user_id: "u1", origin: "https://app.example/" }, "bad_origin"],
    [{ user_id: "u1", origin: "app.example" }, "bad_origin"],
    [{ user_id: "u1", origin: "null" }, "bad_origin"],
    [{ user_id: "u1", origin: "ftp://app.example" }, "bad_origin"],
    [{ user_id: "u1", origin: ["https://app.example"] }, "bad_origin"],
    [{ user_id: "u1", origin: "https://evil.example" }, "origin_not_allowed"],
    [{ user_id: "u1", reusable: true }, "reusable_requires_origin"],
    [{ user_id: "u1", reusable: "yes", origin: ORIGIN }, "bad_reusable"],
  ]) {
    const bad = await post("/v1/egress/tickets", LEGACY, body);
    assert.equal(bad.status, 400, JSON.stringify(body));
    if (reason) assert.equal(bad.json.error.details.reason, reason, JSON.stringify(body));
  }
  const cross = await post("/v1/egress/tickets", LEGACY, { user_id: "studio--u1" });
  assert.equal(cross.status, 403, "the shared token cannot mint for a namespaced user");
  assert.equal((await post("/v1/egress/tickets", "wrong-key", { user_id: "u1" })).status, 401);

  for (const key of [LEGACY, STUDIO_KEY]) {
    const caps = await (await fetch(`${BASE}/v1/capabilities`, { headers: { authorization: `Bearer ${key}` } })).json();
    assert.equal(caps.contract, "1.3");
    assert.equal(caps.features.egress_proxy, true);
    assert.deepEqual(caps.egress_proxy, { enabled: true, url: PUBLIC_URL, reusable_tickets: true });
  }
});

// ── the happy path ───────────────────────────────────────────────────────────
test("happy path: initial CONTINUE, data both ways through a real TCP socket, the ticket in Sec-WebSocket-Protocol", async () => {
  const c = await wisp(await mint());
  assert.equal(c.initial.type, PACKET.CONTINUE);
  assert.equal(c.initial.streamId, 0);
  assert.equal(c.initial.bufferRemaining, 4);
  const before = echo.connections;
  c.connect(1, "echo.test", 7);
  c.data(1, "ping over wisp");
  await until(() => c.received(1).toString() === "ping over wisp", 3000, "the echo");
  const big = crypto.randomBytes(200_000);
  for (let o = 0; o < big.length; o += 50_000) c.data(1, big.subarray(o, o + 50_000));
  await until(() => c.received(1).length === 14 + big.length, 5000, "200 KB echoed");
  assert.ok(c.received(1).subarray(14).equals(big), "byte for byte");
  assert.equal(echo.connections, before + 1);
  c.end();

  const p = await wisp(await mint(), { viaProtocol: true });
  assert.equal(p.ws.protocol, "cac-egress");
  p.connect(1, "echo.test", 7);
  p.data(1, "x");
  await until(() => p.received(1).toString() === "x");
  p.end();
});

test("CLOSE propagates both ways", async () => {
  const c = await wisp(await mint());
  // client → target
  c.connect(1, "echo.test", 7);
  c.data(1, "a");
  await until(() => c.received(1).length === 1);
  const closedBefore = echo.closed;
  c.ws.send(encodeClose(1, CLOSE_REASON.VOLUNTARY));
  await until(() => echo.closed === closedBefore + 1, 3000, "the echo server to see the close");
  // target → client: its bytes first, then CLOSE 0x02
  c.connect(2, "talk.test", 7);
  assert.equal(await c.waitClose(2), CLOSE_REASON.VOLUNTARY);
  assert.equal(c.received(2).toString(), "hello");
  const order = c.packets.filter((p) => p.streamId === 2).map((p) => p.type);
  assert.deepEqual(order.slice(-2), [PACKET.DATA, PACKET.CLOSE]);
  c.end();
});

test("UDP streams are refused (0x48) and open nothing", async () => {
  const c = await wisp(await mint());
  c.connect(5, "echo.test", 7, STREAM_TYPE.UDP);
  assert.equal(await c.waitClose(5), CLOSE_REASON.BLOCKED);
  c.connect(6, "echo.test", 7, 0x09);
  assert.equal(await c.waitClose(6), CLOSE_REASON.INVALID_INFO);
  c.end();
});

// ── flow control ─────────────────────────────────────────────────────────────
test("flow control: a slow target stops the CONTINUEs; it resumes when the target reads, and every byte arrives", async () => {
  const c = await wisp(await mint());
  c.connect(1, "sink.test", 7);
  await until(() => sink.current, 3000, "the sink connection");
  const pkt = Buffer.alloc(65_536, 0x62);
  let sent = 0;
  let stalled = false;
  while (sent < 400) {
    if ((c.credit.get(1) ?? 0) <= 0) {
      try { await until(() => (c.credit.get(1) ?? 0) > 0, 600, "credit"); } catch { stalled = true; break; }
    }
    c.data(1, pkt);
    sent++;
    if (sent % 4 === 0) await sleep(1);
  }
  assert.equal(stalled, true, `the proxy kept granting credit for ${sent} packets while the target read nothing`);
  assert.equal(c.closeOf(1), undefined, "a client that honours credits is never throttled");
  sink.current.resume();
  for (let i = 0; i < 8; i++) {
    await until(() => (c.credit.get(1) ?? 0) > 0, 3000, "credit after the target drained");
    c.data(1, pkt);
    sent++;
  }
  await until(() => sink.received === sent * pkt.length, 10_000, `all ${sent} packets at the target`);
  c.end();
});

test("flow control: a client that ignores its credit has the stream closed (0x49)", async () => {
  sink.current = null;
  const c = await wisp(await mint());
  c.connect(1, "sink.test", 7);
  await until(() => sink.current, 3000, "the sink connection");
  const pkt = Buffer.alloc(65_536, 0x63);
  for (let i = 0; i < 300 && !c.closeOf(1); i++) {
    c.ws.send(encodeData(1, pkt));
    if (i % 16 === 0) await sleep(2);
  }
  assert.equal(await c.waitClose(1, 5000), CLOSE_REASON.THROTTLED);
  c.end();
});

test("backpressure towards the browser: a client that stops reading stops the target", async () => {
  const ticket = await mint();
  const sock = net.connect(PORT, "127.0.0.1");
  await new Promise((r) => sock.once("connect", r));
  sock.write(`GET /v1/egress/wisp/?ticket=${ticket} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n\r\n`);
  // A masked binary frame carrying CONNECT fire.test:7, then never read again.
  const payload = encodeConnect(1, { port: 7, hostname: "fire.test" });
  const key = crypto.randomBytes(4);
  sock.write(Buffer.concat([Buffer.from([0x82, 0x80 | payload.length]), key, Buffer.from(payload.map((b, i) => b ^ key[i & 3]))]));
  sock.pause();
  await until(() => firehose.written > 0, 3000, "the firehose to start");
  let last = -1;
  for (let i = 0; i < 100 && firehose.written !== last; i++) { last = firehose.written; await sleep(300); }
  assert.equal(firehose.written, last, "the target is held back");
  assert.ok(firehose.written < 64 * 1024 * 1024, `the target wrote ${firehose.written} bytes into a client that reads nothing`);
  sock.destroy();
});

// ── policy ───────────────────────────────────────────────────────────────────
test("policy: loopback, link-local metadata, RFC1918 and CGNAT are refused even when a name resolves to them", async () => {
  const c = await wisp(await mint());
  const before = echo.connections;
  let id = 10;
  // The echo server listens on 127.0.0.1:pE: these would reach it if the deny list did not hold.
  for (const [host, port] of [["loop.test", pE], ["127.0.0.1", pE], ["meta.test", 80], ["169.254.169.254", 80], ["priv.test", 80], ["cgnat.test", 80]]) {
    c.connect(++id, host, port);
    assert.equal(await c.waitClose(id), CLOSE_REASON.BLOCKED, `${host}:${port}`);
  }
  // Spellings of 127.0.0.1 that getaddrinfo would accept go to the real resolver
  // (DNS, not /etc/hosts or inet_aton): whatever it answers, nothing may connect.
  _setEgressTestHooks({ resolve: null });
  try {
    for (const alias of ["localhost", "127.1", "2130706433", "0x7f000001"]) {
      c.connect(++id, alias, pE);
      const r = await c.waitClose(id, 8000);
      assert.ok([CLOSE_REASON.BLOCKED, CLOSE_REASON.UNREACHABLE, CLOSE_REASON.INVALID_INFO, CLOSE_REASON.CONNECT_TIMEOUT].includes(r), `${alias}: 0x${r.toString(16)}`);
    }
  } finally {
    hooks();
  }
  for (const v6 of ["::1", "[::1]", "fe80::1"]) {
    c.connect(++id, v6, 80);
    assert.equal(await c.waitClose(id), CLOSE_REASON.BLOCKED, v6);
  }
  assert.equal(echo.connections, before, "nothing reached the local server");
  c.end();
});

test("policy: DNS rebinding — each CONNECT is decided on what the name resolves to now, and the socket goes to that address", async () => {
  rebindCalls = 0;
  const c = await wisp(await mint());
  c.connect(1, "rebind.test", 7);   // → 1.2.3.4 (public)
  c.data(1, "first");
  await until(() => c.received(1).toString() === "first");
  c.connect(2, "rebind.test", pE);  // → 127.0.0.1 now
  assert.equal(await c.waitClose(2), CLOSE_REASON.BLOCKED);
  c.connect(3, "mixed.test", 7);    // [127.0.0.1, 1.2.3.4]: only the public one is used
  c.data(3, "m");
  await until(() => c.received(3).toString() === "m");
  c.end();
});

test("policy: a ticket allowlist is enforced, names only", async () => {
  const c = await wisp(await mint({ policy: { allow: ["echo.test"] } }));
  c.connect(1, "echo.test", 7);
  c.data(1, "ok");
  await until(() => c.received(1).toString() === "ok");
  c.connect(2, "other.test", 7);   // same public address, name not on the list
  assert.equal(await c.waitClose(2), CLOSE_REASON.BLOCKED);
  // With an allowlist an address dialled directly is refused, even the very
  // address and port echo.test just used: the ticket names hosts, an address names none.
  const before = echo.connections;
  c.connect(3, "1.2.3.4", 7);
  assert.equal(await c.waitClose(3), CLOSE_REASON.BLOCKED);
  c.connect(4, "1.2.3.9", 7);
  assert.equal(await c.waitClose(4), CLOSE_REASON.BLOCKED);
  assert.equal(echo.connections, before);
  c.end();
});

test("policy: port restriction from the ticket, and the operator's denied ports (25 by default)", async () => {
  const c = await wisp(await mint({ policy: { ports: [7] } }));
  c.connect(1, "echo.test", 7);
  c.data(1, "p");
  await until(() => c.received(1).toString() === "p");
  c.connect(2, "echo.test", 8);
  assert.equal(await c.waitClose(2), CLOSE_REASON.BLOCKED);
  c.end();
  const d = await wisp(await mint());
  d.connect(1, "echo.test", 25);
  assert.equal(await d.waitClose(1), CLOSE_REASON.BLOCKED);
  d.connect(2, "nonexistent.test", 7);
  assert.equal(await d.waitClose(2), CLOSE_REASON.UNREACHABLE);
  d.connect(3, "bad host!", 7);
  assert.equal(await d.waitClose(3), CLOSE_REASON.INVALID_INFO);
  d.connect(4, "echo.test", 0);
  assert.equal(await d.waitClose(4), CLOSE_REASON.INVALID_INFO);
  d.end();
});

// ── auth ─────────────────────────────────────────────────────────────────────
test("auth: no ticket, expired, wrong signature, foreign key", async () => {
  assert.equal((await rawUpgrade("/v1/egress/wisp/")).status, 401);
  const expired = mintTicket({ secret: SECRET, sub: "u1", ns: "", cid: "legacy", ttlSec: 60, limits: { streams: 1, up: 1, down: 1, life: 1, idle: 1 }, now: Date.now() - 61_000 }).ticket;
  const e = await rawUpgrade(`/v1/egress/wisp/?ticket=${expired}`);
  assert.deepEqual([e.status, e.json?.error?.code], [401, "ticket_expired"]);
  const good = await mint();
  const [h, p, s] = good.split(".");
  const i = Math.floor(s.length / 2);
  const tampered = `${h}.${p}.${s.slice(0, i)}${s[i] === "A" ? "B" : "A"}${s.slice(i + 1)}`;
  const t = await rawUpgrade(`/v1/egress/wisp/?ticket=${tampered}`);
  assert.deepEqual([t.status, t.json?.error?.code], [401, "ticket_bad_signature"]);
  const foreign = mintTicket({ secret: "another-secret-that-is-long-enough-000000", sub: "u1", ns: "", cid: "legacy", ttlSec: 60, limits: {} }).ticket;
  assert.equal((await rawUpgrade(`/v1/egress/wisp/?ticket=${foreign}`)).status, 401);
  // The untampered ticket still works: the refusals above did not consume it.
  assert.equal((await rawUpgrade(`/v1/egress/wisp/?ticket=${good}`)).status, 101);
});

test("auth: a ticket opens one session, once", async () => {
  const ticket = await mint();
  assert.equal((await rawUpgrade(`/v1/egress/wisp/?ticket=${ticket}`)).status, 101);
  const again = await rawUpgrade(`/v1/egress/wisp/?ticket=${ticket}`);
  assert.deepEqual([again.status, again.json?.error?.code], [401, "ticket_replayed"]);
});

test("auth: Origin must be on the allowlist; no Origin (not a browser) is allowed", async () => {
  const ticket = await mint();
  const bad = await rawUpgrade(`/v1/egress/wisp/?ticket=${ticket}`, { Origin: "https://evil.example" });
  assert.deepEqual([bad.status, bad.json?.error?.code], [403, "origin_not_allowed"]);
  assert.equal((await rawUpgrade(`/v1/egress/wisp/?ticket=${ticket}`, { Origin: "null" })).status, 403);
  const c = await wisp(ticket, { origin: ORIGIN });
  assert.equal(c.initial.type, PACKET.CONTINUE, "the allowed Origin opens (and the refused attempts did not use the ticket up)");
  c.end();
});

test("auth: a ticket minted for an origin opens only from exactly that origin", async () => {
  const ticket = await mint({ origin: ORIGIN });
  const claims = JSON.parse(Buffer.from(ticket.split(".")[1], "base64url").toString());
  assert.equal(claims.org, ORIGIN);
  // OTHER_ORIGIN is on EGRESS_PROXY_ALLOWED_ORIGINS: only the ticket's binding refuses it.
  const other = await rawUpgrade(`/v1/egress/wisp/?ticket=${ticket}`, { Origin: OTHER_ORIGIN });
  assert.deepEqual([other.status, other.json?.error?.code], [403, "origin_mismatch"]);
  const none = await rawUpgrade(`/v1/egress/wisp/?ticket=${ticket}`);
  assert.deepEqual([none.status, none.json?.error?.code], [403, "origin_mismatch"], "no Origin at all is refused too");
  const c = await wisp(ticket, { origin: ORIGIN });
  assert.equal(c.initial.type, PACKET.CONTINUE, "the bound origin opens it (the refusals did not use it up)");
  c.end();
  // Unbound tickets keep the old rule: any allowed origin, or none.
  const free = await mint();
  assert.equal((await rawUpgrade(`/v1/egress/wisp/?ticket=${free}`, { Origin: OTHER_ORIGIN })).status, 101);
});

test("upgrades on any other path are cut without an answer", async () => {
  assert.ok(matchRoute("GET", "/healthz"));
  for (const path of ["/healthz", "/v1/sandboxes", "/v1/egress/wisp/extra", "/v1/egress/tickets"]) {
    assert.equal((await rawUpgrade(path)).status, "destroyed", path);
  }
});

test("feature off: the ticket route and the WebSocket answer 501", async () => {
  const ticket = await mint();
  process.env.EGRESS_PROXY_ENABLED = "off";
  _resetEgressConfigForTests();
  try {
    const r = await post("/v1/egress/tickets", LEGACY, { user_id: "u1" });
    assert.deepEqual([r.status, r.json.error.code], [501, "egress_proxy_disabled"]);
    const u = await rawUpgrade(`/v1/egress/wisp/?ticket=${ticket}`);
    assert.deepEqual([u.status, u.json?.error?.code], [501, "egress_proxy_disabled"]);
    const caps = await (await fetch(`${BASE}/v1/capabilities`, { headers: { authorization: `Bearer ${LEGACY}` } })).json();
    assert.deepEqual(caps.egress_proxy, { enabled: false, url: null, reusable_tickets: false });
  } finally {
    process.env.EGRESS_PROXY_ENABLED = "on";
    _resetEgressConfigForTests();
  }
});

// ── reusable tickets ─────────────────────────────────────────────────────────
const reusableTicket = async (extra = {}, key = LEGACY) => {
  const r = await post("/v1/egress/tickets", key, { user_id: "u1", reusable: true, origin: ORIGIN, ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
};
const closedBy = async (c, ms = 3000) => { await until(() => c.closed, ms, "the WebSocket to close"); return c.closed; };

test("reusable: after a disconnect the SAME URL opens again, also past the first-connect deadline", async () => {
  const t = await reusableTicket({ ttl_sec: 2 });
  assert.equal(t.reusable, true);
  const until_ = Date.parse(t.reusable_until) - Date.now();
  assert.ok(until_ > 3_500_000 && until_ <= 3_600_000, `absolute end in ${until_} ms (max_session_sec)`);
  const a = await wisp(t.ticket, { origin: ORIGIN });
  a.connect(1, "echo.test", 7);
  a.data(1, "one");
  await until(() => a.received(1).toString() === "one");
  a.end();
  await closedBy(a);
  const right = await wisp(t.ticket, { origin: ORIGIN }); // at once, still inside exp: not a replay
  right.end();
  await closedBy(right);
  await sleep(2100); // exp (2 s) has passed: only the first open was bound by it
  const b = await wisp(t.ticket, { origin: ORIGIN });
  b.connect(1, "echo.test", 7);
  b.data(1, "two");
  await until(() => b.received(1).toString() === "two");
  b.end();
});

test("reusable: one session at a time; a second connection replaces the first", async () => {
  const t = await reusableTicket();
  const a = await wisp(t.ticket, { origin: ORIGIN });
  a.connect(1, "echo.test", 7);
  const b = await wisp(t.ticket, { origin: ORIGIN });
  const closed = await closedBy(a);
  assert.equal(closed.reason, "replaced");
  b.connect(1, "echo.test", 7);
  b.data(1, "b");
  await until(() => b.received(1).toString() === "b");
  // A third one (same user, cap 2) still opens: the replaced session no longer counts.
  const c = await wisp(t.ticket, { origin: ORIGIN });
  assert.equal((await closedBy(b)).reason, "replaced");
  c.end();
});

test("reusable: the byte limit counts across reconnects", async () => {
  const t = await reusableTicket({ limits: { max_bytes_up: 1000 } });
  const a = await wisp(t.ticket, { origin: ORIGIN });
  a.connect(1, "echo.test", 7);
  a.data(1, Buffer.alloc(600));
  await until(() => a.received(1).length === 600);
  a.end();
  await closedBy(a);
  const b = await wisp(t.ticket, { origin: ORIGIN });
  b.connect(1, "echo.test", 7);
  b.data(1, Buffer.alloc(600)); // 1200 for the ticket: over
  assert.equal(await b.waitClose(1), CLOSE_REASON.THROTTLED);
  assert.equal((await closedBy(b)).code, 1008);
  assert.equal(b.received(1).length, 0);
});

test("reusable: at the ticket's absolute end the session closes and reconnecting is refused", async () => {
  const t = await reusableTicket({ limits: { max_session_sec: 2 } });
  const first = await wisp(t.ticket, { origin: ORIGIN });
  first.end();
  await closedBy(first);
  await sleep(900);
  // Reopened ~1 s in: it must end at the TICKET's end (~1 s from now), not 2 s after this open.
  const a = await wisp(t.ticket, { origin: ORIGIN });
  const opened = Date.now();
  const closed = await closedBy(a, 4000);
  assert.ok(Date.now() - opened < 1600, `closed ${Date.now() - opened} ms after the reopen`);
  assert.deepEqual([closed.code, closed.reason], [1008, "session_expired"]);
  const again = await rawUpgrade(`/v1/egress/wisp/?ticket=${t.ticket}`, { Origin: ORIGIN });
  assert.deepEqual([again.status, again.json?.error?.code], [401, "ticket_expired"]);
});

test("reusable: never opened before its first-connect deadline is refused; after a restart a used one still opens", async () => {
  const unused = await reusableTicket({ ttl_sec: 1 });
  const used = await reusableTicket({ ttl_sec: 1 });
  const a = await wisp(used.ticket, { origin: ORIGIN });
  a.end();
  await closedBy(a);
  await sleep(1100);
  const r = await rawUpgrade(`/v1/egress/wisp/?ticket=${unused.ticket}`, { Origin: ORIGIN });
  assert.deepEqual([r.status, r.json?.error?.code], [401, "ticket_expired"], "this process minted it and never saw it opened");
  _resetEgressForTests({ restart: true }); // memory gone, as after a restart
  const b = await wisp(used.ticket, { origin: ORIGIN });
  assert.equal(b.initial.type, PACKET.CONTINUE, "signature + absolute lifetime are enough");
  b.end();
});

test("revoke: the open session is closed and reconnecting is refused; a namespaced caller only reaches its own", async () => {
  assert.ok(matchRoute("DELETE", "/v1/egress/tickets/abcdefghijklmnopqrstuv"));
  const t = await reusableTicket();
  const a = await wisp(t.ticket, { origin: ORIGIN });
  const del = async (jti, key) => {
    const res = await fetch(`${BASE}/v1/egress/tickets/${jti}`, { method: "DELETE", headers: { authorization: `Bearer ${key}` } });
    return { status: res.status, json: await res.json() };
  };
  const r = await del(t.jti, LEGACY);
  assert.deepEqual(r, { status: 200, json: { jti: t.jti, revoked: true, closed_sessions: 1 } });
  const closed = await closedBy(a);
  assert.deepEqual([closed.code, closed.reason], [1008, "revoked"]);
  const again = await rawUpgrade(`/v1/egress/wisp/?ticket=${t.ticket}`, { Origin: ORIGIN });
  assert.deepEqual([again.status, again.json?.error?.code], [401, "ticket_revoked"]);
  assert.equal((await del("not a jti!", LEGACY)).status, 400);

  const s = await reusableTicket({}, STUDIO_KEY);
  const sa = await wisp(s.ticket, { origin: ORIGIN });
  const foreign = await del(s.jti, OTHER_KEY);
  assert.deepEqual(foreign, { status: 200, json: { jti: s.jti, revoked: true, closed_sessions: 0 } }, "the same answer, and nothing touched");
  await sleep(100);
  assert.equal(sa.closed, null, "another caller cannot close studio's session");
  sa.end();
  await closedBy(sa);
  const sb = await wisp(s.ticket, { origin: ORIGIN });
  assert.deepEqual((await del(s.jti, STUDIO_KEY)).json.closed_sessions, 1);
  await closedBy(sb);
});

// ── limits ───────────────────────────────────────────────────────────────────
test("limits: streams per session", async () => {
  const c = await wisp(await mint({ limits: { max_streams: 2 } }));
  c.connect(1, "echo.test", 7);
  c.connect(2, "echo.test", 7);
  c.connect(3, "echo.test", 7);
  assert.equal(await c.waitClose(3), CLOSE_REASON.THROTTLED);
  c.data(2, "still fine");
  await until(() => c.received(2).toString() === "still fine");
  c.end();
});

test("limits: bytes each way close the session", async () => {
  const c = await wisp(await mint({ limits: { max_bytes_up: 1000 } }));
  c.connect(1, "echo.test", 7);
  c.data(1, Buffer.alloc(600));
  await until(() => c.received(1).length === 600);
  c.data(1, Buffer.alloc(600));
  assert.equal(await c.waitClose(1), CLOSE_REASON.THROTTLED);
  await until(() => c.closed, 3000, "the WebSocket to close");
  assert.equal(c.closed.code, 1008);
  assert.equal(c.received(1).length, 600, "the packet over the limit was not forwarded");

  const d = await wisp(await mint({ limits: { max_bytes_down: 3 } }));
  d.connect(1, "talk.test", 7);
  await until(() => d.closed, 3000, "the WebSocket to close");
  assert.equal(d.closed.code, 1008);
  assert.equal(d.received(1).length, 0);
});

test("limits: idle timeout and connect timeout", async () => {
  const c = await wisp(await mint({ limits: { idle_timeout_sec: 1 } }));
  c.connect(1, "hang.test", 7); // never resolves: the connect timeout (1 s here) answers 0x43
  assert.equal(await c.waitClose(1, 3000), CLOSE_REASON.CONNECT_TIMEOUT);
  await until(() => c.closed, 4000, "the idle timeout");
  assert.equal(c.closed.code, 1008);
  assert.equal(c.closed.reason, "idle_timeout");
});

test("limits: sessions per user, per caller namespace", async () => {
  const a = await wisp(await mint());
  const b = await wisp(await mint());
  const third = await mint();
  const r = await rawUpgrade(`/v1/egress/wisp/?ticket=${third}`);
  assert.deepEqual([r.status, r.json?.error?.code], [429, "egress_user_session_cap"]);
  const s = await wisp(await mint({}, STUDIO_KEY)); // studio's "u1" is another user
  s.end();
  a.end();
  await until(() => a.closed);
  await sleep(50);
  const c = await wisp(third); // the refused ticket is still good
  for (const x of [b, c]) x.end();
});

test("metrics: the operator sees decisions by closed labels", async () => {
  const c = await wisp(await mint());
  c.connect(1, "loop.test", pE);
  await c.waitClose(1);
  c.end();
  const res = await fetch(`${BASE}/metrics`, { headers: { authorization: `Bearer ${LEGACY}` } });
  const text = await res.text();
  assert.match(text, /egress_connects_total\{caller="legacy",decision="blocked_private"\} \d+/);
  assert.match(text, /egress_upgrades_total\{caller="legacy",outcome="accepted"\} \d+/);
  assert.match(text, /egress_bytes_total\{caller="legacy",direction="up"\} \d+/);
  assert.doesNotMatch(text, /loop\.test|127\.0\.0\.1|u1/, "no host, address or user in a label");
  const pub = await (await fetch(`${BASE}/metrics`)).text();
  assert.doesNotMatch(pub, /egress_/, "not on the public view");
});

test("the client SDK: mintEgressTicket as a namespaced caller, then its wisp_url opens a session", async () => {
  const { createCacClient } = await import("../../../../packages/cac-client/src/index.mjs");
  const cac = createCacClient({ baseUrl: BASE, key: STUDIO_KEY });
  const t = await cac.forUser("u9").mintEgressTicket({ allow: ["echo.test"], ports: [7], limits: { max_streams: 2 }, origin: ORIGIN });
  assert.equal(t.origin, ORIGIN);
  assert.equal(t.url, PUBLIC_URL);
  assert.equal(t.wisp_url, `${PUBLIC_URL}?ticket=${t.ticket}`);
  assert.deepEqual(t.policy, { allow: ["echo.test"], ports: [7] });
  assert.equal(t.session.max_streams, 2);
  const c = await wisp(t.ticket, { origin: ORIGIN }); // the public URL is not this test server; same ticket, local address
  c.connect(1, "echo.test", 7);
  c.data(1, "sdk");
  await until(() => c.received(1).toString() === "sdk");
  c.end();
  const r = await cac.forUser("u9").mintEgressTicket({ origin: ORIGIN, reusable: true });
  assert.equal(r.reusable, true);
  const live = await wisp(r.ticket, { origin: ORIGIN });
  assert.deepEqual(await cac.revokeEgressTicket(r.jti), { jti: r.jti, revoked: true, closed_sessions: 1 });
  await until(() => live.closed, 3000, "the revoked session to close");
});

// ── the real client ──────────────────────────────────────────────────────────
let unkernel = null;
try { unkernel = await import("unkernel"); } catch { unkernel = null; }
const noUnkernel = unkernel?.wispBackend ? false : "unkernel is not installed (runtime/node_modules); the interop test needs its wispBackend";

test("interop: unkernel's own wispBackend talks to this proxy", { skip: noUnkernel }, async () => {
  // An allowlist ticket: the proxy refuses every IP literal under an allowlist,
  // so the echo below working PROVES unkernel put the NAME (not its 198.18.x.y
  // placeholder) into CONNECT.
  const backend = unkernel.wispBackend(`${WS}/v1/egress/wisp/?ticket=${await mint({ policy: { allow: ["echo.test", "loop.test"] } })}`);
  try {
    const run = (host) => new Promise((resolve) => {
      let got = "";
      const conn = backend.connect({ host, port: 7 }, {
        onConnect() { conn.write(new TextEncoder().encode("from unkernel")); },
        onData(u8) { got += Buffer.from(u8).toString(); if (got === "from unkernel") { conn.destroy(); resolve({ got }); } },
        onDrain() {}, onEnd() {},
        onClose(err) { resolve({ got, err: err?.message ?? null }); },
      });
    });
    // unkernel resolves names to placeholder addresses and sends the NAME in CONNECT.
    const [echoIp] = await backend.lookup("echo.test");
    assert.match(echoIp, /^198\.(18|19)\./, "unkernel's own placeholder, not a real address");
    assert.deepEqual(await run(echoIp), { got: "from unkernel" });
    // A guest dialling an address itself: unkernel sends the address, and it is refused here.
    assert.match((await run("1.2.3.4")).err, /blocked by the proxy/);
    const [loopIp] = await backend.lookup("loop.test");
    const refused = await run(loopIp);
    assert.match(refused.err, /blocked by the proxy/);
  } finally {
    backend.close();
  }
});

test("interop: unkernel reconnects by itself after the server closed its session (reusable ticket)", { skip: noUnkernel }, async () => {
  _resetMetricsForTests(); // the counters below start from this test
  const t = await reusableTicket({ limits: { idle_timeout_sec: 1 } });
  const backend = unkernel.wispBackend(`${WS}/v1/egress/wisp/?ticket=${t.ticket}`, { headers: { origin: ORIGIN } });
  try {
    const run = (host, msg) => new Promise((resolve) => {
      let got = "";
      const conn = backend.connect({ host, port: 7 }, {
        onConnect() { conn.write(new TextEncoder().encode(msg)); },
        onData(u8) { got += Buffer.from(u8).toString(); if (got === msg) { conn.destroy(); resolve({ got }); } },
        onDrain() {}, onEnd() {},
        onClose(err) { resolve({ got, err: err?.message ?? null }); },
      });
    });
    const [ip] = await backend.lookup("echo.test");
    assert.deepEqual(await run(ip, "before"), { got: "before" });
    const opened = egressCounter("upgrades", "legacy", "accepted");
    await until(() => egressCounter("closes", "legacy", "idle_timeout") > 0, 4000, "the server to close the idle session");
    await sleep(100);
    assert.deepEqual(await run(ip, "after"), { got: "after" }, "the next connect reopened the same URL");
    assert.equal(egressCounter("upgrades", "legacy", "accepted"), opened + 1, "through a new WebSocket");
  } finally {
    backend.close();
  }
});

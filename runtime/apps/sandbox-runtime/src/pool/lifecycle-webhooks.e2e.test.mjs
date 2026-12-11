/**
 * pool/lifecycle-webhooks.e2e.test.mjs — lifecycle events reach the caller
 * they belong to, and no one else (contract 1.1).
 *
 * Three real HTTP receivers: the global SANDBOX_LIFECYCLE_CALLBACK_URL
 * (copilot-v2's), Studio's webhook and another caller's. Events go in through
 * emitLifecycleEvent and, at the end, through the real server's allocate, and
 * every receiver's inbox is checked in BOTH directions: the right one got it,
 * the others did not.
 */
import { createHash, createHmac } from "node:crypto";
import http from "node:http";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const STUDIO_KEY = "studio-webhook-e2e-key";
const OTHER_KEY = "other-webhook-e2e-key";
const QUIET_KEY = "quiet-webhook-e2e-key";
const STUDIO_SECRET = "studio-webhook-secret-0123456789";
const OTHER_SECRET = "other-webhook-secret-0123456789";

function receiver() {
  const inbox = [];
  let respond = (_req, res) => { res.writeHead(204); res.end(); };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      inbox.push({ url: req.url, headers: req.headers, raw: Buffer.concat(chunks).toString("utf8") });
      respond(req, res);
    });
  });
  return {
    inbox, server,
    setResponder(fn) { respond = fn; },
    listen: () => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`))),
  };
}

const globalRx = receiver();
const studioRx = receiver();
const otherRx = receiver();
const globalUrl = await globalRx.listen();
const studioUrl = await studioRx.listen();
const otherUrl = await otherRx.listen();

process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "legacy-webhook-e2e-token";
process.env.SANDBOX_ENFORCE_OWNERSHIP = "";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_LIFECYCLE_CALLBACK_URL = `${globalUrl}/api/sandbox-lifecycle`;
process.env.SANDBOX_LIFECYCLE_CALLBACK_TOKEN = "global-callback-token";
process.env.CAC_WEBHOOK_ALLOW_HTTP = "1";
process.env.CAC_WH_STUDIO = STUDIO_SECRET;
process.env.CAC_WH_OTHER = OTHER_SECRET;
process.env.CAC_CALLERS = JSON.stringify([
  // The query string stands in for a token someone put in a URL: it must never reach a log.
  { id: "studio", namespace: "studio", key_sha256: sha(STUDIO_KEY), webhook: { url: `${studioUrl}/hooks/cac?t=QUERY-MUST-NOT-BE-LOGGED`, secret_env: "CAC_WH_STUDIO" } },
  { id: "other", namespace: "other", key_sha256: sha(OTHER_KEY), webhook: { url: `${otherUrl}/hooks`, secret_env: "CAC_WH_OTHER" } },
  { id: "quiet", namespace: "quiet", key_sha256: sha(QUIET_KEY) },
]);

import test, { after } from "node:test";
import assert from "node:assert/strict";

const { emitLifecycleEvent, deliverCallerWebhook } = await import("./lifecycle-telemetry.mjs");
const { loadCallers } = await import("../shared/callers.mjs");

after(() => {
  for (const rx of [globalRx, studioRx, otherRx]) rx.server.close();
});

async function until(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return pred();
}
/** Long enough for a delivery that WAS going to happen to have happened (they are local and immediate). */
const settle = () => new Promise((r) => setTimeout(r, 300));
const counts = () => [globalRx.inbox.length, studioRx.inbox.length, otherRx.inbox.length];

function verify(entry, secret) {
  const ts = entry.headers["x-cac-timestamp"];
  const expected = `sha256=${createHmac("sha256", secret).update(`${ts}.${entry.raw}`).digest("hex")}`;
  return entry.headers["x-cac-signature"] === expected;
}

test("an un-namespaced sandbox's event goes to the global callback, exactly as before, and to no caller", async () => {
  const before = counts();
  emitLifecycleEvent("sbx-legacy-1", "start", { userId: "u1", sessionId: "s1", workspaceMode: "user", workspaceOwner: "user:u1" });
  assert.ok(await until(() => globalRx.inbox.length === before[0] + 1), "the global callback got it");
  const got = globalRx.inbox.at(-1);
  // Byte for byte what copilot-v2 has always received.
  assert.equal(got.raw, JSON.stringify({
    sandboxId: "sbx-legacy-1", event: "start", userId: "u1", sessionId: "s1", workspaceMode: "user",
    workspaceOwner: "user:u1", durationMs: null, reason: null, tools: null,
  }));
  assert.equal(got.url, "/api/sandbox-lifecycle");
  assert.equal(got.headers.authorization, "Bearer global-callback-token");
  assert.equal(got.headers["x-cac-signature"], undefined, "the legacy callback is not re-signed");
  await settle();
  assert.deepEqual(counts().slice(1), before.slice(1), "no caller webhook got a legacy event");
});

test("a namespaced sandbox's event goes to that caller's webhook only, stripped and signed", async () => {
  const before = counts();
  const t0 = Math.floor(Date.now() / 1000);
  emitLifecycleEvent("sbx-studio-1", "close", {
    userId: "studio--u1", sessionId: "studio--s1", workspaceMode: "user", workspaceOwner: "group:studio--g1",
    durationMs: 1234, reason: "released",
  });
  assert.ok(await until(() => studioRx.inbox.length === before[1] + 1), "studio's webhook got it");
  const got = studioRx.inbox.at(-1);
  assert.equal(got.url, "/hooks/cac?t=QUERY-MUST-NOT-BE-LOGGED");
  assert.deepEqual(JSON.parse(got.raw), {
    sandboxId: "sbx-studio-1", event: "close", userId: "u1", sessionId: "s1", workspaceMode: "user",
    workspaceOwner: "group:g1", durationMs: 1234, reason: "released", tools: null,
  });
  assert.doesNotMatch(got.raw, /studio--/, "no namespace prefix leaves the service");
  assert.equal(got.headers["x-cac-event"], "close");
  assert.match(got.headers["x-cac-delivery"], /^[0-9a-f-]{36}$/);
  assert.ok(Math.abs(Number(got.headers["x-cac-timestamp"]) - t0) <= 5, "timestamp is unix seconds, now");
  assert.ok(verify(got, STUDIO_SECRET), "signature verifies with studio's secret");
  assert.ok(!verify(got, OTHER_SECRET), "and not with another caller's");
  assert.equal(got.headers.authorization, undefined, "no bearer token goes to a caller webhook");
  await settle();
  assert.equal(globalRx.inbox.length, before[0], "the global callback (copilot-v2's) never sees a namespaced sandbox");
  assert.equal(otherRx.inbox.length, before[2], "another caller never sees it");
});

test("a caller without a webhook gets nothing, and its events do not fall back to the global callback", async () => {
  const before = counts();
  emitLifecycleEvent("sbx-quiet-1", "start", { userId: "quiet--u1", sessionId: "quiet--s1" });
  await settle();
  assert.deepEqual(counts(), before);
});

test("delivery retries 5xx and network errors a bounded number of times, never a 4xx, and logs no query string or secret", async () => {
  const [studio] = loadCallers().filter((c) => c.id === "studio");
  const lines = [];
  const orig = { log: console.log, error: console.error };
  console.log = (l) => lines.push(String(l));
  console.error = (l) => lines.push(String(l));
  try {
    const seen = [];
    const flaky = async (url, init) => {
      seen.push(init.headers);
      if (seen.length < 3) return new Response("no", { status: 503 });
      return new Response(null, { status: 204 });
    };
    const ok = await deliverCallerWebhook(studio, "start", { sandboxId: "x" }, { fetchImpl: flaky, sleep: async () => {} });
    assert.deepEqual({ delivered: ok.delivered, attempts: ok.attempts }, { delivered: true, attempts: 3 });
    assert.equal(new Set(seen.map((h) => h["x-cac-delivery"])).size, 1, "one delivery id across retries");

    let calls = 0;
    const refused = await deliverCallerWebhook(studio, "start", { sandboxId: "x" }, { fetchImpl: async () => { calls += 1; return new Response("bad", { status: 400 }); }, sleep: async () => {} });
    assert.deepEqual({ delivered: refused.delivered, attempts: refused.attempts, calls }, { delivered: false, attempts: 1, calls: 1 });

    let tries = 0;
    const down = await deliverCallerWebhook(studio, "start", { sandboxId: "x" }, {
      fetchImpl: async (url) => { tries += 1; throw new TypeError(`fetch failed for ${url}`); }, sleep: async () => {},
    });
    assert.deepEqual({ delivered: down.delivered, attempts: down.attempts, tries }, { delivered: false, attempts: 3, tries: 3 });
  } finally {
    console.log = orig.log;
    console.error = orig.error;
  }
  const text = lines.join("\n");
  assert.match(text, /lifecycle\.webhook_failed/, "failures are logged");
  assert.match(text, /lifecycle\.webhook_gave_up/);
  assert.doesNotMatch(text, /QUERY-MUST-NOT-BE-LOGGED/, "no query string in any log line");
  assert.doesNotMatch(text, new RegExp(STUDIO_SECRET), "no secret in any log line");
});

test("emitting never blocks: it returns before any delivery happens", () => {
  studioRx.setResponder(() => { /* never answers */ });
  try {
    const t = Date.now();
    const r = emitLifecycleEvent("sbx-studio-slow", "active", { userId: "studio--u2" });
    assert.equal(r, undefined, "nothing to await");
    assert.ok(Date.now() - t < 50);
  } finally {
    studioRx.setResponder((_req, res) => { res.writeHead(204); res.end(); });
  }
});

test("through the real server: each caller's allocation is reported to it alone", async () => {
  const cube = await import("../cube/index.mjs");
  cube.setBackend({
    createSandbox: async () => {
      const sandboxId = `sbx-${Math.random().toString(36).slice(2, 10)}`;
      return { sandboxId, workspaceId: `ws-${sandboxId}`, workspaceDir: "/tmp/cac-e2e" };
    },
    destroySandbox: async () => undefined,
  });
  const { server } = await import("../server.mjs");
  server.listen(0, "127.0.0.1");
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const alloc = (key, user) => fetch(`${base}/v1/sandboxes`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "x-sandbox-user-id": user, "content-type": "application/json" },
      body: JSON.stringify({ user_id: user, session_id: `sess-${user}` }),
    }).then(async (r) => ({ status: r.status, json: await r.json() }));
    const s = await alloc(STUDIO_KEY, "u7");
    const l = await alloc("legacy-webhook-e2e-token", "u7");
    assert.equal(s.status, 200);
    assert.equal(l.status, 200);
    const fromStudio = (rx) => rx.inbox.map((e) => JSON.parse(e.raw)).filter((p) => p.sandboxId === s.json.sandbox_id);
    const fromLegacy = (rx) => rx.inbox.map((e) => JSON.parse(e.raw)).filter((p) => p.sandboxId === l.json.sandbox_id);
    assert.ok(await until(() => fromStudio(studioRx).length >= 1 && fromLegacy(globalRx).length >= 1));
    assert.deepEqual(fromStudio(studioRx).map((p) => [p.event, p.userId, p.sessionId]), [["start", "u7", "sess-u7"]]);
    assert.deepEqual(fromLegacy(globalRx).map((p) => [p.event, p.userId, p.sessionId]), [["start", "u7", "sess-u7"]]);
    await settle();
    assert.equal(fromStudio(globalRx).length, 0, "copilot-v2's callback never got Studio's sandbox");
    assert.equal(fromLegacy(studioRx).length, 0, "Studio never got copilot-v2's sandbox");
    assert.equal(fromStudio(otherRx).length + fromLegacy(otherRx).length, 0, "the third caller got neither");
  } finally {
    server.close();
  }
});

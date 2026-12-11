/**
 * cube/runtime-seam.e2e.test.mjs — named runtimes, end to end (contract 1.1).
 *
 * The real server and pool; runtimes registered through cube/index.mjs
 * registerRuntime exactly as any additional backend would be. Proves: allocation on a
 * named runtime, exec routed to that runtime's backend, capacity fallback (and
 * NO fallback on any other error), the reuse rules, and the refusals.
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const STUDIO_KEY = "studio-runtime-e2e-key";
const PLAIN_KEY = "plain-runtime-e2e-key";
const NODEFAULT_KEY = "nodefault-runtime-e2e-key";

process.env.SANDBOX_MODE = "cube"; // the deployment default runtime is therefore named "cube"
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "legacy-runtime-e2e-token";
process.env.SANDBOX_ENFORCE_OWNERSHIP = "";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.CAC_CALLERS = JSON.stringify([
  { id: "studio", namespace: "studio", key_sha256: sha(STUDIO_KEY), runtimes: ["cube", "fakevm"] },
  { id: "plain", namespace: "plain", key_sha256: sha(PLAIN_KEY) },
  { id: "nodefault", namespace: "nodefault", key_sha256: sha(NODEFAULT_KEY), runtimes: ["fakevm"] },
]);

import test, { after } from "node:test";
import assert from "node:assert/strict";

const cube = await import("./index.mjs");
const { SandboxError } = await import("../shared/error.mjs");

/** A backend that records what it was asked and answers exec with `echo`. */
function fakeBackend(name, { createError = null } = {}) {
  const created = [];
  const execs = [];
  return {
    name, created, execs,
    createSandbox: async ({ userId, sessionId, resourceQuota }) => {
      if (createError) throw createError();
      const sandboxId = `${name}-${Math.random().toString(36).slice(2, 10)}`;
      created.push({ sandboxId, userId, sessionId, resourceQuota });
      return { sandboxId, workspaceId: `ws-${sandboxId}`, workspaceDir: "/tmp/cac-e2e" };
    },
    destroySandbox: async () => undefined,
    execProcess: async (sandboxId, { command }) => {
      execs.push({ sandboxId, command });
      const h = new EventEmitter();
      h.cancel = () => {};
      setTimeout(() => {
        const m = /^echo (.*)$/.exec(command || "");
        if (m) h.emit("stdout", Buffer.from(`${name}:${m[1]}\n`));
        h.emit("exit", { code: 0 });
      }, 5);
      return h;
    },
  };
}

const defaultBe = fakeBackend("cube");
const fake = fakeBackend("fakevm");
const full = fakeBackend("fullvm", { createError: () => new SandboxError("runtime_capacity", "fullvm is full", 503, { reason: "runtime_capacity" }) });
const broken = fakeBackend("brokenvm", { createError: () => new Error("boom") });
let downAvailable = false;
cube.setBackend(defaultBe);
let fakeCreates = 0;
cube.registerRuntime("fakevm", { create: () => { fakeCreates += 1; return fake; }, status: () => ({ available: true }) });
cube.registerRuntime("fullvm", { create: () => full, status: () => ({ available: true }) });
cube.registerRuntime("brokenvm", { create: () => broken, status: () => ({ available: true }) });
cube.registerRuntime("downvm", { create: () => fakeBackend("downvm"), status: () => ({ available: downAvailable, reason: "kvm not present" }) });

const { server, matchRoute } = await import("../server.mjs");
server.listen(0, "127.0.0.1");
const base = await new Promise((resolve) => {
  if (server.listening) return resolve(`http://127.0.0.1:${server.address().port}`);
  server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
});
after(() => {
  server.close();
  for (const n of ["fakevm", "fullvm", "brokenvm", "downvm"]) cube.unregisterRuntime(n);
});

const LEGACY = process.env.SANDBOX_INTERNAL_TOKEN;
const as = (key, user) => ({ authorization: `Bearer ${key}`, ...(user ? { "x-sandbox-user-id": user } : {}), "content-type": "application/json" });
async function call(method, path, headers, body) {
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}
const allocate = (key, user, session, extra = {}) => call("POST", "/v1/sandboxes", as(key, user), { user_id: user, session_id: session, ...extra });

// Every refusal below is a refusal of a route that exists.
assert.ok(matchRoute("POST", "/v1/sandboxes"));
assert.ok(matchRoute("GET", "/v1/capabilities"));

test("the registry: the default runtime first, then each registered one with its status", () => {
  const list = cube.listRuntimes();
  assert.deepEqual(list[0], { name: "cube", default: true, available: true, reason: null });
  assert.deepEqual(list.find((r) => r.name === "downvm"), { name: "downvm", default: false, available: false, reason: "kvm not present" });
  assert.throws(() => cube.registerRuntime("fakevm", { create: () => fake, status: () => ({ available: true }) }), /already registered/);
  assert.throws(() => cube.registerRuntime("cube", { create: () => fake, status: () => ({ available: true }) }), /deployment default/);
  assert.throws(() => cube.registerRuntime("relay", { create: () => fake, status: () => ({ available: true }) }), /reserved/);
  assert.throws(() => cube.registerRuntime("Bad Name", { create: () => fake, status: () => ({ available: true }) }), /must match/);
  assert.throws(() => cube.backendForRuntime("nope"), (e) => e.status === 400 && e.code === "runtime_unknown");
  assert.throws(() => cube.backendForRuntime("downvm"), (e) => e.status === 503 && e.code === "runtime_unavailable" && e.details.runtime_reason === "kvm not present");
  // create() is synchronous by contract; a Promise is refused by name, not as "no backend".
  cube.registerRuntime("asyncvm", { create: async () => fake, status: () => ({ available: true }) });
  try {
    assert.throws(() => cube.backendForRuntime("asyncvm"), (e) => e.code === "runtime_unavailable" && /returned a Promise/.test(e.message));
  } finally {
    cube.unregisterRuntime("asyncvm");
  }
});

test("no runtime = the deployment default, as before, and the reply says so", async () => {
  const r = await allocate(LEGACY, "u0", "s-default");
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.runtime, "cube");
  assert.ok(defaultBe.created.some((c) => c.sandboxId === r.json.sandbox_id));
});

test("allocate on a named runtime: created there, exec routed there, reported everywhere", async () => {
  const r = await allocate(LEGACY, "u1", "s-fake", { runtime: "fakevm" });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.runtime, "fakevm");
  const id = r.json.sandbox_id;
  assert.ok(fake.created.some((c) => c.sandboxId === id), "the fakevm backend created it");
  assert.ok(!defaultBe.created.some((c) => c.sandboxId === id));

  const ex = await call("POST", `/v1/sandboxes/${id}/exec`, as(LEGACY, "u1"), { kind: "bash", payload: { command: "echo hi" } });
  assert.equal(ex.status, 202, ex.text);
  const stream = await fetch(`${base}/v1/sandboxes/${id}/exec/${ex.json.exec_id}/stream`, { headers: as(LEGACY, "u1") });
  const sse = await stream.text();
  assert.match(sse, /fakevm:hi/, "the command ran on the fakevm backend");
  assert.match(sse, /event: exit/);
  assert.ok(fake.execs.some((e) => e.sandboxId === id && e.command === "echo hi"));
  assert.ok(!defaultBe.execs.some((e) => e.sandboxId === id), "never on the default backend");

  const list = await call("GET", "/v1/sandboxes", as(LEGACY, "u1"));
  assert.equal(list.json.items.find((i) => i.sandbox_id === id)?.runtime, "fakevm");
  const bySession = await call("GET", "/v1/sessions/s-fake/sandbox", as(LEGACY, "u1"));
  assert.equal(bySession.json.runtime, "fakevm");
  assert.equal(fakeCreates, 1, "create() ran once, lazily");
});

test("capacity refusal → the next runtime_fallback; the reply names the runtime actually used", async () => {
  const r = await allocate(LEGACY, "u2", "s-fall", { runtime: "fullvm", runtime_fallback: ["fakevm"] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.runtime, "fakevm");
  downAvailable = false;
  const d = await allocate(LEGACY, "u3", "s-down", { runtime: "downvm", runtime_fallback: ["fakevm"] });
  assert.equal(d.status, 200, d.text);
  assert.equal(d.json.runtime, "fakevm", "an unavailable runtime is a capacity refusal too");
  const only = await allocate(LEGACY, "u4", "s-full", { runtime: "fullvm" });
  assert.equal(only.status, 503, "no fallback given: the capacity refusal is the answer");
  assert.equal(only.json.error.code, "runtime_capacity");
});

test("any other error is the answer: no fallback", async () => {
  const before = fake.created.length;
  const r = await allocate(LEGACY, "u5", "s-broken", { runtime: "brokenvm", runtime_fallback: ["fakevm"] });
  assert.equal(r.status, 500, r.text);
  assert.equal(fake.created.length, before, "fakevm was not tried");
});

test("reuse: only a sandbox on a runtime the request accepts", async () => {
  const a = await allocate(LEGACY, "u6", "s-reuse", { runtime: "fakevm" });
  assert.equal(a.status, 200, a.text);
  const again = await allocate(LEGACY, "u6", "s-reuse", { runtime: "fakevm" });
  assert.equal(again.json.reconnect, true);
  assert.equal(again.json.sandbox_id, a.json.sandbox_id);
  const viaFallback = await allocate(LEGACY, "u6", "s-reuse", { runtime: "fullvm", runtime_fallback: ["fakevm"] });
  assert.equal(viaFallback.json.reconnect, true, "a fallback runtime is an accepted runtime");
  assert.equal(viaFallback.json.sandbox_id, a.json.sandbox_id);
  const plain = await allocate(LEGACY, "u6", "s-reuse");
  assert.equal(plain.status, 200, plain.text);
  assert.equal(plain.json.reconnect, false, "a request without runtime is never handed a non-default sandbox");
  assert.notEqual(plain.json.sandbox_id, a.json.sandbox_id);
  assert.equal(plain.json.runtime, "cube");
});

test("refusals: runtime with machine, unknown runtime, malformed runtime", async () => {
  const m = await allocate(LEGACY, "u7", "s-m", { runtime: "fakevm", machine: { id: "m1", kind: "ssh" } });
  assert.equal(m.status, 400, m.text);
  assert.equal(m.json.error.details.reason, "runtime_with_machine");
  const u = await allocate(LEGACY, "u7", "s-u", { runtime: "nosuch" });
  assert.equal(u.status, 400, u.text);
  assert.equal(u.json.error.code, "runtime_unknown");
  const f = await allocate(LEGACY, "u7", "s-f", { runtime_fallback: ["nosuch"] });
  assert.equal(f.json.error.code, "runtime_unknown");
  for (const bad of [{ runtime: 7 }, { runtime: "Fake VM" }, { runtime_fallback: "fakevm" }, { runtime: "fakevm", runtime_fallback: ["fakevm"] }]) {
    const r = await allocate(LEGACY, "u7", "s-bad", bad);
    assert.equal(r.status, 400, `${JSON.stringify(bad)}: ${r.text}`);
  }
});

test("namespaced callers: only the runtimes they are configured for", async () => {
  const ok = await allocate(STUDIO_KEY, "u1", "s1", { runtime: "fakevm" });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.runtime, "fakevm");
  const no = await allocate(STUDIO_KEY, "u1", "s2", { runtime: "fullvm" });
  assert.equal(no.status, 403, no.text);
  assert.equal(no.json.error.details.reason, "runtime_not_allowed");
  const noFallback = await allocate(STUDIO_KEY, "u1", "s3", { runtime: "fakevm", runtime_fallback: ["brokenvm"] });
  assert.equal(noFallback.status, 403, "a fallback outside the list is refused too");
  // Without a runtimes list: the deployment default only.
  assert.equal((await allocate(PLAIN_KEY, "u1", "s1")).status, 200);
  const plainNamed = await allocate(PLAIN_KEY, "u1", "s2", { runtime: "fakevm" });
  assert.equal(plainNamed.status, 403, plainNamed.text);
  // A list without the default: omitting runtime asks for the default, which it may not use.
  const wo = await allocate(NODEFAULT_KEY, "u1", "s1");
  assert.equal(wo.status, 403, wo.text);
  assert.equal((await allocate(NODEFAULT_KEY, "u1", "s1", { runtime: "fakevm" })).status, 200);
});

test("/v1/capabilities lists the runtimes each caller may use", async () => {
  const legacy = await call("GET", "/v1/capabilities", as(LEGACY));
  // The default first, then the ones this file registered, in registration order; an
  // unavailable one is still listed, with why.
  assert.deepEqual(legacy.json.runtimes.map((r) => r.name), ["cube", "fakevm", "fullvm", "brokenvm", "downvm"]);
  assert.deepEqual(legacy.json.runtimes.find((r) => r.name === "downvm"), { name: "downvm", default: false, available: false, reason: "kvm not present" });
  assert.equal(legacy.json.features.runtime_selection, true);
  const studio = await call("GET", "/v1/capabilities", as(STUDIO_KEY));
  assert.deepEqual(studio.json.runtimes.map((r) => r.name), ["cube", "fakevm"]);
  const plain = await call("GET", "/v1/capabilities", as(PLAIN_KEY));
  assert.deepEqual(plain.json.runtimes.map((r) => r.name), ["cube"]);
  assert.equal(plain.json.features.runtime_selection, false);
});

test("boot: a caller allowed a runtime nobody registered is a boot error, not 'this caller can use nothing'", async () => {
  const { assertCallerRegistry } = await import("../server.mjs");
  assert.doesNotThrow(() => assertCallerRegistry());
  cube.unregisterRuntime("fakevm");
  try {
    assert.throws(() => assertCallerRegistry(), /caller "studio" lists runtime "fakevm", which is not registered/);
  } finally {
    cube.registerRuntime("fakevm", { create: () => { fakeCreates += 1; return fake; }, status: () => ({ available: true }) });
  }
});

test("resetBackend drops created runtime backends but keeps the registrations", async () => {
  assert.equal((await allocate(LEGACY, "u8", "s-before-reset", { runtime: "fakevm" })).status, 200);
  const createdBefore = fakeCreates;
  assert.equal((await allocate(LEGACY, "u8", "s-before-reset-2", { runtime: "fakevm" })).status, 200);
  assert.equal(fakeCreates, createdBefore, "a live runtime backend is reused, not created per allocation");
  cube.resetBackend();
  cube.setBackend(defaultBe);
  assert.ok(cube.isKnownRuntime("fakevm"), "still registered");
  const r = await allocate(LEGACY, "u8", "s-after-reset", { runtime: "fakevm" });
  assert.equal(r.status, 200, r.text);
  assert.equal(fakeCreates, createdBefore + 1, "created again after the reset");
});

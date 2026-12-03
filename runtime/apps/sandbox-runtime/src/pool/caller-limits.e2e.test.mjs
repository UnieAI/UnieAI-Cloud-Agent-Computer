/**
 * pool/caller-limits.e2e.test.mjs — a namespaced caller's limits, and what the
 * service says about itself (contract 1.1).
 *
 * Real server, real pool, a fake container backend. Covers limits.max_sandboxes
 * (including two allocations racing for the last slot), limits.per_sandbox,
 * key expiry, /v1/capabilities, the /healthz additions and the /metrics split
 * between the public view and the operator's.
 */
import { createHash } from "node:crypto";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const CAPPED_KEY = "capped-limits-e2e-key";
const RACE_KEY = "race-limits-e2e-key";
const SIZED_KEY = "sized-limits-e2e-key";
const OLD_KEY = "old-limits-e2e-key";
const NEW_KEY = "new-limits-e2e-key";

process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "legacy-limits-e2e-token";
process.env.SANDBOX_ENFORCE_OWNERSHIP = "";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_DEFAULT_CPUS = "2";
process.env.SANDBOX_DEFAULT_MEMORY_MB = "2048";
process.env.CAC_BUILD_ID = "build-e2e-123";
process.env.SANDBOX_INSTANCE = "cac-e2e";
process.env.CAC_CALLERS = JSON.stringify([
  { id: "capped", namespace: "capped", key_sha256: sha(CAPPED_KEY), limits: { max_sandboxes: 2 } },
  { id: "race", namespace: "race", key_sha256: sha(RACE_KEY), limits: { max_sandboxes: 1 } },
  { id: "sized", namespace: "sized", key_sha256: sha(SIZED_KEY), limits: { per_sandbox: { cpus: 1, memory_mb: 512 } } },
  { id: "rotating", namespace: "rotating", keys: [
    { sha256: sha(OLD_KEY), label: "2025", expires_at: "2026-01-01T00:00:00Z" },
    { sha256: sha(NEW_KEY), label: "2026" },
  ] },
]);

import test, { after } from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
const created = [];
let createDelayMs = 0;
cube.setBackend({
  createSandbox: async ({ userId, sessionId, resourceQuota }) => {
    if (createDelayMs) await new Promise((r) => setTimeout(r, createDelayMs));
    const sandboxId = `sbx-${Math.random().toString(36).slice(2, 10)}`;
    created.push({ sandboxId, userId, sessionId, resourceQuota });
    return { sandboxId, workspaceId: `ws-${sandboxId}`, workspaceDir: "/tmp/cac-e2e" };
  },
  destroySandbox: async () => undefined,
});
const { server, matchRoute } = await import("../server.mjs");
server.listen(0, "127.0.0.1");
const base = await new Promise((resolve) => {
  if (server.listening) return resolve(`http://127.0.0.1:${server.address().port}`);
  server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
});
after(() => server.close());

const LEGACY = process.env.SANDBOX_INTERNAL_TOKEN;
const as = (key, user) => ({ authorization: `Bearer ${key}`, ...(user ? { "x-sandbox-user-id": user } : {}), "content-type": "application/json" });
async function call(method, path, headers, body) {
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}
const allocate = (key, user, session, extra = {}) => call("POST", "/v1/sandboxes", as(key, user), { user_id: user, session_id: session, ...extra });
const quotaOf = (sandboxId) => created.find((c) => c.sandboxId === sandboxId)?.resourceQuota;

assert.ok(matchRoute("POST", "/v1/sandboxes"));
assert.ok(matchRoute("GET", "/v1/capabilities"));

test("max_sandboxes: refused with the capacity family and reason caller_cap; reuse is not a new allocation", async () => {
  assert.equal((await allocate(CAPPED_KEY, "a", "s1")).status, 200);
  assert.equal((await allocate(CAPPED_KEY, "b", "s2")).status, 200);
  const third = await allocate(CAPPED_KEY, "c", "s3");
  assert.equal(third.status, 503, third.text);
  assert.equal(third.json.error.code, "pool_exhausted");
  assert.deepEqual(
    { reason: third.json.error.details.reason, active: third.json.error.details.active, limit: third.json.error.details.limit },
    { reason: "caller_cap", active: 2, limit: 2 },
  );
  assert.ok(Number(third.headers.get("retry-after")) > 0, "retry-after, like every capacity refusal");
  const again = await allocate(CAPPED_KEY, "a", "s1");
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.reconnect, true, "the same session gets its sandbox back at the cap");
  // The cap is this caller's alone: the shared token and other callers are unaffected.
  assert.equal((await allocate(LEGACY, "c", "s3")).status, 200);
  // Releasing one makes room again.
  const list = (await call("GET", "/v1/sandboxes", as(CAPPED_KEY, "b"))).json.items;
  assert.equal((await call("DELETE", `/v1/sandboxes/${list[0].sandbox_id}`, as(CAPPED_KEY, "b"))).status, 200);
  assert.equal((await allocate(CAPPED_KEY, "c", "s3")).status, 200);
});

test("max_sandboxes counts allocations still starting: two racing for the last slot, one wins", async () => {
  createDelayMs = 100;
  try {
    const [x, y] = await Promise.all([allocate(RACE_KEY, "x", "sx"), allocate(RACE_KEY, "y", "sy")]);
    assert.deepEqual([x.status, y.status].sort(), [200, 503], `${x.text} | ${y.text}`);
    const refused = x.status === 503 ? x : y;
    assert.equal(refused.json.error.details.reason, "caller_cap");
  } finally {
    createDelayMs = 0;
  }
});

test("per_sandbox: an explicit request above the cap is refused; no request means the default, lowered to the cap", async () => {
  const big = await allocate(SIZED_KEY, "p", "sp1", { resource_quota: { cpus: 2 } });
  assert.equal(big.status, 400, big.text);
  assert.deepEqual(
    { reason: big.json.error.details.reason, field: big.json.error.details.field, limit: big.json.error.details.limit },
    { reason: "quota_exceeds_caller_limit", field: "cpus", limit: 1 },
  );
  const bigMem = await allocate(SIZED_KEY, "p", "sp1", { resource_quota: { memMb: 4096 } });
  assert.equal(bigMem.status, 400, bigMem.text);
  const small = await allocate(SIZED_KEY, "p", "sp2", { resource_quota: { cpus: 0.5 } });
  assert.equal(small.status, 200, small.text);
  assert.deepEqual(quotaOf(small.json.sandbox_id), { cpus: 0.5, memMb: 512 }, "the asked cpus, the default memory lowered to the cap");
  const none = await allocate(SIZED_KEY, "q", "sq");
  assert.equal(none.status, 200, none.text);
  assert.deepEqual(quotaOf(none.json.sandbox_id), { cpus: 1, memMb: 512 }, "defaults 2 cpus / 2048 MB lowered to 1 / 512");
  // The shared token's quota passes through untouched (absent stays absent).
  const legacy = await allocate(LEGACY, "p", "sl");
  assert.equal(quotaOf(legacy.json.sandbox_id), undefined);
  const legacyBig = await allocate(LEGACY, "p", "sl2", { resource_quota: { cpus: 8 } });
  assert.deepEqual(quotaOf(legacyBig.json.sandbox_id), { cpus: 8 });
});

test("key rotation: the new key works, the expired one is a 401 key_expired", async () => {
  assert.equal((await call("GET", "/v1/capabilities", as(NEW_KEY))).status, 200);
  const old = await call("GET", "/v1/capabilities", as(OLD_KEY));
  assert.equal(old.status, 401, old.text);
  assert.equal(old.json.error.details.reason, "key_expired");
});

test("/v1/capabilities: the service, this caller, its limits, derived features", async () => {
  const legacy = (await call("GET", "/v1/capabilities", as(LEGACY))).json;
  assert.deepEqual(Object.keys(legacy), ["service", "version", "contract", "build", "instance", "caller", "runtimes", "features", "egress_proxy", "limits"]);
  assert.equal(legacy.service, "cloud-agent-computer");
  assert.equal(legacy.contract, "1.3");
  assert.equal(legacy.build, "build-e2e-123");
  assert.equal(legacy.instance, "cac-e2e");
  assert.deepEqual(legacy.caller, { id: "legacy", namespace: "" });
  assert.deepEqual(legacy.limits, { max_sandboxes: null, per_sandbox: { cpus: null, memory_mb: null } });
  assert.deepEqual(legacy.runtimes, [
    { name: "cube", default: true, available: true, reason: null },
  ]);
  for (const f of ["terminals", "processes", "agents", "snapshots", "workspace_files", "workspace_conditional", "relay", "caller_webhooks", "runtime_selection", "egress_proxy"]) {
    assert.equal(typeof legacy.features[f], "boolean", f);
  }
  // Contract 1.3: the workspace preconditions ride on the same routes, so they follow workspace_files.
  assert.equal(legacy.features.workspace_conditional, false, "AGENT_WORKSPACE_S3 is off here");
  // Contract 1.2: the egress proxy is off unless EGRESS_PROXY_ENABLED=on (egress/proxy.e2e.test.mjs covers on).
  assert.equal(legacy.features.egress_proxy, false);
  assert.deepEqual(legacy.egress_proxy, { enabled: false, url: null, reusable_tickets: false });
  assert.equal(legacy.features.relay, true, "the operator token reaches the relay");
  assert.equal(legacy.features.workspace_files, false, "AGENT_WORKSPACE_S3 is off here");

  const capped = (await call("GET", "/v1/capabilities", as(CAPPED_KEY))).json;
  assert.deepEqual(capped.caller, { id: "capped", namespace: "capped" });
  assert.equal(capped.limits.max_sandboxes, 2);
  assert.equal(capped.features.relay, false, "a namespaced caller never reaches the relay");
  assert.equal(capped.features.terminals, true);
  const sized = (await call("GET", "/v1/capabilities", as(SIZED_KEY))).json;
  assert.deepEqual(sized.limits.per_sandbox, { cpus: 1, memory_mb: 512 });
});

test("/healthz keeps every field it had and adds version, contract, build", async () => {
  const h = (await call("GET", "/healthz", {})).json;
  for (const k of ["ok", "status", "workspace", "service", "shardId", "nativeAgents", "cloudImage", "artifactId", "mode", "active", "ts"]) {
    assert.ok(k in h, `still has ${k}`);
  }
  assert.equal(h.service, "sandbox-runtime", "Rabi's probes read this exact value");
  assert.equal(h.workspaceConditional, true, "contract 1.3: Rabi's browser-computer sync reads this field");
  assert.equal(h.contract, "1.3");
  assert.match(h.version, /^\d+\.\d+\.\d+$/);
  assert.equal(h.build, "build-e2e-123");
});

test("/metrics: the public view is unchanged; per-caller series only for the operator token", async () => {
  const pub = await call("GET", "/metrics", {});
  assert.match(pub.text, /^# HELP sandbox_active_total Active sandboxes\n# TYPE sandbox_active_total gauge\nsandbox_active_total \d+\n$/);
  const asCaller = await call("GET", "/metrics", as(CAPPED_KEY));
  assert.equal(asCaller.text.split("\n").length, pub.text.split("\n").length, "a caller key is not the operator");
  assert.doesNotMatch(asCaller.text, /capped|caller=/);
  const op = await call("GET", "/metrics", as(LEGACY));
  assert.match(op.text, /^sandbox_active_total \d+$/m);
  assert.match(op.text, /^sandbox_active\{caller="capped",runtime="cube"\} 2$/m);
  assert.match(op.text, /^sandbox_active\{caller="legacy",runtime="cube"\} \d+$/m);
  assert.match(op.text, /^sandbox_allocations_total\{caller="capped",runtime="cube",outcome="created"\} \d+$/m);
  assert.match(op.text, /^sandbox_allocations_total\{caller="capped",runtime="cube",outcome="reused"\} 1$/m);
  assert.match(op.text, /^sandbox_allocations_total\{caller="capped",runtime="cube",outcome="refused"\} 1$/m);
  // Never a user, session or tenant id as a label value.
  const labelValues = [...op.text.matchAll(/="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(labelValues.every((v) => ["legacy", "capped", "race", "sized", "rotating", "cube", "created", "reused", "refused"].includes(v)), labelValues.join(","));
});

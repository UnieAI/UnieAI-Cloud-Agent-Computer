/**
 * pool/adopt-host-cap.test.mjs — the boot-time limit pass must use the SAME
 * host cap the running service enforces on allocate.
 *
 * The admin-pushed pool policy (POST /v1/pool/policy) lives in memory only, so
 * right after a restart getPoolPolicy() is the env fallback. The admin can set
 * the cap far above SANDBOX_POOL_TOTAL_MAX (or turn on adaptive mode), and the
 * previous process legitimately ran more sandboxes than the env value. Until
 * this process has received the policy, the host cap is NOT applied at boot —
 * every live sandbox is adopted and new allocations meet the normal limits.
 */
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "6";

import test from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
const destroyed = [];
const fakeBackend = {
  backend: "fake",
  createSandbox: async () => ({ sandboxId: `fresh_${Math.random().toString(16).slice(2, 10)}`, workspaceId: "w", workspaceDir: "/workspace" }),
  destroySandbox: async (id) => { destroyed.push(id); },
};
cube.resetBackend();
cube.setBackend(fakeBackend);

const { config } = await import("../config.mjs");
const { resetPoolPolicyForTests, setPoolPolicy, poolPolicyPushed, effectiveTotalMax, getPoolPolicy } = await import("./policy.mjs");
const { adoptHostCap, adoptOrphanSandboxes, allocateSandbox, listActive, releaseSandbox } = await import("./manager.mjs");

function records(n, prefix = "b") {
  const now = Date.now();
  return Array.from({ length: n }, (_, i) => {
    const userId = `871b0000-0000-4000-8000-0000000000${(i + 16).toString(16)}`;
    return {
      sandboxId: `docker-${prefix}${String(i).padStart(7, "0")}`,
      containerId: `c${i}`,
      userId,
      sessionId: `s_${prefix}${i}`,
      workspaceOwner: `user:${userId}`,
      workspaceMode: "user",
      workspaceMountPath: null,
      endUserId: null, idleTimeoutSec: null, ttlSec: null, networkPolicy: null, resourceQuota: null,
      image: "cm-agent-sandbox:weed-mount",
      createdAt: now - (i + 1) * 60_000,
      legacy: false,
    };
  });
}

function backendWith(recs, seen = {}) {
  return {
    ...fakeBackend,
    async adoptRunningSandboxes(args) { seen.args = args; return { adopted: recs, reaped: [] }; },
  };
}

async function releaseAll() {
  for (const e of listActive?.() || []) await releaseSandbox(e.sandboxId ?? e.sandbox_id).catch(() => {});
}

test("env totalMax=6, 8 live sandboxes, no pushed policy yet → all 8 adopted, zero releases", async () => {
  resetPoolPolicyForTests();
  destroyed.length = 0;
  assert.equal(config.pool.totalMax, 6);
  assert.equal(poolPolicyPushed(), false);
  assert.equal(adoptHostCap(), null, "host cap unknown at boot");
  try {
    const res = await adoptOrphanSandboxes({ backend: backendWith(records(8)) });
    assert.equal(res.adopted.length, 8);
    assert.deepEqual(res.reaped, []);
    assert.deepEqual(destroyed, [], "no container was released for cap reasons");
    // New allocations still meet the normal (env) cap: 8 ≥ 6 → refused.
    await assert.rejects(
      allocateSandbox({ userId: "871b0000-0000-4000-8000-0000000000ff", sessionId: "s_new_alloc" }),
      (err) => err?.code === "pool_exhausted" && err?.details?.limit === 6,
    );
  } finally {
    await releaseAll();
  }
});

test("admin raised the cap (pushed before the limit pass): nothing is released even above the env value", async () => {
  resetPoolPolicyForTests();
  destroyed.length = 0;
  assert.equal(setPoolPolicy({ cap: { enabled: true, max: 50 } }), true);
  try {
    const res = await adoptOrphanSandboxes({ backend: backendWith(records(8, "c")) });
    assert.equal(res.adopted.length, 8);
    assert.deepEqual(destroyed, []);
  } finally {
    await releaseAll();
    resetPoolPolicyForTests();
  }
});

test("adaptive mode pushed: the ceiling is the running service's (max(totalMax, adaptiveCeiling)), not the env 6", async () => {
  resetPoolPolicyForTests();
  assert.equal(setPoolPolicy({ adaptive: { enabled: true } }), true);
  assert.equal(adoptHostCap(), effectiveTotalMax(getPoolPolicy()));
  assert.ok(adoptHostCap() >= 6);
  resetPoolPolicyForTests();
});

test("admin LOWERED the cap and it has been pushed: the surplus over that pushed cap is released", async () => {
  resetPoolPolicyForTests();
  destroyed.length = 0;
  assert.equal(setPoolPolicy({ cap: { enabled: true, max: 5 } }), true);
  try {
    const res = await adoptOrphanSandboxes({ backend: backendWith(records(8, "d")) });
    assert.equal(res.adopted.length, 5);
    assert.deepEqual(res.reaped.map((r) => r.reason), ["over_host_limit", "over_host_limit", "over_host_limit"]);
    assert.equal(destroyed.length, 3);
    // Oldest go first (the newest are kept).
    assert.deepEqual(destroyed.sort(), ["docker-d0000005", "docker-d0000006", "docker-d0000007"]);
  } finally {
    await releaseAll();
    resetPoolPolicyForTests();
  }
});

test("the manager hands the backend a deadline = adoption start + SANDBOX_ADOPT_WAIT_MS", async () => {
  const seen = {};
  const t0 = Date.now();
  await adoptOrphanSandboxes({ backend: backendWith([], seen) });
  assert.equal(typeof seen.args?.deadline, "number");
  const wait = Number(config.pool.adoptWaitMs);
  assert.ok(seen.args.deadline >= t0 + wait && seen.args.deadline <= Date.now() + wait, JSON.stringify(seen.args));
});

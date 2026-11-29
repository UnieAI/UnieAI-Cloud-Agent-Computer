/**
 * pool/adopt-user-cap.test.mjs — batch 7 F1 (PR #57): the per-user cap gets the same boot-time protection as the
 * host cap (adopt-host-cap.test.mjs).
 *
 * The per-user cap can now be set in the admin UI (userCap, pushed with the pool policy, in memory only). Right after
 * a restart getPoolPolicy() is the env fallback (SANDBOX_USER_MAX_ACTIVE), so the limit pass used to release a user's
 * live sandboxes against the env value even when the admin had set the cap higher. Until the policy is pushed the
 * per-user cap is NOT applied at boot; new allocations still meet it.
 */
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "1";
process.env.SANDBOX_POOL_TOTAL_MAX = "50";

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
const { resetPoolPolicyForTests, setPoolPolicy, poolPolicyPushed } = await import("./policy.mjs");
const { adoptUserCap, adoptOrphanSandboxes, listActive, releaseSandbox } = await import("./manager.mjs");

const USER = "871b0000-0000-4000-8000-0000000000aa";
/** n live sandboxes of ONE user, each its own session (a "project" workspace slot per session). */
function records(n, prefix) {
  const now = Date.now();
  return Array.from({ length: n }, (_, i) => ({
    sandboxId: `docker-${prefix}${String(i).padStart(7, "0")}`, containerId: `c${prefix}${i}`, userId: USER,
    sessionId: `s_${prefix}${i}`, workspaceOwner: `user:${USER}`, workspaceMode: "session", workspaceMountPath: null,
    endUserId: null, idleTimeoutSec: null, ttlSec: null, networkPolicy: null, resourceQuota: null,
    image: "cm-agent-sandbox:weed-mount", createdAt: now - (i + 1) * 60_000, legacy: false,
  }));
}
const backendWith = (recs) => ({ ...fakeBackend, async adoptRunningSandboxes() { return { adopted: recs, reaped: [] }; } });
async function releaseAll() {
  for (const e of listActive?.() || []) await releaseSandbox(e.sandboxId ?? e.sandbox_id).catch(() => {});
}

test("env per-user cap 1, the user has 3 live sandboxes, no pushed policy yet → all 3 adopted, zero releases", async () => {
  resetPoolPolicyForTests();
  destroyed.length = 0;
  assert.equal(config.pool.userMaxActive, 1);
  assert.equal(poolPolicyPushed(), false);
  assert.equal(adoptUserCap(), null, "per-user cap unknown at boot");
  try {
    const res = await adoptOrphanSandboxes({ backend: backendWith(records(3, "u")) });
    assert.equal(res.adopted.length, 3);
    assert.deepEqual(res.reaped, []);
    assert.deepEqual(destroyed, [], "no sandbox of the user was released against the env value");
  } finally {
    await releaseAll();
  }
});

test("the pair: once the admin's per-user cap (2) is pushed, the surplus over THAT cap is released", async () => {
  resetPoolPolicyForTests();
  destroyed.length = 0;
  assert.equal(setPoolPolicy({ userCap: { enabled: true, max: 2 } }), true);
  assert.equal(adoptUserCap(), 2);
  try {
    const res = await adoptOrphanSandboxes({ backend: backendWith(records(3, "v")) });
    assert.equal(res.adopted.length, 2);
    assert.deepEqual(res.reaped.map((r) => r.reason), ["over_user_limit"]);
    assert.equal(destroyed.length, 1);
  } finally {
    await releaseAll();
    resetPoolPolicyForTests();
  }
});

test("pushed with the admin cap off → the env value is what the running service enforces, so it applies", async () => {
  resetPoolPolicyForTests();
  assert.equal(setPoolPolicy({ userCap: { enabled: false } }), true);
  assert.equal(adoptUserCap(), 1);
  resetPoolPolicyForTests();
});

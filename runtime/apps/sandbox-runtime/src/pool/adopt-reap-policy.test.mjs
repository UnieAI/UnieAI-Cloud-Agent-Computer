/**
 * pool/adopt-reap-policy.test.mjs — the idle / max-lifetime reaper must not
 * judge a just-adopted sandbox by the ENV policy before the app has pushed
 * the admin policy to this process.
 *
 * The pushed policy lives in memory only. Right after a restart getPoolPolicy()
 * is the env fallback, which can be stricter than the admin setting
 * (SANDBOX_MAX_LIFETIME=on while the admin turned it off; a shorter idle
 * window). adoptedReapDeferred holds those reaps until the push arrives (then
 * the idle deadline is recomputed from the real window) or until
 * SANDBOX_ADOPT_POLICY_GRACE_MINUTES passes with no push.
 */
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
// Env says: idle 1 minute, max lifetime ON at 1 hour. The admin will say otherwise.
process.env.SANDBOX_DEFAULT_IDLE_TIMEOUT_SEC = "60";
process.env.SANDBOX_MAX_LIFETIME = "on";
process.env.SANDBOX_MAX_LIFETIME_SEC = "3600";

import test from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
const destroyed = [];
const fakeBackend = {
  backend: "fake",
  createSandbox: async () => ({ sandboxId: `fresh_${Math.random().toString(16).slice(2, 10)}`, workspaceId: "w", workspaceDir: "/workspace" }),
  destroySandbox: async (id) => { destroyed.push(id); },
  // backendWith adds adoptRunningSandboxes.
};
cube.resetBackend();
cube.setBackend(fakeBackend);

const { config } = await import("../config.mjs");
const { resetPoolPolicyForTests, setPoolPolicy, getPoolPolicy } = await import("./policy.mjs");
const {
  adoptOrphanSandboxes, adoptedReapDeferred, _runReaperPass, listActive, releaseSandbox, registerAdoptedSandbox,
} = await import("./manager.mjs");

const HOUR = 3_600_000;

function record(id, { ageMs = 3 * HOUR } = {}) {
  const userId = "871b0000-0000-4000-8000-0000000000a1";
  return {
    sandboxId: id, containerId: `c_${id}`, userId, sessionId: `s_${id}`,
    workspaceOwner: `user:${userId}`, workspaceMode: "user", workspaceMountPath: null,
    endUserId: null, idleTimeoutSec: null, ttlSec: null, networkPolicy: null, resourceQuota: null,
    image: "cm-agent-sandbox:weed-mount", createdAt: Date.now() - ageMs, legacy: false,
  };
}

async function releaseAll() {
  for (const e of listActive?.() || []) await releaseSandbox(e.sandboxId ?? e.sandbox_id).catch(() => {});
}

async function adoptOne(id) {
  const be = { ...fakeBackend, async adoptRunningSandboxes() { return { adopted: [record(id)], reaped: [] }; } };
  const res = await adoptOrphanSandboxes({ backend: be });
  assert.equal(res.adopted.length, 1);
  return res.adopted[0];
}

test("env max-lifetime on (1h), container 3h old, no push yet → the first sweeps do NOT release it", async () => {
  resetPoolPolicyForTests();
  destroyed.length = 0;
  assert.equal(getPoolPolicy().maxLifetime.enabled, true, "env policy is the strict one");
  try {
    const entry = await adoptOne("docker-r0000001");
    assert.equal(entry.adoptPolicyPending, true);
    const released = _runReaperPass();
    assert.deepEqual(released, [], "not reaped on env max_lifetime before the push");
    // Also not on the env idle window (1 min): simulate it having passed.
    entry.idleAt = Date.now() - 1;
    assert.deepEqual(_runReaperPass(), [], "not reaped on env idle before the push");
  } finally {
    await releaseAll();
  }
});

test("admin push (lifetime off, idle 60 min) → kept, and the idle deadline is recomputed from the admin window", async () => {
  resetPoolPolicyForTests();
  try {
    const entry = await adoptOne("docker-r0000002");
    entry.idleAt = Date.now() - 1; // env (1 min) window already over
    assert.equal(setPoolPolicy({ idleMinutes: 60, maxLifetime: { enabled: false } }), true);
    assert.deepEqual(_runReaperPass(), [], "the admin policy keeps it");
    assert.equal(entry.adoptPolicyPending, false);
    assert.ok(entry.idleAt >= entry.lastActivityAt + 59 * 60_000, `idleAt recomputed from 60 min, got ${entry.idleAt - entry.lastActivityAt}ms`);
  } finally {
    await releaseAll();
  }
});

test("admin push that is ALSO strict (lifetime on, 1h) → released as max_lifetime once the push arrives", async () => {
  resetPoolPolicyForTests();
  try {
    await adoptOne("docker-r0000003");
    assert.deepEqual(_runReaperPass(), []);
    assert.equal(setPoolPolicy({ maxLifetime: { enabled: true, hours: 1 } }), true);
    const released = _runReaperPass();
    assert.deepEqual(released.map((r) => r.reason), ["max_lifetime"]);
  } finally {
    await releaseAll();
  }
});

test("no push within the grace window → the env policy applies after it", () => {
  const now = Date.now();
  const entry = { adoptPolicyPending: true, adoptedAt: now - 31 * 60_000, sandboxId: "x", lastActivityAt: now, idleAt: now };
  assert.equal(adoptedReapDeferred(entry, now - 2 * 60_000, { pushed: false, graceMs: 30 * 60_000 }), true, "inside the window");
  assert.equal(adoptedReapDeferred(entry, now, { pushed: false, graceMs: 30 * 60_000 }), false, "window over");
  assert.equal(entry.adoptPolicyPending, false, "and it stays over");
  assert.equal(adoptedReapDeferred(entry, now, { pushed: false, graceMs: 30 * 60_000 }), false);
});

test("SANDBOX_ADOPT_DEFER_REAP_UNTIL_POLICY=off → adopted entries are reaped on the env policy as before", async () => {
  resetPoolPolicyForTests();
  const saved = config.pool.adoptDeferReapUntilPolicy;
  config.pool.adoptDeferReapUntilPolicy = false;
  try {
    const entry = registerAdoptedSandbox(record("docker-r0000004"), fakeBackend);
    assert.equal(entry.adoptPolicyPending, false);
    assert.deepEqual(_runReaperPass().map((r) => r.reason), ["max_lifetime"]);
  } finally {
    config.pool.adoptDeferReapUntilPolicy = saved;
    await releaseAll();
  }
});

test("an entry adopted AFTER the push is not held at all", async () => {
  resetPoolPolicyForTests();
  assert.equal(setPoolPolicy({ maxLifetime: { enabled: false } }), true);
  try {
    const entry = await adoptOne("docker-r0000005");
    assert.equal(entry.adoptPolicyPending, false);
  } finally {
    resetPoolPolicyForTests();
    await releaseAll();
  }
});

test("config defaults: the switch is on and the grace is 30 minutes", () => {
  assert.equal(config.pool.adoptDeferReapUntilPolicy, true);
  assert.equal(config.pool.adoptDeferReapUntilPolicyError, null);
  assert.equal(config.pool.adoptPolicyGraceMs, 30 * 60_000);
});

test("SANDBOX_ADOPT_POLICY_GRACE_MINUTES: a bad value refuses boot instead of silently becoming 30", async () => {
  const { parseMinutes, ADOPT_POLICY_GRACE_MAX_MINUTES } = await import("../config.mjs");
  const N = "SANDBOX_ADOPT_POLICY_GRACE_MINUTES";
  assert.deepEqual(parseMinutes({}, N, 30), { value: 30, error: null });
  assert.deepEqual(parseMinutes({ [N]: " " }, N, 30), { value: 30, error: null });
  assert.deepEqual(parseMinutes({ [N]: "45" }, N, 30), { value: 45, error: null });
  assert.deepEqual(parseMinutes({ [N]: "1" }, N, 30), { value: 1, error: null });
  assert.deepEqual(parseMinutes({ [N]: String(ADOPT_POLICY_GRACE_MAX_MINUTES) }, N, 30).error, null);
  for (const bad of ["abc", "0", "-3", "1.5", "1e9", String(ADOPT_POLICY_GRACE_MAX_MINUTES + 1), "1000000000", "30m"]) {
    const r = parseMinutes({ [N]: bad }, N, 30);
    assert.ok(r.error && r.error.includes(N), bad);
  }
  assert.equal(config.pool.adoptPolicyGraceError, null);
});

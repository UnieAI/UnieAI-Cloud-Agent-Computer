/**
 * pool/adopt-edges.test.mjs — what the pool does at the edges of a restart.
 *
 *   · caps lowered across the restart (host total, per-tenant) → surplus
 *     released through the normal path, mapped/newest kept;
 *     SANDBOX_ADOPT_ENFORCE_LIMITS=off keeps them all
 *   · requests that land while adoption runs wait for it (awaitPendingAdoption)
 *   · SIGTERM waits (bounded) for releases already in flight (drainForShutdown)
 *   · a container born in OUR future (clock skew) is clamped to now
 *   · the on|off switch parsing behind SANDBOX_ADOPT_ON_BOOT
 */
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";

import test from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
const destroyed = [];
let destroyGate = null;
const fakeBackend = {
  backend: "fake",
  createSandbox: async () => ({ sandboxId: `fresh_${Math.random().toString(16).slice(2, 10)}`, workspaceId: "w", workspaceDir: "/workspace" }),
  destroySandbox: async (id) => { if (destroyGate) await destroyGate; destroyed.push(id); },
};
cube.resetBackend();
cube.setBackend(fakeBackend);

const { config, parseSwitch, resolveAdoptOnBoot } = await import("../config.mjs");
const {
  adoptOrphanSandboxes, adoptedOverLimit, adoptionPending, awaitPendingAdoption, drainForShutdown,
  findSessionSandbox, getActive, listActive, releaseSandbox,
} = await import("./manager.mjs");

const U1 = "871b0000-0000-4000-8000-0000000000a1";
const U2 = "871b0000-0000-4000-8000-0000000000a2";

function record(over = {}) {
  const userId = over.userId || U1;
  return {
    sandboxId: "docker-a0000000",
    containerId: "c",
    userId,
    sessionId: null,
    workspaceOwner: `user:${userId}`,
    workspaceMode: "user",
    workspaceMountPath: null,
    endUserId: null,
    idleTimeoutSec: null,
    ttlSec: null,
    networkPolicy: null,
    resourceQuota: null,
    image: "cm-agent-sandbox:weed-mount",
    createdAt: Date.now() - 3600_000,
    legacy: false,
    ...over,
  };
}

function backendWith(records, { gate = null } = {}) {
  return {
    ...fakeBackend,
    async adoptRunningSandboxes() {
      if (gate) await gate;
      return { adopted: records, reaped: [{ containerId: "x", reason: "no_user_id" }] };
    },
  };
}

async function releaseAll() {
  for (const e of listActive?.() || []) await releaseSandbox(e.sandboxId ?? e.sandbox_id).catch(() => {});
}

// ── pure limit pass ─────────────────────────────────────────────────────────

test("adoptedOverLimit: per-tenant cap keeps mapped first, then newest", () => {
  const mk = (id, leasedAt, adoptMapped, extra = {}) => ({ sandboxId: id, userId: U1, leasedAt, adoptMapped, ...extra });
  const entries = [
    mk("old-mapped", 1_000, true),
    mk("new-unmapped", 9_000, false),
    mk("mid-mapped", 5_000, true),
  ];
  const over = adoptedOverLimit(entries, { totalMax: 100, userMaxActive: 2 });
  assert.deepEqual(over.map((o) => [o.entry.sandboxId, o.reason]), [["new-unmapped", "over_user_limit"]],
    "an unmapped duplicate goes before anything something routes to");
});

test("adoptedOverLimit: host total counts what is already in the pool first", () => {
  const entries = [
    { sandboxId: "a", userId: U1, leasedAt: 3, adoptMapped: true },
    { sandboxId: "b", userId: U2, leasedAt: 2, adoptMapped: true },
  ];
  const others = [{ sandboxId: "raced-allocate", userId: U2 }, { sandboxId: "machine", userId: U2, machineKind: "local" }];
  const over = adoptedOverLimit(entries, { others, totalMax: 2, userMaxActive: 0 });
  assert.deepEqual(over.map((o) => [o.entry.sandboxId, o.reason]), [["b", "over_host_limit"]],
    "the allocate that outran adoption is never the one dropped; a machine-bound row uses no host capacity");
});

test("adoptedOverLimit: end-user ids are separate tenants; 0 means that cap is off", () => {
  const entries = [
    { sandboxId: "a", userId: U1, endUserId: "eu1", leasedAt: 2, adoptMapped: true },
    { sandboxId: "b", userId: U1, endUserId: "eu2", leasedAt: 1, adoptMapped: true },
  ];
  assert.deepEqual(adoptedOverLimit(entries, { totalMax: 10, userMaxActive: 1 }), []);
  assert.deepEqual(adoptedOverLimit(entries, { totalMax: 0, userMaxActive: 0 }), []);
});

// ── adoption with limits, end to end through the pool ──────────────────────

test("a cap lowered across the restart: the surplus is released through the normal path and reported", async () => {
  const prev = config.pool.userMaxActive;
  config.pool.userMaxActive = 1;
  destroyed.length = 0;
  // Batch 7 F1: the per-user cap applies at boot only once the app has pushed its policy (adopt-user-cap.test.mjs);
  // pushed with the admin cap off, the env value IS the running cap.
  const { setPoolPolicy, resetPoolPolicyForTests } = await import("./policy.mjs");
  assert.equal(setPoolPolicy({ userCap: { enabled: false } }), true);
  try {
    const now = Date.now();
    const res = await adoptOrphanSandboxes({
      backend: backendWith([
        record({ sandboxId: "docker-a0000001", sessionId: "s_new", workspaceOwner: `user:${U1}`, createdAt: now - 60_000 }),
        record({ sandboxId: "docker-a0000002", sessionId: "s_old", workspaceOwner: "project:p1", createdAt: now - 7200_000 }),
      ]),
    });
    assert.deepEqual(res.adopted.map((e) => e.sandboxId), ["docker-a0000001"]);
    assert.deepEqual(res.reaped.map((r) => r.reason).sort(), ["no_user_id", "over_user_limit"]);
    assert.ok(destroyed.includes("docker-a0000002"), "the container was actually removed");
    assert.throws(() => getActive("docker-a0000002"), /not found/);
    assert.equal(findSessionSandbox("s_old"), null, "no dangling session mapping");
  } finally {
    config.pool.userMaxActive = prev;
    resetPoolPolicyForTests();
    await releaseAll();
  }
});

test("SANDBOX_ADOPT_ENFORCE_LIMITS=off: surplus is kept", async () => {
  const prev = config.pool.userMaxActive;
  config.pool.userMaxActive = 1;
  try {
    const res = await adoptOrphanSandboxes({
      enforceLimits: false,
      backend: backendWith([
        record({ sandboxId: "docker-a0000003", sessionId: "s3" }),
        record({ sandboxId: "docker-a0000004", sessionId: "s4", workspaceOwner: "project:p2" }),
      ]),
    });
    assert.equal(res.adopted.length, 2);
  } finally {
    config.pool.userMaxActive = prev;
    await releaseAll();
  }
});

// ── requests during the adoption window ─────────────────────────────────────

test("awaitPendingAdoption: pending while adoption runs, resolves once it lands; no-op afterwards", async () => {
  let open;
  const gate = new Promise((r) => { open = r; });
  const run = adoptOrphanSandboxes({ backend: backendWith([record({ sandboxId: "docker-a0000005", sessionId: "s5" })], { gate }) });
  assert.equal(adoptionPending(), true);
  let landed = false;
  const waiter = awaitPendingAdoption().then(() => { landed = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(landed, false, "still waiting for the adoption");
  open();
  await waiter;
  await run;
  assert.ok(getActive("docker-a0000005"), "after the wait the adopted sandbox is there");
  await new Promise((r) => setImmediate(r));
  assert.equal(adoptionPending(), false);
  const t0 = Date.now();
  await awaitPendingAdoption();
  assert.ok(Date.now() - t0 < 20);
  await releaseAll();
});

test("awaitPendingAdoption is bounded by SANDBOX_ADOPT_WAIT_MS (a stuck adoption does not hang requests)", async () => {
  const prev = config.pool.adoptWaitMs;
  config.pool.adoptWaitMs = 40;
  let open;
  const gate = new Promise((r) => { open = r; });
  const run = adoptOrphanSandboxes({ backend: backendWith([], { gate }) });
  // The bound's timer is unref'd (it must not keep a stopping process alive);
  // in production the HTTP server holds the loop open — here, this does.
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    const t0 = Date.now();
    await awaitPendingAdoption();
    const took = Date.now() - t0;
    assert.ok(took >= 30 && took < 1_000, `waited ${took}ms`);
  } finally {
    clearInterval(keepAlive);
    config.pool.adoptWaitMs = prev;
    open();
    await run;
  }
});

// ── shutdown ────────────────────────────────────────────────────────────────

test("drainForShutdown waits for an in-flight release, and gives up at its bound", async () => {
  assert.deepEqual(await drainForShutdown({ timeoutMs: 10 }), { pending: 0, timedOut: false });

  await adoptOrphanSandboxes({ backend: backendWith([record({ sandboxId: "docker-a0000006", sessionId: "s6" })]) });
  let open;
  destroyGate = new Promise((r) => { open = r; });
  const keepAlive = setInterval(() => {}, 1_000); // the bound's timer is unref'd, as in production
  try {
    const releasing = releaseSandbox("docker-a0000006");
    const stuck = await drainForShutdown({ timeoutMs: 30 });
    assert.deepEqual(stuck, { pending: 1, timedOut: true });
    setTimeout(open, 10);
    const done = await drainForShutdown({ timeoutMs: 2_000 });
    assert.deepEqual(done, { pending: 1, timedOut: false });
    await releasing;
  } finally {
    clearInterval(keepAlive);
    destroyGate = null;
  }
});

// ── clock skew ──────────────────────────────────────────────────────────────

test("a container born in our future (clock skew) is clamped to now; idle window starts now", async () => {
  const t0 = Date.now();
  await adoptOrphanSandboxes({ backend: backendWith([record({ sandboxId: "docker-a0000007", sessionId: "s7", createdAt: t0 + 6 * 3600_000 })]) });
  const e = getActive("docker-a0000007");
  assert.ok(e.leasedAt >= t0 && e.leasedAt <= Date.now(), "birth clamped to now, not 6h ahead");
  assert.ok(e.ttlAt > Date.now(), "and its lifetime is not computed from a future birth");
  assert.ok(e.idleAt > Date.now());
  await releaseAll();
});

// ── the switch ──────────────────────────────────────────────────────────────

test("SANDBOX_ADOPT_ON_BOOT: on|off, default on; legacy SANDBOX_ADOPT_ON_START still honoured; new one wins", () => {
  assert.deepEqual(resolveAdoptOnBoot({}), { value: true, source: "default", error: null });
  assert.equal(resolveAdoptOnBoot({ SANDBOX_ADOPT_ON_BOOT: "off" }).value, false);
  assert.equal(resolveAdoptOnBoot({ SANDBOX_ADOPT_ON_BOOT: " ON " }).value, true);
  assert.deepEqual(resolveAdoptOnBoot({ SANDBOX_ADOPT_ON_START: "0" }), { value: false, source: "SANDBOX_ADOPT_ON_START", error: null });
  assert.equal(resolveAdoptOnBoot({ SANDBOX_ADOPT_ON_START: "0", SANDBOX_ADOPT_ON_BOOT: "on" }).value, true);
  assert.equal(config.pool.adoptOnStart, true, "this process: default on");
});

test("a switch value that is not on/off is an error, never silently one of them", () => {
  for (const bad of ["0", "1", "true", "false", "yes", "disabled"]) {
    const r = resolveAdoptOnBoot({ SANDBOX_ADOPT_ON_BOOT: bad });
    assert.match(r.error || "", /must be "on" or "off"/, bad);
  }
  assert.equal(parseSwitch({ X: "maybe" }, "X", false).error !== null, true);
  assert.deepEqual(parseSwitch({}, "X", false), { value: false, source: "default", error: null });
  assert.equal(config.pool.adoptRequireCurrentImage, false, "default off");
  assert.equal(config.pool.adoptEnforceLimits, true, "default on");
});

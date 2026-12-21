/**
 * pool/adopt.test.mjs — adopted containers become real pool entries.
 *
 * The backend (cube/docker.mjs adoptRunningSandboxes, tested in
 * cube/docker-adopt.test.mjs) decides WHICH containers come back; this file
 * checks what the pool does with them: the next request for that session /
 * owner reuses the same sandbox, the idle window starts fresh, collisions are
 * resolved newest-first, allocations wait for an adoption in flight, and the
 * SANDBOX_ADOPT_ON_START switch picks adopt vs the old reap.
 */
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";

import test from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
let created = 0;
const fakeBackend = {
  backend: "fake",
  createSandbox: async () => ({ sandboxId: `fresh_${++created}`, workspaceId: "w", workspaceDir: "/workspace" }),
  destroySandbox: async () => undefined,
};
cube.resetBackend();
cube.setBackend(fakeBackend);

const { config } = await import("../config.mjs");
const {
  adoptOrphanSandboxes, allocateSandbox, findSessionSandbox, findUserSandbox, getActive, handleBootOrphans, releaseSandbox,
} = await import("./manager.mjs");

const UID = "871b0000-0000-4000-8000-000000000002";

function record(over = {}) {
  return {
    sandboxId: "docker-47183460",
    containerId: "c-1",
    userId: UID,
    sessionId: "s_3d3c879c5f0d3569",
    workspaceOwner: `user:${UID}`,
    workspaceMode: "user",
    workspaceMountPath: null,
    endUserId: null,
    idleTimeoutSec: null,
    ttlSec: null,
    networkPolicy: null,
    resourceQuota: null,
    image: "cm-agent-sandbox:weed-mount",
    createdAt: Date.now() - 3 * 3600_000,
    legacy: true,
    ...over,
  };
}

function adoptingBackend(records, { gate = null } = {}) {
  return {
    ...fakeBackend,
    async adoptRunningSandboxes() {
      if (gate) await gate;
      return { adopted: records, reaped: [] };
    },
  };
}

async function cleanup(...ids) {
  for (const id of ids) await releaseSandbox(id).catch(() => {});
}

test("an adopted sandbox is found by session and owner, and the next allocate REUSES it", async () => {
  const be = adoptingBackend([record()]);
  const { adopted } = await adoptOrphanSandboxes({ backend: be });
  assert.equal(adopted.length, 1);
  assert.equal(findSessionSandbox("s_3d3c879c5f0d3569")?.sandboxId, "docker-47183460");
  assert.equal(findUserSandbox(UID, `user:${UID}`)?.sandboxId, "docker-47183460");
  assert.equal(cube.getBackend("docker-47183460"), be, "calls for it go to the backend that adopted it");

  const before = created;
  const same = await allocateSandbox({ userId: UID, sessionId: "s_3d3c879c5f0d3569", workspaceMode: "user", workspaceOwner: `user:${UID}` });
  assert.equal(same.entry.sandboxId, "docker-47183460");
  assert.equal(same.reconnect, true);
  // A NEW session of the same owner also lands on it (per-owner singleton).
  const other = await allocateSandbox({ userId: UID, sessionId: "s_new_tab", workspaceMode: "user", workspaceOwner: `user:${UID}` });
  assert.equal(other.entry.sandboxId, "docker-47183460");
  assert.equal(created, before, "no new container was created");
  await cleanup("docker-47183460");
});

test("adopted entries start a fresh idle window but keep their real birth time", async () => {
  const born = Date.now() - 5 * 3600_000;
  const t0 = Date.now();
  await adoptOrphanSandboxes({ backend: adoptingBackend([record({ sandboxId: "docker-11111111", sessionId: "s_idle", createdAt: born, idleTimeoutSec: 600 })]) });
  const e = getActive("docker-11111111");
  assert.equal(e.adopted, true);
  assert.equal(e.leasedAt, born, "max-lifetime counts from the container's birth, not the deploy");
  assert.ok(e.lastActivityAt >= t0);
  assert.ok(e.idleAt >= t0 + 600_000 && e.idleAt <= Date.now() + 600_000, "caller's idle window, starting now");
  assert.equal(e.idleFromCaller, true);
  assert.equal(e.machineKind, null);
  assert.equal(e.restorePromise, null, "no env replay onto an environment that never went away");
  await cleanup("docker-11111111");
});

test("a legacy container (no idle label) follows the policy idle window", async () => {
  await adoptOrphanSandboxes({ backend: adoptingBackend([record({ sandboxId: "docker-22222222", sessionId: "s_legacy" })]) });
  const e = getActive("docker-22222222");
  assert.equal(e.idleFromCaller, false);
  assert.ok(e.idleAt > Date.now(), "it will still be idle-reaped later");
  await cleanup("docker-22222222");
});

test("two containers claiming one owner slot: the newest is mapped, the other stays adopted but unmapped", async () => {
  const now = Date.now();
  await adoptOrphanSandboxes({
    backend: adoptingBackend([
      record({ sandboxId: "docker-0000aaaa", sessionId: "s_a", createdAt: now - 7200_000 }),
      record({ sandboxId: "docker-0000bbbb", sessionId: "s_b", createdAt: now - 60_000 }),
    ]),
  });
  assert.equal(findUserSandbox(UID, `user:${UID}`)?.sandboxId, "docker-0000bbbb");
  assert.ok(getActive("docker-0000aaaa"), "the older one's processes are not killed");
  assert.equal(findSessionSandbox("s_a")?.sandboxId, "docker-0000aaaa", "its own session still reaches it");
  await cleanup("docker-0000aaaa", "docker-0000bbbb");
});

test("an allocate that arrives during adoption waits for it instead of opening a second container", async () => {
  let open;
  const gate = new Promise((r) => { open = r; });
  const before = created;
  adoptOrphanSandboxes({ backend: adoptingBackend([record({ sandboxId: "docker-33333333", sessionId: "s_race" })], { gate }) });
  const pending = allocateSandbox({ userId: UID, sessionId: "s_race", workspaceMode: "user", workspaceOwner: `user:${UID}` });
  setTimeout(open, 30);
  const got = await pending;
  assert.equal(got.entry.sandboxId, "docker-33333333");
  assert.equal(created, before);
  await cleanup("docker-33333333");
});

test("a backend without adoption support is a no-op, not a crash", async () => {
  const r = await adoptOrphanSandboxes({ backend: fakeBackend });
  assert.equal(r.unsupported, true);
});

test("SANDBOX_ADOPT_ON_START: default on; off runs the old reap and never adopts", async () => {
  assert.equal(config.pool.adoptOnStart, true, "default ON");
  const calls = [];
  const off = handleBootOrphans({
    adoptOnStart: false,
    reap: async () => { calls.push("reap"); return { reaped: 3 }; },
    adopt: () => { calls.push("adopt"); return Promise.resolve(); },
  });
  await off.promise;
  assert.equal(off.mode, "reap");
  assert.deepEqual(calls, ["reap"]);

  calls.length = 0;
  const on = handleBootOrphans({
    adoptOnStart: true,
    reap: async () => { calls.push("reap"); },
    adopt: () => { calls.push("adopt"); return Promise.resolve(); },
  });
  await on.promise;
  assert.equal(on.mode, "adopt");
  assert.deepEqual(calls, ["adopt"]);
});

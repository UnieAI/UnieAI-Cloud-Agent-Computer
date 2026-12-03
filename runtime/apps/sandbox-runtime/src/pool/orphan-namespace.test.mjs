/**
 * A namespace removed from CAC_CALLERS while its sandboxes are alive: after a
 * restart they are adopted with user ids like `gone--u1` that no configured
 * caller owns, so they read as the shared token's. Nothing is guessed (a
 * legacy id may contain "--"); the operator gets ONE warn line with the
 * prefixes and counts, never a user id.
 */
import { createHash } from "node:crypto";

process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";
process.env.CAC_CALLERS = JSON.stringify([{ id: "studio", namespace: "studio", key_sha256: createHash("sha256").update("k").digest("hex") }]);

import test from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
const fakeBackend = {
  backend: "fake",
  createSandbox: async () => ({ sandboxId: "unused", workspaceId: "w", workspaceDir: "/workspace" }),
  destroySandbox: async () => undefined,
};
cube.resetBackend();
cube.setBackend(fakeBackend);
const { adoptOrphanSandboxes, orphanNamespaceCounts, releaseSandbox } = await import("./manager.mjs");

const rec = (sandboxId, userId) => ({
  sandboxId, containerId: sandboxId, userId, sessionId: `s-${sandboxId}`, workspaceOwner: `user:${userId}`, workspaceMode: "user",
  workspaceMountPath: null, endUserId: null, idleTimeoutSec: null, ttlSec: null, networkPolicy: null, resourceQuota: null,
  image: "img", createdAt: Date.now() - 60_000, legacy: false,
});

test("the pure count: only <namespace-shaped>--<id> with an unconfigured namespace", () => {
  const callers = [{ namespace: "studio" }];
  assert.deepEqual(orphanNamespaceCounts([
    { userId: "studio--u1" },          // configured: not orphaned
    { userId: "gone--u1" }, { userId: "gone--u2" }, { userId: "old2--x" },
    { userId: "871b0000-0000-4000-8000-000000000002" }, // a legacy uuid: no "--"
    { userId: "a--b" },                // one letter is not a namespace shape
    { userId: "Ab--c" },               // upper case is not either
    { userId: null, sessionId: null },
  ], callers), { gone: 2, old2: 1 });
});

test("adoption logs one sandbox.orphan_namespace warning with prefixes and counts, no user ids", async () => {
  const lines = [];
  const orig = console.log;
  console.log = (l) => { try { lines.push(JSON.parse(l)); } catch { /* not ours */ } };
  const ids = ["docker-o1", "docker-o2", "docker-o3", "docker-o4"];
  try {
    await adoptOrphanSandboxes({
      backend: { ...fakeBackend, async adoptRunningSandboxes() {
        return { adopted: [rec(ids[0], "gone--alice"), rec(ids[1], "gone--bob"), rec(ids[2], "studio--carol"), rec(ids[3], "dave")], reaped: [] };
      } },
    });
  } finally {
    console.log = orig;
  }
  const warns = lines.filter((l) => l.event === "sandbox.orphan_namespace");
  assert.equal(warns.length, 1);
  assert.equal(warns[0].level, "warn");
  assert.deepEqual(warns[0].prefixes, { gone: 2 });
  assert.equal(warns[0].count, 2);
  assert.doesNotMatch(JSON.stringify(warns[0]), /alice|bob|carol|dave/, "no user ids");
  for (const id of ids) await releaseSandbox(id).catch(() => {});
});

test("nothing orphaned: no warning", async () => {
  const lines = [];
  const orig = console.log;
  console.log = (l) => { try { lines.push(JSON.parse(l)); } catch { /* not ours */ } };
  try {
    await adoptOrphanSandboxes({ backend: { ...fakeBackend, async adoptRunningSandboxes() { return { adopted: [rec("docker-ok", "studio--x")], reaped: [] }; } } });
  } finally {
    console.log = orig;
  }
  assert.equal(lines.filter((l) => l.event === "sandbox.orphan_namespace").length, 0);
  await releaseSandbox("docker-ok").catch(() => {});
});

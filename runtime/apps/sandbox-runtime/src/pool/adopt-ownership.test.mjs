/**
 * pool/adopt-ownership.test.mjs — an ADOPTED sandbox is still only reachable
 * by its owner under SANDBOX_ENFORCE_OWNERSHIP=1.
 *
 * End-to-end through the real server.mjs routing (real internal-token check,
 * real ownership backstop). The owner of an adopted entry comes from the
 * container's `unieai.user-id` label; this proves the backstop reads it.
 *
 * SANDBOX_MODE=cube only to keep server.mjs's boot block (docker reap/adopt)
 * off this dev machine — importing server.mjs never runs it anyway, since it
 * is not the entry script.
 */
process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "adopt-internal-token";
process.env.SANDBOX_ENFORCE_OWNERSHIP = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";

import test, { after } from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
const be = {
  backend: "fake",
  createSandbox: async () => ({ sandboxId: "fresh", workspaceId: "w", workspaceDir: "/workspace" }),
  destroySandbox: async () => undefined,
  async adoptRunningSandboxes() {
    return {
      adopted: [{
        sandboxId: "docker-47183460", containerId: "c-1", userId: "owner-uid", sessionId: "s_owned",
        workspaceOwner: "user:owner-uid", workspaceMode: "user", workspaceMountPath: null,
        endUserId: null, idleTimeoutSec: null, ttlSec: null, networkPolicy: null, resourceQuota: null,
        image: "img", createdAt: Date.now() - 60_000, legacy: true,
      }],
      reaped: [],
    };
  },
};
cube.resetBackend();
cube.setBackend(be);

const { config } = await import("../config.mjs");
const { server } = await import("../server.mjs");
const { adoptOrphanSandboxes, releaseSandbox } = await import("./manager.mjs");
server.listen(0, "127.0.0.1");
const base = await new Promise((resolve) => {
  if (server.listening) return resolve(`http://127.0.0.1:${server.address().port}`);
  server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
});
after(async () => {
  await releaseSandbox("docker-47183460").catch(() => {});
  server.close();
});

const as = (uid) => ({
  authorization: `Bearer ${process.env.SANDBOX_INTERNAL_TOKEN}`,
  ...(uid ? { "x-sandbox-user-id": uid } : {}),
});

test("enforcement is on for this file", () => {
  assert.equal(config.enforceOwnership, true);
});

test("adopted sandbox: another user gets 403, no identity gets 403, the owner gets through", async () => {
  await adoptOrphanSandboxes({ backend: be });
  const url = `${base}/v1/sandboxes/docker-47183460/processes`;

  const intruder = await fetch(url, { headers: as("intruder-uid"), signal: AbortSignal.timeout(10_000) });
  assert.equal(intruder.status, 403);
  const denied = await intruder.json();
  assert.equal(denied?.error?.details?.reason, "owner_mismatch", JSON.stringify(denied));

  const anon = await fetch(url, { headers: as(null), signal: AbortSignal.timeout(10_000) });
  assert.equal(anon.status, 403);
  await anon.text();

  const owner = await fetch(url, { headers: as("owner-uid"), signal: AbortSignal.timeout(10_000) });
  assert.notEqual(owner.status, 403);
  assert.notEqual(owner.status, 404, "the adopted sandbox exists for its owner");
  await owner.text();
});

test("the session route also enforces the adopted owner", async () => {
  const url = `${base}/v1/sessions/s_owned/sandbox`;
  const intruder = await fetch(url, { headers: as("intruder-uid"), signal: AbortSignal.timeout(10_000) });
  assert.equal(intruder.status, 403);
  await intruder.text();
  const owner = await fetch(url, { headers: as("owner-uid"), signal: AbortSignal.timeout(10_000) });
  assert.equal(owner.status, 200);
  const body = await owner.json();
  assert.equal(body.sandbox_id ?? body.sandboxId, "docker-47183460");
});

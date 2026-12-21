/**
 * pool/image-reuse.e2e.test.mjs — a sandbox is only reused for the SAME image.
 *
 * Before: the per-owner singleton (workspace_mode "user") was keyed by owner
 * alone, so a request for a benchmark task image silently got the owner's
 * standard sandbox. Now the requested image is part of the reuse key, a
 * request without one behaves exactly as before, and the route refuses any
 * image the operator has not allowlisted before the pool does anything.
 * Goes through the real server.mjs with a fake backend.
 */
process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "image-reuse-internal-token";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.AGENT_WORKSPACE_S3 = "1";
process.env.SANDBOX_WORKSPACE_MOUNT = "in-guest";
process.env.WEED_S3_ENDPOINT = "";
delete process.env.SANDBOX_DOCKER_IMAGE;
delete process.env.SANDBOX_DOCKER_NETWORK;
delete process.env.SANDBOX_IMAGE_ALLOWLIST;

import test, { after } from "node:test";
import assert from "node:assert/strict";

const TASK_A = "ghcr.io/acme/bench/task-a@sha256:" + "a".repeat(64);
const TASK_B = "localhost/tbench/task-b:1";

const cube = await import("../cube/index.mjs");
let ctr = 0;
const created = [];
cube.setBackend({
  createSandbox: async ({ userId, sessionId, image }) => {
    created.push({ sessionId, image: image ?? null });
    return { sandboxId: `img-${++ctr}`, workspaceId: `ws-${ctr}`, workspaceDir: "/tmp/img", userId, sessionId };
  },
  destroySandbox: async () => undefined,
});

const { server, matchRoute } = await import("../server.mjs");
server.listen(0, "127.0.0.1");
const { releaseSandbox } = await import("./manager.mjs");
const base = await new Promise((resolve) => {
  if (server.listening) return resolve(`http://127.0.0.1:${server.address().port}`);
  server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
});
after(() => { server.close(); });

const post = (body) => fetch(`${base}/v1/sandboxes`, {
  method: "POST",
  headers: {
    authorization: `Bearer ${process.env.SANDBOX_INTERNAL_TOKEN}`,
    "content-type": "application/json",
    "x-sandbox-user-id": body.user_id,
  },
  body: JSON.stringify({ workspace_mode: "user", ...body }),
  signal: AbortSignal.timeout(5_000),
});
const alloc = async (body) => {
  const r = await post(body);
  assert.equal(r.status, 200, await r.clone().text());
  return r.json();
};

test("allowlist unset: an image request is refused (403) and nothing is allocated or reused", async () => {
  // CAC self-check `route-exists`: the 403 below means something only if the route exists.
  assert.ok(matchRoute("POST", "/v1/sandboxes"), "POST /v1/sandboxes is a route");
  const std = await alloc({ user_id: "u0", session_id: "s0" });
  const before = created.length;
  const r = await post({ user_id: "u0", session_id: "s0", image: TASK_A });
  assert.equal(r.status, 403);
  const body = await r.json();
  assert.equal(body.error?.code ?? body.code, "image_not_allowed");
  assert.equal(created.length, before, "no sandbox started");
  // The standard sandbox is untouched and still the session's.
  const again = await alloc({ user_id: "u0", session_id: "s0" });
  assert.equal(again.sandbox_id, std.sandbox_id);
  await releaseSandbox(std.sandbox_id);
});

test("image + machine is a 400, not a silently ignored image", async () => {
  process.env.SANDBOX_IMAGE_ALLOWLIST = "ghcr.io/acme/bench/*";
  try {
    const r = await post({ user_id: "u0m", session_id: "s0m", image: TASK_A, machine: { id: "m1", kind: "local" } });
    assert.equal(r.status, 400);
  } finally {
    delete process.env.SANDBOX_IMAGE_ALLOWLIST;
  }
});

test("reuse is by image: standard and each task image get their own sandbox; no image = the old singleton", async () => {
  process.env.SANDBOX_IMAGE_ALLOWLIST = `ghcr.io/acme/bench/*,localhost/tbench/*;user=image`;
  try {
    const std1 = await alloc({ user_id: "u1", session_id: "s-std-1" });
    const std2 = await alloc({ user_id: "u1", session_id: "s-std-2" });
    assert.equal(std2.sandbox_id, std1.sandbox_id, "no image: per-user singleton unchanged");
    assert.equal(std2.reconnect, true);

    const a1 = await alloc({ user_id: "u1", session_id: "s-a-1", image: TASK_A });
    assert.notEqual(a1.sandbox_id, std1.sandbox_id, "a task image never lands on the standard sandbox");
    assert.equal(created.at(-1).image, TASK_A, "the backend is asked for that image");

    const a2 = await alloc({ user_id: "u1", session_id: "s-a-2", image: TASK_A });
    assert.equal(a2.sandbox_id, a1.sandbox_id, "same image → reused");

    const b1 = await alloc({ user_id: "u1", session_id: "s-b-1", image: TASK_B });
    assert.ok(![std1.sandbox_id, a1.sandbox_id].includes(b1.sandbox_id), "another image → another sandbox");

    // A session that switches from the standard sandbox to a task image (and back)
    // follows the image instead of keeping its old mapping.
    const sw = await alloc({ user_id: "u1", session_id: "s-std-1", image: TASK_A });
    assert.equal(sw.sandbox_id, a1.sandbox_id);
    const back = await alloc({ user_id: "u1", session_id: "s-std-1" });
    assert.equal(back.sandbox_id, std1.sandbox_id);

    // Another user's request for the same image gets their own sandbox.
    const other = await alloc({ user_id: "u2", session_id: "s-u2", image: TASK_A });
    assert.ok(![std1.sandbox_id, a1.sandbox_id, b1.sandbox_id].includes(other.sandbox_id));

    // Releasing the task sandbox frees only its slot.
    await releaseSandbox(a1.sandbox_id);
    const std3 = await alloc({ user_id: "u1", session_id: "s-std-3" });
    assert.equal(std3.sandbox_id, std1.sandbox_id);
    const a3 = await alloc({ user_id: "u1", session_id: "s-a-3", image: TASK_A });
    assert.notEqual(a3.sandbox_id, a1.sandbox_id, "a fresh task sandbox after release");

    for (const s of [std1, b1, other, a3]) await releaseSandbox(s.sandbox_id);
  } finally {
    delete process.env.SANDBOX_IMAGE_ALLOWLIST;
  }
});

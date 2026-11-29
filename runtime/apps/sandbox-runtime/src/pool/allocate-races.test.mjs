/**
 * 2026-11-12 驗收：配置時的兩個競態。
 *
 *   · 釋放中的沙盒不能再被接回去（reuse_for_session／reuse_for_user）：釋放在拿掉對應之前會先 await 收終端機、
 *     收本機代理，那段時間 allocate 以前會回 reconnect:true 和一個下一刻就被銷毀的 id。
 *   · 主機上限與每人配額要把「開機中」的算進去：docker 冷開機要好幾秒，以前只數 active，
 *     同時冷開機的人各自看到還差一台、全部開成功。
 */
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "2";
process.env.SANDBOX_POOL_TOTAL_MAX = "3";

import test from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
let ctr = 0;
let createGate = null; // when set, createSandbox waits on it (a slow cold start)
cube.resetBackend();
cube.setBackend({
  createSandbox: async ({ userId, sessionId }) => {
    if (createGate) await createGate;
    return { sandboxId: `race_${++ctr}`, workspaceId: `ws_${ctr}`, workspaceDir: `/tmp/race_${ctr}`, userId, sessionId };
  },
  destroySandbox: async () => undefined,
});
const { allocateSandbox, releaseSandbox, listActive } = await import("./manager.mjs");
const { localAgentSessions } = await import("../agent/registry.mjs");

async function releaseAll() {
  for (const e of listActive()) await releaseSandbox(e.sandboxId);
}

test("a sandbox that is being released is not handed out again; the caller gets a fresh one", async () => {
  const params = { userId: "ur", sessionId: "sr", workspaceMode: "user" };
  const first = await allocateSandbox(params);
  const s1 = first.entry.sandboxId;

  // Hold the release inside its pre-delete awaits (closing local agent sessions).
  const realRelease = localAgentSessions.release;
  let open;
  const gate = new Promise((r) => { open = r; });
  localAgentSessions.release = async (...a) => { await gate; return realRelease.apply(localAgentSessions, a); };
  try {
    const releasing = releaseSandbox(s1);
    const again = allocateSandbox(params);
    await new Promise((r) => setTimeout(r, 10));
    open();
    await releasing;
    const r = await again;
    assert.notEqual(r.entry.sandboxId, s1, "handed out the sandbox that was being destroyed");
    assert.notEqual(r.reconnect, true);
    assert.ok(listActive().some((e) => e.sandboxId === r.entry.sandboxId), "the fresh sandbox is live");
  } finally {
    localAgentSessions.release = realRelease;
    await releaseAll();
  }
});

test("the host cap counts sandboxes still starting: concurrent cold starts cannot overshoot it", async () => {
  let open;
  createGate = new Promise((r) => { open = r; });
  try {
    const attempts = ["h1", "h2", "h3", "h4", "h5"].map((u) => allocateSandbox({ userId: u, sessionId: `${u}-s` }).then(
      (v) => ({ ok: true, v }), (e) => ({ ok: false, e }),
    ));
    await new Promise((r) => setTimeout(r, 10));
    open();
    const results = await Promise.all(attempts);
    const ok = results.filter((r) => r.ok).length;
    assert.equal(ok, 3, `SANDBOX_POOL_TOTAL_MAX=3 but ${ok} sandboxes were created`);
    for (const r of results.filter((x) => !x.ok)) assert.equal(r.e.code, "pool_exhausted");
  } finally {
    createGate = null;
    await releaseAll();
  }
});

test("the per-user quota counts a second slot still starting (personal + project at once)", async () => {
  await allocateSandbox({ userId: "uq", sessionId: "uq-1", workspaceMode: "user" });
  let open;
  createGate = new Promise((r) => { open = r; });
  try {
    const a = allocateSandbox({ userId: "uq", sessionId: "uq-2", workspaceMode: "user", workspaceOwner: "project:p1" }).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
    const b = allocateSandbox({ userId: "uq", sessionId: "uq-3", workspaceMode: "user", workspaceOwner: "org:o1" }).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
    await new Promise((r) => setTimeout(r, 10));
    open();
    const results = await Promise.all([a, b]);
    assert.equal(results.filter((r) => r.ok).length, 1, "SANDBOX_USER_MAX_ACTIVE=2 but the user got 3");
    assert.equal(results.find((r) => !r.ok).e.code, "user_quota_exceeded");
  } finally {
    createGate = null;
    await releaseAll();
  }
});

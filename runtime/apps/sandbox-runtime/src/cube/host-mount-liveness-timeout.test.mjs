// 批次 7.1 C3：host-premounted 的掛載探測（opendir／stat）有上限，而且同一個路徑單飛。
//
// FUSE 伺服器還活著但卡在 filer 時，opendir／stat 永遠不回；以前沒有上限，每一次配置都等到引擎 240 秒的硬上限。
// 成對：卡住 → 在上限內以 workspace_tree_mount_dead 拒絕；正常 → 通過。單飛：同時 5 次只呼叫探測 1 次。
// 卡住的探測不能讓掛載「永遠死」：恢復之後（過了 staleMs）新的探測要能說它活了。
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { boundedProbe, createPreMountedHostMountManager, ProbeTimeoutError } from "./host-mount.mjs";

const mountRoot = mkdtempSync(join(tmpdir(), "ava-mount-liveness-"));
const bucket = "cm-agent-artifacts";
const subpath = "users/u1/workspace";
const PRE_CFG = { mode: "host-premounted", mountRoot, readyTimeoutMs: 1000, idleUnmountSec: 0, workspaceGid: null };
after(() => rmSync(mountRoot, { recursive: true, force: true }));
const never = () => new Promise(() => {});
// 卡住的探測是 never-resolving promise：事件迴圈要有東西撐著，計時器才跑得到。
const keepAlive = () => { const t = setInterval(() => {}, 1000); return () => clearInterval(t); };

function manager(isMountLive, extra = {}) {
  return createPreMountedHostMountManager({
    config: PRE_CFG,
    // This fixture exercises liveness without running the host's workspace repair image.
    image: null,
    probeMounts: async () => new Set([join(mountRoot, bucket)]),
    isMountLive,
    probeTimeoutMs: 50,
    treeHealthOptions: { maxAgeMs: 0 },
    ...extra,
  });
}

test("opendir 永遠不回 → 約 50 ms 內以 workspace_tree_mount_dead 拒絕（訊息說是卡住、要重啟掛載）", { timeout: 3000 }, async () => {
  const stop = keepAlive();
  try {
    const m = manager(never);
    const t0 = Date.now();
    await assert.rejects(m.acquire({ bucket, subpath }), (err) => {
      assert.equal(err.code, "workspace_tree_mount_dead");
      assert.match(err.message, /did not answer within 50ms/);
      return true;
    });
    assert.ok(Date.now() - t0 < 1000, `等了 ${Date.now() - t0} ms`);
  } finally { stop(); }
});

test("對照：opendir 正常回 true → 通過", async () => {
  const m = manager(async () => true);
  const hold = await m.acquire({ bucket, subpath });
  assert.equal(hold.mountPath, join(mountRoot, bucket, subpath));
});

test("per-bucket 拓撲之外：樹的 stat 永遠不回 → 同樣是 workspace_tree_mount_dead，不是無限等", { timeout: 3000 }, async () => {
  const stop = keepAlive();
  try {
    const m = manager(async () => true, {
      probeMounts: async () => new Set([mountRoot]),   // root topology: the bucket is a child of the mount
      statPath: never,
    });
    await assert.rejects(m.acquire({ bucket, subpath }), (err) => {
      assert.equal(err.code, "workspace_tree_mount_dead");
      return true;
    });
  } finally { stop(); }
});

test("單飛：同一路徑同時 5 次，探測只被呼叫 1 次（卡住的 opendir 不會越積越多）", { timeout: 3000 }, async () => {
  const stop = keepAlive();
  try {
    let calls = 0;
    const probe = boundedProbe(() => { calls += 1; return never(); }, { timeoutMs: 50 });
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => probe(join(mountRoot, "x"))));
    assert.equal(calls, 1);
    assert.ok(results.every((r) => r.status === "rejected" && r.reason instanceof ProbeTimeoutError));
  } finally { stop(); }
});

test("恢復：卡住的探測過了 staleMs 就不再共用 —— 新的探測回 true，掛載就是活的", { timeout: 3000 }, async () => {
  const stop = keepAlive();
  try {
    let clock = 0;
    let healthy = false;
    let calls = 0;
    const probe = boundedProbe(() => { calls += 1; return healthy ? Promise.resolve(true) : never(); }, { timeoutMs: 30, staleMs: 100, now: () => clock });
    await assert.rejects(probe("/m"), ProbeTimeoutError);
    healthy = true;
    clock = 50;    // 舊的還在飛、還沒過期：共用它，照樣逾時（對照）
    await assert.rejects(probe("/m"), ProbeTimeoutError);
    assert.equal(calls, 1);
    clock = 200;   // 過期了：開新的
    assert.equal(await probe("/m"), true);
    assert.equal(calls, 2);
  } finally { stop(); }
});

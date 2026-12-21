/**
 * 管理後台 ▸ Sandbox 中心 ▸ 沙盒 ▸「自訂每台資源」（2026-10-30）。
 *
 * 以前後台那三格（記憶體／CPU／程序數）存進資料庫，卻沒有任何程式讀 —— 沙盒一直用環境變數
 * SANDBOX_DEFAULT_*。現在跟其他沙盒政策走同一條路：app 推 POST /v1/pool/policy，新開的沙盒
 * 照它開；開關關著（或舊 app 根本沒帶這一格）＝部署預設，一個字都不變。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createDockerClient } from "./docker.mjs";
import { getPoolPolicy, resetPoolPolicyForTests, resourceDefaults, setPoolPolicy } from "../pool/policy.mjs";

// 這支測的是 in-guest 掛載路徑（entrypoint 自己 weed-mount、容器要帶 FUSE 旗標）。程式碼預設已改成
// host-premounted（ISS-0432 B2-7），所以這裡明講 in-guest，不靠預設值。
process.env.SANDBOX_WORKSPACE_MOUNT = "in-guest";

async function runFlags(clientOpts = {}) {
  const calls = [];
  const runner = async (args) => { calls.push([...args]); return args[0] === "run" ? "container-abc123def456\n" : ""; };
  const client = createDockerClient({ dockerRunner: runner, defaultCpus: 2, defaultMemoryMb: 2048, defaultPidsLimit: 512, ...clientOpts });
  await client.createSandbox({ userId: "u-r", sessionId: "sess-r", workspaceMountPath: "/mnt/agent-fs/u-r/sess-r" });
  const run = calls.find((a) => a[0] === "run");
  const flag = (name) => { const i = run.indexOf(name); return i === -1 ? null : run[i + 1]; };
  return { flag, client };
}

test("switch on: a new sandbox gets the admin's memory / CPU / pids", async (t) => {
  t.after(resetPoolPolicyForTests);
  assert.equal(setPoolPolicy({ resources: { enabled: true, memoryMb: 4096, cpus: 1.5, pidsLimit: 300 } }), true);
  const { flag } = await runFlags();
  assert.equal(flag("--memory"), "4096m");
  assert.equal(flag("--memory-swap"), "4096m", "swap stays pinned to RAM — the admin number must not open host swap");
  assert.equal(flag("--cpus"), "1.5");
  assert.equal(flag("--pids-limit"), "300");
});

test("switch off: the deployment default, even with numbers stored", async (t) => {
  t.after(resetPoolPolicyForTests);
  assert.equal(setPoolPolicy({ resources: { enabled: false, memoryMb: 4096, cpus: 1.5, pidsLimit: 300 } }), true);
  const { flag } = await runFlags();
  assert.equal(flag("--memory"), "2048m");
  assert.equal(flag("--cpus"), "2");
  assert.equal(flag("--pids-limit"), "512");
});

test("an older app that never sends `resources` leaves the deployment default", async (t) => {
  t.after(resetPoolPolicyForTests);
  setPoolPolicy({ resources: { enabled: true, memoryMb: 4096, cpus: 1, pidsLimit: 300 } });
  assert.equal(setPoolPolicy({ cap: { enabled: true, max: 4 } }), true);
  assert.equal(getPoolPolicy().resources.enabled, false, "a push without the block is 'off', not 'whatever was pushed before'");
  const { flag } = await runFlags();
  assert.equal(flag("--memory"), "2048m");
});

test("a caller's explicit resource_quota still wins over the admin default", async (t) => {
  t.after(resetPoolPolicyForTests);
  setPoolPolicy({ resources: { enabled: true, memoryMb: 4096, cpus: 1, pidsLimit: 300 } });
  const calls = [];
  const runner = async (args) => { calls.push([...args]); return args[0] === "run" ? "container-abc123def456\n" : ""; };
  const client = createDockerClient({ dockerRunner: runner });
  await client.createSandbox({ userId: "u-r", sessionId: "s2", workspaceMountPath: "/mnt/agent-fs/u-r/s2", resourceQuota: { memMb: 1024 } });
  const run = calls.find((a) => a[0] === "run");
  assert.equal(run[run.indexOf("--memory") + 1], "1024m");
  assert.equal(run[run.indexOf("--cpus") + 1], "1", "fields the caller left out fall to the admin default");
});

test("the CPU tuner's baseline follows the admin CPU for sandboxes it adopted without a label", () => {
  const off = resourceDefaults({ cpus: 2, memoryMb: 2048, pidsLimit: 512 }, { resources: { enabled: false } });
  const on = resourceDefaults({ cpus: 2, memoryMb: 2048, pidsLimit: 512 }, { resources: { enabled: true, cpus: 3, memoryMb: 1024, pidsLimit: 100 } });
  assert.deepEqual(off, { cpus: 2, memoryMb: 2048, pidsLimit: 512 });
  assert.deepEqual(on, { cpus: 3, memoryMb: 1024, pidsLimit: 100 });
});

test("garbage is refused whole — a half-valid policy does not land", (t) => {
  t.after(resetPoolPolicyForTests);
  assert.equal(setPoolPolicy({ resources: { enabled: "yes" } }), false);
  assert.equal(setPoolPolicy({ resources: { enabled: true, memoryMb: "lots" } }), false);
  assert.equal(getPoolPolicy().resources.enabled, false);
  assert.equal(setPoolPolicy({ resources: { enabled: true, memoryMb: 10, cpus: 0, pidsLimit: 1 } }), true, "out of range clamps");
  assert.deepEqual({ ...getPoolPolicy().resources }, { enabled: true, memoryMb: 256, cpus: 0.1, pidsLimit: 64 });
});

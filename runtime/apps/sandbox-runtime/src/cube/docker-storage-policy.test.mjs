/** 後台「每台磁碟上限」真的變成 `docker run --storage-opt size=`。 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { createDockerClient } from "./docker.mjs";
import { resetPoolPolicyForTests, setPoolPolicy } from "../pool/policy.mjs";

// 掛載模式跟磁碟上限無關（--storage-opt 在 buildRunArgs 裡、哪一種掛載都一樣）。不寫的話會吃 process.env 的預設值，
// 而 8bb23cde2（B2-7）把預設改成 host-premounted —— 那要一個 host mount manager，createDockerClient 一建就丟 config_error。
// 跟 docker-adopt-edges.test.mjs 一樣明寫 in-guest，測試不看跑它的機器的 env。
const MOUNT = { workspaceMountMode: "in-guest" };

async function storageFlag(clientOpts = {}) {
  const calls = [];
  const runner = async (args) => { calls.push([...args]); return args[0] === "run" ? "container-abc123def456\n" : ""; };
  const client = createDockerClient({ ...MOUNT, dockerRunner: runner, defaultCpus: 2, defaultMemoryMb: 2048, defaultPidsLimit: 512, ...clientOpts });
  await client.createSandbox({ userId: "u-s", sessionId: "sess-s", workspaceMountPath: "/mnt/agent-fs/u-s/sess-s" });
  const run = calls.find((a) => a[0] === "run");
  const i = run.indexOf("--storage-opt");
  return i === -1 ? null : run[i + 1];
}

test("switch on: a new sandbox gets the admin's disk limit", async (t) => {
  t.after(resetPoolPolicyForTests);
  assert.equal(setPoolPolicy({ storage: { enabled: true, sizeGb: 64 } }), true);
  assert.equal(await storageFlag({ defaultStorageSizeGb: 20, storageQuotaForce: true }), "size=64G");
});

test("switch off: the deployment default, even with a number stored", async (t) => {
  t.after(resetPoolPolicyForTests);
  assert.equal(setPoolPolicy({ storage: { enabled: false, sizeGb: 64 } }), true);
  assert.equal(await storageFlag({ defaultStorageSizeGb: 20, storageQuotaForce: true }), "size=20G");
});

test("the admin can set a limit even where the deployment set none (SANDBOX_DEFAULT_STORAGE_SIZE_GB=0)", async (t) => {
  t.after(resetPoolPolicyForTests);
  assert.equal(await storageFlag({ defaultStorageSizeGb: 0, storageQuotaForce: true }), null, "deployment: no limit");
  assert.equal(setPoolPolicy({ storage: { enabled: true, sizeGb: 30 } }), true);
  assert.equal(await storageFlag({ defaultStorageSizeGb: 0, storageQuotaForce: true }), "size=30G");
});

test("a driver that does not enforce quotas gets no flag, whatever the admin set (a cap that caps nothing is worse)", async (t) => {
  t.after(resetPoolPolicyForTests);
  assert.equal(setPoolPolicy({ storage: { enabled: true, sizeGb: 64 } }), true);
  // 不強制、而 `docker info` 回的 driver 不執行配額 → 不帶旗標。
  const calls = [];
  const runner = async (args) => {
    calls.push([...args]);
    if (args[0] === "info") return "overlay2|extfs\n";
    return args[0] === "run" ? "container-abc123def456\n" : "";
  };
  const client = createDockerClient({ ...MOUNT, dockerRunner: runner, defaultStorageSizeGb: 20, storageQuotaForce: false });
  await client.createSandbox({ userId: "u-s", sessionId: "sess-d", workspaceMountPath: "/mnt/agent-fs/u-s/sess-d" });
  const run = calls.find((a) => a[0] === "run");
  assert.equal(run.indexOf("--storage-opt"), -1);
});

// server.mjs 一 import 就會 listen，所以只釘住接線（兩個函式各有測試）。
test("server.mjs reports what the admin page reads from the same functions the pool enforces with", () => {
  const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server.mjs"), "utf8");
  assert.match(src, /resourceDefaults:\s*envResourceDefaults\(\)/);
  assert.match(src, /user_max_active:\s*effectiveUserMaxActive\(\)/);
  assert.doesNotMatch(src, /user_max_active:\s*config\.pool\.userMaxActive/, "the panel must not show the env value while a different cap is enforced");
});

/**
 * pool/phase-usage.test.mjs — 概覽「環境」卡要的階段與用量。
 *
 * 階段：配置中（佔位）→ starting、還原中 → starting、剛活動 → active、
 * 安靜超過 IDLE_PHASE_MS → idle、釋放中／剛釋放 → releasing、之後查不到。
 * 用量：CPU 要兩次讀數相減；**讀用量不能算活動**（否則沙盒永遠不被回收）。
 */
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";
process.env.SANDBOX_IDLE_PHASE_MS = "1000";

import test from "node:test";
import assert from "node:assert/strict";

// 這支測的是 in-guest 掛載路徑（entrypoint 自己 weed-mount、容器要帶 FUSE 旗標）。程式碼預設已改成
// host-premounted（ISS-0432 B2-7），所以這裡明講 in-guest，不靠預設值。
process.env.SANDBOX_WORKSPACE_MOUNT = "in-guest";

const cube = await import("../cube/index.mjs");
let ctr = 0;
let createGate = null;   // 設了就讓 createSandbox 卡住，模擬開機中
let destroyGate = null;  // 設了就讓 destroySandbox 卡住，模擬關機中
let usage = new Map();   // sandboxId → resourceUsage 的回傳
cube.resetBackend();
cube.setBackend({
  createSandbox: async ({ userId, sessionId }) => {
    if (createGate) await createGate;
    return { sandboxId: `ph_${++ctr}`, workspaceId: `ws_${ctr}`, workspaceDir: `/tmp/ph_${ctr}`, userId, sessionId };
  },
  destroySandbox: async () => { if (destroyGate) await destroyGate; },
  resourceUsage: async (id) => (usage.has(id) ? usage.get(id) : null),
});
const { allocateSandbox, releaseSandbox, getActive, lookupSessionPhase, lookupUserPhase, sandboxPhase, IDLE_PHASE_MS } = await import("./manager.mjs");
const { sandboxUsage, coresFromSamples, _resetUsageForTests } = await import("./usage.mjs");
const { parseCgroupUsage } = await import("../cube/docker.mjs");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function gate() { let open; const p = new Promise((r) => { open = r; }); return { p, open }; }
async function settleRestore(id) {
  for (let i = 0; i < 50 && getActive(id).restorePromise; i += 1) await wait(5);
}

test("配置中的 session 與 slot 查得到 starting（沒有 sandbox_id），配好之後換成 entry", { timeout: 5_000 }, async () => {
  const g = gate();
  createGate = g.p;
  const pending = allocateSandbox({ userId: "u-start", sessionId: "s-start", workspaceMode: "user", workspaceOwner: "user:u-start" });
  // 第一次配置前會先跑 filer 探測，等它走到 createSandbox
  for (let i = 0; i < 300 && !lookupSessionPhase("s-start"); i += 1) await wait(10);
  assert.equal(lookupSessionPhase("s-start")?.phase, "starting");
  assert.ok(lookupSessionPhase("s-start").placeholder, "開機中是佔位，不是 entry");
  assert.equal(lookupUserPhase("u-start", "u-start")?.phase, "starting", "裸 userId 也要落在同一個 slot");
  assert.equal(lookupSessionPhase("s-other"), null);
  g.open();
  createGate = null;
  const { entry } = await pending;
  assert.equal(lookupSessionPhase("s-start").entry?.sandboxId, entry.sandboxId);
  await settleRestore(entry.sandboxId);
  assert.equal(lookupSessionPhase("s-start").phase, "active");
});

test("配置失敗時佔位要清掉，不能永遠 starting", { timeout: 5_000 }, async () => {
  createGate = Promise.reject(new Error("boom"));
  createGate.catch(() => {});
  await assert.rejects(allocateSandbox({ userId: "u-fail", sessionId: "s-fail" }));
  createGate = null;
  assert.equal(lookupSessionPhase("s-fail"), null);
});

test("還原中是 starting；安靜超過門檻是 idle；有活動回到 active", { timeout: 5_000 }, async () => {
  const { entry } = await allocateSandbox({ userId: "u-idle", sessionId: "s-idle" });
  const real = entry.restorePromise;
  entry.restorePromise = new Promise(() => {});
  assert.equal(sandboxPhase(entry), "starting");
  entry.restorePromise = null;
  await real;
  assert.equal(sandboxPhase(entry), "active");
  entry.lastActivityAt = Date.now() - IDLE_PHASE_MS - 10;
  assert.equal(sandboxPhase(entry), "idle");
  entry.lastActivityAt = Date.now();
  assert.equal(sandboxPhase(entry), "active");
});

test("釋放中與剛釋放都是 releasing；墓碑過期後查不到", { timeout: 10_000 }, async () => {
  const { entry } = await allocateSandbox({ userId: "u-rel", sessionId: "s-rel", workspaceMode: "user", workspaceOwner: "user:u-rel" });
  await settleRestore(entry.sandboxId);
  const g = gate();
  destroyGate = g.p;
  const releasing = releaseSandbox(entry.sandboxId);
  await wait(10);
  assert.equal(lookupSessionPhase("s-rel")?.phase, "releasing");
  assert.equal(lookupUserPhase("u-rel", "user:u-rel")?.phase, "releasing");
  assert.equal((await sandboxUsage(entry.sandboxId)).phase, "releasing");
  g.open();
  destroyGate = null;
  await releasing;
  assert.equal(lookupSessionPhase("s-rel")?.phase, "releasing", "剛釋放完還要留幾秒給輪詢的人");
  await wait(4_200);
  assert.equal(lookupSessionPhase("s-rel"), null);
  await assert.rejects(sandboxUsage(entry.sandboxId), (err) => Number(err?.status) === 404);
});

test("用量：第一次 cpu 沒有讀數，第二次用差值算核數；記憶體照讀；不算活動", { timeout: 5_000 }, async () => {
  _resetUsageForTests();
  const { entry } = await allocateSandbox({ userId: "u-use", sessionId: "s-use" });
  await settleRestore(entry.sandboxId);
  const id = entry.sandboxId;
  entry.lastActivityAt = Date.now() - 60_000;
  const before = { lastActivityAt: entry.lastActivityAt, idleAt: entry.idleAt };
  usage.set(id, { cpuUsageUsec: 1_000_000, cpuLimitCores: 2, memoryCurrentBytes: 600 * 1024 * 1024, memoryMaxBytes: 2048 * 1024 * 1024 });
  const t0 = Date.now();
  const first = await sandboxUsage(id, { now: t0 });
  assert.equal(first.phase, "idle");
  assert.deepEqual(first.cpu, { usedCores: null, limitCores: 2 });
  assert.deepEqual(first.memory, { usedBytes: 600 * 1024 * 1024, limitBytes: 2048 * 1024 * 1024 });
  usage.set(id, { cpuUsageUsec: 1_000_000 + 1_500_000, cpuLimitCores: 2, memoryCurrentBytes: 1, memoryMaxBytes: 2 });
  const second = await sandboxUsage(id, { now: t0 + 1000 });
  assert.equal(second.cpu.usedCores, 1.5);
  assert.equal(entry.lastActivityAt, before.lastActivityAt, "讀用量不能 touchActivity");
  assert.equal(entry.idleAt, before.idleAt);
  assert.ok(second.idleAt, "idleAt 要回給畫面算倒數");
});

test("後端量不到（非 docker）就只回階段", { timeout: 5_000 }, async () => {
  const { entry } = await allocateSandbox({ userId: "u-none", sessionId: "s-none" });
  const out = await sandboxUsage(entry.sandboxId);
  assert.equal(out.cpu, null);
  assert.equal(out.memory, null);
  assert.ok(["starting", "active"].includes(out.phase));
});

test("coresFromSamples：間隔太短、計數倒退都不算；超過上限夾住", () => {
  assert.equal(coresFromSamples(null, { usec: 1, at: 1 }), null);
  assert.equal(coresFromSamples({ usec: 0, at: 0 }, { usec: 100, at: 50 }), null);
  assert.equal(coresFromSamples({ usec: 500, at: 0 }, { usec: 100, at: 1000 }), null);
  assert.equal(coresFromSamples({ usec: 0, at: 0 }, { usec: 5_000_000, at: 1000 }, 2), 2);
  assert.equal(coresFromSamples({ usec: 0, at: 0 }, { usec: 300_000, at: 1000 }), 0.3);
});

test("parseCgroupUsage：cgroup v2 的四個檔案；max 代表沒上限", () => {
  const out = "usage_usec 123456\nmemory_current 641728512\nmemory_max 2147483648\ncpu_max 200000 100000\n";
  assert.deepEqual(parseCgroupUsage(out), { cpuUsageUsec: 123456, memoryCurrentBytes: 641728512, memoryMaxBytes: 2147483648, cpuLimitCores: 2 });
  const unlimited = parseCgroupUsage("usage_usec 1\nmemory_current 5\nmemory_max max\ncpu_max max 100000\n");
  assert.equal(unlimited.memoryMaxBytes, null);
  assert.equal(unlimited.cpuLimitCores, null);
  assert.deepEqual(parseCgroupUsage(""), { cpuUsageUsec: null, memoryCurrentBytes: null, memoryMaxBytes: null, cpuLimitCores: null });
});

test("parseCgroupUsage：記憶體扣掉可回收的檔案快取（跟 docker stats 一樣），扣不到就照原值、不會變負", () => {
  // 正式站實測：memory.current 1.2 GB、docker stats 124 MiB —— 差的就是 weed-mount 讀過的頁快取。
  const out = "usage_usec 1\nmemory_current 1288490188\ninactive_file 1157627904\nmemory_max 2147483648\n";
  assert.equal(parseCgroupUsage(out).memoryCurrentBytes, 1288490188 - 1157627904);
  assert.equal(parseCgroupUsage("memory_current 100\n").memoryCurrentBytes, 100, "沒有 memory.stat 照舊");
  assert.equal(parseCgroupUsage("memory_current 100\ninactive_file 900\n").memoryCurrentBytes, 0);
});

test("docker 後端 resourceUsage：一次 docker exec 讀 cgroup，不經過 /exec；memory.max 是 max 時用開機上限", { timeout: 10_000 }, async () => {
  const { createDockerClient } = await import("../cube/docker.mjs");
  const calls = [];
  const runner = async (args) => {
    calls.push([...args]);
    if (args[0] === "run") return "container-usage-1\n";
    if (args[0] === "exec" && String(args.at(-1)).includes("memory.current")) {
      return "usage_usec 42\nmemory_current 1048576\nmemory_max max\ncpu_max 150000 100000\n";
    }
    return "";
  };
  const client = createDockerClient({ dockerRunner: runner, defaultMemoryMb: 1024 });
  const { sandboxId } = await client.createSandbox({ userId: "u-d", sessionId: "s-d", workspaceMountPath: "/mnt/agent-fs/u-d/s-d" });
  const out = await client.resourceUsage(sandboxId);
  assert.deepEqual(out, { cpuUsageUsec: 42, cpuLimitCores: 1.5, memoryCurrentBytes: 1048576, memoryMaxBytes: 1024 * 1024 * 1024 });
  const exec = calls.find((c) => c[0] === "exec" && String(c.at(-1)).includes("memory.current"));
  assert.equal(exec[1], "container-usage-1");
  assert.equal(await client.resourceUsage("docker-nope"), null);
});

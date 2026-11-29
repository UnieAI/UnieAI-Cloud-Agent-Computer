/**
 * pool/sandbox-status.e2e.test.mjs —— 概覽「環境」卡在 runtime 這一端的兩條路，走真的 server.mjs。
 *
 *   · GET /v1/sessions/:id/sandbox、/v1/users/:id/sandbox：開機中要答 starting（不是 404），
 *     而且不給 sandbox_id；別人問（強制隔離）照樣 404。
 *   · GET /v1/sandboxes/:id/usage：階段＋CPU／記憶體，ownership 跟 /v1/sandboxes/:id 一樣。
 *
 * 唯一的替身是後端（開不了真的容器）；路由表、token、ownership 都是真的。
 */
process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "status-internal-token";
process.env.SANDBOX_ENFORCE_OWNERSHIP = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";

import test, { after } from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
let createGate = null;
let ctr = 0;
cube.setBackend({
  createSandbox: async ({ userId, sessionId }) => {
    if (createGate) await createGate;
    return { sandboxId: `st-${++ctr}`, workspaceId: `ws-${ctr}`, workspaceDir: "/tmp/st", userId, sessionId };
  },
  destroySandbox: async () => undefined,
  resourceUsage: async () => ({ cpuUsageUsec: 5_000_000, cpuLimitCores: 2, memoryCurrentBytes: 300 * 1024 * 1024, memoryMaxBytes: 2048 * 1024 * 1024 }),
});
const { server, assertSandboxModeSafe, matchRoute } = await import("../server.mjs");
assertSandboxModeSafe();
server.listen(0, "127.0.0.1");
const { allocateSandbox, releaseSandbox, getActive } = await import("./manager.mjs");

const base = await new Promise((resolve) => {
  if (server.listening) return resolve(`http://127.0.0.1:${server.address().port}`);
  server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
});
after(() => { server.close(); });

const as = (userId) => ({ authorization: `Bearer ${process.env.SANDBOX_INTERNAL_TOKEN}`, "x-sandbox-user-id": userId });
const get = (path, userId) => fetch(`${base}${path}`, { headers: as(userId), signal: AbortSignal.timeout(5_000) });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));


// CAC route-exists rule: prove each route this file refuses is real, so a 404
// below means "not yours / not there", not "no such route".
test("the routes asserted below exist", () => {
  for (const [m, p] of [
    ["GET", "/v1/sessions/s-st/sandbox"],
    ["GET", "/v1/users/u-st/sandbox"],
    ["GET", "/v1/sandboxes/docker-0000aaaa/usage"],
    ["POST", "/v1/sandboxes/docker-0000aaaa/touch"],
  ]) assert.ok(matchRoute(m, p), `${m} ${p} is a route`);
});

test("開機中：session／user 查詢回 starting、沒有 sandbox_id；別人查不到", { timeout: 15_000 }, async () => {
  let open;
  createGate = new Promise((r) => { open = r; });
  const pending = allocateSandbox({ userId: "u-st", sessionId: "s-st", workspaceMode: "user", workspaceOwner: "user:u-st" });
  let res;
  for (let i = 0; i < 300; i += 1) {
    res = await get("/v1/sessions/s-st/sandbox", "u-st");
    if (res.status === 200) break;
    await res.text();
    await wait(10);
  }
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.phase, "starting");
  assert.equal(body.sandbox_id, null, "還沒好的沙盒不能給 id");
  const user = await get("/v1/users/u-st/sandbox", "u-st");
  assert.equal((await user.json()).phase, "starting");
  const stranger = await get("/v1/sessions/s-st/sandbox", "u-other");
  assert.equal(stranger.status, 404);
  await stranger.text();
  open();
  createGate = null;
  const { entry } = await pending;
  const after = await (await get("/v1/sessions/s-st/sandbox", "u-st")).json();
  assert.equal(after.sandbox_id, entry.sandboxId);
  assert.ok(["starting", "active"].includes(after.phase));
});

test("usage：主人拿得到階段與用量，別人 403；不存在 404", { timeout: 15_000 }, async () => {
  const { entry } = await allocateSandbox({ userId: "u-us", sessionId: "s-us" });
  for (let i = 0; i < 50 && getActive(entry.sandboxId).restorePromise; i += 1) await wait(5);
  const before = getActive(entry.sandboxId).lastActivityAt;
  const res = await get(`/v1/sandboxes/${entry.sandboxId}/usage`, "u-us");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.phase, "active");
  assert.deepEqual(body.cpu, { usedCores: null, limitCores: 2 }, "第一次沒有 CPU 差值");
  assert.equal(body.memory.usedBytes, 300 * 1024 * 1024);
  assert.ok(body.idleAt);
  assert.equal(getActive(entry.sandboxId).lastActivityAt, before, "輪詢用量不算活動");
  const other = await get(`/v1/sandboxes/${entry.sandboxId}/usage`, "u-other");
  assert.equal(other.status, 403);
  await other.text();
  const missing = await get("/v1/sandboxes/st-missing/usage", "u-us");
  assert.equal(missing.status, 404);
  await missing.text();
  await releaseSandbox(entry.sandboxId);
  const gone = await get(`/v1/sandboxes/${entry.sandboxId}/usage`, "u-us");
  assert.equal((await gone.json()).phase, "releasing", "剛釋放完還留著墓碑");
  const peek = await get(`/v1/sandboxes/${entry.sandboxId}/usage`, "u-other");
  assert.equal(peek.status, 404, "墓碑也照主人過濾");
  await peek.text();
});

test("touch：一輪還在跑，主人說一聲還在用就重算閒置；別人 403；不存在 404（不替誰開機）", { timeout: 15_000 }, async () => {
  const post = (path, userId) => fetch(`${base}${path}`, { method: "POST", headers: as(userId), signal: AbortSignal.timeout(5_000) });
  const { entry } = await allocateSandbox({ userId: "u-tc", sessionId: "s-tc" });
  for (let i = 0; i < 50 && getActive(entry.sandboxId).restorePromise; i += 1) await wait(5);
  getActive(entry.sandboxId).lastActivityAt = 1;
  const ok = await post(`/v1/sandboxes/${entry.sandboxId}/touch`, "u-tc");
  assert.equal(ok.status, 200);
  await ok.text();
  assert.ok(getActive(entry.sandboxId).lastActivityAt > 1, "touch 沒有重算閒置");
  const other = await post(`/v1/sandboxes/${entry.sandboxId}/touch`, "u-other");
  assert.equal(other.status, 403);
  await other.text();
  const missing = await post("/v1/sandboxes/docker-nope0000/touch", "u-tc");
  assert.equal(missing.status, 404);
  await missing.text();
  await releaseSandbox(entry.sandboxId);
});

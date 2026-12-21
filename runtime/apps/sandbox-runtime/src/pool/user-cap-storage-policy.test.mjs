/** 後台「每人上限」「每台磁碟上限」：關著＝env，開了用後台的數字，舊 app 推送＝關著，配額真的照上限擋。 */
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "2";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";
process.env.SANDBOX_DEFAULT_STORAGE_SIZE_GB = "20";

import test from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
let ctr = 0;
cube.resetBackend();
cube.setBackend({
  createSandbox: async ({ userId, sessionId }) => ({ sandboxId: `uc_${++ctr}`, workspaceId: `ws_${ctr}`, workspaceDir: `/tmp/uc_${ctr}`, userId, sessionId }),
  destroySandbox: async () => undefined,
});
const { allocateSandbox, releaseSandbox } = await import("./manager.mjs");
const { setPoolPolicy, getPoolPolicy, resetPoolPolicyForTests, effectiveUserMaxActive, storageSizeGbFor, envResourceDefaults } = await import("./policy.mjs");

test("not pushed: the deployment's env values", () => {
  resetPoolPolicyForTests();
  assert.equal(effectiveUserMaxActive(), 2);
  assert.equal(storageSizeGbFor(20), 20);
  assert.equal(envResourceDefaults().storageGb, 20, "reported to the admin page as the deployment default");
  assert.equal(envResourceDefaults().userMaxActive, 2);
});

test("an old app that does not send userCap/storage: both stay off", () => {
  resetPoolPolicyForTests();
  assert.equal(setPoolPolicy({ cap: { enabled: true, max: 9 } }), true);
  assert.equal(getPoolPolicy().userCap.enabled, false);
  assert.equal(effectiveUserMaxActive(), 2);
  assert.equal(storageSizeGbFor(20), 20);
});

test("switched on: the admin's numbers win; a bad value rejects the whole push", () => {
  resetPoolPolicyForTests();
  assert.equal(setPoolPolicy({ userCap: { enabled: true, max: 5 }, storage: { enabled: true, sizeGb: 64 } }), true);
  assert.equal(effectiveUserMaxActive(), 5);
  assert.equal(storageSizeGbFor(20), 64);
  assert.equal(setPoolPolicy({ userCap: { enabled: "yes", max: 5 } }), false);
  assert.equal(effectiveUserMaxActive(), 5, "the previous policy stays");
});

test("allocation is refused at the effective per-user limit", async () => {
  resetPoolPolicyForTests();
  assert.equal(setPoolPolicy({ userCap: { enabled: true, max: 1 } }), true);
  const a = await allocateSandbox({ userId: "u-cap", sessionId: "cap-1" });
  await assert.rejects(allocateSandbox({ userId: "u-cap", sessionId: "cap-2" }), (err) => err?.code === "user_quota_exceeded" && err?.details?.limit === 1);
  // 調高之後同一個人就能再開一台，不用重新部署。
  assert.equal(setPoolPolicy({ userCap: { enabled: true, max: 3 } }), true);
  const b = await allocateSandbox({ userId: "u-cap", sessionId: "cap-2" });
  await releaseSandbox(a.entry.sandboxId);
  await releaseSandbox(b.entry.sandboxId);
  resetPoolPolicyForTests();
});

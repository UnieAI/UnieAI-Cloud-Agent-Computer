// 批次 7.1 C1：GET /v1/sandboxes 的 cloud_allocation 摘要。成對：被拒／樹死了 → allowed:false＋代碼；允許／還不知道 → 不說被拒。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { summarizeCloudAllocation } from "./cloud-allocation.mjs";

test("filer 守門拒絕 → allowed:false，帶守門的代碼", () => {
  assert.deepEqual(summarizeCloudAllocation({ cloud_allocation_allowed: false, code: "filer_exposure_refused" }, { state: "not_applicable" }),
    { allowed: false, code: "filer_exposure_refused" });
});

test("開啟之後的失敗：守門放行但工作區樹死了 → allowed:false，帶樹的代碼", () => {
  assert.deepEqual(summarizeCloudAllocation({ cloud_allocation_allowed: true }, { state: "dead", code: "workspace_tree_mount_dead" }),
    { allowed: false, code: "workspace_tree_mount_dead" });
});

test("對照：守門放行、樹活著 → allowed:true；探測還沒回來 → null（不知道不等於被拒）", () => {
  assert.deepEqual(summarizeCloudAllocation({ cloud_allocation_allowed: true }, { state: "live" }), { allowed: true, code: null });
  assert.deepEqual(summarizeCloudAllocation({ cloud_allocation_allowed: null }, { state: "unknown" }), { allowed: null, code: null });
});

test("接線：清單回應對每一個呼叫者都帶 cloud_allocation（不只平台管理員），細節仍只給管理員", () => {
  const src = readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(src, /cloud_allocation: await cloudAllocationSummary\(\)/);
  assert.match(src, /filer_exposure: isAdmin \? filerExposureReport\(\) : null/);
});

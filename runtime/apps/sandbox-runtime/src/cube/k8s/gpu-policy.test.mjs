import test from "node:test";
import assert from "node:assert/strict";

import { resolveGpuRequest } from "./gpu-policy.mjs";

const OFFER = { sharedResource: "nvidia.com/gpu.shared", migProfiles: ["1g.10gb", "3g.40gb"], vgpuResource: "nvidia.com/vgpu" };

test("no GPU asked → no limits", () => {
  for (const gpu of [null, undefined, false, {}]) {
    assert.deepEqual(resolveGpuRequest({ gpu, tenantScope: "public", offer: OFFER }), { limits: {}, gpu: false, mode: null, isolated: true });
  }
});

test("whole cards, MIG and vGPU are isolation boundaries: allowed for public sandboxes", () => {
  assert.deepEqual(resolveGpuRequest({ gpu: { count: 2 }, tenantScope: "public", offer: OFFER }).limits, { "nvidia.com/gpu": "2" });
  const mig = resolveGpuRequest({ gpu: { mode: "mig", profile: "3g.40gb" }, tenantScope: "public", offer: OFFER });
  assert.deepEqual(mig.limits, { "nvidia.com/mig-3g.40gb": "1" });
  assert.equal(mig.isolated, true);
  assert.deepEqual(resolveGpuRequest({ gpu: { mode: "vgpu" }, tenantScope: "public", offer: OFFER }).limits, { "nvidia.com/vgpu": "1" });
});

test("software sharing is not a boundary: public refused (403), private allowed and marked not isolated", () => {
  assert.throws(() => resolveGpuRequest({ gpu: { mode: "shared" }, tenantScope: "public", offer: OFFER }),
    (e) => e.code === "gpu_share_not_isolated" && e.status === 403);
  const ok = resolveGpuRequest({ gpu: { mode: "shared" }, tenantScope: "private", offer: OFFER });
  assert.deepEqual(ok.limits, { "nvidia.com/gpu.shared": "1" });
  assert.equal(ok.isolated, false);
});

test("a mode the target does not offer is refused, never substituted", () => {
  assert.throws(() => resolveGpuRequest({ gpu: { mode: "shared" }, tenantScope: "private", offer: {} }), (e) => e.code === "gpu_mode_unavailable");
  assert.throws(() => resolveGpuRequest({ gpu: { mode: "vgpu" }, tenantScope: "public", offer: {} }), (e) => e.code === "gpu_mode_unavailable");
  assert.throws(() => resolveGpuRequest({ gpu: { mode: "mig", profile: "7g.80gb" }, tenantScope: "public", offer: OFFER }), (e) => e.code === "gpu_mode_unavailable");
});

test("bad input is a 400, not a guess", () => {
  const cases = [
    { gpu: { count: 0 }, tenantScope: "public" },
    { gpu: { count: 1.5 }, tenantScope: "public" },
    { gpu: { count: 99 }, tenantScope: "public" },
    { gpu: { mode: "magic" }, tenantScope: "public" },
    { gpu: { mode: "mig", profile: "big; rm -rf" }, tenantScope: "public" },
    { gpu: { count: 1 }, tenantScope: "everyone" },
    { gpu: "1", tenantScope: "public" },
  ];
  for (const c of cases) assert.throws(() => resolveGpuRequest({ ...c, offer: OFFER }), (e) => e.status === 400, JSON.stringify(c));
});

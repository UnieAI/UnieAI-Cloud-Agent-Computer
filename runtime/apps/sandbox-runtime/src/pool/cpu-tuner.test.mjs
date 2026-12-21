/**
 * 「依主機負載動態調整 CPU」（pool/cpu-tuner.mjs）。純函式＋一輪調整（假後端，不碰 docker）。
 */
import test from "node:test";
import assert from "node:assert/strict";

const { computeDynamicCpus, runCpuTunePass, _resetCpuTunerForTests } = await import("./cpu-tuner.mjs");
const { setPoolPolicy, getPoolPolicy, resetPoolPolicyForTests } = await import("./policy.mjs");

const base = { baseCpus: 2, hostCores: 16, minCpus: 0.5 };

test("quiet host, few sandboxes: lend spare cores, capped at fixed × 2", () => {
  assert.equal(computeDynamicCpus({ ...base, loadPerCore: 0.1, liveCount: 2 }), 4);
  // Many sandboxes: the even split is below the fixed value → never less than the fixed value while quiet.
  assert.equal(computeDynamicCpus({ ...base, loadPerCore: 0.1, liveCount: 12 }), 2);
  // Small host: never more than the whole box.
  assert.equal(computeDynamicCpus({ baseCpus: 2, hostCores: 3, minCpus: 0.5, loadPerCore: 0.1, liveCount: 1 }), 3);
});

test("normal load: back to the fixed value", () => {
  assert.equal(computeDynamicCpus({ ...base, loadPerCore: 0.8, liveCount: 2 }), 2);
});

test("busy host: shrink toward the minimum, never below it", () => {
  // min(2, 16/4=4)=2 / 1.6 = 1.25 → 1.3 (rounded to 0.1)
  assert.equal(computeDynamicCpus({ ...base, loadPerCore: 1.6, liveCount: 4 }), 1.3);
  // Very busy with many sandboxes: floor at minCpus.
  assert.equal(computeDynamicCpus({ ...base, loadPerCore: 6, liveCount: 40 }), 0.5);
});

test("unmeasurable load or unlimited fixed value: don't punish", () => {
  assert.equal(computeDynamicCpus({ ...base, loadPerCore: null, liveCount: 3 }), 2);
  assert.equal(computeDynamicCpus({ ...base, baseCpus: 0, loadPerCore: 0.1, liveCount: 1 }), null);
});

test("policy: dynamicCpu is off by default and only a real boolean turns it on", () => {
  resetPoolPolicyForTests();
  assert.deepEqual(getPoolPolicy().dynamicCpu, { enabled: false, minCpus: 0.5 });
  assert.equal(setPoolPolicy({ dynamicCpu: { enabled: "yes" } }), false);
  assert.equal(setPoolPolicy({ dynamicCpu: { enabled: true, minCpus: 0.25 } }), true);
  assert.deepEqual(getPoolPolicy().dynamicCpu, { enabled: true, minCpus: 0.25 });
  resetPoolPolicyForTests();
});

function fakeBackend(current) {
  const calls = [];
  const cur = new Map(Object.entries(current));
  return {
    calls,
    cur,
    backend: {
      cpuLimits: (id) => (cur.has(id) ? { base: 2, current: cur.get(id) } : null),
      setCpus: async (id, n) => { calls.push([id, n]); cur.set(id, n); },
    },
  };
}

test("a pass while ON retunes every live sandbox; switching OFF restores only the ones it changed", async () => {
  _resetCpuTunerForTests();
  const f = fakeBackend({ a: 2, b: 2, untouched: 2 });
  const on = { dynamicCpu: { enabled: true, minCpus: 0.5 } };
  const changes = await runCpuTunePass({ list: () => ["a", "b"], backendOf: () => f.backend, policy: on, hostCores: 16, loadPerCore: 0.1 });
  assert.deepEqual(changes.map((c) => [c.sandboxId, c.to]), [["a", 4], ["b", 4]]);
  // Nothing changes → no docker calls.
  f.calls.length = 0;
  await runCpuTunePass({ list: () => ["a", "b"], backendOf: () => f.backend, policy: on, hostCores: 16, loadPerCore: 0.1 });
  assert.equal(f.calls.length, 0);

  const off = { dynamicCpu: { enabled: false, minCpus: 0.5 } };
  await runCpuTunePass({ list: () => ["a", "b", "untouched"], backendOf: () => f.backend, policy: off, hostCores: 16, loadPerCore: 0.1 });
  assert.deepEqual(f.calls, [["a", 2], ["b", 2]], "back to the fixed value; a sandbox it never changed is left alone");
  f.calls.length = 0;
  await runCpuTunePass({ list: () => ["a", "b"], backendOf: () => f.backend, policy: off, hostCores: 16, loadPerCore: 0.1 });
  assert.equal(f.calls.length, 0, "off stays off: one restore, then nothing");
});

test("a failing docker update on one sandbox does not stop the others", async () => {
  _resetCpuTunerForTests();
  const f = fakeBackend({ a: 2, b: 2 });
  const backend = { ...f.backend, setCpus: async (id, n) => { if (id === "a") throw new Error("gone"); return f.backend.setCpus(id, n); } };
  const changes = await runCpuTunePass({ list: () => ["a", "b"], backendOf: () => backend, policy: { dynamicCpu: { enabled: true, minCpus: 0.5 } }, hostCores: 16, loadPerCore: 0.1 });
  assert.deepEqual(changes.map((c) => c.sandboxId), ["b"]);
});

// Contract 1.1: a namespaced caller's limits.per_sandbox.cpus is a hard ceiling.
// Without it a quiet host lent a capped sandbox up to 2 × its fixed value.
test("a caller's per-sandbox cpus is a ceiling the burst never passes", async () => {
  assert.equal(computeDynamicCpus({ baseCpus: 1, hostCores: 16, loadPerCore: 0.1, liveCount: 2, minCpus: 0.5 }), 2, "precondition: uncapped, it bursts to 2");
  assert.equal(computeDynamicCpus({ baseCpus: 1, hostCores: 16, loadPerCore: 0.1, liveCount: 2, minCpus: 0.5, maxCpus: 1 }), 1);
  assert.equal(computeDynamicCpus({ baseCpus: 1, hostCores: 16, loadPerCore: 0.1, liveCount: 2, minCpus: 0.5, maxCpus: null }), 2);
  _resetCpuTunerForTests();
  const f = fakeBackend({ capped: 1, free: 1 });
  await runCpuTunePass({
    list: () => ["capped", "free"], backendOf: () => f.backend, ceilingOf: (id) => (id === "capped" ? 1 : null),
    policy: { dynamicCpu: { enabled: true, minCpus: 0.5 } }, hostCores: 16, loadPerCore: 0.1,
  });
  assert.deepEqual(f.calls, [["free", 4]], "the uncapped one bursts to 2 × its fixed 2; the capped one stays at its cap of 1");
});

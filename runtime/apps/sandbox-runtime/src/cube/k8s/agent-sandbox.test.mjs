/**
 * cube/k8s/agent-sandbox.test.mjs — the k8s backend against a fake kube client.
 * No cluster, no network: the fake keeps Sandbox objects in a Map and plays
 * the agent-sandbox controller (Ready after N polls, or a failure reason).
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  ANNOTATION_USER, LABEL_INSTANCE, LABEL_SANDBOX, buildSandboxManifest, createK8sAgentSandboxClient, isOwnSandbox, readyStatus,
} from "./agent-sandbox.mjs";
import { resolveK8sConfig } from "./k8s-config.mjs";
import { SANDBOX_API_VERSION } from "./kube-rest.mjs";
import { SandboxError } from "../../shared/error.mjs";

const CONFIG = resolveK8sConfig({ SANDBOX_K8S_ENABLED: "on", SANDBOX_K8S_IMAGE: "reg.example/cac-sandbox:1", SANDBOX_K8S_POLL_INTERVAL_MS: "50" });
const OFFER = { sharedResource: "nvidia.com/gpu.shared", migProfiles: ["1g.10gb"], vgpuResource: null };

function fakeKube({ readyAfter = 1, failReason = null, namespace = "cac-sandboxes" } = {}) {
  const objs = new Map();
  const polls = new Map();
  const calls = [];
  const notFound = (n) => new SandboxError("sandbox_not_found", `sandbox ${n} not found`, 404);
  return {
    namespace, objs, calls,
    async createSandbox(obj) {
      calls.push(["create", obj.metadata.name]);
      objs.set(obj.metadata.name, structuredClone({ ...obj, metadata: { ...obj.metadata, creationTimestamp: "2026-11-29T00:00:00Z" } }));
      return obj;
    },
    async getSandbox(name) {
      calls.push(["get", name]);
      const o = objs.get(name);
      if (!o) throw notFound(name);
      const n = (polls.get(name) || 0) + 1;
      polls.set(name, n);
      if (!o.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True")) {
        if (failReason) o.status = { conditions: [{ type: "Ready", status: "False", reason: failReason }] };
        else if (n >= readyAfter && o.spec.operatingMode === "Running") {
          o.status = { nodeName: "node-a", conditions: [{ type: "Ready", status: "True", reason: "DependenciesReady" }] };
        } else o.status = { conditions: [{ type: "Ready", status: "False", reason: "DependenciesNotReady" }] };
      }
      return structuredClone(o);
    },
    async patchSandbox(name, patch) {
      calls.push(["patch", name, patch]);
      const o = objs.get(name);
      if (!o) throw notFound(name);
      Object.assign(o.spec, patch.spec);
      if (patch.spec.operatingMode === "Suspended") o.status = { conditions: [{ type: "Ready", status: "False", reason: "SandboxSuspended" }] };
      polls.set(name, 0);
      return o;
    },
    async deleteSandbox(name) {
      calls.push(["delete", name]);
      return { deleted: objs.delete(name) };
    },
    async listSandboxes(selector) {
      calls.push(["list", selector]);
      const want = Object.fromEntries(selector.split(",").map((kv) => kv.split("=")));
      return [...objs.values()].filter((o) => Object.entries(want).every(([k, v]) => o.metadata.labels?.[k] === v)).map((o) => structuredClone(o));
    },
  };
}

const client = (kube, extra = {}) => createK8sAgentSandboxClient({
  kube, config: CONFIG, instance: "cac", gpuOffer: OFFER, sleep: async () => {}, ...extra,
});

test("off by default: without SANDBOX_K8S_ENABLED the backend refuses to exist", () => {
  const off = resolveK8sConfig({});
  assert.equal(off.enabled, false);
  assert.throws(() => createK8sAgentSandboxClient({ kube: fakeKube(), config: off, instance: "cac" }),
    (e) => e instanceof SandboxError && e.code === "config_error" && /SANDBOX_K8S_ENABLED/.test(e.message));
});

test("create: one Sandbox object, gVisor RuntimeClass, waits for Ready, returns the contract shape", async () => {
  const kube = fakeKube({ readyAfter: 3 });
  const be = client(kube);
  const out = await be.createSandbox({ userId: "u-1", sessionId: "s-1", ttlSec: 600, resourceQuota: { cpus: 2, memMb: 2048 } });
  assert.match(out.sandboxId, /^k8s-[0-9a-f]{12}$/);
  assert.deepEqual(out, { sandboxId: out.sandboxId, workspaceId: out.sandboxId, workspaceDir: "/workspace" });
  const obj = kube.objs.get(out.sandboxId);
  assert.equal(obj.apiVersion, SANDBOX_API_VERSION);
  assert.equal(obj.apiVersion, "agents.x-k8s.io/v1beta1");
  assert.equal(obj.kind, "Sandbox");
  assert.equal(obj.spec.podTemplate.spec.runtimeClassName, "gvisor");
  assert.equal(obj.spec.shutdownPolicy, "Delete");
  assert.equal(kube.calls.filter(([v]) => v === "get").length, 3, "polled until Ready");
  assert.equal(be.describe(out.sandboxId).nodeName, "node-a");
});

test("the pod's security shape: non-root uid 2468, no privilege, no caps, no token, no host namespaces", () => {
  const m = buildSandboxManifest({
    sandboxId: "k8s-0123456789ab", namespace: "ns", instance: "cac", image: "img", runtimeClassName: "gvisor",
    userId: "u", tenantScope: "public", ttlSec: 60, now: 0,
  });
  const pod = m.spec.podTemplate.spec;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.enableServiceLinks, false);
  assert.equal(pod.hostNetwork, false);
  assert.equal(pod.hostPID, false);
  assert.equal(pod.hostIPC, false);
  assert.deepEqual(pod.securityContext, { runAsNonRoot: true, runAsUser: 2468, runAsGroup: 2468, fsGroup: 2468, seccompProfile: { type: "RuntimeDefault" } });
  const c = pod.containers[0];
  assert.equal(c.securityContext.allowPrivilegeEscalation, false);
  assert.equal(c.securityContext.privileged, false);
  assert.deepEqual(c.securityContext.capabilities, { drop: ["ALL"] });
  assert.equal(m.spec.shutdownTime, "1970-01-01T00:01:00.000Z");
});

test("identity rides in annotations, never in label values (63-char cap, charset)", () => {
  const longUser = `user:${"x".repeat(80)}@example.com`;
  const m = buildSandboxManifest({
    sandboxId: "k8s-0123456789ab", namespace: "ns", instance: "cac", image: "img", runtimeClassName: "gvisor",
    userId: longUser, sessionId: "s/1", tenantScope: "private", ttlSec: 60,
  });
  assert.equal(m.metadata.annotations[ANNOTATION_USER], longUser);
  for (const v of Object.values(m.metadata.labels)) assert.ok(v.length <= 63 && !v.includes("@"), v);
  assert.equal(m.metadata.labels[LABEL_INSTANCE], "cac");
  assert.equal(m.metadata.labels[LABEL_SANDBOX], "1");
});

test("a GPU sandbox gets the nvproxy RuntimeClass, request == limit, and the GPU toleration", async () => {
  const kube = fakeKube();
  const be = client(kube);
  const { sandboxId } = await be.createSandbox({ userId: "u", gpu: { count: 1, mode: "mig", profile: "1g.10gb" } });
  const pod = kube.objs.get(sandboxId).spec.podTemplate.spec;
  assert.equal(pod.runtimeClassName, "gvisor-nvproxy");
  assert.equal(pod.containers[0].resources.limits["nvidia.com/mig-1g.10gb"], "1");
  assert.equal(pod.containers[0].resources.requests["nvidia.com/mig-1g.10gb"], "1");
  assert.ok(pod.tolerations.some((t) => t.key === "nvidia.com/gpu"));
});

test("software GPU sharing: refused for a public sandbox (the default scope), allowed for a private tenant", async () => {
  const kube = fakeKube();
  const be = client(kube);
  await assert.rejects(be.createSandbox({ userId: "u", gpu: { count: 1, mode: "shared" } }),
    (e) => e.code === "gpu_share_not_isolated" && e.status === 403);
  assert.equal(kube.objs.size, 0, "nothing was created");
  const { sandboxId } = await be.createSandbox({ userId: "u", gpu: { count: 1, mode: "shared" }, tenantScope: "private" });
  assert.equal(kube.objs.get(sandboxId).spec.podTemplate.spec.containers[0].resources.limits["nvidia.com/gpu.shared"], "1");
});

test("start failure or timeout deletes the half-started sandbox", async () => {
  const failed = fakeKube({ failReason: "InvalidConfiguration" });
  await assert.rejects(client(failed).createSandbox({ userId: "u" }), (e) => e.code === "sandbox_start_failed");
  assert.equal(failed.objs.size, 0);

  const slow = fakeKube({ readyAfter: 1e9 });
  let t = 0;
  const be = client(slow, { now: () => t, sleep: async (ms) => { t += ms; } });
  await assert.rejects(be.createSandbox({ userId: "u" }), (e) => e.code === "sandbox_start_timeout");
  assert.ok(slow.calls.some(([v]) => v === "delete"), "deleted after the timeout");
  assert.equal(slow.objs.size, 0);
});

test("pause / resume go through operatingMode; resume waits for Ready again", async () => {
  const kube = fakeKube();
  const be = client(kube);
  const { sandboxId } = await be.createSandbox({ userId: "u" });
  await be.pauseSandbox(sandboxId);
  assert.equal(kube.objs.get(sandboxId).spec.operatingMode, "Suspended");
  assert.equal(readyStatus(kube.objs.get(sandboxId)).status, "False");
  await be.resumeSandbox(sandboxId);
  assert.equal(kube.objs.get(sandboxId).spec.operatingMode, "Running");
  assert.equal(readyStatus(kube.objs.get(sandboxId)).status, "True");
});

test("another instance's sandbox in the same namespace is unknown: not destroyed, not paused, not listed", async () => {
  const kube = fakeKube();
  const theirs = buildSandboxManifest({ sandboxId: "k8s-aaaaaaaaaaaa", namespace: "cac-sandboxes", instance: "other", image: "i", runtimeClassName: "gvisor", userId: "x", tenantScope: "public", ttlSec: 60 });
  await kube.createSandbox(theirs);
  const be = client(kube);
  const { sandboxId } = await be.createSandbox({ userId: "u" });
  assert.deepEqual((await be.listSandboxes()).map((s) => s.sandboxId), [sandboxId], "precondition: our own IS listed");
  await assert.rejects(be.pauseSandbox("k8s-aaaaaaaaaaaa"), (e) => e.code === "sandbox_not_found");
  await be.destroySandbox("k8s-aaaaaaaaaaaa");
  assert.ok(kube.objs.has("k8s-aaaaaaaaaaaa"), "the other instance's sandbox survives");
  assert.ok(!isOwnSandbox(kube.objs.get("k8s-aaaaaaaaaaaa"), "cac"));
});

test("destroy is idempotent and removes the object", async () => {
  const kube = fakeKube();
  const be = client(kube);
  const { sandboxId } = await be.createSandbox({ userId: "u" });
  assert.ok(kube.objs.has(sandboxId), "precondition: it exists");
  await be.destroySandbox(sandboxId);
  assert.ok(!kube.objs.has(sandboxId));
  await be.destroySandbox(sandboxId);
  await be.destroySandbox("not-an-id");
});

test("adoption after a restart: own Ready sandboxes come back, own broken ones are deleted, others untouched", async () => {
  const kube = fakeKube();
  const first = client(kube);
  const { sandboxId: good } = await first.createSandbox({ userId: "u" });
  const broken = buildSandboxManifest({ sandboxId: "k8s-bbbbbbbbbbbb", namespace: "cac-sandboxes", instance: "cac", image: "i", runtimeClassName: "gvisor", userId: "u", tenantScope: "public", ttlSec: 60 });
  await kube.createSandbox(broken);
  kube.objs.get("k8s-bbbbbbbbbbbb").status = { conditions: [{ type: "Ready", status: "False", reason: "PodFailed" }] };
  const foreign = buildSandboxManifest({ sandboxId: "k8s-cccccccccccc", namespace: "cac-sandboxes", instance: "other", image: "i", runtimeClassName: "gvisor", userId: "u", tenantScope: "public", ttlSec: 60 });
  await kube.createSandbox(foreign);

  const second = client(kube);
  const { adopted, reaped } = await second.adoptRunningSandboxes();
  assert.deepEqual(adopted.map((r) => r.sandboxId), [good]);
  assert.deepEqual(reaped, [{ sandboxId: "k8s-bbbbbbbbbbbb", reason: "not_ready" }]);
  assert.ok(kube.objs.has("k8s-cccccccccccc"));
  assert.equal(second.describe(good).userId, "u");
});

test("what is not built yet says so (501), it does not pretend", async () => {
  const be = client(fakeKube());
  for (const m of ["execProcess", "spawnLongLivedProcess", "readFile", "writeFile", "listFiles", "snapshotSandbox"]) {
    await assert.rejects(be[m]("k8s-0123456789ab", {}), (e) => e.code === "not_implemented" && e.status === 501, m);
  }
});

/**
 * cube/k8s/agent-sandbox.mjs — sandbox backend on Kubernetes (SANDBOX_MODE=k8s).
 *
 * SKELETON, behind SANDBOX_K8S_ENABLED (off by default). Each CAC sandbox is
 * one `agents.x-k8s.io/v1beta1 Sandbox` (kubernetes-sigs/agent-sandbox, API
 * read at bc731ac 2026-11-28): the controller owns the pod, its lifecycle
 * (`shutdownTime` + `shutdownPolicy: Delete`) and suspend/resume
 * (`operatingMode: Running|Suspended`). The pod runs under RuntimeClass
 * gVisor (runsc) — or gvisor-nvproxy when it has a GPU (see gpu-policy.mjs).
 *
 * Done here: lifecycle (create → wait Ready → destroy / pause / resume /
 * list), the pod's security shape, GPU placement policy, ownership by
 * instance label, adoption of this instance's live sandboxes after a restart.
 *
 * Not yet (each answers not_implemented, 501): exec and long-lived processes
 * (need WebSocket exec — next sub-task), file operations (same path), the
 * workspace on S3 (CSI or in-pod mount — sub-task after that). See
 * docs/k8s-backend.md.
 *
 * Method shapes follow cube/CONTRACT.md, so cube/index.mjs can hand this to
 * the pool manager like any other backend.
 */

import { randomBytes } from "node:crypto";

import { SandboxError } from "../../shared/error.mjs";
import { log } from "../../shared/log.mjs";
import { resolveGpuRequest } from "./gpu-policy.mjs";
import { LABEL_VALUE } from "./k8s-config.mjs";
import { SANDBOX_API_VERSION, SANDBOX_KIND } from "./kube-rest.mjs";

export const LABEL_SANDBOX = "unieai.sandbox";
export const LABEL_INSTANCE = "unieai.instance";
export const LABEL_SANDBOX_ID = "unieai.sandbox-id";
export const LABEL_NETWORK = "unieai.network-policy";
export const ANNOTATION_USER = "unieai.ai/user-id";
export const ANNOTATION_SESSION = "unieai.ai/session-id";
export const ANNOTATION_OWNER = "unieai.ai/workspace-owner";
export const ANNOTATION_TENANT_SCOPE = "unieai.ai/tenant-scope";
export const ANNOTATION_GPU_MODE = "unieai.ai/gpu-mode";
export const CONTAINER_NAME = "sandbox";
export const WORKSPACE_DIR = "/workspace";

const SANDBOX_ID = /^k8s-[0-9a-f]{12}$/;

export function newSandboxId(rand = randomBytes) {
  return `k8s-${rand(6).toString("hex")}`;
}

function positive(n) {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * The Sandbox object for one CAC sandbox. Pure, so the whole security shape
 * is asserted in unit tests without a cluster.
 *
 * Identity (user, session, owner) goes in ANNOTATIONS: label values are
 * capped at 63 characters and a charset user ids do not respect. Labels
 * carry only what selectors need (sandbox marker, instance, sandbox id,
 * network policy class), and the instance must be a valid label value.
 */
export function buildSandboxManifest({
  sandboxId,
  namespace,
  instance,
  image,
  runtimeClassName,
  userId,
  sessionId = null,
  workspaceOwner = null,
  tenantScope,
  gpu = { limits: {}, gpu: false, mode: null },
  cpus = null,
  memMb = null,
  storageGb = null,
  ttlSec,
  now = Date.now(),
  env = {},
  uid = 2468,
  networkPolicy = null,
  serviceAccountName = null,
}) {
  if (!SANDBOX_ID.test(String(sandboxId))) throw new SandboxError("bad_request", `not a k8s sandbox id: ${sandboxId}`, 400);
  if (!instance || !LABEL_VALUE.test(instance)) throw new SandboxError("config_error", `instance ${JSON.stringify(instance)} is not a valid label value`, 500);
  if (!userId) throw new SandboxError("bad_request", "userId is required", 400);

  const labels = {
    "app.kubernetes.io/managed-by": "cac",
    [LABEL_SANDBOX]: "1",
    [LABEL_INSTANCE]: instance,
    [LABEL_SANDBOX_ID]: sandboxId,
    // Selected by the namespace's NetworkPolicies (deploy/k8s): egress_deny
    // pods get the deny-all-egress policy, the rest the default one.
    [LABEL_NETWORK]: networkPolicy === "egress_deny" ? "egress-deny" : "default",
  };
  const annotations = {
    [ANNOTATION_USER]: String(userId),
    [ANNOTATION_TENANT_SCOPE]: tenantScope,
  };
  if (sessionId) annotations[ANNOTATION_SESSION] = String(sessionId);
  if (workspaceOwner) annotations[ANNOTATION_OWNER] = String(workspaceOwner);
  if (gpu.gpu) annotations[ANNOTATION_GPU_MODE] = gpu.mode;

  const limits = { ...gpu.limits };
  const requests = {};
  const c = positive(cpus);
  if (c) { limits.cpu = String(c); requests.cpu = String(Math.min(c, 0.25)); }
  const m = positive(memMb);
  if (m) { limits.memory = `${Math.trunc(m)}Mi`; requests.memory = `${Math.trunc(Math.min(m, 256))}Mi`; }
  const s = positive(storageGb);
  if (s) limits["ephemeral-storage"] = `${Math.trunc(s)}Gi`;
  // Extended resources (GPUs) must have request == limit.
  for (const [k, v] of Object.entries(gpu.limits)) requests[k] = v;

  const containerEnv = Object.entries(env)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([name, value]) => ({ name, value: String(value) }));

  const podSpec = {
    automountServiceAccountToken: Boolean(serviceAccountName),
    ...(serviceAccountName ? { serviceAccountName } : {}),
    enableServiceLinks: false,
    hostNetwork: false,
    hostPID: false,
    hostIPC: false,
    securityContext: {
      runAsNonRoot: true,
      runAsUser: uid,
      runAsGroup: uid,
      fsGroup: uid,
      seccompProfile: { type: "RuntimeDefault" },
    },
    containers: [{
      name: CONTAINER_NAME,
      image,
      imagePullPolicy: "IfNotPresent",
      workingDir: WORKSPACE_DIR,
      env: containerEnv,
      resources: { limits, requests },
      securityContext: {
        allowPrivilegeEscalation: false,
        privileged: false,
        capabilities: { drop: ["ALL"] },
      },
      volumeMounts: [{ name: "workspace", mountPath: WORKSPACE_DIR }],
    }],
    // Placeholder until the S3 workspace sub-task: an emptyDir dies with the
    // pod, so nothing here may be treated as durable yet.
    volumes: [{ name: "workspace", emptyDir: s ? { sizeLimit: `${Math.trunc(s)}Gi` } : {} }],
  };
  if (runtimeClassName) podSpec.runtimeClassName = runtimeClassName;
  if (gpu.gpu) {
    podSpec.tolerations = [{ key: "nvidia.com/gpu", operator: "Exists", effect: "NoSchedule" }];
  }

  return {
    apiVersion: SANDBOX_API_VERSION,
    kind: SANDBOX_KIND,
    metadata: { name: sandboxId, namespace, labels, annotations },
    spec: {
      podTemplate: { metadata: { labels: { ...labels }, annotations: {} }, spec: podSpec },
      service: false,
      shutdownTime: new Date(now + ttlSec * 1000).toISOString(),
      shutdownPolicy: "Delete",
      operatingMode: "Running",
    },
  };
}

/** Ready condition of a Sandbox object: "True" | "False" | "Unknown". */
export function readyStatus(obj) {
  const c = (obj?.status?.conditions || []).find((x) => x?.type === "Ready");
  return { status: c?.status || "Unknown", reason: c?.reason || null, message: c?.message || null };
}

/** Is this Sandbox object one of THIS instance's? Label equality only. */
export function isOwnSandbox(obj, instance) {
  const l = obj?.metadata?.labels || {};
  return l[LABEL_SANDBOX] === "1" && Boolean(instance) && l[LABEL_INSTANCE] === instance;
}

/**
 * @param {object} opts
 * @param {ReturnType<import("./kube-rest.mjs").createKubeRestClient>} opts.kube
 * @param {ReturnType<import("./k8s-config.mjs").resolveK8sConfig>} opts.config
 * @param {string} opts.instance  this deployment's instance (SANDBOX_INSTANCE)
 * @param {object} [opts.gpuOffer]  what the cluster offers (gpu-policy.mjs)
 */
export function createK8sAgentSandboxClient({
  kube,
  config,
  instance,
  gpuOffer = {},
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  rand = randomBytes,
}) {
  if (!config?.enabled) {
    throw new SandboxError("config_error", "SANDBOX_MODE=k8s needs SANDBOX_K8S_ENABLED=on (the Kubernetes backend is off by default)", 500);
  }
  if (!LABEL_VALUE.test(String(instance || "")) || !instance) {
    throw new SandboxError("config_error", `SANDBOX_INSTANCE ${JSON.stringify(instance)} is not a valid label value`, 500);
  }
  const selector = `${LABEL_SANDBOX}=1,${LABEL_INSTANCE}=${instance}`;
  /** sandboxId → { sandboxId, createdAt, podName, nodeName, userId } */
  const known = new Map();

  async function own(sandboxId) {
    if (!SANDBOX_ID.test(String(sandboxId))) throw new SandboxError("sandbox_not_found", `sandbox ${sandboxId} not found`, 404);
    const obj = await kube.getSandbox(sandboxId);
    // Another instance's sandbox in the same namespace reads as unknown.
    if (!isOwnSandbox(obj, instance)) throw new SandboxError("sandbox_not_found", `sandbox ${sandboxId} not found`, 404);
    return obj;
  }

  async function waitReady(sandboxId) {
    const deadline = now() + config.readyTimeoutMs;
    for (;;) {
      const obj = await kube.getSandbox(sandboxId);
      const r = readyStatus(obj);
      if (r.status === "True") return obj;
      if (r.reason === "InvalidConfiguration" || r.reason === "PodFailed") {
        throw new SandboxError("sandbox_start_failed", `sandbox ${sandboxId} did not start: ${r.reason}${r.message ? ` (${r.message})` : ""}`, 503, { reason: r.reason });
      }
      if (now() >= deadline) {
        throw new SandboxError("sandbox_start_timeout", `sandbox ${sandboxId} was not Ready within ${config.readyTimeoutMs} ms (last: ${r.reason || r.status})`, 503, { reason: r.reason });
      }
      await sleep(config.pollIntervalMs);
    }
  }

  function record(obj) {
    const a = obj?.metadata?.annotations || {};
    const rec = {
      sandboxId: obj.metadata.name,
      workspaceId: obj.metadata.name,
      createdAt: Date.parse(obj.metadata.creationTimestamp || "") || now(),
      podName: a["agents.x-k8s.io/pod-name"] || obj.metadata.name,
      nodeName: obj?.status?.nodeName || null,
      userId: a[ANNOTATION_USER] || null,
      sessionId: a[ANNOTATION_SESSION] || null,
      workspaceOwner: a[ANNOTATION_OWNER] || null,
    };
    known.set(rec.sandboxId, rec);
    return rec;
  }

  const notYet = (what) => async () => {
    throw new SandboxError("not_implemented", `${what} is not implemented for SANDBOX_MODE=k8s yet`, 501);
  };

  return {
    kind: "k8s",

    async createSandbox({
      userId, sessionId, image, resourceQuota, ttlSec, networkPolicy,
      workspaceOwner, env = {}, gpu = null, tenantScope = "public",
    } = {}) {
      // Default scope is "public": software GPU sharing must be ASKED for by a
      // caller that knows the card is this tenant's alone.
      const gpuPlan = resolveGpuRequest({ gpu, tenantScope, offer: gpuOffer });
      const runtimeClassName = gpuPlan.gpu ? config.gpuRuntimeClassName : config.runtimeClassName;
      const sandboxId = newSandboxId(rand);
      const manifest = buildSandboxManifest({
        sandboxId,
        namespace: kube.namespace,
        instance,
        image: image || config.image,
        runtimeClassName,
        userId,
        sessionId,
        workspaceOwner,
        tenantScope,
        gpu: gpuPlan,
        cpus: resourceQuota?.cpus,
        memMb: resourceQuota?.memMb,
        storageGb: resourceQuota?.storageGb,
        ttlSec: positive(ttlSec) || config.defaultTtlSec,
        now: now(),
        env,
        uid: config.sandboxUid,
        networkPolicy,
        serviceAccountName: config.serviceAccountName,
      });
      await kube.createSandbox(manifest);
      let obj;
      try {
        obj = await waitReady(sandboxId);
      } catch (err) {
        // Never leave a half-started sandbox holding a node (or a GPU).
        await kube.deleteSandbox(sandboxId).catch((e) => log("warn", "k8s.cleanup_failed", { sandboxId, error: e?.message }));
        throw err;
      }
      const rec = record(obj);
      log("info", "k8s.sandbox_created", { sandboxId, runtimeClassName: runtimeClassName || "none", gpuMode: gpuPlan.mode, nodeName: rec.nodeName });
      return { sandboxId, workspaceId: sandboxId, workspaceDir: WORKSPACE_DIR };
    },

    async destroySandbox(sandboxId) {
      try {
        await own(sandboxId);
      } catch (err) {
        if (err?.code === "sandbox_not_found") { known.delete(sandboxId); return; }
        throw err;
      }
      await kube.deleteSandbox(sandboxId);
      known.delete(sandboxId);
    },

    async pauseSandbox(sandboxId) {
      await own(sandboxId);
      await kube.patchSandbox(sandboxId, { spec: { operatingMode: "Suspended" } });
    },

    async resumeSandbox(sandboxId) {
      await own(sandboxId);
      await kube.patchSandbox(sandboxId, { spec: { operatingMode: "Running" } });
      record(await waitReady(sandboxId));
    },

    async listSandboxes() {
      const items = await kube.listSandboxes(selector);
      return items.filter((o) => isOwnSandbox(o, instance)).map((o) => {
        const r = record(o);
        return { sandboxId: r.sandboxId, workspaceId: r.workspaceId, createdAt: r.createdAt };
      });
    },

    /**
     * After a restart: this instance's Ready sandboxes are adopted, the rest
     * (not Ready, or without a user) are deleted. Another instance's are
     * never listed (selector) and never touched (isOwnSandbox).
     */
    async adoptRunningSandboxes() {
      const adopted = [];
      const reaped = [];
      let items;
      try {
        items = await kube.listSandboxes(selector);
      } catch (err) {
        log("warn", "k8s.adopt_scan_failed", { error: err?.message });
        return { adopted, reaped, scanFailed: true };
      }
      for (const obj of items) {
        if (!isOwnSandbox(obj, instance)) continue;
        const name = obj.metadata.name;
        const ready = readyStatus(obj).status === "True";
        const userId = obj?.metadata?.annotations?.[ANNOTATION_USER];
        if (ready && userId && SANDBOX_ID.test(name)) {
          adopted.push(record(obj));
        } else {
          await kube.deleteSandbox(name).catch((e) => log("warn", "k8s.adopt_reap_failed", { sandboxId: name, error: e?.message }));
          reaped.push({ sandboxId: name, reason: !ready ? "not_ready" : !userId ? "no_user_id" : "bad_id" });
        }
      }
      return { adopted, reaped };
    },

    /** The record this process holds for a sandbox (or null). */
    describe(sandboxId) {
      return known.get(sandboxId) || null;
    },

    execProcess: notYet("exec"),
    spawnLongLivedProcess: notYet("long-lived processes"),
    attachToProcess: notYet("process attach"),
    writeStdin: notYet("process stdin"),
    killProcess: notYet("process kill"),
    listProcesses: async () => [],
    readFile: notYet("file read"),
    writeFile: notYet("file write"),
    statFile: notYet("file stat"),
    listFiles: notYet("file listing"),
    deleteFile: notYet("file delete"),
    snapshotSandbox: notYet("snapshot"),
    restoreSnapshot: notYet("snapshot restore"),
  };
}

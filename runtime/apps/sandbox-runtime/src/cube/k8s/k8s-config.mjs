/**
 * cube/k8s/k8s-config.mjs — settings for the Kubernetes backend (SANDBOX_MODE=k8s).
 *
 * The backend is behind a feature flag, OFF by default: SANDBOX_K8S_ENABLED
 * must say on/true/1. Without it, SANDBOX_MODE=k8s refuses to start rather
 * than falling back to docker — a deployment that asked for gVisor-isolated
 * pods must never silently get something else.
 *
 * Isolation defaults to gVisor: every sandbox pod names RuntimeClass
 * SANDBOX_K8S_RUNTIME_CLASS (default "gvisor", handler runsc). A GPU sandbox
 * uses SANDBOX_K8S_GPU_RUNTIME_CLASS (default "gvisor-nvproxy": runsc with
 * --nvproxy, which is what lets a gVisor sandbox reach an NVIDIA device).
 * Running WITHOUT a sandboxing runtime (plain runc) needs
 * SANDBOX_K8S_RUNTIME_CLASS=none AND SANDBOX_K8S_ALLOW_NO_SANDBOX_RUNTIME=on —
 * two switches, so it cannot happen by clearing one variable.
 *
 * Everything is validated here and returned as one frozen object; an invalid
 * value is a config_error at boot, never a guess.
 */

import { SandboxError } from "../../shared/error.mjs";

const ON = /^(1|true|yes|on)$/i;
const OFF = /^(0|false|no|off)$/i;

/** DNS-1123 label: namespaces, RuntimeClass names, k8s object names. */
export const DNS1123_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
/** A label VALUE (≤ 63, alnum at both ends, `-_.` inside), or empty. */
export const LABEL_VALUE = /^(([A-Za-z0-9][-A-Za-z0-9_.]{0,61})?[A-Za-z0-9])?$/;

function bad(name, value, why) {
  return new SandboxError("config_error", `${name}=${JSON.stringify(value)}: ${why}`, 500, { variable: name });
}

function readSwitch(env, name, fallback) {
  const raw = String(env?.[name] ?? "").trim();
  if (!raw) return fallback;
  if (ON.test(raw)) return true;
  if (OFF.test(raw)) return false;
  throw bad(name, raw, "expected on/off (true/false, 1/0)");
}

function readInt(env, name, fallback, { min, max }) {
  const raw = String(env?.[name] ?? "").trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw bad(name, raw, "expected a whole number");
  const n = Number(raw);
  if (n < min || n > max) throw bad(name, raw, `expected ${min}..${max}`);
  return n;
}

function readName(env, name, fallback, { allowNone = false } = {}) {
  const raw = String(env?.[name] ?? "").trim();
  const value = raw || fallback;
  if (allowNone && value === "none") return "none";
  if (!DNS1123_LABEL.test(value)) throw bad(name, value, "expected a DNS-1123 label (lowercase letters, digits, '-')");
  return value;
}

/** Whether the k8s backend may be selected at all (the feature flag). */
export function k8sBackendEnabled(env = process.env) {
  return readSwitch(env, "SANDBOX_K8S_ENABLED", false);
}

/**
 * @returns {Readonly<{
 *   enabled: boolean, namespace: string, image: string,
 *   runtimeClassName: string|null, gpuRuntimeClassName: string|null,
 *   readyTimeoutMs: number, pollIntervalMs: number,
 *   sandboxUid: number, defaultTtlSec: number,
 *   serviceAccountName: string|null, apiServer: string,
 * }>}
 */
export function resolveK8sConfig(env = process.env) {
  const enabled = k8sBackendEnabled(env);
  const runtimeClass = readName(env, "SANDBOX_K8S_RUNTIME_CLASS", "gvisor", { allowNone: true });
  const gpuRuntimeClass = readName(env, "SANDBOX_K8S_GPU_RUNTIME_CLASS", "gvisor-nvproxy", { allowNone: true });
  const allowNoSandbox = readSwitch(env, "SANDBOX_K8S_ALLOW_NO_SANDBOX_RUNTIME", false);
  for (const [name, value] of [["SANDBOX_K8S_RUNTIME_CLASS", runtimeClass], ["SANDBOX_K8S_GPU_RUNTIME_CLASS", gpuRuntimeClass]]) {
    if (value === "none" && !allowNoSandbox) {
      throw bad(name, value, "running sandboxes without a sandboxing runtime also needs SANDBOX_K8S_ALLOW_NO_SANDBOX_RUNTIME=on");
    }
  }
  const image = String(env?.SANDBOX_K8S_IMAGE ?? env?.SANDBOX_DOCKER_IMAGE ?? "").trim();
  if (enabled && !image) throw bad("SANDBOX_K8S_IMAGE", image, "the sandbox image is required when SANDBOX_K8S_ENABLED=on");
  if (image && (/\s/.test(image) || image.startsWith("-"))) throw bad("SANDBOX_K8S_IMAGE", image, "not an image reference");
  const sa = String(env?.SANDBOX_K8S_SERVICE_ACCOUNT ?? "").trim();
  if (sa && !DNS1123_LABEL.test(sa)) throw bad("SANDBOX_K8S_SERVICE_ACCOUNT", sa, "expected a DNS-1123 label");
  const apiServer = String(env?.SANDBOX_K8S_API_SERVER ?? "").trim() || "https://kubernetes.default.svc";
  if (!/^https:\/\//.test(apiServer)) throw bad("SANDBOX_K8S_API_SERVER", apiServer, "must be https://");
  return Object.freeze({
    enabled,
    namespace: readName(env, "SANDBOX_K8S_NAMESPACE", "cac-sandboxes"),
    image,
    runtimeClassName: runtimeClass === "none" ? null : runtimeClass,
    gpuRuntimeClassName: gpuRuntimeClass === "none" ? null : gpuRuntimeClass,
    readyTimeoutMs: readInt(env, "SANDBOX_K8S_READY_TIMEOUT_MS", 120_000, { min: 1_000, max: 900_000 }),
    pollIntervalMs: readInt(env, "SANDBOX_K8S_POLL_INTERVAL_MS", 1_000, { min: 50, max: 60_000 }),
    // Same uid as the docker backend's s3 driver (DEFAULT_S3_MOUNT_UID): never 0, never 1000.
    sandboxUid: readInt(env, "SANDBOX_K8S_UID", 2468, { min: 1001, max: 2_147_483_647 }),
    defaultTtlSec: readInt(env, "SANDBOX_K8S_DEFAULT_TTL_SEC", 24 * 3600, { min: 60, max: 30 * 24 * 3600 }),
    // Empty → the pod mounts NO service-account token (automountServiceAccountToken: false).
    serviceAccountName: sa || null,
    apiServer: apiServer.replace(/\/+$/, ""),
  });
}

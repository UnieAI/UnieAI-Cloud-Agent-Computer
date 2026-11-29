/**
 * cube/k8s/kube-rest.mjs — the few Kubernetes API calls the backend makes.
 *
 * Deliberately not a client library: five verbs on one custom resource
 * (agents.x-k8s.io/v1beta1 Sandbox) plus reading a pod. The transport is
 * injectable (`request`), so unit tests run with no cluster, no network and
 * no credentials. The default transport is node:https with the in-cluster
 * service-account token and CA.
 *
 * Exec into a pod needs the WebSocket exec subprotocol (v5.channel.k8s.io);
 * that is the next sub-task. Until then `exec` answers not_implemented, and
 * so does every backend method built on it.
 */

import { readFileSync } from "node:fs";
import https from "node:https";

import { SandboxError } from "../../shared/error.mjs";

export const SANDBOX_GROUP = "agents.x-k8s.io";
export const SANDBOX_VERSION = "v1beta1";
export const SANDBOX_PLURAL = "sandboxes";
export const SANDBOX_KIND = "Sandbox";
export const SANDBOX_API_VERSION = `${SANDBOX_GROUP}/${SANDBOX_VERSION}`;

const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";

/** node:https transport. Returns { status, body } with body parsed when JSON. */
export function httpsTransport({ ca, token, timeoutMs = 15_000 }) {
  return ({ method, url, headers = {}, body }) => new Promise((resolve, reject) => {
    const req = https.request(url, {
      method,
      ca,
      headers: { Accept: "application/json", Authorization: `Bearer ${token}`, ...headers },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = text;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* leave as text */ }
        resolve({ status: res.statusCode || 0, body: parsed });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`kube ${method} ${url} timed out`)));
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

/** The in-cluster transport: the pod's own service-account token and CA. */
export function inClusterTransport({ saDir = SA_DIR, read = readFileSync } = {}) {
  let token;
  let ca;
  try {
    token = String(read(`${saDir}/token`, "utf8")).trim();
    ca = read(`${saDir}/ca.crt`);
  } catch (err) {
    throw new SandboxError("config_error", `SANDBOX_MODE=k8s runs inside the cluster; no service-account credentials at ${saDir} (${err?.code || err?.message})`, 500);
  }
  return httpsTransport({ ca, token });
}

function kubeError(res, what) {
  const msg = res?.body?.message || (typeof res?.body === "string" ? res.body.slice(0, 300) : "") || `HTTP ${res?.status}`;
  if (res?.status === 404) return new SandboxError("sandbox_not_found", `${what}: ${msg}`, 404);
  if (res?.status === 409) return new SandboxError("conflict", `${what}: ${msg}`, 409);
  if (res?.status === 401 || res?.status === 403) return new SandboxError("backend_forbidden", `${what}: the runtime's service account may not do this (${msg})`, 502);
  if (res?.status === 422) return new SandboxError("bad_request", `${what}: ${msg}`, 400);
  return new SandboxError("backend_unavailable", `${what}: ${msg}`, 503, { status: res?.status });
}

/**
 * @param {object} opts
 * @param {string} opts.apiServer  e.g. https://kubernetes.default.svc
 * @param {string} opts.namespace
 * @param {(req: {method: string, url: string, headers?: object, body?: any}) => Promise<{status: number, body: any}>} opts.request
 */
export function createKubeRestClient({ apiServer, namespace, request }) {
  if (typeof request !== "function") throw new TypeError("createKubeRestClient: request transport is required");
  const ns = encodeURIComponent(namespace);
  const base = `${apiServer}/apis/${SANDBOX_GROUP}/${SANDBOX_VERSION}/namespaces/${ns}/${SANDBOX_PLURAL}`;
  const one = (name) => `${base}/${encodeURIComponent(name)}`;

  async function call(req, what, ok = [200, 201, 202]) {
    const res = await request(req);
    if (!ok.includes(res.status)) throw kubeError(res, what);
    return res.body;
  }

  return {
    namespace,
    createSandbox: (obj) => call({ method: "POST", url: base, headers: { "Content-Type": "application/json" }, body: obj }, `create sandbox ${obj?.metadata?.name}`),
    getSandbox: (name) => call({ method: "GET", url: one(name) }, `get sandbox ${name}`),
    /** RFC 7386 merge patch. */
    patchSandbox: (name, patch) => call({ method: "PATCH", url: one(name), headers: { "Content-Type": "application/merge-patch+json" }, body: patch }, `patch sandbox ${name}`),
    /** Idempotent: an already-gone sandbox is success. Foreground so its pod goes with it. */
    async deleteSandbox(name) {
      const res = await request({ method: "DELETE", url: one(name), headers: { "Content-Type": "application/json" }, body: { propagationPolicy: "Foreground" } });
      if (res.status === 404) return { deleted: false };
      if (![200, 202].includes(res.status)) throw kubeError(res, `delete sandbox ${name}`);
      return { deleted: true };
    },
    async listSandboxes(labelSelector) {
      const body = await call({ method: "GET", url: `${base}?labelSelector=${encodeURIComponent(labelSelector)}` }, "list sandboxes");
      return Array.isArray(body?.items) ? body.items : [];
    },
    getPod: (name) => call({ method: "GET", url: `${apiServer}/api/v1/namespaces/${ns}/pods/${encodeURIComponent(name)}` }, `get pod ${name}`),
    async exec() {
      throw new SandboxError("not_implemented", "exec into a k8s sandbox pod is not implemented yet (WebSocket exec, next sub-task)", 501);
    },
  };
}

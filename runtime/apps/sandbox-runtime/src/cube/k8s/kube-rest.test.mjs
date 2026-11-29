import test from "node:test";
import assert from "node:assert/strict";

import { createKubeRestClient, inClusterTransport } from "./kube-rest.mjs";

function transport(responses) {
  const seen = [];
  const request = async (req) => {
    seen.push(req);
    const r = responses.shift();
    if (!r) throw new Error(`unexpected ${req.method} ${req.url}`);
    return r;
  };
  return { request, seen };
}

const API = "https://kube.test";

test("paths and verbs: the agent-sandbox v1beta1 resource in the configured namespace", async () => {
  const t = transport([{ status: 201, body: {} }, { status: 200, body: {} }, { status: 200, body: {} }, { status: 200, body: { items: [{ a: 1 }] } }, { status: 200, body: {} }]);
  const kube = createKubeRestClient({ apiServer: API, namespace: "cac-sandboxes", request: t.request });
  await kube.createSandbox({ metadata: { name: "k8s-1" } });
  await kube.getSandbox("k8s-1");
  await kube.patchSandbox("k8s-1", { spec: { operatingMode: "Suspended" } });
  assert.deepEqual(await kube.listSandboxes("unieai.sandbox=1,unieai.instance=cac"), [{ a: 1 }]);
  await kube.deleteSandbox("k8s-1");
  const base = `${API}/apis/agents.x-k8s.io/v1beta1/namespaces/cac-sandboxes/sandboxes`;
  assert.deepEqual(t.seen.map((r) => `${r.method} ${r.url}`), [
    `POST ${base}`,
    `GET ${base}/k8s-1`,
    `PATCH ${base}/k8s-1`,
    `GET ${base}?labelSelector=unieai.sandbox%3D1%2Cunieai.instance%3Dcac`,
    `DELETE ${base}/k8s-1`,
  ]);
  assert.equal(t.seen[2].headers["Content-Type"], "application/merge-patch+json");
  assert.equal(t.seen[4].body.propagationPolicy, "Foreground");
});

test("errors map to SandboxError codes; delete of a missing object is success", async () => {
  const t = transport([{ status: 404, body: { message: "nope" } }, { status: 403, body: { message: "rbac" } }, { status: 404, body: {} }, { status: 500, body: "boom" }]);
  const kube = createKubeRestClient({ apiServer: API, namespace: "ns", request: t.request });
  await assert.rejects(kube.getSandbox("x"), (e) => e.code === "sandbox_not_found" && e.status === 404);
  await assert.rejects(kube.getSandbox("x"), (e) => e.code === "backend_forbidden");
  assert.deepEqual(await kube.deleteSandbox("x"), { deleted: false });
  await assert.rejects(kube.listSandboxes("a=b"), (e) => e.code === "backend_unavailable");
});

test("exec is honest about not existing yet", async () => {
  const kube = createKubeRestClient({ apiServer: API, namespace: "ns", request: async () => ({ status: 200 }) });
  await assert.rejects(kube.exec(), (e) => e.code === "not_implemented" && e.status === 501);
});

test("in-cluster credentials missing is a config error that names the path", () => {
  const read = () => { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; };
  assert.throws(() => inClusterTransport({ saDir: "/nope", read }), (e) => e.code === "config_error" && /\/nope/.test(e.message));
});

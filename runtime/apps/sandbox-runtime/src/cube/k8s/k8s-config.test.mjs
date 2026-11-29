import test from "node:test";
import assert from "node:assert/strict";

import { k8sBackendEnabled, resolveK8sConfig } from "./k8s-config.mjs";

const IMG = { SANDBOX_K8S_IMAGE: "reg.example/cac-sandbox:1" };

test("the flag is off by default and only explicit values turn it on", () => {
  assert.equal(k8sBackendEnabled({}), false);
  assert.equal(k8sBackendEnabled({ SANDBOX_K8S_ENABLED: "off" }), false);
  assert.equal(k8sBackendEnabled({ SANDBOX_K8S_ENABLED: "on" }), true);
  assert.throws(() => k8sBackendEnabled({ SANDBOX_K8S_ENABLED: "maybe" }), (e) => e.code === "config_error");
});

test("defaults: gVisor, gvisor-nvproxy for GPU, uid 2468, no service-account token", () => {
  const c = resolveK8sConfig({ SANDBOX_K8S_ENABLED: "on", ...IMG });
  assert.equal(c.runtimeClassName, "gvisor");
  assert.equal(c.gpuRuntimeClassName, "gvisor-nvproxy");
  assert.equal(c.sandboxUid, 2468);
  assert.equal(c.serviceAccountName, null);
  assert.equal(c.namespace, "cac-sandboxes");
  assert.ok(Object.isFrozen(c));
});

test("running without a sandboxing runtime takes two switches, not one", () => {
  assert.throws(() => resolveK8sConfig({ SANDBOX_K8S_ENABLED: "on", ...IMG, SANDBOX_K8S_RUNTIME_CLASS: "none" }), (e) => e.code === "config_error");
  const c = resolveK8sConfig({ SANDBOX_K8S_ENABLED: "on", ...IMG, SANDBOX_K8S_RUNTIME_CLASS: "none", SANDBOX_K8S_ALLOW_NO_SANDBOX_RUNTIME: "on" });
  assert.equal(c.runtimeClassName, null);
});

test("invalid values are refused at boot", () => {
  const bad = [
    { SANDBOX_K8S_RUNTIME_CLASS: "Gvisor!" },
    { SANDBOX_K8S_NAMESPACE: "a_b" },
    { SANDBOX_K8S_UID: "0" },
    { SANDBOX_K8S_UID: "1000" },
    { SANDBOX_K8S_READY_TIMEOUT_MS: "soon" },
    { SANDBOX_K8S_API_SERVER: "http://kubernetes.default.svc" },
    { SANDBOX_K8S_IMAGE: "--privileged" },
  ];
  for (const env of bad) assert.throws(() => resolveK8sConfig({ SANDBOX_K8S_ENABLED: "on", ...IMG, ...env }), (e) => e.code === "config_error", JSON.stringify(env));
  assert.throws(() => resolveK8sConfig({ SANDBOX_K8S_ENABLED: "on" }), /SANDBOX_K8S_IMAGE/, "an enabled backend needs an image");
});

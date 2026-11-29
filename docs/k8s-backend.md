# Kubernetes sandbox backend (SANDBOX_MODE=k8s)

Status: **skeleton, off by default** (`SANDBOX_K8S_ENABLED`). Lifecycle works
against a mocked kube client; nothing has run on a cluster yet.

## Shape

- One CAC sandbox = one `agents.x-k8s.io/v1beta1 Sandbox`
  ([kubernetes-sigs/agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox),
  API read at `bc731ac`, 2026-11-28). The controller owns the pod, the TTL
  (`shutdownTime` + `shutdownPolicy: Delete`) and pause/resume
  (`operatingMode: Running|Suspended`).
- Isolation: RuntimeClass `gvisor` (runsc). GPU sandboxes: `gvisor-nvproxy`
  (runsc `--nvproxy`). Running without a sandboxing runtime needs two switches.
- Pod: uid 2468 non-root, no privilege escalation, all capabilities dropped,
  seccomp RuntimeDefault, no service-account token, no host namespaces.
- Ownership: label `unieai.instance` equality, exactly like the docker backend.
  Identity (user, session, workspace owner) lives in annotations.
- Network: `deploy/k8s/sandbox-plane.example.yaml` (no ingress; egress-deny or
  internet-without-private-ranges).

## GPU rule (cube/k8s/gpu-policy.mjs)

| Mode | Resource | Public sandbox | Tenant-private sandbox |
| --- | --- | --- | --- |
| exclusive | `nvidia.com/gpu` | yes | yes |
| mig | `nvidia.com/mig-<profile>` | yes | yes |
| vgpu | operator-named | yes | yes |
| shared (software split) | operator-named, e.g. `nvidia.com/gpu.shared` | **refused** `gpu_share_not_isolated` | yes |

Software sharing is not a security boundary. `tenantScope` defaults to
`public`, so sharing must be asked for by a caller that knows the card is the
tenant's alone. A mode the target does not offer is refused, never substituted.

## Not built yet (answers 501 `not_implemented`)

1. exec / long-lived processes / stdin / kill — WebSocket exec (`v5.channel.k8s.io`).
2. File operations — over the same exec channel.
3. Workspace on S3 — today an emptyDir placeholder (dies with the pod).
4. Pool manager integration (allocate → k8s, quotas, adoption at boot), metrics.

## Settings

`SANDBOX_K8S_ENABLED` (off), `SANDBOX_K8S_NAMESPACE` (cac-sandboxes),
`SANDBOX_K8S_IMAGE`, `SANDBOX_K8S_RUNTIME_CLASS` (gvisor),
`SANDBOX_K8S_GPU_RUNTIME_CLASS` (gvisor-nvproxy),
`SANDBOX_K8S_ALLOW_NO_SANDBOX_RUNTIME` (off), `SANDBOX_K8S_UID` (2468),
`SANDBOX_K8S_READY_TIMEOUT_MS` (120000), `SANDBOX_K8S_POLL_INTERVAL_MS` (1000),
`SANDBOX_K8S_DEFAULT_TTL_SEC` (86400), `SANDBOX_K8S_SERVICE_ACCOUNT` (none),
`SANDBOX_K8S_API_SERVER` (https://kubernetes.default.svc).

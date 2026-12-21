# Architecture

Cloud Agent Computer (CAC) is one stateless Node service in front of sandboxes
and an S3 bucket. It keeps no database: the pool lives in memory and is rebuilt
from container labels after a restart. This page is the service as of contract
1.2; the code paths are under `runtime/apps/sandbox-runtime/src/`.

```
 callers ──HTTPS /v1──▶ the door ──▶ routes ──▶ pool ──▶ runtime backend ──▶ sandbox
 (Rabi, infer,          auth,                   caps,    docker (default)    /workspace
  Studio, operator)     namespace,              reuse,   ssh / relay           = S3 prefix
                        ownership               reaper   (machine-bound)
                                                         named runtimes (seam)
                                     files API ─────────────────────────────▶ S3 bucket
```

## Callers and the door

Every request passes the same door (`server.mjs` `handleRequest`):

1. **Authenticate** (`shared/auth.mjs`). Two kinds of caller:
   - the **legacy caller**: the shared `SANDBOX_INTERNAL_TOKEN` (copilot-v2/Rabi).
     Empty namespace, raw ids, no limits: production data stays where it is.
   - **namespaced callers**: `CAC_CALLERS` (`shared/callers.mjs`), one entry per
     system, one or more keys each (only sha256 stored; rotation by `keys` +
     `expires_at`), optional `limits`, `runtimes` and `webhook`. Parsed strictly
     at boot: an unknown field, an http webhook or an unset secret variable stops
     the boot.
2. **Namespace.** A namespaced caller is held to a route allowlist and every
   identity it presents (path ids, `x-sandbox-user-id`, `x-workspace-owner`,
   body ids) is rewritten to `<namespace>--<id>`; replies are stripped again in
   `writeJson`. App-signed identity and admin headers are dropped. The legacy
   caller may not name an id inside a namespace. A sandbox of another caller
   reads as 404.
3. **Ownership.** The acting user (`x-sandbox-user-id`, or a signed identity for
   the legacy caller) must own the sandbox, session or workspace. Always on for
   namespaced callers; `SANDBOX_ENFORCE_OWNERSHIP` for the legacy one.

Public routes are `/healthz`, `/metrics` and `GET /v1/egress/wisp/` (whose
plain GET only answers 426; its WebSocket is authenticated by a ticket, below)
(self-check `public-routes`).
`/metrics` adds per-caller series only for the operator token. The route table
is published as `contract/routes.json` with each route's audience.

## Pool

`pool/manager.mjs` keeps the live sandboxes, keyed three ways: by sandbox id,
by session, and by owner slot (`user` + workspace owner) for `workspace_mode:
"user"`. Allocation:

1. Reuse: the session's sandbox, else the owner slot's, if it is on the same
   target: same machine, same folder, and a runtime the request accepts
   (`sameTarget`). Reuse is never refused by a cap.
2. Caps, in one synchronous block that also counts allocations still starting
   (placeholders), so concurrent allocations cannot overshoot: organisation
   cap, the caller's `max_sandboxes`, per-user cap, host total, host load.
3. Create on the primary runtime; on a **capacity** refusal (`pool_exhausted`,
   `host_busy`, `runtime_capacity`, `runtime_unavailable`) move to the next
   `runtime_fallback`. Any other error is final.
4. Bind the sandbox id to the backend that made it (`bindSandboxBackend`):
   every later exec, file and snapshot call goes there.

The reaper releases idle sandboxes (and, optionally, past a max lifetime);
machine-bound ones only when their machine goes away. A restart **adopts** the
previous process's containers that carry this deployment's instance label.

Lifecycle events (`pool/lifecycle-telemetry.mjs`) go to the receiver the
sandbox's namespace names: the global `SANDBOX_LIFECYCLE_CALLBACK_URL` for the
legacy caller (unchanged, bearer token), the caller's own signed webhook for a
namespaced one, nowhere else.

## Runtimes

A runtime is a backend with the `cube/CONTRACT.md` shape (`createSandbox`,
`execProcess`, files, terminals, …). `cube/index.mjs` chooses it:

| Runtime | Chosen by | Notes |
| --- | --- | --- |
| deployment default (`docker` in production) | no `runtime` | named after `SANDBOX_MODE`; always listed first |
| `ssh`, `relay` | the allocate's `machine` (operator only) | the user's own machine; not requestable by name |
| named runtimes | `runtime` / `runtime_fallback` | `registerRuntime(name, { create, status })` |

`registerRuntime`: `create()` returns the backend, called lazily once;
`status()` returns `{ available, reason }` with no side effects (served by
`/v1/capabilities`). `resetBackend()` drops created backends but keeps
registrations (a test removes its own with `unregisterRuntime`). No named
runtime ships today; a Kubernetes skeleton lives on another branch. A namespaced caller may use only the
runtimes its entry lists (the default alone without a list).

The docker backend runs each sandbox as an unprivileged container (uid 2468,
memory/CPU/pids limits, its own network, the instance label), with the
workspace at `/workspace`. At boot it warns once about
sandboxes of OTHER instances on the same dockerd: it never adopts, reaps or
counts them.

## Storage

The object store is always S3 (`S3_*`; one bucket, `S3_BUCKET`).
`workspace/tenant-store.mjs` maps a workspace owner to a prefix:
`users/<id>/`, `groups/<id>/`, `orgs/<id>/`; a namespaced caller's owners
carry its namespace, so its prefixes never meet another caller's. A sandbox's
`/workspace` is that prefix, mounted live (SeaweedFS `weed` driver or `rclone`
for any S3); the files API reads and writes the same objects, so what the agent
writes is visible at once, and the other way round. The storage doctor refuses
a store it cannot use (for example one that ignores conditional writes) before
the server starts. Workspaces outlive sandboxes.

## Egress proxy (contract 1.2)

`egress/` is a Wisp v1 server for VMs that run in a browser (unkernel): the
guest's TCP arrives as Wisp streams over one WebSocket and this process opens
the sockets. Off by default (`EGRESS_PROXY_ENABLED`).

```
 caller server ──POST /v1/egress/tickets (key)──▶ ticket (HS256, EGRESS_TICKET_SECRET, ~60 s, one use)
 browser tab ──wss /v1/egress/wisp/?ticket=…──▶ upgrade handler: Origin, ticket, caps, replay set
     guest TCP ◀──Wisp CONNECT/DATA/CONTINUE/CLOSE──▶ session ──resolve (IPv4)──▶ egress-policy ──▶ net.connect(that IP)
```

- `server.mjs` serves WebSocket upgrades on this path only; every other upgrade
  is destroyed. `egress/websocket.mjs` is a minimal RFC 6455 server (binary
  only, no extensions, size limits checked from the frame header).
- The decision is `shared/egress-policy.mjs` on the **resolved address** at
  connect time (always-denied private/reserved ranges, operator deny CIDRs, the
  ticket's FQDN allowlist; under an allowlist an IP dialled directly is
  refused), then the socket is opened to that address. A ticket may be bound
  to one page origin (`org`), checked against the upgrade's `Origin`.
- Memory is bounded both ways: Wisp credits (a CONTINUE grants credit minus
  the packets not yet flushed, and is sent as packets reach the kernel;
  `egress/flow-control.test.mjs` pins both), a stream ignoring them is closed, a session's unflushed upload above
  16 MiB stops reading the WebSocket; a WebSocket that does not drain pauses
  every TCP socket of its session.
- **Reusable tickets** (`ru`, origin-bound) reopen until iat + max_session_sec,
  one session at a time (a new one replaces the old), byte totals per ticket;
  `DELETE /v1/egress/tickets/:jti` revokes (in-memory deny set).
- **Single instance.** The ticket replay set, reusable-ticket byte totals,
  revocations and the session caps are in memory, like the relay registry. Behind several replicas a ticket could be
  used once per replica and caps would be per replica.
- Tests reach local servers through `_setEgressTestHooks` (a resolver and an
  `ip:port` redirect for addresses the policy already allowed); only test files
  may name it (self-check `egress-test-seam`).

## What is isolated, and what is not

Isolated:
- **Callers from each other**: ids, sandboxes, workspaces, quotas, webhooks,
  metrics series. A key reaches only its namespace.
- **Users within a caller**: ownership on every route.
- **Sandboxes from the store**: no S3 credentials inside, no route to the
  filer; files come through the mount.
- **Deployments on one dockerd**: the instance label scopes adoption, reaping
  and shutdown.

Not isolated (know before you rely on it):
- **The kernel.** Docker sandboxes share the host kernel; a container escape is
  a host compromise. gVisor/micro-VMs are the planned answer (the runtime seam).
- **The host's capacity.** All cloud runtimes count toward the same host total;
  a caller cap limits a caller's share, it does not reserve one.
- **Noisy neighbours.** CPU/memory limits per sandbox, but disk I/O and network
  bandwidth are shared.
- **The operator.** The shared token sees every legacy tenant and runs
  operator routes; whoever holds it is trusted.
- **Egress through the proxy.** It reaches the public internet from THIS
  host's address: abuse (scans, spam on ports other than the denied ones) comes
  from it. A ticket's allowlist narrows it; the deny list keeps it off private
  networks, metadata and loopback, IPv4 only.
- **Workspace membership.** A shared owner (`group:`/`project:`/`org:`) is
  taken from the caller as given; checking membership is the caller's job.

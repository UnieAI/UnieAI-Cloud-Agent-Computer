# UnieAI Cloud Agent Computer

**Isolated computers for AI agents, as a service.** Give every user, session or
tenant a Linux sandbox with a persistent workspace, and drive it over one HTTP
API: run commands and stream their output, open terminals, keep processes
running, read and write files, take snapshots.

Cloud Agent Computer (CAC) is the sandbox layer behind
[Rabi](https://agent.unieai.com) and UnieAI Studio. It is a single stateless
service: sandboxes are Docker containers, workspaces live in an S3 bucket you
own, and there is no database to run.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.svg">
  <img alt="Four decoupled layers: callers talk to a stateless control plane over /v1 HTTPS; the control plane runs sandboxes on compute hosts through the host tunnel; hosts and the files API use your S3 bucket over the S3 API. Features: streaming exec, terminals and processes, persistent workspaces, snapshots, tenant isolation, bring your own S3." src="docs/images/architecture-light.svg" width="100%">
</picture>

## Features

- **Exec with streaming** — run a command, follow stdout/stderr and the exit code
  over Server-Sent Events, cancel it.
- **Terminals** — real PTYs with input, resize and signals, for an in-browser shell.
- **Long-running processes** — start, attach, write to stdin, stop; plus a slot for
  a coding agent that runs inside the sandbox.
- **Persistent workspaces** — `/workspace` is the caller's S3 prefix, mounted live:
  what the agent writes, your file API reads at once, and the other way round.
- **Files API** — read, write, conditional write, list, batch, upload, folders and
  quotas, directly on the workspace, with or without a running sandbox.
- **Snapshots** — snapshot the workspace, diff it, restore one file or the tree.
- **Multi-tenant by construction** — every caller has its own key and namespace;
  two callers' users never meet even when their ids collide; ownership is
  enforced on every route.
- **Bring your own storage** — any S3-compatible store. A storage doctor checks it
  before the service starts and names the exact setting that is wrong.

## Quick start (single host)

Requirements: Linux with Docker Engine and Compose v2, `/dev/fuse`, and a shared
root mount (the systemd default). Plan on about 2 GB of RAM per active sandbox.

```bash
git clone https://github.com/UnieAI/UnieAI-Cloud-Agent-Computer.git
cd UnieAI-Cloud-Agent-Computer

# 1. Build the service and a generic sandbox image (or bring your own template).
docker build -f docker/sandbox-runtime/Dockerfile  -t cac/runtime:local .
docker build -f docker/sandbox-template/Dockerfile -t cac-sandbox:local .

# 2. Configure the object store and one caller key.
cd deploy/compose && cp .env.example .env
KEY=$(openssl rand -hex 32)           # hand this to your application
printf %s "$KEY" | sha256sum          # put this hash in CAC_CALLERS
$EDITOR .env

# 3. Start, with the bundled SeaweedFS …
docker compose --profile bundled-s3 up -d
#    … or against your own S3 (S3_ENDPOINT / S3_BUCKET / keys in .env)
docker compose up -d

curl -fsS http://127.0.0.1:4020/healthz
```

CAC refuses to start on a store it cannot use, and says why. Run the same check
by hand at any time:

```bash
docker compose run --rm cac node apps/sandbox-runtime/src/doctor/storage-doctor.mjs
```

### Your first sandbox

```bash
BASE=http://127.0.0.1:4020
H=(-H "authorization: Bearer $KEY" -H "x-sandbox-user-id: alice" -H "content-type: application/json")

# allocate a sandbox on alice's workspace
SBX=$(curl -fsS "${H[@]}" -X POST $BASE/v1/sandboxes \
  -d '{"user_id":"alice","session_id":"demo","workspace_mode":"user"}' | jq -r .sandbox_id)

# run a command and follow it
EXEC=$(curl -fsS "${H[@]}" -X POST $BASE/v1/sandboxes/$SBX/exec \
  -d '{"kind":"bash","payload":{"command":"echo hello > /workspace/hi.txt && uname -a"},"timeout_ms":60000}' | jq -r .exec_id)
curl -fsSN "${H[@]}" $BASE/v1/sandboxes/$SBX/exec/$EXEC/stream
# data: {"type":"stdout",...}  …  data: {"type":"exit","exit_code":0}

# the file is already in the workspace
curl -fsS "${H[@]}" "$BASE/v1/users/alice/workspace/file?path=hi.txt"

# release the sandbox (the workspace stays)
curl -fsS "${H[@]}" -X DELETE $BASE/v1/sandboxes/$SBX
```

## How it works

### Lifecycle

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/lifecycle-dark.svg">
  <img alt="Sandbox lifecycle: requested, allocated (workspace mounted, container started), running (activity resets the idle timer), released (container removed, final sync). Released when idle for 15 minutes, at max lifetime, when the caller deletes it, when its host goes away, or when the deployment shuts down. The workspace lives in your S3 bucket, outlives every sandbox, and the next sandbox mounts it again." src="docs/images/lifecycle-light.svg" width="100%">
</picture>

### One request, end to end

A caller asks for a sandbox, runs something in it, and reads the result from the
workspace — the sandbox never holds a storage credential.

```mermaid
sequenceDiagram
    autonumber
    participant App as Your app
    participant CAC as Cloud Agent Computer
    participant D as Docker
    participant S as Sandbox
    participant S3 as Your S3 bucket

    App->>CAC: POST /v1/sandboxes (Bearer key, user_id)
    CAC->>CAC: key → namespace, check ownership and quota
    CAC->>S3: mount {namespace}/users/{id}/workspace (rclone)
    CAC->>D: create container (uid 2468, limits, instance label)
    D-->>S: start with /workspace bound in
    CAC-->>App: sandbox_id
    App->>CAC: POST /v1/sandboxes/{id}/exec
    CAC->>S: run the command
    S-->>App: SSE: stdout … exit (via CAC)
    S->>S3: writes land in the bucket through the mount
    App->>CAC: GET /v1/users/{id}/workspace/file
    CAC->>S3: read the object
    CAC-->>App: file contents
```

Workspaces outlive sandboxes: releasing a sandbox removes the container, not the
files. The next sandbox for the same user mounts the same prefix.

## Shared library images

Optional: centrally publish Python and CommonJS packages and mount an immutable library image across sandboxes. See [Shared library service](docs/shared-library-store.md).

## Configuration

Everything is an environment variable; `deploy/compose/.env.example` documents
each one. The ones you will set:

| Variable | Purpose |
| --- | --- |
| `S3_ENDPOINT` `S3_BUCKET` `S3_ACCESS_KEY` `S3_SECRET_KEY` `S3_REGION` `S3_FORCE_PATH_STYLE` | The object store. Required; there is no local-directory mode. |
| `CAC_CALLERS` | JSON list of callers: `id`, `namespace`, `key_sha256` (or `keys: [{ sha256, label, expires_at }]` for rotation), optional `limits: { max_sandboxes, per_sandbox: { cpus, memory_mb } }`, `runtimes`, `webhook: { url, secret_env }`. Only key hashes and secret variable NAMES are stored. Validated strictly at boot. See [docs/integrating.md](docs/integrating.md). |
| `CAC_WEBHOOK_SECRET_*` | Whatever variables your callers' `secret_env` name: the webhook signing secrets (≥ 16 characters). |
| `CAC_WEBHOOK_ALLOW_HTTP` | `1` allows `http://` webhooks, and only to loopback/private IP addresses. Default: https only. |
| `SANDBOX_INTERNAL_TOKEN` | Operator token (see below). Leave empty if you do not need operator routes. |
| `SANDBOX_INSTANCE` | This deployment's name on a shared dockerd (compose: the project name, default `cac`). Rabi's in-tree runtime used `copilot-v2`: set that when taking over its sandboxes. |
| `SANDBOX_LIFECYCLE_CALLBACK_URL` | Lifecycle events of the legacy caller's sandboxes (copilot-v2). Namespaced callers use their own `webhook`. |
| `CAC_BUILD_ID` | Reported as `build` by `/healthz` and `/v1/capabilities`. |
| `EGRESS_PROXY_ENABLED` | `on`/`off` (default `off`): the Wisp egress proxy for browser-hosted VMs ([docs/integrating.md §8](docs/integrating.md)). |
| `EGRESS_PROXY_PUBLIC_URL` | Required when on: the `wss://…/v1/egress/wisp/` URL browsers connect to (path ends in `/`). Returned with every ticket. |
| `EGRESS_TICKET_SECRET` | Required when on, ≥ 32 characters, its own key (must differ from `SANDBOX_INTERNAL_TOKEN`, `SANDBOX_JWT_SECRET`, `SANDBOX_IDENTITY_SECRET`). Signs the one-use tickets; never leaves CAC. |
| `EGRESS_PROXY_ALLOWED_ORIGINS` | Comma-separated exact origins (`https://app.example`) allowed to open the WebSocket, or `*`. Empty (default): no browser may; clients without `Origin` still can with a ticket, unless the ticket was minted with `origin` (then exactly that Origin is required). |
| `EGRESS_TICKET_TTL_SEC` `EGRESS_TICKET_MAX_TTL_SEC` | Seconds a ticket may wait to be used: default 60, at most 300 by default. |
| `EGRESS_PROXY_MAX_SESSION_SEC` `EGRESS_PROXY_IDLE_TIMEOUT_SEC` `EGRESS_PROXY_CONNECT_TIMEOUT_SEC` | Per session: lifetime 3600 (also a reusable ticket's whole life, from its issue), idle 300; per stream: connect (incl. DNS) 10. |
| `EGRESS_PROXY_MAX_STREAMS` `EGRESS_PROXY_MAX_BYTES_UP` `EGRESS_PROXY_MAX_BYTES_DOWN` | Per session: 64 streams, 1 GiB up, 4 GiB down. A ticket may only lower these. |
| `EGRESS_PROXY_MAX_SESSIONS_PER_USER` `EGRESS_PROXY_MAX_SESSIONS` | Open sessions: 4 per user (per caller namespace), 256 in total. |
| `EGRESS_PROXY_STREAM_BUFFER_PACKETS` `EGRESS_PROXY_MAX_MESSAGE_BYTES` | Wisp credit per stream (32 packets); largest WebSocket message (131072, at least 65541). |
| `EGRESS_PROXY_DENY_CIDRS` `EGRESS_PROXY_DENY_PORTS` | Extra IPv4 CIDRs to refuse (on top of the built-in private/reserved list); ports to refuse (default `25`; empty = none). |
| `SANDBOX_DOCKER_IMAGE` | The template image every sandbox runs. |
| `SANDBOX_HOST_MOUNT_S3_UID` | The uid sandboxes run as, which owns `/workspace` (default `2468`). No host account may have it; never `0`. |
| `SANDBOX_DEFAULT_MEMORY_MB` `SANDBOX_DEFAULT_CPUS` | Per-sandbox limits. |
| `SANDBOX_POOL_TOTAL_MAX` | The most sandboxes this host runs at once. |
| `CAC_PORT` `CAC_MOUNT_ROOT` `CAC_STORE_SUBNET` `CAC_SANDBOX_SUBNET` | Host port, where workspace mounts live, explicit Docker subnets. |

## API

Every call carries `Authorization: Bearer <caller key>`; user-scoped calls also
send `x-sandbox-user-id`. Streams are Server-Sent Events. The API is versioned
as a contract ("major.minor", now **1.2**); the full route list with who may call
each route is generated into [`contract/routes.json`](contract/routes.json), and
[`docs/integrating.md`](docs/integrating.md) is the guide for a new caller. A
server-side client lives in `runtime/packages/cac-client` (`@unieai/cac-client`).

| Area | Routes |
| --- | --- |
| Service | `GET /v1/capabilities` (service, contract, this caller's id, limits, runtimes, features, `egress_proxy`) |
| Egress proxy | `POST /v1/egress/tickets` · `DELETE /v1/egress/tickets/{jti}` · `GET /v1/egress/wisp/` (WebSocket, Wisp v1; the ticket is the credential) |
| Sandboxes | `POST /v1/sandboxes` (optional `runtime`, `runtime_fallback`) · `GET /v1/sandboxes` · `DELETE /v1/sandboxes/{id}` · `POST …/{id}/touch` · `GET /v1/sessions/{sessionId}/sandbox` · `GET /v1/users/{userId}/sandbox` |
| Exec | `POST /v1/sandboxes/{id}/exec` · `GET …/exec/{execId}/stream` · `DELETE …/exec/{execId}` |
| Terminals | `POST /v1/sandboxes/{id}/terminals` · `GET …/terminals` · `GET …/terminals/{tid}/stream` · `POST …/terminals/{tid}/{input,resize,signal}` · `DELETE …/terminals/{tid}` |
| Processes | `POST /v1/sandboxes/{id}/processes` · `GET …/processes` · `GET …/processes/{handle}/attach` · `POST …/processes/{handle}/stdin` · `DELETE …/processes/{handle}` |
| Agents | `POST /v1/sandboxes/{id}/agents` · `GET …/agents/{aid}` · `GET …/agents/{aid}/stream` · `POST …/agents/{aid}/input` · `DELETE …/agents/{aid}` |
| Sandbox files | `GET /v1/sandboxes/{id}/files` · `GET …/files/list` · `POST …/files/batch` · `POST …/upload` · `POST …/artifacts/persist` |
| Snapshots | `POST /v1/sandboxes/{id}/snapshot` · `POST …/snapshot/restore` · `POST …/snapshot/restore-file` · `GET …/snapshots` · `GET …/diff` |
| Workspace | `GET /v1/users/{userId}/workspace/{manifest,stat,file,quota}` · `POST …/workspace/file` · `POST …/workspace/file-conditional` · `DELETE …/workspace/file` · `POST`/`DELETE …/workspace/folder` · `POST …/workspace/sync` |

**Operator routes** accept only `SANDBOX_INTERNAL_TOKEN`, never a caller key:
`GET /v1/sandboxes/stream` (all tenants' events), `GET`/`POST /v1/pool/policy`,
`POST /v1/workspace-quota/limits`, `POST /v1/ssh/check`, and the machine relay
under `/v1/relay/*`. `GET /healthz` and `GET /metrics` need no token;
`/metrics` adds its per-caller series only when called with the operator token.

## Security model

- **Callers are isolated.** A caller's key maps to a namespace; its users,
  sessions and workspace owners are prefixed with it, so callers cannot address
  each other's sandboxes or files even when ids collide. Ownership is always
  enforced for namespaced callers, and they cannot set host paths or machine
  routing. Each caller has its own limits, and its sandboxes' lifecycle events
  go only to its own signed webhook.
- **Sandboxes hold no secrets.** CAC mounts the workspace and binds it in; the
  sandbox never sees S3 credentials and has no network route to the store.
- **Sandboxes are unprivileged.** A dedicated non-root uid (2468), memory and CPU
  limits per sandbox, their own Docker network.
- **A deployment touches only its own sandboxes.** Every container carries this
  deployment's instance label; startup cleanup and shutdown never reach another
  deployment's sandboxes on a shared Docker host.
- **Storage is checked, not assumed.** The workspace manifest is updated with
  compare-and-swap, so a store that ignores conditional writes is refused at
  startup rather than silently losing updates.
- **Keep the port private.** `/metrics` is unauthenticated; put CAC behind your
  own network boundary or a reverse proxy.

## Operating it

- **Health:** `GET /healthz` (also `version`, `contract`, `build`). **Metrics:**
  `GET /metrics` (Prometheus text): `sandbox_active_total` for anyone; with the
  operator token also `sandbox_active{caller,runtime}` and
  `sandbox_allocations_total{caller,runtime,outcome}`. Label values are
  configured caller ids (`legacy` for the shared token) and runtime names, never
  a user or session.
- **Callers' limits:** `limits.max_sandboxes` (refused `503 pool_exhausted`,
  `reason: caller_cap`) and `limits.per_sandbox` in `CAC_CALLERS`.
- **Shared dockerd:** at boot CAC logs one `sandbox.foreign_instance_sandboxes`
  warning when the daemon runs sandboxes of other instances; it never touches them.
- **Shutdown:** `docker compose down` stops CAC, which first removes its own
  sandboxes and then unmounts their workspaces (20 s grace period).
- **Logs:** structured JSON on stdout — `docker compose logs cac`.
- **Capacity:** about 2 GB of RAM per active sandbox; cap it with
  `SANDBOX_POOL_TOTAL_MAX`.

## Development

Node.js ≥ 22.15.

```bash
npm install && (cd runtime && npm install)
npm run check        # self-check and every unit test
```

The heavier checks run in throwaway containers and build nothing:

```bash
DOCKER_INTEGRATION=1 npm test                                                     # Docker round-trip
STORE=minio     scripts/s3-mount-it.sh <image with node 22 + apt> <rclone binary> # the real S3 mount
STORE=seaweedfs scripts/s3-mount-it.sh <image with node 22 + apt> <rclone binary>
scripts/bundle-smoke.sh                                                           # the whole bundle, end to end
```

A few tests are contracts with Rabi's codebase and skip with a reason when run
alone; point `COPILOT_V2_ROOT` at a Rabi checkout to include them.

### Repository layout

| Path | What |
| --- | --- |
| `runtime/apps/sandbox-runtime` | The service: HTTP API, Docker backend, pool, storage doctor |
| `runtime/packages/storage-engine` | S3 workspace storage |
| `runtime/packages/ava-local-protocol` | Relay protocol for machines that dial in |
| `runtime/packages/shared-types` | Environment loading and shared helpers |
| `runtime/packages/cac-client` | `@unieai/cac-client`: the server-side SDK for callers |
| `contract/routes.json` | The route table as a contract (generated by `scripts/export-contract.mjs`) |
| `docs/` | [Integrating a caller](docs/integrating.md), [architecture](docs/architecture.md) |
| `docker/` | The service image and a generic sandbox template |
| `deploy/compose/` | Single-host bundle, with optional bundled SeaweedFS |
| `scripts/` | Self-check, S3 mount test, bundle smoke test |

## Roadmap

| Phase | Scope | Status |
| --- | --- | --- |
| P0 | Its own repository | Done |
| P1 | Per-caller keys and namespaces | Done |
| P2 | Single-host bundle, bring-your-own S3, storage doctor | Done |
| — | Shared service for Rabi, infer and Studio: contract 1.1, `/v1/capabilities`, per-caller limits, key rotation, signed per-caller webhooks, runtime seam, client SDK | In review (code and tests; Rabi still runs its in-tree copy, no caller has switched yet) |
| P3 | Host agent: machines dial in and serve sandboxes | Next |
| P4 | UnieAI Studio integration (add a machine, billing) | Planned |
| P5 | Third-party hosts, gVisor isolation | Planned |

## License

Proprietary. © UnieAI, all rights reserved.

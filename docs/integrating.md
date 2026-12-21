# Integrating a caller with Cloud Agent Computer

For a new internal system (infer, UnieAI Studio, …) that wants sandboxes from
CAC. Everything here is contract **1.3**; `GET /v1/capabilities` tells you what
the deployment you are talking to actually speaks.

## 1. Get a key and a namespace

The CAC operator issues them. Nothing secret is stored on CAC's side:

```bash
KEY=$(openssl rand -hex 32)           # goes to YOUR service's secret store, nowhere else
printf %s "$KEY" | sha256sum          # only this hash goes into CAC_CALLERS
```

```json
{ "id": "studio", "namespace": "studio",
  "keys": [{ "sha256": "<hex>", "label": "2026-12" }],
  "limits": { "max_sandboxes": 20, "per_sandbox": { "cpus": 2, "memory_mb": 2048 } },
  "runtimes": ["docker"],
  "webhook": { "url": "https://studio.internal/hooks/cac", "secret_env": "CAC_WEBHOOK_SECRET_STUDIO" } }
```

- `id` names you in logs and metrics; `namespace` separates your users from
  everyone else's. Your user `u1` and another caller's `u1` never meet: different
  sandboxes, different workspaces, different quotas. You never see the prefix.
- **Rotation:** the operator adds the new key with a new `label`, you switch, the
  operator sets `expires_at` on the old one (or removes it). An expired key gets
  `401` with `reason: "key_expired"`.
- The key is a credential for **all** of your users. Keep it server-side. Never
  send it to a browser or a mobile app; the SDK refuses to run where a DOM exists.

## 2. Headers

| Header | When |
| --- | --- |
| `Authorization: Bearer <key>` | Every call. |
| `x-sandbox-user-id: <your user id>` | Every user-scoped call. Ownership is always enforced for you: you can only touch sandboxes and files of the user you name. |
| `x-workspace-owner: group:<id>` / `project:<id>` / `org:<id>` | Optional: a shared workspace instead of the user's own. Membership is YOUR job; CAC namespaces it. |
| `x-request-id` | Optional; echoed back and logged. Every reply carries one. |

## 3. Quick start

With the SDK (`runtime/packages/cac-client`, `@unieai/cac-client`, zero dependencies, Node ≥ 18):

```js
import { createCacClient, CacError } from "@unieai/cac-client";

const cac = createCacClient({ baseUrl: process.env.CAC_URL, key: process.env.CAC_KEY });
await cac.assertContract({ major: 1, minMinor: 1 });      // refuse to run against an API you were not written for

const alice = cac.forUser("alice");
const sbx = await alice.sandboxes.create({ sessionId: "chat-42", workspaceMode: "user" });
const run = await alice.exec(sbx.sandbox_id, { command: "echo hello > /workspace/hi.txt && cat /workspace/hi.txt" });
for await (const ev of run.events) if (ev.event === "stdout") process.stdout.write(ev.data.data);
const { exitCode } = await run.result();                    // rejects if the stream ends without an exit event
const bytes = await alice.workspace.read("hi.txt");
await alice.sandboxes.release(sbx.sandbox_id);             // the workspace stays
```

The same in curl:

```bash
H=(-H "authorization: Bearer $KEY" -H "x-sandbox-user-id: alice" -H "content-type: application/json")
curl -fsS "${H[@]}" $CAC/v1/capabilities
SBX=$(curl -fsS "${H[@]}" -X POST $CAC/v1/sandboxes \
  -d '{"user_id":"alice","session_id":"chat-42","workspace_mode":"user"}' | jq -r .sandbox_id)
EXEC=$(curl -fsS "${H[@]}" -X POST $CAC/v1/sandboxes/$SBX/exec \
  -d '{"kind":"bash","payload":{"command":"echo hello"},"timeout_ms":60000}' | jq -r .exec_id)
curl -fsSN "${H[@]}" $CAC/v1/sandboxes/$SBX/exec/$EXEC/stream     # SSE: stdout / stderr / exit
curl -fsS "${H[@]}" "$CAC/v1/users/alice/workspace/file?path=hi.txt"
curl -fsS "${H[@]}" -X DELETE $CAC/v1/sandboxes/$SBX
```

Allocating is idempotent per session and per (user, workspace): asking again
hands back the live sandbox (`reconnect: true`), which never counts against
your limits. The full route list, with who may call what, is
[`contract/routes.json`](../contract/routes.json).

## 4. Runtimes

`POST /v1/sandboxes` takes `runtime` (a name from `capabilities().runtimes`)
and `runtime_fallback` (up to 4 names, tried in order only when the one before
refuses for **capacity**: full, busy or unavailable; any other error is the
answer). No `runtime` means the deployment default. You may use only the
runtimes your entry lists, or the default alone if it lists none. The reply and
every list item say which runtime a sandbox runs on (`runtime`). A sandbox is
reused only by a request that accepts its runtime.

## 5. Limits and refusals

| Status | `code` | `details.reason` | Meaning | Retry? |
| --- | --- | --- | --- | --- |
| 503 | `pool_exhausted` | `caller_cap` | You hold `limits.max_sandboxes` sandboxes (`active`, `limit` in details). Release one. | Yes, after `retry-after` |
| 503 | `pool_exhausted` / `host_busy` | — | The host is full or loaded. | Yes, after `retry-after` |
| 503 | `runtime_unavailable` / `runtime_capacity` | same | That runtime cannot take one now. | Yes, or use `runtime_fallback` |
| 429 | `user_quota_exceeded`, `org_sandbox_limit` | — | Per-user / per-organisation caps. | Yes, after `retry-after` |
| 400 | `bad_request` | `quota_exceeds_caller_limit` | `resource_quota` asked for more than `limits.per_sandbox`. Without `resource_quota` you get the deployment default, lowered to your cap. | No: fix the request |
| 400 | `runtime_unknown` | `runtime_unknown` | No such runtime here. | No |
| 403 | `forbidden` | `runtime_not_allowed` | Not one of your runtimes. | No |
| 403 | `forbidden` | `owner_mismatch`, `caller_identity_required` | The `x-sandbox-user-id` does not own it / is missing. | No |
| 403 | `forbidden` | `caller_route_forbidden`, `caller_field_forbidden` | An operator route or field. | No |
| 404 | `sandbox_not_found` | `sandbox_gone` (`recoverable: true`) | Reaped while idle; allocate again and replay. | Re-allocate |
| 401 | `unauthorized` | `invalid_token`, `key_expired` | Wrong or expired key. | No |

Every error is `{ "error": { "code", "message", "status", "request_id", "details" } }`;
the SDK raises it as `CacError { status, code, reason, requestId, details, retryable, retryAfter }`.
`resource_quota` is `{ cpus, memMb, pids }`.

## 6. Lifecycle webhooks

With a `webhook` in your entry, CAC POSTs every lifecycle event of **your**
sandboxes there, and only yours: no other caller's events, and yours never go
anywhere else.

```json
{ "sandboxId": "…", "event": "start|active|idle|close", "userId": "alice", "sessionId": "chat-42",
  "workspaceMode": "user", "workspaceOwner": "user:alice", "durationMs": 1234, "reason": "idle", "tools": ["bash"] }
```

Headers: `x-cac-event`, `x-cac-delivery` (unique per event, the same across
retries: de-duplicate on it), `x-cac-timestamp` (unix seconds),
`x-cac-signature: sha256=<hex>`, the HMAC-SHA256 of `<timestamp>.<raw body>`
keyed with the secret the operator put in `secret_env`. Delivery is best
effort: 5 s per attempt, 3 attempts on network errors, 5xx, 408 and 429; no
redirects. Answer 2xx fast. `active` is sent at most once a minute per sandbox.

```js
import crypto from "node:crypto";
function verifyCac(req, rawBody, secret, toleranceSec = 300) {
  const ts = req.headers["x-cac-timestamp"], sig = String(req.headers["x-cac-signature"] || "");
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > toleranceSec) return false;   // stale or replayed
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
  const a = Buffer.from(sig), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
```

Verify against the RAW body bytes, before any JSON parsing.

## 7. Contract and versions

`GET /v1/capabilities` (and `/healthz`) report `version` (this build's
release), `contract` ("major.minor") and `build`. A **minor** bump only adds
(an optional field, a route); a **major** bump may remove or change meaning.
Check `major` equality and `minor ≥` the one you need, once at start-up
(`assertContract`). Ignore fields you do not know. `contract/routes.json` is
generated from the real route table; a route change shows up there.

## 8. Egress proxy for browser-hosted VMs (contract 1.2)

For a Linux guest that runs **in the user's browser** (npm `unkernel`, "browser
computer"): browsers cannot open TCP sockets, so the guest's TCP is carried over
one WebSocket in the [Wisp](https://github.com/MercuryWorkshop/wisp-protocol)
protocol (v1, TCP only) and CAC opens the real sockets. Off unless the operator
sets `EGRESS_PROXY_ENABLED=on`; `capabilities().egress_proxy` says
`{ enabled, url }`.

1. **Your server** mints a one-use ticket for the user, with your key:

   ```js
   const t = await cac.forUser("alice").mintEgressTicket({
     allow: ["pypi.org", "*.pythonhosted.org"],   // optional: only these names (default: the public internet)
     ports: [443],                                  // optional: only these ports
     origin: "https://app.example.com",             // optional: only this page may open it
     reusable: true,                                // optional (needs origin): reconnect with the same URL
     limits: { max_session_sec: 1800 },             // optional: may only LOWER the deployment's maximums
   });
   // → { ticket, jti, url, wisp_url, expires_at, reusable, reusable_until, origin, policy, session }
   ```

   ```bash
   curl -fsS "${H[@]}" -X POST $CAC/v1/egress/tickets -d '{"user_id":"alice","policy":{"ports":[443]}}'
   ```

   Body: `user_id` (required), `ttl_sec` (seconds to OPEN the socket, default
   60, at most `EGRESS_TICKET_MAX_TTL_SEC`), `reusable` (below), `origin` (one origin,
   `scheme://host[:port]`, which must also be in `EGRESS_PROXY_ALLOWED_ORIGINS`:
   the upgrade must then carry exactly this `Origin`, and one without `Origin`
   is refused), `policy: { allow?, ports? }`,
   `limits: { max_streams?, max_bytes_up?, max_bytes_down?, max_session_sec?,
   idle_timeout_sec? }`. Unknown fields, an empty `allow`, an IP in `allow` or a
   limit above the deployment's maximum are `400`. `501 egress_proxy_disabled`
   when off. Namespaced callers may mint; your namespace is bound into the
   ticket, so your `alice` and another caller's `alice` are different users for
   every cap.

2. **The browser** connects: `wispBackend(t.wisp_url)` (unkernel), i.e.
   `wss://…/v1/egress/wisp/?ticket=<ticket>`. Alternatively send the ticket as
   `Sec-WebSocket-Protocol: cac-egress, cac-egress.ticket.<ticket>`
   (the server answers `cac-egress`). The page's `Origin` must be in the
   operator's `EGRESS_PROXY_ALLOWED_ORIGINS`.

What the proxy enforces, whatever the ticket says:

- Every CONNECT is resolved **by CAC** (IPv4) and decided on the **resolved
  address**; the socket goes to that address (no second lookup), so a name that
  rebinds to a private address is refused. Loopback, RFC1918, link-local
  (incl. `169.254.169.254`), CGNAT, multicast, reserved and documentation
  ranges, the operator's `EGRESS_PROXY_DENY_CIDRS` and `EGRESS_PROXY_DENY_PORTS`
  (default `25`) are always refused. IPv6 and UDP are refused.
- With `allow`, only those names are resolved, and an IP dialled directly is
  always refused. unkernel's `wispBackend` sends the name (its own lookup hands
  the guest placeholder addresses in 198.18.0.0/15 and maps them back), so it
  works; a client given its own `lookup` sends addresses and will not work with
  an allowlist ticket.
- A ticket opens **one** session, **once**, before `expires_at`. Per-session
  caps (streams, bytes each way, lifetime, idle) and per-user / total session
  caps.

**Reusable tickets.** unkernel's `wispBackend(url)` reconnects with the same
URL on the guest's next connection after the socket closed (idle timeout, a
network blip), and the URL cannot be changed from outside its worker. A one-use
ticket therefore leaves the guest offline until the VM restarts. Mint it with
`reusable: true` (requires `origin`, else `400 reusable_requires_origin`):

- It may open sessions again until its **absolute end**, `reusable_until` =
  issue time + `max_session_sec` (the deployment's `EGRESS_PROXY_MAX_SESSION_SEC`,
  default 3600; you may ask for less). Not reset by reconnecting: a session
  opened later still ends at `reusable_until`.
- `expires_at` (`ttl_sec`) bounds only the FIRST open.
- One session at a time: a new connection **replaces** the open one (it is
  closed with reason `replaced`). unkernel reconnects as soon as it sees its
  socket closed, which can be before CAC notices a dead connection; refusing
  would keep the guest offline (unkernel retries every 5 s) until CAC's idle
  timeout.
- The byte limits count over every session of the ticket.
- The idle timeout still applies; the guest reconnects on its next connection.
- After a CAC restart the ticket still opens (signature + absolute end), but
  its byte totals start again from 0, and one minted before the restart that
  had never been opened is accepted after `expires_at` (CAC cannot know it was
  never opened). Single instance, like the rest of the proxy's state.

Revoke any ticket with `DELETE /v1/egress/tickets/<jti>` (`cac.revokeEgressTicket(jti)`):
its open session is closed (WebSocket close `1008`, reason `revoked`) and every
later open is refused (`401 ticket_revoked`) until the ticket could have ended.
A namespaced caller revokes only its own tickets; the answer
`{ jti, revoked: true, closed_sessions }` is the same for a jti of another
caller, which is not touched. Revocations are in memory: a restart forgets
them, so revoke again (or rotate `EGRESS_TICKET_SECRET`, which voids every
ticket) if CAC restarted.

Upgrade refusals (an HTTP answer instead of `101`; a browser only sees the
WebSocket fail): `401` `ticket_missing` / `ticket_expired` /
`ticket_bad_signature` / `ticket_replayed` / `ticket_revoked` / `ticket_malformed`, `403`
`origin_not_allowed` / `origin_mismatch` (the ticket is bound to another origin), `429` `egress_user_session_cap`, `503` `egress_capacity`,
`501` `egress_proxy_disabled`. Inside a session, a refused CONNECT is a Wisp
`CLOSE` with reason `0x48` (blocked by policy, also UDP), `0x41` (invalid
host/port), `0x42` (does not resolve), `0x43` (connect timeout), `0x44`
(refused by the target), `0x49` (a limit: streams, flow control); the session
ends with WebSocket close `1008` on a byte, lifetime or idle limit.

Treat the ticket like a password until it expires: it is in the URL, so it can
end up in proxy and browser logs, which is why it is short-lived and one-use.

**Deploying it:**

- A reverse proxy in front of CAC writes the request line, `?ticket=…`
  included, to its access log. Either have the page send the ticket as a
  subprotocol (`new WebSocket(url, ["cac-egress", "cac-egress.ticket." + ticket])`,
  no query string), or turn off query logging for `/v1/egress/wisp/`
  (nginx: a separate `access_log` / `log_format` without `$request_uri` /
  `$args` for that `location`). The proxy must pass `Upgrade`/`Connection`
  and allow long-lived connections (`proxy_read_timeout` above
  `EGRESS_PROXY_IDLE_TIMEOUT_SEC`).
- Mint every ticket with `origin` (the page that will use it) and with
  `ports` and/or `allow` narrowed to what the guest needs. A ticket with
  neither reaches the whole public internet from this host's address.

## 8b. Conditional workspace writes (contract 1.3)

Two writers of the same workspace file (your app, another caller, a sync
client, the agent) should not overwrite each other blindly. From 1.3:

- Every file entry of `GET /v1/users/:id/workspace/manifest`, the reply of
  `GET …/workspace/stat` and the reply of `POST …/workspace/file` carry `etag`,
  an opaque version token. Treat it as a string; it is not the S3 ETag.
- `POST …/workspace/file` with `If-None-Match: *` creates only; with
  `If-Match: <etag>` replaces only that version (`If-Match: *`: only if it
  exists). `DELETE …/workspace/file` takes `If-Match` too.
- A failed precondition is **412** `precondition_failed`; `error.details.etag`
  is the file's current token (`null` when there is no file). Re-read, decide,
  try again. Nothing was written or deleted.
- Without those headers nothing changed: last writer wins, as before. The old
  `file-conditional` route (a sha256 of the content) is unchanged.
- `features.workspace_conditional` in `/v1/capabilities` (and
  `workspaceConditional` in `/healthz`) says the deployment speaks it.

```js
const { manifest } = await alice.workspace.list();
const etag = manifest.entries["notes.md"]?.etag;
try {
  await alice.workspace.writeConditional("notes.md", "new text", etag ? { ifMatch: etag } : { ifNoneMatch: true });
} catch (e) {
  if (e.status === 412) { /* someone else wrote it: e.details.etag is theirs */ }
  else throw e;
}
```

Between writers that send preconditions this is atomic, across processes and
hosts: CAC checks the token under a per-path lock and hands the store its own
condition (S3 `If-Match` / `If-None-Match`; measured on SeaweedFS 4.41 and
4.53, and documented for AWS S3). A write through the sandbox's mounted
`/workspace` sends no precondition and, on SeaweedFS, does not change the S3
ETag; the token also covers size and modification time so such a write is
noticed — except a rewrite with the same size within the same second, or one
landing in the few milliseconds between CAC's check and its write.

## 9. What a namespaced caller cannot do

- Operator routes: `/metrics` detail, `GET /v1/sandboxes/stream` (all tenants),
  `/v1/pool/*`, `/v1/workspace-quota/limits`, `/v1/ssh/check`, `/v1/relay/*`,
  `/v1/machines/*` (all `operator` in `contract/routes.json`): `403 caller_route_forbidden`.
- Set `workspace_mount_path` or `machine` (host paths and machine routing):
  `403 caller_field_forbidden`.
- Allocate without `user_id`, act without `x-sandbox-user-id`, or act for a user
  other than the one named: ownership is always enforced for you.
- Present an app-signed identity (`x-sandbox-user-jwt`) or `x-sandbox-admin`:
  both are dropped at the door.
- See, by id or in a list, a sandbox or a file of another caller: it reads as
  `404`, not `403`.

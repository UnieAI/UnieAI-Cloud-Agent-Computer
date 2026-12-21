/**
 * 公司的沙盒上限，走真的 server.mjs（路由表、token、ownership 都是真的；只有後端是替身）。
 *
 *   · POST /v1/pool/org-caps 收整包、亂值 400；GET 回每間公司的上限與此刻用量。
 *   · POST /v1/sandboxes：公司滿了 → 429 `{ error: { code: "org_sandbox_limit" } }`（引擎與 app 認的就是這個形狀）；
 *     同一個對話再要一次 → 200、reconnect。
 */
process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "orgcap-internal-token";
process.env.SANDBOX_ENFORCE_OWNERSHIP = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.AGENT_WORKSPACE_S3 = "1";

import test, { after } from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
let ctr = 0;
cube.setBackend({
  createSandbox: async ({ userId, sessionId }) => ({ sandboxId: `oc-${++ctr}`, workspaceId: `ws-${ctr}`, workspaceDir: "/tmp/oc", userId, sessionId }),
  destroySandbox: async () => undefined,
});
const { server } = await import("../server.mjs");
server.listen(0, "127.0.0.1");
const { releaseSandbox } = await import("./manager.mjs");
const base = await new Promise((resolve) => {
  if (server.listening) return resolve(`http://127.0.0.1:${server.address().port}`);
  server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
});
after(() => { server.close(); });

const auth = (userId) => ({ authorization: `Bearer ${process.env.SANDBOX_INTERNAL_TOKEN}`, "content-type": "application/json", ...(userId ? { "x-sandbox-user-id": userId } : {}) });
const post = (path, body, userId) => fetch(`${base}${path}`, { method: "POST", headers: auth(userId), body: JSON.stringify(body), signal: AbortSignal.timeout(5_000) });
const ORG = "o-e2e";

test("org caps over HTTP: push, refuse a new sandbox over the cap, reconnect allowed, usage reported", { timeout: 20_000 }, async () => {
  const bad = await post("/v1/pool/org-caps", { orgs: { [ORG]: { max: -1, owners: [] } } });
  assert.equal(bad.status, 400);
  await bad.text();

  const ok = await post("/v1/pool/org-caps", { orgs: { [ORG]: { max: 1, owners: ["project:pe1"] } } });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).orgs[ORG], { limit: 1, active: 0 });

  const first = await post("/v1/sandboxes", { user_id: "u1", session_id: "se1", workspace_mode: "user", workspace_owner: "project:pe1" }, "u1");
  assert.equal(first.status, 200);
  const a = await first.json();

  const again = await post("/v1/sandboxes", { user_id: "u1", session_id: "se1", workspace_mode: "user", workspace_owner: "project:pe1" }, "u1");
  assert.equal(again.status, 200);
  assert.equal((await again.json()).reconnect, true, "the same conversation reconnects even at the cap");

  const refused = await post("/v1/sandboxes", { user_id: "u2", session_id: "se2", workspace_mode: "user", workspace_owner: `org:${ORG}` }, "u2");
  assert.equal(refused.status, 429);
  const body = await refused.json();
  assert.equal(body.error.code, "org_sandbox_limit");
  assert.equal(body.error.details.limit, 1);

  const usage = await fetch(`${base}/v1/pool/org-caps`, { headers: auth(), signal: AbortSignal.timeout(5_000) });
  const u = await usage.json();
  assert.equal(u.pushed, true);
  assert.deepEqual(u.orgs[ORG], { limit: 1, active: 1 });

  // The list carries the owner so the admin side can tell which company a sandbox is.
  const list = await fetch(`${base}/v1/sandboxes`, { headers: auth("u1"), signal: AbortSignal.timeout(5_000) });
  const items = (await list.json()).items;
  assert.equal(items.find((i) => i.sandbox_id === a.sandbox_id)?.workspace_owner, "project:pe1");

  const noToken = await fetch(`${base}/v1/pool/org-caps`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(noToken.status, 401);
  await noToken.text();
  releaseSandbox(a.sandbox_id);
});

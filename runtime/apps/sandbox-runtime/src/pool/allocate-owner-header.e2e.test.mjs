/**
 * 2026-11-12 驗收：開沙盒時擁有者只在 x-workspace-owner header（app 的 agent-code 一輪以前就是這樣送），
 * runtime 只讀 body → 專案對話的沙盒掛到個人前綴、bash 跟檔案工具看到兩個不同的 workspace。
 * 走真的 server.mjs：header 要被當成擁有者；body 有就以 body 為準；亂寫的 header 不算。
 */
process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "owner-hdr-internal-token";
process.env.SANDBOX_ENFORCE_OWNERSHIP = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.AGENT_WORKSPACE_S3 = "1";
// The fake backend only checks routing and inventory. Never probe the deployment's filer or start a Docker helper.
process.env.SANDBOX_WORKSPACE_MOUNT = "in-guest";
process.env.WEED_S3_ENDPOINT = "";
delete process.env.SANDBOX_DOCKER_IMAGE;
delete process.env.SANDBOX_DOCKER_NETWORK;

import test, { after } from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
let ctr = 0;
const seenOwners = [];
let blockedListings = 0;
cube.setBackend({
  createSandbox: async ({ userId, sessionId, workspaceOwner }) => {
    seenOwners.push(workspaceOwner);
    return { sandboxId: `oh-${++ctr}`, workspaceId: `ws-${ctr}`, workspaceDir: "/tmp/oh", userId, sessionId };
  },
  listFiles: async () => {
    blockedListings++;
    return new Promise(() => {});
  },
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

const post = (body, userId, owner) => fetch(`${base}/v1/sandboxes`, {
  method: "POST",
  headers: {
    authorization: `Bearer ${process.env.SANDBOX_INTERNAL_TOKEN}`,
    "content-type": "application/json",
    "x-sandbox-user-id": userId,
    ...(owner ? { "x-workspace-owner": owner } : {}),
  },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(5_000),
});

test("cold allocation returns even when the filesystem inventory cannot finish", async () => {
  const response = await post({ user_id: "slow-tree", session_id: "cold-tree", workspace_mode: "user" }, "slow-tree");
  assert.equal(response.status, 200);
  const sandbox = await response.json();
  try {
    assert.equal(blockedListings, 0, "allocation does not start a recursive directory scan");
  } finally {
    await releaseSandbox(sandbox.sandbox_id);
  }
});

test("allocate: a shared owner in the header alone mounts the shared prefix, not the personal one", { timeout: 20_000 }, async () => {
  const r = await post({ user_id: "u1", session_id: "s-hdr", workspace_mode: "user" }, "u1", "project:p1");
  assert.equal(r.status, 200);
  const a = await r.json();
  assert.equal(seenOwners.at(-1), "project:p1");

  const personal = await post({ user_id: "u1", session_id: "s-personal", workspace_mode: "user" }, "u1");
  const b = await personal.json();
  assert.equal(seenOwners.at(-1), "user:u1", "no header → personal, unchanged");
  assert.notEqual(b.sandbox_id, a.sandbox_id, "the personal session must not reuse the project sandbox");

  const bodyWins = await post({ user_id: "u1", session_id: "s-body", workspace_mode: "user", workspace_owner: "org:o1" }, "u1", "project:p1");
  const c = await bodyWins.json();
  assert.equal(seenOwners.at(-1), "org:o1", "body takes precedence over the header");

  const junk = await post({ user_id: "u2", session_id: "s-junk", workspace_mode: "user" }, "u2", "user:someone-else");
  const d = await junk.json();
  assert.equal(seenOwners.at(-1), "user:u2", "a non-shared header never redirects the prefix");

  for (const s of [a, b, c, d]) await releaseSandbox(s.sandbox_id);
});

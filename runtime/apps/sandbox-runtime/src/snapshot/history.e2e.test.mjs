/**
 * snapshot/history.e2e.test.mjs —— 沙盒關著也能讀的版本歷史，走真的 server.mjs（路由表、token、ownership 都是真的）。
 *
 * 主機那棵樹是一個暫存資料夾（SANDBOX_HOST_MOUNT_ROOT），執行方式是 `direct`（真的 git，跑在這個行程）。
 * 歷史用沙盒那一條拍（後端是把 /snapshots/.git、/workspace 映到暫存資料夾的替身），而讀的時候**沒有任何沙盒**。
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import crypto from "node:crypto";

const root = await mkdtemp(join(tmpdir(), "history-e2e-"));
process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "history-internal-token";
process.env.SANDBOX_IDENTITY_SECRET = "history-identity-secret";
process.env.SANDBOX_ENFORCE_OWNERSHIP = "1";
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.SANDBOX_HOST_HISTORY = "direct";
process.env.SANDBOX_HOST_MOUNT_ROOT = root;
// The temp folder is a plain directory, not a mount. Since 8bb23cde2 (ISS-0432 B2-7) the default mount mode is
// host-premounted, which refuses (503 "workspace tree is not mounted") a tree no root-owned unit mounted; this test
// was written when in-guest was the default. Pin the mode it was written for — what it proves (history readable with
// no sandbox, ownership on the real routes) does not depend on who mounts the tree.
process.env.SANDBOX_WORKSPACE_MOUNT = "in-guest";
process.env.S3_BUCKET = "bkt";

import test, { after } from "node:test";
import assert from "node:assert/strict";

const ws = join(root, "bkt", "groups", "g1", "workspace");
const gitDir = join(root, "bkt", "groups", "g1", ".snapshots", ".git");
await mkdir(ws, { recursive: true });

const cube = await import("../cube/index.mjs");
cube.setBackend({
  async execProcess(_id, { command }) {
    const mapped = command.split("/snapshots/.git").join(gitDir).split("/workspace").join(ws);
    const handle = new EventEmitter();
    const child = spawn("bash", ["-c", mapped], { env: { ...process.env, HOME: root } });
    child.stdout.on("data", (d) => handle.emit("stdout", d));
    child.stderr.on("data", (d) => handle.emit("stderr", d));
    child.on("close", (code) => handle.emit("exit", { code }));
    return handle;
  },
});
const { snapshotCreate } = await import("./index.mjs");
const { server, matchRoute } = await import("../server.mjs");
server.listen(0, "127.0.0.1");
const base = await new Promise((resolve) => {
  if (server.listening) return resolve(`http://127.0.0.1:${server.address().port}`);
  server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
});
after(async () => {
  server.close();
  await rm(root, { recursive: true, force: true });
});

const b64url = (buf) => buf.toString("base64").replace(/=+$/g, "").replace(/\+/g, "-").replace(/\//g, "_");
function jwt(userId, owner) {
  const header = b64url(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const now = Math.floor(Date.now() / 1000);
  const body = b64url(Buffer.from(JSON.stringify({ aud: "sandbox-runtime", iat: now, exp: now + 600, user_id: userId, ...(owner ? { owner } : {}) })));
  const sig = b64url(crypto.createHmac("sha256", process.env.SANDBOX_IDENTITY_SECRET).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}
const get = (path, { user, owner, signedOwner = owner }) =>
  fetch(`${base}${path}`, {
    headers: {
      authorization: `Bearer ${process.env.SANDBOX_INTERNAL_TOKEN}`,
      "x-sandbox-user-id": user,
      "x-sandbox-user-jwt": jwt(user, signedOwner),
      ...(owner ? { "x-workspace-owner": owner } : {}),
    },
    signal: AbortSignal.timeout(20_000),
  });


// CAC route-exists rule: the 403s below are about ownership, so the routes must exist.
test("the history routes asserted below exist", () => {
  for (const p of ["/v1/users/alice/workspace/history/snapshots", "/v1/users/alice/workspace/history/diff", "/v1/users/alice/workspace/history/file"]) {
    assert.ok(matchRoute("GET", p), `GET ${p} is a route`);
  }
});

test("沒有沙盒：群組成員讀得到清單、比對與某一版的檔；別人讀不到", { timeout: 60_000 }, async () => {
  await writeFile(join(ws, "計畫 書.md"), "v1\n");
  const { hash: b } = await snapshotCreate("sb-g", { session: "ses_1", phase: "pre" });
  await writeFile(join(ws, "計畫 書.md"), "v2\n");
  await snapshotCreate("sb-g", { session: "ses_1", phase: "end" });

  const list = await get("/v1/users/alice/workspace/history/snapshots?limit=10&detail=1", { user: "alice", owner: "group:g1" });
  assert.equal(list.status, 200);
  const lj = await list.json();
  assert.equal(lj.via, "history");
  assert.equal(lj.snapshots[0].session, "ses_1");

  const diff = await get(`/v1/users/alice/workspace/history/diff?base=${b}`, { user: "alice", owner: "group:g1" });
  assert.equal(diff.status, 200);
  assert.deepEqual((await diff.json()).files.map((f) => [f.path, f.status]), [["計畫 書.md", "M"]]);

  const file = await get(`/v1/users/alice/workspace/history/file?hash=${b}&path=${encodeURIComponent("計畫 書.md")}`, { user: "alice", owner: "group:g1" });
  assert.equal((await file.json()).content, "v1\n");

  // 以 alice 的名義問、但 header 說是 bob：通用守門擋（pathUser）。
  const asOther = await get("/v1/users/alice/workspace/history/snapshots", { user: "bob", owner: "group:g1" });
  assert.equal(asOther.status, 403);
  await asOther.text();
  // app 沒替這個群組簽過：擋。
  const unsigned = await get("/v1/users/alice/workspace/history/snapshots", { user: "alice", owner: "group:g1", signedOwner: "group:g2" });
  assert.equal(unsigned.status, 403);
  await unsigned.text();
  // 個人工作區還沒有任何快照：空清單，不是錯誤。
  const personal = await get("/v1/users/alice/workspace/history/snapshots", { user: "alice" });
  assert.equal(personal.status, 200);
  assert.deepEqual((await personal.json()).snapshots, []);
});

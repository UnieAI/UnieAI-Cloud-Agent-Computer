/**
 * snapshot/history-routes.test.mjs — 沙盒關著也能讀的版本歷史，誰讀得到誰的。
 *
 * 通用守門已經比過「:userId 是不是呼叫者本人」。這裡守的是另一半：共用工作區（group:/org:/project:）
 * 的名字放在明文 header 裡，所以要跟 app 簽給這個請求的 owner 一致 —— 不一致、沒簽、或個人請求卻帶著
 * 共用的簽章，一律 403，而且不會碰到做事的那一層。
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.SANDBOX_INTERNAL_TOKEN = "internal-test-token";
process.env.SANDBOX_IDENTITY_SECRET = "identity-secret-for-tests";

const { historyRoutes } = await import("./history-routes.mjs");

const b64url = (buf) => buf.toString("base64").replace(/=+$/g, "").replace(/\+/g, "-").replace(/\//g, "_");
function mint(payload, secret = "identity-secret-for-tests") {
  const header = b64url(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const now = Math.floor(Date.now() / 1000);
  const body = b64url(Buffer.from(JSON.stringify({ iss: "copilot-app", aud: "sandbox-runtime", iat: now, exp: now + 600, user_id: "user-a", ...payload })));
  const sig = b64url(crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}

function setup({ enforce = true } = {}) {
  const calls = [];
  const hostHistory = {
    list: async (owner, opts) => { calls.push(["list", owner, opts]); return { snapshots: [] }; },
    diff: async (owner, base, path) => { calls.push(["diff", owner, base, path]); return { base, files: [] }; },
    file: async (owner, hash, path) => { calls.push(["file", owner, hash, path]); return { path, hash, exists: false }; },
  };
  const sent = [];
  const writeJson = (_res, status, body) => sent.push({ status, body });
  const routes = historyRoutes({ hostHistory, enforceOwnership: () => enforce, writeJson });
  async function call(kind, headers, query = "") {
    const route = routes.find((r) => r.pattern.source.includes(kind));
    const pathname = `/v1/users/user-a/workspace/history/${kind}`;
    const m = route.pattern.exec(pathname);
    const ctx = { requestId: "r", params: m.groups, url: new URL(`http://x${pathname}?${query}`) };
    try {
      await route.handler({ headers }, {}, ctx);
      return sent.at(-1);
    } catch (err) {
      return { status: err.status, code: err.code, reason: err.details?.reason };
    }
  }
  return { call, calls };
}

test("個人工作區：簽章不帶 owner → 讀得到，讀的是 user:<id>", async () => {
  const { call, calls } = setup();
  const r = await call("snapshots", { "x-sandbox-user-jwt": mint({}) }, "limit=5&detail=1");
  assert.equal(r.status, 200);
  assert.equal(r.body.via, "history");
  assert.equal(calls[0][1], "user:user-a");
  assert.equal(calls[0][2].detail, true);
});

test("共用工作區：簽章裡的 owner 一樣才讀得到", async () => {
  const { call, calls } = setup();
  const ok = await call("diff", { "x-workspace-owner": "project:p1", "x-sandbox-user-jwt": mint({ owner: "project:p1" }) }, `base=${"a".repeat(40)}`);
  assert.equal(ok.status, 200);
  assert.equal(calls[0][1], "project:p1");
});

test("共用工作區：沒簽、簽的是別的群組、簽章是假的 → 403，做事的那一層一次都沒被叫到", async () => {
  const { call, calls } = setup();
  const cases = [
    [{ "x-workspace-owner": "group:g2" }, "signed_owner_required"],
    [{ "x-workspace-owner": "group:g2", "x-sandbox-user-jwt": mint({ owner: "group:g1" }) }, "owner_mismatch"],
    [{ "x-workspace-owner": "group:g2", "x-sandbox-user-jwt": mint({ owner: "group:g2" }, "wrong-secret") }, "signed_owner_required"],
    [{ "x-workspace-owner": "org:o1", "x-sandbox-user-jwt": mint({}) }, "owner_mismatch"],
  ];
  for (const [headers, reason] of cases) {
    const r = await call("file", headers, `hash=${"a".repeat(40)}&path=a.txt`);
    assert.equal(r.status, 403, JSON.stringify(headers));
    assert.equal(r.reason, reason);
  }
  assert.equal(calls.length, 0);
});

test("個人請求卻帶著共用工作區的簽章 → 403（app 說這是共用的，請求卻要讀個人的）", async () => {
  const { call } = setup();
  const r = await call("snapshots", { "x-sandbox-user-jwt": mint({ owner: "group:g1" }) });
  assert.equal(r.status, 403);
});

test("SANDBOX_ENFORCE_OWNERSHIP 關著：不一致只記一行，照舊放行（跟其他路由同一個推出方式）", async () => {
  const { call } = setup({ enforce: false });
  const r = await call("snapshots", { "x-workspace-owner": "group:g2" });
  assert.equal(r.status, 200);
});

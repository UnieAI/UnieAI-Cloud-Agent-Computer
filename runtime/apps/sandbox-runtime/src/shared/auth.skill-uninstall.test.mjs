/**
 * 技能解除安裝的刪除授權（verifySkillUninstallGrant）。
 *
 * `.unieai/` 整棵擋刪除，而 load_skill(install) 把腳本寫在 `.unieai/skills/<slug>/`，所以解除安裝
 * 一直刪不到它、留下孤兒。放行的唯一一條路是 app 簽的一張短命授權：綁「哪個使用者、哪個 slug、
 * 哪個工作區」。引擎、DSH、agent 沒有 SANDBOX_IDENTITY_SECRET，簽不出來；這組測試守的是
 * 「這張授權不能變成萬用的刪除後門」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.SANDBOX_INTERNAL_TOKEN = "internal-test-token";
process.env.SANDBOX_IDENTITY_SECRET = "identity-secret-for-tests";

const { verifySkillUninstallGrant } = await import("./auth.mjs");

const b64url = (buf) => buf.toString("base64").replace(/=+$/g, "").replace(/\+/g, "-").replace(/\//g, "_");

/** 照 app 的 signSkillUninstallGrant 簽一張，可以指定 secret 與 payload。 */
function mint(payload, secret = "identity-secret-for-tests") {
  const header = b64url(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const now = Math.floor(Date.now() / 1000);
  const body = b64url(Buffer.from(JSON.stringify({
    iss: "copilot-app", aud: "sandbox-runtime", scope: "skill-uninstall",
    iat: now, exp: now + 120, user_id: "user-a", slug: "pptx", owner: "",
    ...payload,
  })));
  const sig = b64url(crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}

const HDR = "x-sandbox-skill-uninstall";
const call = (headers, over = {}) => verifySkillUninstallGrant(
  { headers },
  { userId: "user-a", relPath: ".unieai/skills/pptx", owner: "", ...over },
);

test("app 簽的授權，對自己的使用者、同一個 slug、同一個工作區放行", () => {
  assert.equal(call({ [HDR]: mint({}) }), true);
});

test("沒有授權標頭就不放行", () => {
  assert.equal(call({}), false);
});

test("引擎／agent 自己加的明文標頭不算授權", () => {
  assert.equal(call({ [HDR]: "1" }), false);
  assert.equal(call({ [HDR]: "true" }), false);
  assert.equal(call({ "x-sandbox-admin": "1" }), false);
});

test("用別的祕密簽的（沒有 SANDBOX_IDENTITY_SECRET 的人偽造的）不放行", () => {
  assert.equal(call({ [HDR]: mint({}, "some-other-secret") }), false);
});

test("跨使用者：授權是簽給 A 的，B 的工作區不放行", () => {
  assert.equal(call({ [HDR]: mint({ user_id: "user-a" }) }, { userId: "user-b" }), false);
});

test("授權綁 slug：簽給 pptx 的不能拿去刪別的技能", () => {
  assert.equal(call({ [HDR]: mint({ slug: "pptx" }) }, { relPath: ".unieai/skills/other" }), false);
});

test("授權綁工作區：個人的授權不能刪共用工作區（反過來也不行）", () => {
  assert.equal(call({ [HDR]: mint({ owner: "" }) }, { owner: "org:acme" }), false);
  assert.equal(call({ [HDR]: mint({ owner: "org:acme" }) }, { owner: "" }), false);
  assert.equal(call({ [HDR]: mint({ owner: "org:acme" }) }, { owner: "org:acme" }), true);
});

test("過期的不放行", () => {
  const past = Math.floor(Date.now() / 1000) - 10;
  assert.equal(call({ [HDR]: mint({ iat: past - 120, exp: past }) }), false);
});

test("沒有期限（exp）的授權不放行", () => {
  assert.equal(call({ [HDR]: mint({ exp: undefined }) }), false);
});

test("別種用途的簽章（使用者身分、platform-admin）不能拿來當刪除授權", () => {
  assert.equal(call({ [HDR]: mint({ scope: "platform-admin" }) }), false);
  assert.equal(call({ [HDR]: mint({ scope: undefined }) }), false);
});

test("slug 含 ..、斜線、空字串、點、超長：一律不放行，即使簽章是真的", () => {
  for (const slug of ["..", ".", "", "a/b", "a\\b", "../x", "x/..", "a..b", "x".repeat(101), "-lead", ".hidden"]) {
    const relPath = `.unieai/skills/${slug}`;
    assert.equal(call({ [HDR]: mint({ slug }) }, { relPath }), false, `slug ${JSON.stringify(slug)}`);
  }
});

test("路徑必須正好是 .unieai/skills/<單一 slug>：容器、更深的路徑、別的 .unieai 都不放行", () => {
  for (const relPath of [".unieai/skills", ".unieai/skills/", ".unieai/skills/pptx/scripts", ".unieai/skills/pptx/SKILL.md",
    ".unieai", ".unieai/agent/skills/pptx", ".unieai/env.json", ".opencode/skills/pptx", "pptx", ""]) {
    assert.equal(call({ [HDR]: mint({}) }, { relPath }), false, `relPath ${JSON.stringify(relPath)}`);
  }
});

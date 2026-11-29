/**
 * server.mjs 一 import 就開始 listen，所以資料夾刪除路由不能直接當單元測。這支檔釘住它的接線：
 * 保護判斷收到的授權旗標必須來自 `verifySkillUninstallGrant(...)`（簽章驗證），不能是字面值，
 * 也不能少了 userId／relPath／owner 任何一個 —— 少一個就是「簽給別人的授權也放行」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("./server.mjs", import.meta.url), "utf8");

function folderDeleteHandler() {
  const needle = "workspace\\/folder\\/?$/";
  let from = 0;
  for (;;) {
    const at = src.indexOf(needle, from);
    assert.ok(at > 0, "folder DELETE route not found");
    // 同一個路徑有不只一個 method；要的是 `method: "DELETE"` 那一條。
    if (src.slice(Math.max(0, at - 120), at).includes('method: "DELETE"')) {
      const end = src.indexOf("\n  },\n", at);
      return src.slice(at, end > at ? end : at + 6000);
    }
    from = at + needle.length;
  }
}

test("folder DELETE derives the skill-uninstall flag from the signed grant, for this user, path and workspace", () => {
  const h = folderDeleteHandler();
  assert.match(h, /verifySkillUninstallGrant\(req, \{ userId, relPath, owner: isShared \? owner : "" \}\)/);
  assert.match(h, /isSystemDeleteProtected\(relPath, \{ skillUninstallGranted \}\)/);
  assert.doesNotMatch(h, /skillUninstallGranted:\s*(true|1)\b/, "the flag must never be a literal");
});

test("the file DELETE route does not accept the grant (only the folder route releases .unieai/skills/<slug>)", () => {
  const i = src.indexOf("isSystemDeleteProtected(relPath)");
  assert.ok(i > 0, "the single-file delete must still use the plain, ungranted protection");
});

/**
 * bashDestructiveRisk 在 Windows（PowerShell／cmd）與各種 git 改寫歷史的寫法。
 *
 * Rabi Local 跑在 Windows 時，模型寫的是 PowerShell 或 cmd。原本的規則只認 POSIX 的
 * `rm -r` 與 `git push --force`，`Remove-Item -Recurse -Force`、`rd /s /q`、刪 `.git`、
 * `git filter-branch`、`git reset --hard`、`git clean -fdx` 全都回 null —— 核准卡沒有 ⚠️，
 * 還給「一律允許」。
 *
 * 引擎那份複本（ava-engine/src/command-policy.mjs）由 policy-copies-agree.test.mjs 盯住：
 * 兩份原始碼逐字相同，而且對這裡匯出的同一張表給同一句話。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { bashDestructiveRisk, classifyCommand } from "./shell-policy.mjs";
import { DESTRUCTIVE_CASES, SAFE_CASES } from "./shell-policy-destructive-cases.mjs";

test("破壞性指令：每一條都有警告，而且是對的那一種", () => {
  const wrong = [];
  for (const [cmd, want] of DESTRUCTIVE_CASES) {
    const got = bashDestructiveRisk(cmd);
    if (!got || !want.test(got)) wrong.push(`${cmd}  →  ${got}`);
  }
  assert.deepEqual(wrong, [], `這些指令沒被標成高風險（或標錯種類）：\n  ${wrong.join("\n  ")}`);
});

test("一般指令：不加警告（不然「一律允許」會被無故收掉）", () => {
  const noisy = SAFE_CASES.filter((cmd) => bashDestructiveRisk(cmd) !== null);
  assert.deepEqual(noisy, [], `這些指令不該有高風險警告：\n  ${noisy.map((c) => `${c} → ${bashDestructiveRisk(c)}`).join("\n  ")}`);
});

test("警告會進到 classifyCommand 的 risk（卡片上看到的就是它）", () => {
  const r = classifyCommand("Remove-Item -Recurse -Force .\\app\\.git");
  assert.equal(r.verdict, "needs_approval");
  assert.match(r.risk ?? "", /\.git/);
  const p = classifyCommand("git push -f origin main");
  assert.match(p.risk ?? "", /Force-push/);
});

test("表本身要夠大，兩邊都要有東西", () => {
  assert.ok(DESTRUCTIVE_CASES.length >= 50, `破壞性案例只剩 ${DESTRUCTIVE_CASES.length} 條`);
  assert.ok(SAFE_CASES.length >= 30, `反例只剩 ${SAFE_CASES.length} 條`);
});

/**
 * 批次 7.1 審查 #89：新規則不能比批次 7（eb4efb8a1）的舊規則寬。這支函式也決定給不給「一律允許」，
 * 而且在非本機的路上 risk 是 null 就完全不出核准卡（lib/agent-code/run-bash.ts）。
 * 舊規則原樣抄在這裡當對照（oracle）：舊的會警告的每一條，新的也要警告。
 */
function legacyDestructiveRisk(cmd) {
  const c = String(cmd ?? "").trim();
  if (/\brm\s+(-\S*[rR]\S*|--recursive)/.test(c) || /\brm\s+-\S*f\S*\s+[/~]/.test(c)) return "del";
  if (/\bmkfs\b|\bdd\s+if=|\bshred\b|>\s*\/dev\/[sh]d/.test(c)) return "disk";
  if (/\bgit\s+push\b[^|]*(--force|-f\b)/.test(c) || /\bgit\s+push\s+-f/.test(c)) return "push";
  if (/\bdrop\s+(table|database|schema)\b/i.test(c) || /\btruncate\s+table\b/i.test(c)) return "drop";
  if (/:\s*\(\s*\)\s*\{.*\|\s*:/.test(c)) return "fork";
  return null;
}

test("不比舊規則寬：舊的四條正則會警告的，新的一條都不能回 null", () => {
  const extra = [
    "x=$(rm -rf /)", "y=`rm -rf ~`", "cat <(rm -rf x)", "rm -rf${IFS}/", "rm -r$x /", "rm -r\\\n x",
    "git --git-dir .git push -f", "git -c a=b push --force", "rm --force file", "rm --dir d", "rm -rfx a",
    "rm -Force a.txt", "sudo rm -rf /var/tmp/x", "echo ok && rm -fr ./out", "mkfs.ext4 /dev/sdb", "dd if=/dev/zero of=/dev/sda",
    "psql -c 'DROP TABLE users'", ":(){ :|:& };:", "git push origin main --force-with-lease",
  ];
  const all = [...DESTRUCTIVE_CASES.map(([c]) => c), ...SAFE_CASES, ...extra];
  const widened = all.filter((c) => legacyDestructiveRisk(c) && !bashDestructiveRisk(c));
  assert.deepEqual(widened, [], `舊規則會警告、新規則不警告（等於放寬了核准）：\n  ${widened.join("\n  ")}`);
  // 對照組：oracle 本身分得出來 —— 一條舊的會報、一條舊的不報。
  assert.equal(legacyDestructiveRisk("x=$(rm -rf /)"), "del");
  assert.equal(legacyDestructiveRisk("ls -la"), null);
});

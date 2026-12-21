import { test } from "node:test";
import assert from "node:assert/strict";
import { isSystemDeleteProtected } from "./userStore.mjs";

// Data-safety: the agent (or a stray panel action) must not be able to delete a
// SYSTEM container dir wholesale and take the user's skill/memory library + env
// with it. The container dirs are protected; a targeted single-leaf delete still
// works so the skill manager UI can remove one skill. Writes are NOT gated here.

test("protects the system container dirs from wholesale delete", () => {
  for (const p of [
    ".opencode", ".opencode/", "/.opencode",
    ".opencode/skills", ".opencode/memories",
    ".unieai", ".unieai/", ".unieai/env.json", ".unieai/restore.log",
  ]) {
    assert.equal(isSystemDeleteProtected(p), true, `expected ${JSON.stringify(p)} protected`);
  }
});

test("allows targeted leaf deletes (single skill / memory) + normal user files", () => {
  for (const p of [
    ".opencode/skills/my-skill",
    ".opencode/skills/my-skill/SKILL.md",
    ".opencode/skills/my-skill/scripts/run.py",
    ".opencode/memories/note.md",
    "客戶來料.xlsx",
    "AI/Chat 介面/截圖.png",
    "",
  ]) {
    assert.equal(isSystemDeleteProtected(p), false, `expected ${JSON.stringify(p)} allowed`);
  }
});

// 2026-10-26 寫入改用 `.unieai/agent/…`。它在 `.unieai/` 底下，而 `.unieai/` 整棵擋刪除：
// 容器資料夾要擋，單一個技能／記憶要放行，跟舊拼法一樣。
test("the new spelling (.unieai/agent) protects its containers but lets one skill / memory go", () => {
  for (const p of [".unieai/agent", ".unieai/agent/", ".unieai/agent/skills", ".unieai/agent/memories", ".unieai/skills"]) {
    assert.equal(isSystemDeleteProtected(p), true, `expected ${JSON.stringify(p)} protected`);
  }
  for (const p of [".unieai/agent/skills/my-skill", ".unieai/agent/skills/my-skill/SKILL.md", ".unieai/agent/memories/note.md"]) {
    assert.equal(isSystemDeleteProtected(p), false, `expected ${JSON.stringify(p)} deletable`);
  }
});

// 2026-10-26：load_skill(install) 寫在 `.unieai/skills/<slug>/`，而 `.unieai/` 整棵擋刪除，
// 所以解除安裝一直刪不到、留下孤兒腳本。放行只有一條路：app 簽的授權（auth.mjs 的
// verifySkillUninstallGrant），而且只放行「單一個 slug」這一層。沒有授權時照舊全擋。
test("`.unieai/skills/<slug>` stays protected without a grant, and the container always is", () => {
  for (const p of [".unieai/skills/pptx", ".unieai/skills/pptx/SKILL.md", ".unieai/skills/pptx/scripts/run.py"]) {
    assert.equal(isSystemDeleteProtected(p), true, `${p} must stay protected with no grant`);
    assert.equal(isSystemDeleteProtected(p, { skillUninstallGranted: false }), true, `${p} must stay protected when the grant is false`);
  }
  assert.equal(isSystemDeleteProtected(".unieai/skills", { skillUninstallGranted: true }), true, "the container is never deletable, grant or not");
});

test("a granted uninstall releases exactly one `.unieai/skills/<slug>` folder and nothing else under `.unieai/`", () => {
  const g = { skillUninstallGranted: true };
  assert.equal(isSystemDeleteProtected(".unieai/skills/pptx", g), false);
  assert.equal(isSystemDeleteProtected(".unieai/skills/pptx/", g), false);
  for (const p of [
    ".unieai/skills/pptx/scripts", ".unieai/skills/pptx/SKILL.md",   // deeper than the slug
    ".unieai/skills/../env.json", ".unieai/skills/..", ".unieai/skills/a/../b",
    ".unieai", ".unieai/env.json", ".unieai/agent", ".unieai/agent/skills", ".opencode", ".opencode/skills",
  ]) {
    assert.equal(isSystemDeleteProtected(p, g), true, `${p} must stay protected even with a grant`);
  }
});

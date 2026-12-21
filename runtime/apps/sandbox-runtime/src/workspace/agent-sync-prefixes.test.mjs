import { test } from "node:test";
import assert from "node:assert/strict";
import { isMemoryPath } from "./memorySync.mjs";
import { skillNameOf } from "./skillSync.mjs";

// 記憶／技能的回寫同步要認兩種拼法：寫入 2026-10-26 改成 `.unieai/agent/…`，舊的 `.opencode/…`
// 還會從舊對話、舊提示詞進來。只認一種的那天不會報錯，只是那一邊的寫入安靜地不再進資料庫。
test("memory sync fires for both spellings", () => {
  assert.equal(isMemoryPath(".unieai/agent/memories/note.md"), true);
  assert.equal(isMemoryPath(".opencode/memories/note.md"), true);
  assert.equal(isMemoryPath(".unieai/env.json"), false);
  assert.equal(isMemoryPath("notes/memories/x.md"), false);
});

test("skill sync names the folder for both spellings", () => {
  assert.equal(skillNameOf(".unieai/agent/skills/pptx/SKILL.md"), "pptx");
  assert.equal(skillNameOf(".opencode/skills/pptx/SKILL.md"), "pptx");
  assert.equal(skillNameOf(".unieai/skills/pptx/scripts/a.py"), null);
});

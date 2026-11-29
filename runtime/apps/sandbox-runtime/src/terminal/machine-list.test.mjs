import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { listMachineTerminals } from "./machine-list.mjs";

const sandboxes = [
  { sandboxId: "local-a", machineId: "m1", userId: "u1", sessionId: null, root: "/Users/u1/proj" },
  { sandboxId: "local-b", machineId: "m1", userId: "u1", sessionId: "ses_1", root: "/Users/u1/other" },
  { sandboxId: "local-c", machineId: "m1", userId: "u2", sessionId: null, root: "/Users/u2" },
  { sandboxId: "local-d", machineId: "m2", userId: "u1", sessionId: null, root: "/x" },
];
const terminals = {
  "local-a": [{ terminal_id: "term-1", live: true, created_at: 1 }, { terminal_id: "term-dead", live: false }],
  "local-b": [{ terminal_id: "term-2", live: true, cwd: "/Users/u1/other/sub", created_at: 2 }],
  "local-c": [{ terminal_id: "term-3", live: true }],
  "local-d": [{ terminal_id: "term-4", live: true }],
};
const listTerminals = (id) => terminals[id] ?? [];

test("只列這台電腦、這個人的、活著的；跨沙盒（直接開的與對話裡開的都在）；資料夾退回沙盒的根", () => {
  const out = listMachineTerminals({ sandboxes, machineId: "m1", caller: "u1", enforceOwnership: true, listTerminals });
  assert.deepEqual(out.map((t) => [t.sandbox_id, t.terminal_id, t.session_id, t.cwd]), [
    ["local-a", "term-1", null, "/Users/u1/proj"],
    ["local-b", "term-2", "ses_1", "/Users/u1/other/sub"],
  ]);
});

test("沒有身分：開了 enforcement 就是空的（不能拿來列別人的）；沒開才全列", () => {
  assert.deepEqual(listMachineTerminals({ sandboxes, machineId: "m1", caller: null, enforceOwnership: true, listTerminals }), []);
  assert.equal(listMachineTerminals({ sandboxes, machineId: "m1", caller: null, enforceOwnership: false, listTerminals }).length, 3);
});

test("路由用的是這個函式，而且不用 `id` 當參數名（不然通用的沙盒 ownership 會把機器編號當沙盒查）", () => {
  const src = readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(src, /\\\/v1\\\/machines\\\/\(\?<machineId>\[\^\/\]\+\)\\\/terminals/);
  assert.match(src, /const args = \{ sandboxes, machineId: ctx\.params\.machineId, caller, enforceOwnership: config\.enforceOwnership, listTerminals \}/);
  assert.match(src, /listMachineTerminals\(args\)\.length > 0 && machineSupportsOp/, "沒有開著的就不去問 daemon");
  assert.match(src, /machineSupportsOp\(ctx\.params\.machineId, "terminalStatus"\)/, "舊 daemon 沒有這個 op：不能去問");
});

test("daemon 的 terminalStatus 用 handle_id 對回每一個；對不到的不寫那一欄；handle_id 不往外送", () => {
  const withHandles = {
    "local-a": [{ terminal_id: "term-1", live: true, handle_id: "inv-1" }],
    "local-b": [{ terminal_id: "term-2", live: true, handle_id: "inv-2" }, { terminal_id: "term-3", live: true }],
  };
  const out = listMachineTerminals({
    sandboxes, machineId: "m1", caller: "u1", enforceOwnership: true,
    listTerminals: (id) => withHandles[id] ?? [],
    status: [{ id: "inv-1", foreground: "busy", command: "npm", idleMs: 1000 }, { id: "inv-2", foreground: "weird", command: 42, idleMs: "x" }],
  });
  assert.deepEqual(out.map((t) => [t.terminal_id, t.foreground, t.command, t.idle_ms]), [
    ["term-1", "busy", "npm", 1000],
    ["term-2", "unknown", null, null],
    ["term-3", undefined, undefined, undefined],
  ]);
  assert.ok(out.every((t) => !("handle_id" in t)));
});

/**
 * selfCheckEcho 組出的指令：daemon 的分級器（shell-policy.mjs 的 classifyCommand，Rabi Local 用的同一份）
 * 一定要判成唯讀 —— 否則每台電腦的自我檢驗都會跳一張核准卡（設計：唯讀、不需核准）。
 */
import test from "node:test"
import assert from "node:assert/strict"

import { selfCheckEchoCommand } from "./self-check-echo.mjs"
import { classifyCommand } from "../../../../packages/ava-local-protocol/src/shell-policy.mjs"

test("the composed command is read-only for the device's own classifier", () => {
  const cmd = selfCheckEchoCommand("0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b")
  assert.equal(cmd, "echo rabi-selfcheck-0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b")
  assert.equal(classifyCommand(cmd).verdict, "read_only")
  // 對照組：分級器不是什麼都說唯讀 —— 寫入的指令照樣要核准。
  assert.notEqual(classifyCommand("echo x > /tmp/rabi-selfcheck").verdict, "read_only")
})

test("anything but a uuid-shaped runId composes nothing", () => {
  for (const bad of ["", "short", "UPPERCASE1", "aaaaaaaa;id", "aaaaaaaa id", "aaaaaaaa\n", null, 12345678, {}]) {
    assert.equal(selfCheckEchoCommand(bad), null, JSON.stringify(bad))
  }
})

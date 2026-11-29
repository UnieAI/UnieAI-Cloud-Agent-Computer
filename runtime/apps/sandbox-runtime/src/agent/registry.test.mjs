/**
 * registry.test.mjs — 共用本機代理行程（spec.shared）的綁定規則。
 *
 * 一個 DSH 行程由同一個（使用者、機器、資料夾）的多個對話共用，每個對話有自己的
 * relay sandbox。這一支釘：同範圍的 sandbox 能用、不同使用者永遠對不上、沒說
 * shared 的維持舊行為、開它的那個被回收時有人接手就改綁而不是關掉。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { createAgentRegistry } from "./registry.mjs";

/** 假 backend：sandboxId → scope；openAgentSession 回一個記錄 send/close 的 handle。 */
function fakeBackend(scopes) {
  const handles = [];
  return {
    handles,
    scopes,
    agentScope: (id) => scopes.get(id) ?? null,
    agentScopePeer(scope, exclude) {
      for (const [id, s] of scopes) if (id !== exclude && s === scope) return id;
      return null;
    },
    async openAgentSession(_sandboxId, spec) {
      const h = new EventEmitter();
      h.spec = spec; h.sent = []; h.closed = 0;
      h.send = async (m) => { h.sent.push(m); return true; };
      h.close = async () => { h.closed++; };
      handles.push(h);
      return h;
    },
  };
}

const scopeA = "u1\0m1\0/work";

test("shared：同範圍的另一個 sandbox 能 describe / input", async () => {
  const be = fakeBackend(new Map([["s1", scopeA], ["s2", scopeA]]));
  const reg = createAgentRegistry({ reapMs: 10 });
  const { agentId } = await reg.open("s1", be, { cwd: "/work", shared: true });
  assert.equal(be.handles[0].spec.shared, true, "shared 要傳到 backend");
  assert.equal(reg.describe("s2", agentId).live, true);
  await reg.input("s2", agentId, { jsonrpc: "2.0", id: 1, method: "x" });
  assert.equal(be.handles[0].sent.length, 1);
  await reg.close("s2", agentId);
  assert.equal(be.handles[0].closed, 1);
});

test("沒說 shared：別的 sandbox 即使同範圍也拒絕", async () => {
  const be = fakeBackend(new Map([["s1", scopeA], ["s2", scopeA]]));
  const reg = createAgentRegistry({ reapMs: 10 });
  const { agentId } = await reg.open("s1", be, { cwd: "/work" });
  assert.throws(() => reg.describe("s2", agentId), (e) => e.code === "agent_gone");
  await assert.rejects(() => reg.input("s2", agentId, { a: 1 }), (e) => e.code === "agent_gone");
  assert.equal(reg.describe("s1", agentId).live, true);
  await reg.release("s1");
});

test("不同使用者（scope 不同）永遠對不上；不認得的 sandbox 也不行", async () => {
  const be = fakeBackend(new Map([["s1", scopeA], ["s9", "u2\0m1\0/work"]]));
  const reg = createAgentRegistry({ reapMs: 10 });
  const { agentId } = await reg.open("s1", be, { shared: true });
  assert.throws(() => reg.describe("s9", agentId), (e) => e.code === "agent_gone");
  assert.throws(() => reg.describe("nope", agentId), (e) => e.code === "agent_gone");
  await reg.release("s1");
});

test("release 開它的 sandbox、有同範圍的 peer → 改綁，不關", async () => {
  const be = fakeBackend(new Map([["s1", scopeA], ["s2", scopeA]]));
  const reg = createAgentRegistry({ reapMs: 10 });
  const { agentId } = await reg.open("s1", be, { shared: true });
  // manager 在 backend 拆 sandbox 之前呼叫 release：s1 此時還在 scope 表裡。
  await reg.release("s1");
  assert.equal(be.handles[0].closed, 0, "還有人在用，不能關");
  be.scopes.delete("s1");
  assert.equal(reg.describe("s2", agentId).live, true);
  // 現在 s2 是擁有者，再 release 它（沒有 peer）就真的關。
  await reg.release("s2");
  assert.equal(be.handles[0].closed, 1);
  assert.throws(() => reg.describe("s2", agentId), (e) => e.code === "agent_gone");
});

test("release 沒有 peer → 照舊關掉", async () => {
  const be = fakeBackend(new Map([["s1", scopeA], ["sx", "u2\0m1\0/work"]]));
  const reg = createAgentRegistry({ reapMs: 10 });
  const { agentId } = await reg.open("s1", be, { shared: true });
  await reg.release("s1");
  assert.equal(be.handles[0].closed, 1);
  assert.throws(() => reg.describe("s1", agentId), (e) => e.code === "agent_gone");
});

test("沒說 shared 的 release 即使有同範圍 sandbox 也照舊關掉", async () => {
  const be = fakeBackend(new Map([["s1", scopeA], ["s2", scopeA]]));
  const reg = createAgentRegistry({ reapMs: 10 });
  await reg.open("s1", be, {});
  await reg.release("s1");
  assert.equal(be.handles[0].closed, 1);
});

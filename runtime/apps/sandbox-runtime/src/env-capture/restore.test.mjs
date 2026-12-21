import test from "node:test";
import assert from "node:assert/strict";

import { _manifestHashForTest as manifestHash } from "./restore.mjs";

test("manifestHash — deterministic across key order", () => {
  const a = manifestHash({
    python: { packages: [{ name: "pandas", version: "2.2.1" }, { name: "numpy", version: "1.26.0" }] },
    node: { packages: [{ name: "axios", version: "1.6.7" }] }
  });
  const b = manifestHash({
    python: { packages: [{ name: "numpy", version: "1.26.0" }, { name: "pandas", version: "2.2.1" }] },
    node: { packages: [{ name: "axios", version: "1.6.7" }] }
  });
  assert.equal(a, b, "package order must not affect hash");
});

test("manifestHash — version change busts hash", () => {
  const a = manifestHash({
    python: { packages: [{ name: "pandas", version: "2.2.1" }] },
    node: { packages: [] }
  });
  const b = manifestHash({
    python: { packages: [{ name: "pandas", version: "2.2.0" }] },
    node: { packages: [] }
  });
  assert.notEqual(a, b);
});

test("manifestHash — added package busts hash", () => {
  const a = manifestHash({
    python: { packages: [{ name: "pandas", version: "2.2.1" }] },
    node: { packages: [] }
  });
  const b = manifestHash({
    python: { packages: [{ name: "pandas", version: "2.2.1" }, { name: "numpy", version: "1.26.0" }] },
    node: { packages: [] }
  });
  assert.notEqual(a, b);
});

test("manifestHash — null version coalesces to wildcard", () => {
  const a = manifestHash({
    python: { packages: [{ name: "pandas", version: null }] },
    node: { packages: [] }
  });
  const b = manifestHash({
    python: { packages: [{ name: "pandas", version: null }] },
    node: { packages: [] }
  });
  assert.equal(a, b);
});

test("manifestHash — empty equals empty (no python/node sections)", () => {
  const a = manifestHash({ python: { packages: [] }, node: { packages: [] } });
  const b = manifestHash({});
  assert.equal(a, b);
});

test("manifestHash — updatedAt does not affect hash", () => {
  const a = manifestHash({
    updatedAt: "2026-01-01T00:00:00Z",
    python: { packages: [{ name: "pandas", version: "2.2.1" }] },
    node: { packages: [] }
  });
  const b = manifestHash({
    updatedAt: "2026-05-22T10:15:00Z",
    python: { packages: [{ name: "pandas", version: "2.2.1" }] },
    node: { packages: [] }
  });
  assert.equal(a, b, "timestamp must not bust cache");
});

// ── 內網保證：沒有外網（AGENT_CODE_WEB_ACCESS=false）時，還原套件只用本機快取、最多等 30 秒、失敗不逐一重試 ──────────
// 沒有開關時，連網安裝會等 5 分鐘逾時，批次失敗後每個套件再各 5 分鐘。開關沒設或 true（完整版）行為不變。
import { restoreFromManifest } from "./restore.mjs";
import { EventEmitter } from "node:events";

const MANIFEST = { version: 1, python: { packages: [{ name: "a", version: "1" }, { name: "b", version: "2" }] }, node: { packages: [{ name: "c", version: "3" }] } };

function fakeBackend({ failInstall }) {
  const commands = [];
  const backend = {
    async readFile(_id, path) {
      if (String(path).endsWith("env.json")) return Buffer.from(JSON.stringify(MANIFEST));
      throw new Error("no such file");
    },
    async writeFile() {},
    async execProcess(_id, { command, timeoutMs }) {
      commands.push({ command, timeoutMs });
      const handle = new EventEmitter();
      setImmediate(() => {
        if (/^command -v /.test(command)) { handle.emit("stdout", "/usr/bin/x\n"); handle.emit("exit", { code: 0 }); }
        else if (/(pip|npm) install/.test(command) && failInstall) handle.emit("exit", { code: 1 });
        else handle.emit("exit", { code: 0 });
      });
      return handle;
    },
  };
  return { backend, commands };
}

async function restoreWith({ webAccess, failInstall, forced }) {
  const keys = ["AGENT_CODE_WEB_ACCESS", "ENV_CAPTURE_OFFLINE"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  if (webAccess !== undefined) process.env.AGENT_CODE_WEB_ACCESS = webAccess;
  if (forced !== undefined) process.env.ENV_CAPTURE_OFFLINE = forced;
  try {
    const { backend, commands } = fakeBackend({ failInstall });
    const result = await restoreFromManifest({ backend, sandboxId: "sbx", force: true });
    return { result, installs: commands.filter((c) => /(pip|npm) install/.test(c.command)) };
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

for (const webAccess of [undefined, "true", "1"]) {
  test(`有外網（AGENT_CODE_WEB_ACCESS=${webAccess ?? "沒設"}）：行為照舊（連網安裝、批次失敗逐一重試）`, async () => {
    const { installs } = await restoreWith({ webAccess, failInstall: true });
    assert.ok(installs.every((c) => !/--no-index|--offline/.test(c.command)));
    assert.ok(installs.some((c) => c.timeoutMs === 5 * 60_000));
    assert.ok(installs.length > 2, "批次失敗後還有逐一重試");
  });
}

for (const webAccess of ["false", "0", "FALSE", "banana"]) {
  test(`沒有外網（AGENT_CODE_WEB_ACCESS=${webAccess}）：只用本機快取、逾時 30 秒、批次失敗不逐一重試`, async () => {
    const { result, installs } = await restoreWith({ webAccess, failInstall: true });
    const pip = installs.filter((c) => /pip install/.test(c.command));
    const npm = installs.filter((c) => /npm install/.test(c.command));
    assert.equal(pip.length, 1);
    assert.equal(npm.length, 1);
    assert.match(pip[0].command, /--no-index/);
    assert.match(npm[0].command, /--offline/);
    assert.ok(installs.every((c) => c.timeoutMs === 30_000), JSON.stringify(installs.map((c) => c.timeoutMs)));
    assert.equal(result.status, "ok");
    assert.equal(result.summary.pythonFailed, 2);
    assert.equal(result.summary.nodeFailed, 1);
  });
}

test("離線模式下映像裡本來就有的釘版套件照樣成功（--no-index 不需要網路）", async () => {
  const { result, installs } = await restoreWith({ webAccess: "false", failInstall: false });
  assert.equal(installs.length, 2);
  assert.equal(result.summary.pythonFailed + result.summary.nodeFailed, 0);
});

test("內部覆寫 ENV_CAPTURE_OFFLINE：true 強制離線、false 強制連網；無法解析的值忽略，回到開關", async () => {
  assert.match((await restoreWith({ webAccess: "true", forced: "true", failInstall: true })).installs[0].command, /--no-index|--offline/);
  assert.ok(!/--no-index/.test((await restoreWith({ webAccess: "false", forced: "false", failInstall: true })).installs[0].command));
  assert.match((await restoreWith({ webAccess: "false", forced: "maybe", failInstall: true })).installs[0].command, /--no-index/);
});

/**
 * cube/tree-health.test.mjs — /healthz must see a dead workspace tree.
 *
 * 2026-11-12: every allocation was refused as workspace_tree_mount_dead for
 * 3.7 h while /healthz said `ok: true`. These pin that it no longer can.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createTreeHealth, healthzVerdict } from "./tree-health.mjs";
import { createPreMountedHostMountManager } from "./host-mount.mjs";

const deadErr = () => Object.assign(new Error("/mnt/t/b could not be examined (EIO)"), { code: "workspace_tree_mount_dead" });

test("a failed allocation check turns the tree dead with its code and reason; the next success clears it", async () => {
  let t = 1_000;
  const h = createTreeHealth({ now: () => t, maxAgeMs: 60_000 });
  h.record({ ok: false, code: "workspace_tree_mount_dead", message: "EIO on the bucket" });
  t += 10;
  h.record({ ok: false, code: "workspace_tree_mount_dead", message: "EIO on the bucket" });
  let s = await h.snapshot();
  assert.equal(s.state, "dead");
  assert.equal(s.code, "workspace_tree_mount_dead");
  assert.equal(s.reason, "EIO on the bucket");
  assert.equal(s.consecutiveFailures, 2);
  assert.equal(s.deadSince, new Date(1_000).toISOString(), "since the FIRST refusal, not the latest");
  h.record({ ok: true });
  s = await h.snapshot();
  assert.equal(s.state, "live");
  assert.equal(s.consecutiveFailures, 0);
  assert.equal(s.deadSince, null);
});

test("with no allocations, /healthz probes the tree itself and reports what the probe found", async () => {
  let calls = 0;
  const h = createTreeHealth({ treePath: "/mnt/t/b", probe: async () => { calls += 1; throw deadErr(); } });
  const s = await h.snapshot();
  assert.equal(calls, 1);
  assert.equal(s.state, "dead");
  assert.equal(s.source, "probe");
  assert.equal(s.treePath, "/mnt/t/b");
});

test("a fresh answer is reused — /healthz does not stat the tree on every call", async () => {
  let t = 0;
  let calls = 0;
  const h = createTreeHealth({ now: () => t, maxAgeMs: 10_000, treePath: "/mnt/t/b", probe: async () => { calls += 1; } });
  await h.snapshot();
  t = 5_000;
  await h.snapshot();
  assert.equal(calls, 1);
  t = 10_001;
  await h.snapshot();
  assert.equal(calls, 2, "stale after maxAgeMs");
});

test("a probe that hangs never blocks /healthz past waitMs, and a long hang is itself reported dead", async () => {
  let t = 0;
  const h = createTreeHealth({ now: () => t, treePath: "/mnt/t/b", waitMs: 20, hungMs: 5_000, probe: () => new Promise(() => {}) });
  const started = Date.now();
  let s = await h.snapshot();
  assert.ok(Date.now() - started < 1_000, "answers within waitMs");
  assert.equal(s.state, "unknown", "no answer yet is not called live");
  t = 6_000;
  s = await h.snapshot();
  assert.equal(s.state, "dead");
  assert.equal(s.code, "probe_hung");
  assert.match(s.reason, /not answering/);
});

test("no tree to probe and no allocation yet → unknown, never live", async () => {
  const h = createTreeHealth({});
  const s = await h.snapshot();
  assert.equal(s.state, "unknown");
});

test("verdict: dead tree is degraded by default (200, ok:true) and unhealthy only with the switch on", () => {
  assert.deepEqual(healthzVerdict({ state: "dead" }, { failOnDeadTree: false }), { httpStatus: 200, ok: true, status: "degraded" });
  assert.deepEqual(healthzVerdict({ state: "dead" }, { failOnDeadTree: true }), { httpStatus: 503, ok: false, status: "degraded" });
  assert.deepEqual(healthzVerdict({ state: "live" }, { failOnDeadTree: true }), { httpStatus: 200, ok: true, status: "ok" });
  assert.deepEqual(healthzVerdict({ state: "unknown" }, { failOnDeadTree: true }), { httpStatus: 200, ok: true, status: "ok" });
  assert.deepEqual(healthzVerdict({ state: "not_applicable" }, { failOnDeadTree: true }), { httpStatus: 200, ok: true, status: "ok" });
});

// ---- wired into the premounted manager ----

const CFG = { mode: "host-premounted", mountRoot: "/mnt/ava", workspaceGid: 2468 };
const dir = () => ({ isDirectory: () => true, uid: 0, gid: 2468, mode: 0o40770 });

function manager({ bucketStat }) {
  return createPreMountedHostMountManager({
    config: CFG,
    probeMounts: async () => new Set(["/mnt/ava"]),
    isMountLive: async () => true,
    statPath: async (p) => bucketStat(p),
    canTraverse: async () => false,
    runDocker: async () => {},
    image: "sandbox:test",
    statRetryDelaysMs: [],
    sleep: async () => {},
    probeBucket: "cm-agent-artifacts",
  });
}

test("manager: the 2026-11-12 state (bucket stat EIO) shows as a dead tree on health(), with no allocation needed", async () => {
  const m = manager({ bucketStat: async (p) => { throw Object.assign(new Error(`EIO ${p}`), { code: "EIO" }); } });
  const s = await m.health();
  assert.equal(s.state, "dead");
  assert.equal(s.code, "workspace_tree_mount_dead");
  assert.equal(s.treePath, "/mnt/ava/cm-agent-artifacts");
  assert.match(s.reason, /cannot reach the filer/);
});

test("manager: a refused allocation is recorded at once; a healthy tree reports live", async () => {
  let dead = true;
  const m = manager({
    bucketStat: async (p) => {
      if (dead) throw Object.assign(new Error(`EIO ${p}`), { code: "EIO" });
      if (p.endsWith("/workspace")) return { isDirectory: () => true, uid: 1000, gid: 2468, mode: 0o40770 };
      return dir();
    },
  });
  await assert.rejects(() => m.acquire({ bucket: "cm-agent-artifacts", subpath: "users/u1/workspace" }));
  let s = await m.health();
  assert.equal(s.state, "dead");
  assert.equal(s.source, "allocation");
  dead = false;
  await m.acquire({ bucket: "cm-agent-artifacts", subpath: "users/u1/workspace" }).catch(() => {});
  s = await m.health();
  assert.equal(s.state, "live");
});

test("manager: one tenant's missing bucket is NOT the tree being dead", async () => {
  const m = manager({
    bucketStat: async (p) => {
      if (p === "/mnt/ava/ws-user-gone") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return dir();
    },
  });
  await assert.rejects(() => m.acquire({ bucket: "ws-user-gone", subpath: "workspace" }), (e) => e.code === "workspace_tree_missing");
  const s = await m.health();
  assert.equal(s.state, "live", "the probe of the platform bucket answers");
});

// ---- wired into /healthz (server.mjs boots docker and a listener, so this pins the source) ----

test("server.mjs: /healthz reports the tree and uses the verdict; a bad switch value refuses boot", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const healthz = src.slice(src.indexOf("pattern: /^\\/healthz\\/?$/"), src.indexOf("pattern: /^\\/metrics\\/?$/"));
  assert.match(healthz, /await workspaceTreeHealth\(\)/);
  assert.match(healthz, /healthzVerdict\(workspace/);
  assert.match(healthz, /writeJson\(res, verdict\.httpStatus/);
  assert.match(healthz, /status: verdict\.status/);
  assert.match(src, /config\.healthz\?\.failOnDeadTreeError/);
  const { parseSwitch } = await import("../config.mjs");
  assert.equal(parseSwitch({}, "SANDBOX_HEALTHZ_FAIL_ON_DEAD_TREE", false).value, false);
  assert.equal(parseSwitch({ SANDBOX_HEALTHZ_FAIL_ON_DEAD_TREE: "on" }, "SANDBOX_HEALTHZ_FAIL_ON_DEAD_TREE", false).value, true);
  assert.ok(parseSwitch({ SANDBOX_HEALTHZ_FAIL_ON_DEAD_TREE: "1" }, "SANDBOX_HEALTHZ_FAIL_ON_DEAD_TREE", false).error);
});

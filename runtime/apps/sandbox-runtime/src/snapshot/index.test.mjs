// A1.4 — sandbox snapshot module tests. Focus on the pure pieces +
// command-string shape (regression pin for the env-var scoping audit
// finding) since the actual git invocation needs a sandbox with git
// installed.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

import { snapshotCreate, snapshotRestore, _internal } from "./index.mjs";

test("internal constants: paths use opencode-port layout", () => {
  assert.equal(_internal.SNAPSHOT_GIT_DIR, "/snapshots/.git");
  assert.equal(_internal.SNAPSHOT_WORK_TREE, "/workspace");
});

test("runShell is exposed for tests (callable function)", () => {
  assert.equal(typeof _internal.runShell, "function");
});

test("snapshotRestore rejects invalid hash without touching sandbox", async () => {
  try {
    await snapshotRestore("any-sandbox", "not-a-real-hash");
    assert.fail("should have thrown");
  } catch (err) {
    assert.match(err?.message || "", /40-char/);
    assert.equal(err?.status, 400);
  }
});

test("snapshotRestore rejects empty hash", async () => {
  try {
    await snapshotRestore("any-sandbox", "");
    assert.fail("should have thrown");
  } catch (err) {
    assert.equal(err?.status, 400);
  }
});

test("snapshotRestore rejects short hash (refuses to truncate)", async () => {
  try {
    await snapshotRestore("any-sandbox", "abc");
    assert.fail("should have thrown");
  } catch (err) {
    assert.equal(err?.status, 400);
  }
});

// ── Source pins (regression for the audit finding about env-var scoping) ──

test("source pin — uses GIT_ENV_HEADER (export-once) pattern, not per-command prefix", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = await fs.readFile(path.join(here, "index.mjs"), "utf8");
  // The audit-prevention pattern: env exported ONCE at the top of each
  // shell invocation. If a future refactor reintroduces the per-command
  // `GIT_DIR=... GIT_WORK_TREE=... git ...` inline style, this pin
  // fails to remind the reviewer why we did it.
  assert.ok(/GIT_ENV_HEADER/.test(src), "must use GIT_ENV_HEADER constant");
  assert.ok(/export GIT_DIR=/.test(src), "must export GIT_DIR once at top");
  assert.ok(/export GIT_WORK_TREE=/.test(src), "must export GIT_WORK_TREE once at top");
  // No remnant of the old fragile pattern.
  assert.ok(
    !/GIT_ENV_PREFIX/.test(src),
    "remove obsolete GIT_ENV_PREFIX references"
  );
});

test("source pin — snapshotCreate uses 'git add -A --ignore-errors; git write-tree' (no env inlined per command)", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = await fs.readFile(path.join(here, "index.mjs"), "utf8");
  // The actual command string must NOT have `GIT_DIR=... git write-tree`
  // (the fragile inline-assignment shape the audit flagged).
  assert.ok(
    !/GIT_DIR=.+ git write-tree/.test(src),
    "git write-tree must NOT have inline GIT_DIR= prefix"
  );
  assert.ok(
    /git add -A --ignore-errors; git write-tree/.test(src),
    "snapshotCreate must run add then write-tree"
  );
});

test("source pin — snapshotRestore uses git clean scoped to /workspace", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = await fs.readFile(path.join(here, "index.mjs"), "utf8");
  assert.ok(
    /git clean -fd -- \/workspace|git clean -fd -- \$\{SNAPSHOT_WORK_TREE\}/.test(src),
    "git clean must be scoped to /workspace (never bare)"
  );
});

test("source pin — hash validation is strict (40 hex chars only)", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = await fs.readFile(path.join(here, "index.mjs"), "utf8");
  assert.ok(
    /\/\^\[0-9a-f\]\{40\}\$\//.test(src),
    "hash regex must be 40-char hex"
  );
});

test("an existing snapshot repo can record a new version without touching a config lock", async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "snapshot-config-lock-"));
  const gitDir = path.join(root, "store");
  const workspace = path.join(root, "workspace");
  const shell = async (_, command) => {
    const script = command.replaceAll(_internal.SNAPSHOT_GIT_DIR, '"$TEST_GIT_DIR"')
      .replaceAll(_internal.SNAPSHOT_WORK_TREE, '"$TEST_WORK_TREE"');
    const { stdout, stderr, status, error } = spawnSync("bash", ["-c", script], {
      cwd: workspace, encoding: "utf8",
      env: { ...process.env, TEST_GIT_DIR: gitDir, TEST_WORK_TREE: workspace },
    });
    if (error) throw error;
    return { stdout, stderr, code: status };
  };
  try {
    await fs.mkdir(workspace);
    const file = path.join(workspace, "note.txt");
    await fs.writeFile(file, "first");
    const first = await snapshotCreate(root, { shell });
    assert.equal(first.committed, true);
    const lock = path.join(gitDir, "config.lock");
    await fs.writeFile(lock, "held by Git");
    await fs.writeFile(file, "second");
    const second = await snapshotCreate(root, { shell });
    assert.equal(second.committed, true);
    assert.notEqual(second.hash, first.hash);
    assert.equal(await fs.readFile(lock, "utf8"), "held by Git");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

// 2026-11-12 驗收：同一台沙盒同時兩個快照（共用沙盒的兩個對話、輪前快照撞上開機 baseline）在
// /snapshots/.git/index.lock 上互撞（正式站 03:35:29Z）。同一台排成一列；不同台不互等；失敗不卡住後面。
test("snapshotCreate on the same sandbox runs one at a time; other sandboxes are not held up", async () => {
  const HASH = "a".repeat(40);
  let running = 0, peak = 0;
  const calls = [];
  const shell = async (sandboxId, cmd) => {
    calls.push(sandboxId);
    running += 1; peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 5));
    running -= 1;
    if (cmd.includes("write-tree")) return { stdout: `${HASH}\n`, stderr: "", code: 0 };
    if (cmd.includes("commit-tree")) return { stdout: `${_internal.COMMITTED_MARKER}\n`, stderr: "", code: 0 };
    return { stdout: "", stderr: "", code: 0 };
  };
  const [a, b] = await Promise.all([snapshotCreate("sb-1", { shell }), snapshotCreate("sb-1", { shell })]);
  assert.equal(a.hash, HASH); assert.equal(b.hash, HASH);
  assert.equal(peak, 1, "two git index writers ran at once on one sandbox");

  // A failing one must not wedge the queue.
  const failing = async () => ({ stdout: "", stderr: "boom", code: 1 });
  await assert.rejects(snapshotCreate("sb-1", { shell: failing }));
  assert.equal((await snapshotCreate("sb-1", { shell })).hash, HASH);

  // Different sandboxes overlap freely.
  running = 0; peak = 0;
  await Promise.all([snapshotCreate("sb-x", { shell }), snapshotCreate("sb-y", { shell })]);
  assert.equal(peak, 2);
});

test("init clears an index.lock left by a killed git — only when old and no git is running — without masking init failure", async () => {
  const cmds = [];
  const shell = async (_id, cmd) => { cmds.push(cmd); return cmd.includes("write-tree") ? { stdout: "b".repeat(40), stderr: "", code: 0 } : { stdout: _internal.COMMITTED_MARKER, stderr: "", code: 0 }; };
  await snapshotCreate("sb-lock", { shell });
  const init = cmds.find((c) => c.includes("git init"));
  assert.match(init, /index\.lock -mmin \+2/);
  assert.match(init, /pgrep -x git/);
  assert.ok(init.indexOf("index.lock") < init.indexOf("mkdir -p"), "cleanup runs before the && chain, so the chain still decides the exit code");
});

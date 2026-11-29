// 共用工作區的指令守門用的便宜比對（snapshotWatch）、「使用者確認要改」記在標籤裡、部署前的檔的起點。
// 用**真的 git** 跑（跟 session-label.test.mjs 同一個做法）。
// Run: cd runtime/apps/sandbox-runtime && node --test src/snapshot/watch.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  snapshotCreate,
  snapshotList,
  snapshotWatch,
  snapshotLabel,
  parseSnapshotLabel,
  LEGACY_REF,
  WATCH_PATHS_MAX,
  WATCH_LEGACY_MAX,
} from "./index.mjs";

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "snap-watch-"));
  const ws = path.join(root, "ws");
  const gitDir = path.join(root, "snap", ".git");
  await fs.mkdir(ws, { recursive: true });
  const commands = [];
  const shell = (_id, cmd) =>
    new Promise((resolve) => {
      commands.push(cmd);
      const real = cmd.split("/snapshots/.git").join(gitDir).split("/workspace").join(ws);
      const p = spawn("bash", ["-c", real], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root } });
      let stdout = "", stderr = "";
      p.stdout.on("data", (c) => (stdout += c));
      p.stderr.on("data", (c) => (stderr += c));
      p.on("close", (code) => resolve({ stdout, stderr, code }));
    });
  const write = (rel, body) => fs.mkdir(path.dirname(path.join(ws, rel)), { recursive: true }).then(() => fs.writeFile(path.join(ws, rel), body));
  const git = (args) => shell("x", `export GIT_DIR=/snapshots/.git; export GIT_WORK_TREE=/workspace; git ${args}`);
  return { root, ws, gitDir, shell, write, git, commands, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

const sb = "sb-watch";

test("accept label: round-trips through the subject, never dedupes, and only exec carries it", async () => {
  const label = snapshotLabel("ses_A", "exec", ["報表.xlsx", "../escape", "dir/a b.docx", "bad\nname"]);
  assert.match(label, /^\[session=ses_A phase=exec accept=[A-Za-z0-9_-]+\]$/);
  assert.deepEqual(parseSnapshotLabel(`snapshot x ${label}`), { session: "ses_A", phase: "exec", accepted: ["報表.xlsx", "dir/a b.docx"] });
  assert.equal(snapshotLabel("ses_A", "pre", ["a"]), "[session=ses_A phase=pre]");

  const f = await fixture();
  try {
    await f.write("報表.xlsx", "x");
    const a = await snapshotCreate(sb, { shell: f.shell, session: "ses_A", phase: "exec" });
    // Same tree, but an acceptance: it must become its own commit, or the record is lost.
    const b = await snapshotCreate(sb, { shell: f.shell, session: "ses_A", phase: "exec", accepted: ["報表.xlsx"] });
    assert.notEqual(b.commit, a.commit);
    const { snapshots } = await snapshotList(sb, 5, "", { shell: f.shell, detail: true });
    assert.deepEqual(snapshots[0].accepted, ["報表.xlsx"]);
    assert.deepEqual(snapshots[1].accepted, []);
  } finally {
    await f.cleanup();
  }
});

test("legacy ref: set once, to the last unlabelled tip, when the first labelled snapshot is taken", async () => {
  const f = await fixture();
  try {
    await f.write("old/報表.xlsx", "from before the deploy");
    const boot = await snapshotCreate(sb, { shell: f.shell }); // unlabelled, like the old app
    await f.write("new.txt", "1");
    await snapshotCreate(sb, { shell: f.shell, session: "ses_A", phase: "pre" });
    const ref = await f.git(`rev-parse -q --verify ${LEGACY_REF}`);
    assert.equal(ref.stdout.trim(), boot.commit);
    await f.write("new.txt", "2");
    await snapshotCreate(sb, { shell: f.shell, session: "ses_B", phase: "pre" });
    assert.equal((await f.git(`rev-parse -q --verify ${LEGACY_REF}`)).stdout.trim(), boot.commit, "never moves again");
  } finally {
    await f.cleanup();
  }
});

test("legacy ref: a history that starts labelled has none", async () => {
  const f = await fixture();
  try {
    await f.write("a.txt", "1");
    await snapshotCreate(sb, { shell: f.shell, session: "ses_A", phase: "pre" });
    await f.write("a.txt", "2");
    await snapshotCreate(sb, { shell: f.shell, session: "ses_A", phase: "end" });
    assert.equal((await f.git(`rev-parse -q --verify ${LEGACY_REF}`)).code === 0, false);
  } finally {
    await f.cleanup();
  }
});

test("snapshotWatch (scoped): only the listed paths, M/D only, CJK and spaces, missing paths do not break it", async () => {
  const f = await fixture();
  try {
    await f.write("報表.xlsx", "B");
    await f.write("dir/data set.csv", "B");
    await f.write("other.txt", "o");
    await f.write("gone.txt", "g");
    const base = await snapshotCreate(sb, { shell: f.shell, session: "ses_B", phase: "end" });
    await f.write("報表.xlsx", "A");
    await f.write("other.txt", "changed but not watched");
    await fs.rm(path.join(f.ws, "dir/data set.csv"));
    await f.write("brand-new.txt", "n");
    const r = await snapshotWatch(sb, base.hash, {
      shell: f.shell,
      paths: ["報表.xlsx", "dir/data set.csv", "never-existed.txt", "gone.txt", "../escape", "node_modules/x/index.js"],
    });
    assert.equal(r.mode, "scoped");
    assert.equal(r.truncated, false);
    assert.deepEqual(r.files, [
      { path: "dir/data set.csv", status: "D", legacy: false },
      { path: "報表.xlsx", status: "M", legacy: false },
    ]);
    // The shared index is untouched: a real snapshot afterwards still sees every change.
    const next = await snapshotCreate(sb, { shell: f.shell, session: "ses_A", phase: "end" });
    const { snapshots } = await snapshotList(sb, 1, "", { shell: f.shell, detail: true });
    assert.equal(snapshots[0].commit, next.commit);
    assert.deepEqual([...snapshots[0].paths].sort(), ["brand-new.txt", "dir/data set.csv", "other.txt", "報表.xlsx"].sort());
  } finally {
    await f.cleanup();
  }
});

test("snapshotWatch (scoped) only stages the watched paths — an unwatched huge tree is not walked", async () => {
  const f = await fixture();
  try {
    await f.write("a.txt", "1");
    const base = await snapshotCreate(sb, { shell: f.shell, session: "ses_B", phase: "end" });
    f.commands.length = 0;
    await snapshotWatch(sb, base.hash, { shell: f.shell, paths: ["a.txt"] });
    const cmd = f.commands[0];
    assert.match(cmd, /git add -A --ignore-errors --pathspec-from-file=/);
    assert.match(cmd, /GIT_INDEX_FILE=\/snapshots\/\.git\/\.uac2-diff-index/, "never the shared index");
  } finally {
    await f.cleanup();
  }
});

test("snapshotWatch legacy: files from before the first labelled snapshot are watched too (generated dirs are not)", async () => {
  const f = await fixture();
  try {
    await f.write("old.docx", "made before the deploy");
    await f.write("site/node_modules/pkg/index.js", "dep");
    await snapshotCreate(sb, { shell: f.shell }); // unlabelled
    const pre = await snapshotCreate(sb, { shell: f.shell, session: "ses_A", phase: "pre" });
    await f.write("old.docx", "overwritten by a script");
    await f.write("site/node_modules/pkg/index.js", "reinstalled");
    const r = await snapshotWatch(sb, pre.hash, { shell: f.shell, paths: [], legacy: true });
    assert.equal(r.legacy?.commit?.length, 40);
    assert.ok(r.legacy.time, "the time it was recorded, so the app can tell which conversations started after it");
    assert.deepEqual(r.files, [{ path: "old.docx", status: "M", legacy: true }]);
    const off = await snapshotWatch(sb, pre.hash, { shell: f.shell, paths: [], legacy: false });
    assert.deepEqual(off.files, []);
  } finally {
    await f.cleanup();
  }
});

test("snapshotWatch never falls back to a full scan: a list over the cap is refused before any shell runs", async () => {
  const f = await fixture();
  try {
    await f.write("x.txt", "1");
    const base = await snapshotCreate(sb, { shell: f.shell, session: "ses_B", phase: "end" });
    await f.write("x.txt", "2");
    f.commands.length = 0;
    const many = Array.from({ length: WATCH_PATHS_MAX + 1 }, (_, i) => `f${i}.txt`);
    const r = await snapshotWatch(sb, base.hash, { shell: f.shell, paths: many, legacy: true });
    assert.deepEqual(r, { base: base.hash, mode: "scoped", legacy: null, files: [], truncated: true, reason: "too_many_paths" });
    assert.equal(f.commands.length, 0, "no git walk at all");
    // Nothing anywhere in the command can stage the whole tree.
    const ok = await snapshotWatch(sb, base.hash, { shell: f.shell, paths: ["x.txt"], legacy: true });
    assert.equal(ok.mode, "scoped");
    assert.doesNotMatch(f.commands.at(-1), /git add -A --ignore-errors >/, "no unscoped add");
    assert.doesNotMatch(f.commands.at(-1), /MODE:full/);
  } finally {
    await f.cleanup();
  }
});

test("snapshotWatch has its own time limit: past it, the answer is 'timeout', never a partial list", async () => {
  const f = await fixture();
  try {
    await f.write("x.txt", "1");
    const base = await snapshotCreate(sb, { shell: f.shell, session: "ses_B", phase: "end" });
    await f.write("x.txt", "2");
    f.commands.length = 0;
    const r = await snapshotWatch(sb, base.hash, { shell: f.shell, paths: ["x.txt"], timeoutMs: 1 });
    assert.equal(r.truncated, true);
    assert.equal(r.reason, "timeout");
    assert.deepEqual(r.files, []);
    assert.match(f.commands[0], /timeout -k 1 "\$\(_left\)"/, "each git step is killed at the deadline");
    const fine = await snapshotWatch(sb, base.hash, { shell: f.shell, paths: ["x.txt"] });
    assert.equal(fine.truncated, false);
    assert.deepEqual(fine.files, [{ path: "x.txt", status: "M", legacy: false }]);
  } finally {
    await f.cleanup();
  }
});

test("snapshotWatch legacy list: computed once per workspace and cached, documents first, refreshed rarely to drop files labelled turns changed", async () => {
  const f = await fixture();
  try {
    await f.write("a-script.js", "old");
    await f.write("報表.xlsx", "old");
    await f.write("notes.md", "old");
    await snapshotCreate(sb, { shell: f.shell }); // unlabelled: before the deploy
    const pre = await snapshotCreate(sb, { shell: f.shell, session: "ses_A", phase: "pre" });
    const first = await snapshotWatch(sb, pre.hash, { shell: f.shell, paths: [], legacy: true });
    assert.equal(first.legacyListBuilt, true);
    assert.equal(first.legacyWatched, 3);
    assert.equal(first.legacyTotal, 3);
    const cached = await fs.readFile(path.join(f.gitDir, ".uac2-legacy-paths"), "utf8");
    assert.deepEqual(cached.trim().split("\n"), ["notes.md", "報表.xlsx", "a-script.js"], "deliverables first, so a cap keeps them");
    f.commands.length = 0;
    const second = await snapshotWatch(sb, pre.hash, { shell: f.shell, paths: [], legacy: true });
    assert.equal(second.legacyListBuilt, undefined, "not rebuilt: the cached list is reused");
    assert.equal(second.legacyWatched, 3);

    // A labelled turn changes notes.md: it is that conversation's now. After a refresh it leaves the legacy list.
    await f.write("notes.md", "B's notes");
    const b = await snapshotCreate(sb, { shell: f.shell, session: "ses_B", phase: "end" });
    const stale = await snapshotWatch(sb, b.hash, { shell: f.shell, paths: [], legacy: true });
    assert.equal(stale.legacyWatched, 3, "until the refresh interval passes, the cached list stands");
    const fresh = await snapshotWatch(sb, b.hash, { shell: f.shell, paths: [], legacy: true, refreshMs: 0 });
    assert.equal(fresh.legacyListBuilt, true);
    assert.equal(fresh.legacyWatched, 2);
    await f.write("報表.xlsx", "overwritten");
    const hit = await snapshotWatch(sb, b.hash, { shell: f.shell, paths: [], legacy: true });
    assert.deepEqual(hit.files, [{ path: "報表.xlsx", status: "M", legacy: true }]);
    assert.ok(WATCH_LEGACY_MAX >= 1);
  } finally {
    await f.cleanup();
  }
});

test("snapshotWatch: an unknown base is 'cannot say', a bad hash never reaches the shell", async () => {
  const f = await fixture();
  try {
    await f.write("a.txt", "1");
    await snapshotCreate(sb, { shell: f.shell, session: "ses_B", phase: "end" });
    const r = await snapshotWatch(sb, "0".repeat(40), { shell: f.shell, paths: ["a.txt"] });
    assert.equal(r.files, null);
    await assert.rejects(snapshotWatch(sb, "HEAD; rm -rf /", { shell: f.shell, paths: [] }), /40-char/);
  } finally {
    await f.cleanup();
  }
});

// 快照帶「誰拍的」標籤（2026-11-12 roy：新對話會覆蓋其他對話留在共用工作區的檔案）。
//
// 這支用**真的 git** 跑：shell 換成在本機 bash 執行同一串指令，只把 /snapshots/.git 與
// /workspace 換成暫存資料夾。量的是 commit 訊息、dedupe、詳細清單真的長成讀的那一端
// （lib/agent-code/snapshot-attribution.ts）需要的樣子。

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  snapshotCreate,
  snapshotList,
  snapshotRestoreFile,
  snapshotLabel,
  parseSnapshotLabel,
  unquoteGitPath,
  snapshotChanges,
  snapshotRestore,
  wholeTreeRestoreSwitch,
} from "./index.mjs";

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "snap-label-"));
  const ws = path.join(root, "ws");
  const gitDir = path.join(root, "snap", ".git");
  await fs.mkdir(ws, { recursive: true });
  const shell = (_id, cmd) =>
    new Promise((resolve) => {
      const real = cmd.split("/snapshots/.git").join(gitDir).split("/workspace").join(ws);
      const p = spawn("bash", ["-c", real], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root } });
      let stdout = "", stderr = "";
      p.stdout.on("data", (c) => (stdout += c));
      p.stderr.on("data", (c) => (stderr += c));
      p.on("close", (code) => resolve({ stdout, stderr, code }));
    });
  const write = (rel, body) => fs.mkdir(path.dirname(path.join(ws, rel)), { recursive: true }).then(() => fs.writeFile(path.join(ws, rel), body));
  const read = (rel) => fs.readFile(path.join(ws, rel), "utf8").catch(() => null);
  return { root, ws, shell, write, read, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

test("snapshotLabel only accepts a safe session id and pre|end", () => {
  assert.equal(snapshotLabel("ses_abc-1", "pre"), "[session=ses_abc-1 phase=pre]");
  assert.equal(snapshotLabel("ses_abc", "end"), "[session=ses_abc phase=end]");
  assert.equal(snapshotLabel("ses_abc", "middle"), null);
  assert.equal(snapshotLabel('ses"; rm -rf /', "pre"), null, "shell metacharacters never reach the command");
  assert.equal(snapshotLabel("", "pre"), null);
  assert.deepEqual(parseSnapshotLabel("snapshot 2026-11-12T00:00:00Z [session=ses_x phase=pre]"), { session: "ses_x", phase: "pre", accepted: [] });
  assert.deepEqual(parseSnapshotLabel("snapshot 2026-11-12T00:00:00Z"), { session: null, phase: null, accepted: [] });
});

test("unquoteGitPath undoes git's C quoting", () => {
  assert.equal(unquoteGitPath("plain/報表.xlsx"), "plain/報表.xlsx");
  assert.equal(unquoteGitPath('"a\\"b.txt"'), 'a"b.txt');
  assert.equal(unquoteGitPath('"tab\\there"'), "tab\there");
  assert.equal(unquoteGitPath('"\\346\\226\\207.txt"'), "文.txt");
  assert.equal(unquoteGitPath('"broken'), null);
});

test("labelled snapshots: another conversation's tip with the same tree still gets its own commit; the same label dedupes", async () => {
  const f = await fixture();
  try {
    await f.write("a.txt", "A1");
    const s1 = await snapshotCreate("sb-label-1", { shell: f.shell, session: "ses_A", phase: "pre" });
    assert.equal(s1.committed, true);
    // Same tree, same label → no new commit.
    await snapshotCreate("sb-label-1", { shell: f.shell, session: "ses_A", phase: "pre" });
    // Same tree, different conversation → a new (empty) commit marks the hand-over.
    await snapshotCreate("sb-label-1", { shell: f.shell, session: "ses_B", phase: "pre" });
    // Unlabelled (sandbox boot baseline) with the same tree → dedupes on the tree, as before.
    await snapshotCreate("sb-label-1", { shell: f.shell });

    const detailed = await snapshotList("sb-label-1", 50, "", { shell: f.shell, detail: true });
    assert.deepEqual(detailed.snapshots.map((s) => [s.session, s.phase]), [["ses_B", "pre"], ["ses_A", "pre"]]);
    assert.deepEqual(detailed.snapshots[0].paths, [], "the hand-over commit changes nothing");
    assert.equal(detailed.snapshots[1].paths, null, "the root commit has no parent to compare with");

    // The 版本歷史 list still shows one entry per distinct state.
    const plain = await snapshotList("sb-label-1", 50, "", { shell: f.shell });
    assert.equal(plain.snapshots.length, 1);
    assert.equal(plain.snapshots[0].session, "ses_A");
  } finally {
    await f.cleanup();
  }
});

test("detailed list records which files each window changed, including CJK names", async () => {
  const f = await fixture();
  try {
    await f.write("keep.txt", "k");
    await snapshotCreate("sb-label-2", { shell: f.shell, session: "ses_A", phase: "pre" });
    await f.write("報表.xlsx", "A's report");
    await snapshotCreate("sb-label-2", { shell: f.shell, session: "ses_A", phase: "end" });
    await f.write("b/notes.md", "B");
    await fs.rm(path.join(f.ws, "keep.txt"));
    await snapshotCreate("sb-label-2", { shell: f.shell, session: "ses_B", phase: "end" });

    const { snapshots } = await snapshotList("sb-label-2", 50, "", { shell: f.shell, detail: true });
    assert.equal(snapshots.length, 3);
    assert.deepEqual(snapshots[0].paths.sort(), ["b/notes.md", "keep.txt"]);
    assert.deepEqual(snapshots[1].paths, ["報表.xlsx"]);
    assert.equal(snapshots[0].parent, snapshots[1].commit);
    assert.equal(snapshots.every((s) => s.pathsTruncated === false), true);
  } finally {
    await f.cleanup();
  }
});

test("restore-file with removeMissing touches only the listed paths", async () => {
  const f = await fixture();
  try {
    await f.write("mine.txt", "v1");
    const base = await snapshotCreate("sb-label-3", { shell: f.shell, session: "ses_A", phase: "pre" });
    await f.write("mine.txt", "v2");
    await f.write("mine-new.txt", "new");
    await f.write("theirs.xlsx", "other conversation");
    await snapshotRestoreFile("sb-label-3", base.hash, ["mine.txt", "mine-new.txt"], { removeMissing: true, shell: f.shell });
    assert.equal(await f.read("mine.txt"), "v1");
    assert.equal(await f.read("mine-new.txt"), null);
    assert.equal(await f.read("theirs.xlsx"), "other conversation", "a file nobody asked to restore is left alone");
  } finally {
    await f.cleanup();
  }
});

test("exec snapshots: an unchanged command adds no commit, and every create says which commit it is", async () => {
  const f = await fixture();
  try {
    await f.write("a.txt", "A1");
    const pre = await snapshotCreate("sb-exec-1", { shell: f.shell, session: "ses_A", phase: "pre" });
    assert.match(pre.commit, /^[0-9a-f]{40}$/);
    // Before and after a read-only command: same tree, same conversation → the turn's `pre` stands for both.
    const before = await snapshotCreate("sb-exec-1", { shell: f.shell, session: "ses_A", phase: "exec" });
    const after = await snapshotCreate("sb-exec-1", { shell: f.shell, session: "ses_A", phase: "exec" });
    assert.equal(before.commit, pre.commit);
    assert.equal(after.commit, pre.commit);
    // A command that changes something gets its own `exec` commit.
    await f.write("b.txt", "B");
    const changed = await snapshotCreate("sb-exec-1", { shell: f.shell, session: "ses_A", phase: "exec" });
    assert.notEqual(changed.commit, pre.commit);
    // `pre` never dedupes against `exec`: a new turn always gets its rewind point.
    const nextTurn = await snapshotCreate("sb-exec-1", { shell: f.shell, session: "ses_A", phase: "pre" });
    assert.notEqual(nextTurn.commit, changed.commit);
    // Another conversation's `exec` does not hide behind ses_A's `pre`.
    const other = await snapshotCreate("sb-exec-1", { shell: f.shell, session: "ses_B", phase: "exec" });
    assert.notEqual(other.commit, nextTurn.commit);

    const { snapshots } = await snapshotList("sb-exec-1", 50, "", { shell: f.shell, detail: true });
    assert.deepEqual(snapshots.map((s) => [s.session, s.phase]), [["ses_B", "exec"], ["ses_A", "pre"], ["ses_A", "exec"], ["ses_A", "pre"]]);
    assert.deepEqual(parseSnapshotLabel(snapshots[0].subject), { session: "ses_B", phase: "exec", accepted: [] });
  } finally {
    await f.cleanup();
  }
});

test("detailed list pages backwards with `before`", async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 5; i++) {
      await f.write("n.txt", String(i));
      await snapshotCreate("sb-page", { shell: f.shell, session: "ses_A", phase: i % 2 ? "end" : "pre" });
    }
    const first = await snapshotList("sb-page", 2, "", { shell: f.shell, detail: true });
    assert.equal(first.snapshots.length, 2);
    const second = await snapshotList("sb-page", 2, "", { shell: f.shell, detail: true, before: first.snapshots[1].commit });
    assert.equal(second.snapshots.length, 2);
    assert.equal(second.snapshots[0].commit, first.snapshots[1].parent, "the next page starts right after the last one");
    const third = await snapshotList("sb-page", 2, "", { shell: f.shell, detail: true, before: second.snapshots[1].commit });
    assert.equal(third.snapshots.length, 1);
    assert.equal(third.snapshots[0].parent, null);
    await assert.rejects(() => snapshotList("sb-page", 2, "", { shell: f.shell, detail: true, before: "HEAD; rm -rf /" }), /40-char/);
    await assert.rejects(() => snapshotList("sb-page", 2, "", { shell: f.shell, before: first.snapshots[1].commit }), /detail=1/);
  } finally {
    await f.cleanup();
  }
});

test("snapshotChanges: what a command did to the workspace since a snapshot, renames split into delete + add", async () => {
  const f = await fixture();
  try {
    await f.write("報表.xlsx", "B's report");
    await f.write("keep.txt", "k");
    await f.write("old.txt", "o");
    const base = await snapshotCreate("sb-chg", { shell: f.shell, session: "ses_A", phase: "exec" });
    // The command: overwrite, rename, delete, create.
    await f.write("報表.xlsx", "A's report");
    await fs.rename(path.join(f.ws, "old.txt"), path.join(f.ws, "moved.txt"));
    await f.write("new dir/x.txt", "x");
    const { files } = await snapshotChanges("sb-chg", base.hash, { shell: f.shell });
    assert.deepEqual(files, [
      { path: "moved.txt", status: "A" },
      { path: "new dir/x.txt", status: "A" },
      { path: "old.txt", status: "D" },
      { path: "報表.xlsx", status: "M" },
    ]);
    // The shared index is untouched: the next real snapshot still sees every change.
    const next = await snapshotCreate("sb-chg", { shell: f.shell, session: "ses_A", phase: "exec" });
    const { snapshots } = await snapshotList("sb-chg", 1, "", { shell: f.shell, detail: true });
    assert.equal(snapshots[0].commit, next.commit);
    assert.deepEqual(snapshots[0].paths.sort(), ["moved.txt", "new dir/x.txt", "old.txt", "報表.xlsx"].sort());
    // A base that does not exist is "cannot say", not "nothing changed".
    const none = await snapshotChanges("sb-chg", "0".repeat(40), { shell: f.shell });
    assert.equal(none.files, null);
    await assert.rejects(() => snapshotChanges("sb-chg", "nope", { shell: f.shell }), /40-char/);
  } finally {
    await f.cleanup();
  }
});

test("whole-tree restore is off unless SANDBOX_WHOLE_TREE_RESTORE=on, and a typo never turns it on", async () => {
  assert.equal(wholeTreeRestoreSwitch({}), "off");
  assert.equal(wholeTreeRestoreSwitch({ SANDBOX_WHOLE_TREE_RESTORE: "off" }), "off");
  assert.equal(wholeTreeRestoreSwitch({ SANDBOX_WHOLE_TREE_RESTORE: "yes" }), "off");
  assert.equal(wholeTreeRestoreSwitch({ SANDBOX_WHOLE_TREE_RESTORE: " ON " }), "on");
  await assert.rejects(
    () => snapshotRestore("any-sandbox", "a".repeat(40), { env: {} }),
    (err) => err.code === "whole_tree_restore_disabled" && err.status === 410,
  );
  // Hash validation still comes first (unchanged error for a malformed hash).
  await assert.rejects(() => snapshotRestore("any-sandbox", "bad", { env: { SANDBOX_WHOLE_TREE_RESTORE: "on" } }), /40-char/);
});

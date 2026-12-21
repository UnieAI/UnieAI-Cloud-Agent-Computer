/**
 * snapshot/host-history.test.mjs — 沙盒關著也能看版本歷史與檢閱（2026-11-13 roy：「我想回去察看不行？」）。
 *
 * 用真的 git 與 bash：先用沙盒那一條（snapshotCreate，後端換成一個把 /snapshots/.git、/workspace 映到暫存資料夾
 * 的替身）拍出帶標籤的歷史，再用主機那一條（direct 模式，直接對主機上的兩個資料夾跑 git）讀回來，比對兩條路的答案。
 * 主機那一條在「快照倉庫是唯讀的」時也要讀得出來 —— 那證明它一個位元組都沒寫。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile, readdir, stat, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await mkdtemp(join(tmpdir(), "host-history-"));
const BUCKET = "bkt";
const USER = "u-1234";
const tree = join(root, BUCKET);
const ws = join(tree, "users", USER, "workspace");
const snap = join(tree, "users", USER, ".snapshots");
const gitDir = join(snap, ".git");
await mkdir(ws, { recursive: true });

const cube = await import("../cube/index.mjs");
cube.resetBackend();
cube.setBackend({
  async execProcess(_sandboxId, { command }) {
    const mapped = command.split("/snapshots/.git").join(gitDir).split("/workspace").join(ws);
    const handle = new EventEmitter();
    const child = spawn("bash", ["-c", mapped], { env: { ...process.env, HOME: root } });
    child.stdout.on("data", (d) => handle.emit("stdout", d));
    child.stderr.on("data", (d) => handle.emit("stderr", d));
    child.on("error", (err) => handle.emit("error", err));
    child.on("close", (code) => handle.emit("exit", { code }));
    return handle;
  },
});

const { snapshotCreate, snapshotDiff, snapshotFileDiff, snapshotList } = await import("./index.mjs");
const {
  createHostHistory, createLocator, createDirectRunner, buildOneShotArgs, createOneShotRunner, hostHistoryMode, historyRelPath,
} = await import("./host-history.mjs");

const env = { S3_BUCKET: BUCKET, SANDBOX_ISOLATED_TENANTS: "" };
const config = { mountRoot: root };
const history = (over = {}) =>
  createHostHistory({ mode: "direct", locate: createLocator({ mode: "direct", config, env }), run: createDirectRunner({ tmpDir: root }), ...over });

test.after(async () => {
  // 唯讀的資料夾要先還原權限才刪得掉。
  await chmodTree(snap, true).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

async function chmodTree(dir, writable) {
  const st = await stat(dir);
  if (st.isDirectory()) {
    if (writable) await chmod(dir, 0o755);
    for (const e of await readdir(dir)) await chmodTree(join(dir, e), writable);
    if (!writable) await chmod(dir, 0o555);
  } else {
    await chmod(dir, writable ? 0o644 : 0o444);
  }
}

/**
 * 快照倉庫的指紋：每個檔的路徑＋大小，物件以外的檔（index、refs、lock）再加 mtime。讀過之後要一模一樣。
 * 物件不比 mtime：git 寫一個 alternates 裡已經有的物件時會「刷新」那一份的 mtime（freshen）—— 這裡是同一個
 * uid 擁有的唯讀檔，utime 擋不住；正式站是唯讀 bind，刷新失敗，git 就把物件寫進 /tmp。內容與檔案清單不變。
 */
async function fingerprint(dir) {
  const out = [];
  async function walk(d) {
    for (const e of (await readdir(d)).sort()) {
      const p = join(d, e);
      const st = await stat(p);
      if (st.isDirectory()) await walk(p);
      else out.push(`${p.slice(dir.length)}:${st.size}${p.includes("/objects/") ? "" : `:${st.mtimeMs}`}`);
    }
  }
  await walk(dir);
  return out.join("\n");
}

test("還沒有任何快照：清單是空的、比對沒有基準 —— 不是錯誤", async () => {
  const h = history();
  const list = await h.list(USER, { limit: 10 });
  assert.deepEqual(list.snapshots, []);
  const detail = await h.list(USER, { limit: 10, detail: true });
  assert.deepEqual(detail.snapshots, []);
  const d = await h.diff(USER, "a".repeat(40));
  assert.deepEqual(d.files, []);
});

let base;
let mid;
test("沙盒拍的歷史，主機那一條讀得出同一份清單（含標籤、中文與空白檔名、分頁）", async () => {
  await writeFile(join(ws, "keep.txt"), "one\n");
  await writeFile(join(ws, "gone.txt"), "two\n");
  await writeFile(join(ws, "bin.dat"), Buffer.from([0, 1, 2, 3, 255]));
  base = (await snapshotCreate("sb-1", { session: "ses_A", phase: "pre" })).hash;
  await mkdir(join(ws, "報告"), { recursive: true });
  await writeFile(join(ws, "報告", "季 報.md"), "# 第一版\n");
  await writeFile(join(ws, "keep.txt"), "one\nchanged\n");
  mid = (await snapshotCreate("sb-1", { session: "ses_A", phase: "end" })).commit;
  await writeFile(join(ws, "報告", "季 報.md"), "# 第二版\n");
  await snapshotCreate("sb-1", { session: "ses_B", phase: "pre" });
  await snapshotCreate("sb-1", { session: "ses_B", phase: "end" });

  const h = history();
  const live = await snapshotList("sb-1", 50, "");
  const host = await h.list(USER, { limit: 50 });
  assert.deepEqual(host.snapshots, live.snapshots);
  assert.ok(host.snapshots.length >= 3);

  const liveDetail = await snapshotList("sb-1", 50, "", { detail: true });
  const hostDetail = await h.list(USER, { limit: 50, detail: true });
  assert.deepEqual(hostDetail.snapshots, liveDetail.snapshots);
  assert.equal(hostDetail.snapshots[0].session, "ses_B");
  assert.ok(hostDetail.snapshots.some((s) => s.paths?.includes("報告/季 報.md")));

  // 分頁：從第一頁最後一筆之前接著讀，接起來跟一次讀完的一樣。
  const p1 = await h.list(USER, { limit: 2, detail: true });
  const p2 = await h.list(USER, { limit: 50, detail: true, before: p1.snapshots[1].commit });
  assert.deepEqual([...p1.snapshots, ...p2.snapshots].map((s) => s.commit), hostDetail.snapshots.map((s) => s.commit));

  // 一個檔的版本（中文＋空白）。
  const perFile = await h.list(USER, { limit: 50, path: "報告/季 報.md" });
  assert.deepEqual(perFile.snapshots, (await snapshotList("sb-1", 50, "報告/季 報.md")).snapshots);
  assert.ok(perFile.snapshots.length >= 1);
});

test("基準之後改了什麼：主機那一條跟沙盒那一條列出一模一樣的清單與單檔 diff", async () => {
  await rm(join(ws, "gone.txt"));
  await writeFile(join(ws, "新 檔.py"), "print('hi')\n");
  const h = history();
  const host = await h.diff(USER, base);
  const live = await snapshotDiff("sb-1", base);
  assert.deepEqual(host.files, live.files);
  const byPath = Object.fromEntries(host.files.map((f) => [f.path, f.status]));
  assert.equal(byPath["gone.txt"], "D");
  assert.equal(byPath["新 檔.py"], "A");
  assert.equal(byPath["keep.txt"], "M");
  assert.equal(byPath["報告/季 報.md"], "A");

  const hostFile = await h.diff(USER, base, "keep.txt");
  const liveFile = await snapshotFileDiff("sb-1", base, "keep.txt");
  assert.equal(hostFile.status, "M");
  assert.equal(hostFile.diff, liveFile.diff);
  assert.match(hostFile.diff, /\+changed/);

  const cjk = await h.diff(USER, base, "報告/季 報.md");
  assert.equal(cjk.status, "A");
  assert.match(cjk.diff, /第二版/);
});

test("看某一張快照裡的檔：文字、二進位、後來被刪的、那時還不存在的、不是這個工作區的 hash", async () => {
  const h = history();
  const oldKeep = await h.file(USER, base, "keep.txt");
  assert.deepEqual({ exists: oldKeep.exists, binary: oldKeep.binary, content: oldKeep.content, truncated: oldKeep.truncated }, { exists: true, binary: false, content: "one\n", truncated: false });

  const deleted = await h.file(USER, base, "gone.txt");
  assert.equal(deleted.content, "two\n");

  const v1 = await h.file(USER, mid, "報告/季 報.md");
  assert.equal(v1.content, "# 第一版\n");

  const notYet = await h.file(USER, base, "報告/季 報.md");
  assert.equal(notYet.exists, false);

  const bin = await h.file(USER, base, "bin.dat");
  assert.equal(bin.binary, true);
  assert.equal(bin.encoding, "base64");
  assert.deepEqual([...Buffer.from(bin.content, "base64")], [0, 1, 2, 3, 255]);

  const dir = await h.file(USER, mid, "報告");
  assert.equal(dir.kind, "tree");

  await assert.rejects(() => h.file(USER, "b".repeat(40), "keep.txt"), (e) => e.status === 404);
});

test("完全唯讀：快照倉庫設成唯讀照樣讀得出來，讀完倉庫一個檔都沒變；沙盒的 index.lock 留著不碰", async () => {
  await writeFile(join(gitDir, "index.lock"), "");
  const before = await fingerprint(gitDir);
  await chmodTree(snap, false);
  try {
    const h = history();
    const d = await h.diff(USER, base);
    assert.ok(d.files.length >= 4);
    assert.equal((await h.diff(USER, base, "keep.txt")).status, "M");
    assert.ok((await h.list(USER, { limit: 5, detail: true })).snapshots.length >= 1);
    assert.equal((await h.file(USER, base, "keep.txt")).content, "one\n");
  } finally {
    await chmodTree(snap, true);
  }
  assert.equal(await fingerprint(gitDir), before);
  await rm(join(gitDir, "index.lock"));
});

test("同一個擁有者活著的沙盒有排著的快照，主機那一條等它做完才讀", async () => {
  const order = [];
  const h = history({ liveSandboxesFor: () => ["sb-1"] });
  await writeFile(join(ws, "late.txt"), "x\n");
  const shot = snapshotCreate("sb-1", { session: "ses_B", phase: "pre" }).then(() => order.push("snapshot"));
  const read = h.list(USER, { limit: 1, detail: true }).then((r) => { order.push("read"); return r; });
  const [, r] = await Promise.all([shot, read]);
  assert.deepEqual(order, ["snapshot", "read"]);
  assert.ok(r.snapshots[0].paths.includes("late.txt"));
});

test("共用工作區（群組、專案）讀的是它自己的資料夾", async () => {
  const gws = join(tree, "projects", "p9", "workspace");
  await mkdir(gws, { recursive: true });
  const h = history();
  const r = await h.list("project:p9", { limit: 5 });
  assert.deepEqual(r.snapshots, []);
  assert.equal(r.store, "missing");
  // 個人那一份的歷史不會從專案那邊讀出來。
  assert.ok((await h.list(USER, { limit: 5 })).snapshots.length > 0);
});

test("儲存空間掛掉要說掛掉（503），不是「沒有版本」", async () => {
  const dead = Object.assign(new Error("ENOTCONN: transport endpoint is not connected"), { code: "ENOTCONN" });
  const h = history({ locate: createLocator({ mode: "direct", config, env, statImpl: async () => { throw dead; } }) });
  await assert.rejects(() => h.list(USER, { limit: 5 }), (e) => e.code === "workspace_unavailable" && e.status === 503);

  const h2 = history({ run: async () => ({ stdout: Buffer.alloc(0), stderr: "fatal: Transport endpoint is not connected", code: 128 }) });
  await assert.rejects(() => h2.diff(USER, base), (e) => e.code === "workspace_unavailable");
});

test("快照倉庫在、卻讀不了（權限不對、掛一半）：503 workspace_unavailable，不是「沒有版本」「沒有改動」", async () => {
  // 真的做一個讀不了的倉庫：.git 在，但 HEAD 沒有讀取權限（git 會失敗，stderr 以前被吞掉）。
  const gws = join(tree, "projects", "p-dead", "workspace");
  const gsnap = join(tree, "projects", "p-dead", ".snapshots");
  await mkdir(gws, { recursive: true });
  await mkdir(join(gsnap, ".git"), { recursive: true });
  const init = spawn("git", ["init", "-q", "--bare", join(gsnap, ".git")]);
  await new Promise((r) => init.on("close", r));
  await chmod(join(gsnap, ".git", "HEAD"), 0o000);
  try {
    const h = history();
    const unreadable = (e) => e.code === "workspace_unavailable" && e.status === 503 && /not readable/.test(e.message);
    await assert.rejects(() => h.list("project:p-dead", { limit: 5 }), unreadable);
    await assert.rejects(() => h.list("project:p-dead", { limit: 5, detail: true }), unreadable);
    await assert.rejects(() => h.diff("project:p-dead", "a".repeat(40)), unreadable);
    await assert.rejects(() => h.file("project:p-dead", "a".repeat(40), "x.txt"), unreadable);
  } finally {
    await chmod(join(gsnap, ".git", "HEAD"), 0o644);
  }
  // 還原權限之後是一個空的倉庫：照舊是空清單（探測不會把好的倉庫說成壞的）。
  const ok = await history().list("project:p-dead", { limit: 5 });
  assert.deepEqual(ok.snapshots, []);
});

test("路徑與 hash 先驗：.. 、絕對路徑的 ..、控制字元、太長都擋；off 的部署回 501", async () => {
  const h = history();
  for (const bad of ["../x", "a/../../b", "a\nb", "x".repeat(1100)]) {
    await assert.rejects(() => h.file(USER, base, bad), (e) => e.status === 400, bad);
  }
  await assert.rejects(() => h.diff(USER, "not-a-hash"), (e) => e.status === 400);
  assert.equal(historyRelPath("/workspace/報告/季 報.md"), "報告/季 報.md");
  const off = createHostHistory({ mode: "off" });
  await assert.rejects(() => off.list(USER), (e) => e.code === "host_history_off" && e.status === 501);
  assert.equal(hostHistoryMode({ SANDBOX_WORKSPACE_MOUNT: "host-premounted" }), "oneshot");
  assert.equal(hostHistoryMode({ SANDBOX_WORKSPACE_MOUNT: "in-guest" }), "off");
  assert.equal(hostHistoryMode({ SANDBOX_WORKSPACE_MOUNT: "host-premounted", SANDBOX_HOST_HISTORY: "dirct" }), "off");
});

test("正式站的一次性容器：唯讀 bind、沒有網路、唯讀根目錄，不用會替人建資料夾的 -v", () => {
  const args = buildOneShotArgs({ name: "history-x", image: "img:1", snapDir: "/mnt/t/b/users/u/.snapshots", workDir: "/mnt/t/b/users/u/workspace", cmd: "true", workspaceGid: 2468 });
  const s = args.join(" ");
  assert.match(s, /--network none/);
  assert.match(s, /--read-only/);
  assert.match(s, /--mount type=bind,src=\/mnt\/t\/b\/users\/u\/\.snapshots,dst=\/snapshots,readonly/);
  assert.match(s, /--mount type=bind,src=\/mnt\/t\/b\/users\/u\/workspace,dst=\/workspace,readonly/);
  assert.match(s, /--group-add 2468/);
  assert.match(s, /--user 1000:1000/);
  assert.ok(!args.includes("-v"));
  const noWork = buildOneShotArgs({ name: "h", image: "img:1", snapDir: "/s", workDir: null, cmd: "true" });
  assert.ok(noWork.join(" ").includes("--tmpfs /workspace"));
});

test("一次性容器：bind 的來源不存在（還沒有快照）→ 當成沒有歷史，不是錯誤", async () => {
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stderr.emit("data", Buffer.from('docker: Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /mnt/t/b/users/u/.snapshots'));
      child.emit("close", 125);
    });
    return child;
  };
  const run = createOneShotRunner({ spawnImpl: fakeSpawn, image: "img:1", workspaceGid: null });
  const r = await run("true", { snapDir: "/mnt/t/b/users/u/.snapshots", workDir: null, timeoutMs: 1000 });
  assert.equal(r.missing, "snapshots");
  const h = createHostHistory({ mode: "oneshot", locate: async () => ({ snapDir: "/mnt/t/b/users/u/.snapshots", workDir: "/mnt/t/b/users/u/workspace" }), run });
  assert.deepEqual((await h.list(USER, { limit: 3 })).snapshots, []);
});

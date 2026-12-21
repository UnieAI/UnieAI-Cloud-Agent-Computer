/**
 * 授權資料夾裡的符號連結：分級規則看字串說「界內」，這裡在真的檔案系統上走一遍。
 * POSIX 的案例用真的暫存資料夾與真的 symlink；Windows 的路徑邏輯用注入的 fs。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyCommand } from "./shell-policy.mjs";
import { findSymlinkEscapes, describeSymlinkCheck } from "./symlink-escape.mjs";

const POSIX_ONLY = process.platform === "win32" ? "POSIX symlink fixtures (Windows needs admin/dev mode for symlinks; covered by the injected-fs cases)" : false;
const WINDOWS_ONLY = process.platform === "win32" ? false : "real NTFS junctions/symlinks only exist on Windows; the Windows path logic is covered below with an injected fs";

function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "symlink-escape-")));
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
  fs.mkdirSync(path.join(outside, "sub"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.ts"), "a");
  fs.writeFileSync(path.join(outside, "data.txt"), "s3cr3t");
  fs.writeFileSync(path.join(outside, "sub", "x"), "x");
  fs.symlinkSync(outside, path.join(root, "link"));                       // 指到界外的資料夾
  fs.symlinkSync(path.join(outside, "data.txt"), path.join(root, "src", "notes.txt")); // 指到界外的檔案
  fs.symlinkSync(path.join(root, "src"), path.join(root, "srclink"));     // 指到界內：要放行
  fs.symlinkSync(path.join(outside, "sub"), path.join(root, "src", "deep", "up")); // `up/..` 的上一層是 outside
  fs.symlinkSync(path.join(base, "nowhere"), path.join(root, "dangling"));
  return { base, root, outside };
}

const check = (cmd, root, extra = {}) => findSymlinkEscapes(cmd, { root, windows: false, ...extra });

test("前提：這些指令在字串上全是界內 → 分類器判 read_only", { skip: POSIX_ONLY }, () => {
  const { root } = fixture();
  for (const cmd of ["cat link/data.txt", "cat src/notes.txt", "ls link", "cat src/deep/up/../data.txt", "cat link/*", "head -n 3 src/*"]) {
    assert.equal(classifyCommand(cmd, { root }).verdict, "read_only", cmd);
  }
});

test("經由連結讀界外：資料夾連結、檔案連結、`--opt=` 的值", { skip: POSIX_ONLY }, async () => {
  const { root, outside } = fixture();
  const r1 = await check("cat link/data.txt", root);
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, "symlink_escape");
  assert.deepEqual(r1.escapes, [{ word: "link/data.txt", target: path.join(outside, "data.txt") }]);
  assert.match(describeSymlinkCheck(r1), /link\/data\.txt → /);

  const r2 = await check("cat src/notes.txt", root);
  assert.equal(r2.reason, "symlink_escape");
  assert.equal(r2.escapes[0].word, "src/notes.txt");

  assert.equal((await check("ls link", root)).reason, "symlink_escape");
  assert.equal((await check("grep --file=link/data.txt src/a.ts", root)).reason, "symlink_escape");
  assert.equal((await check("cat < link/data.txt", root)).reason, "symlink_escape");
  // 引號拆開再接起來的字也照還原後的值查
  assert.equal((await check(`cat "li"nk/data.txt`, root)).reason, "symlink_escape");
  // 不存在的尾巴：`link/nope` 還是在界外
  assert.equal((await check("cat link/nope/more", root)).reason, "symlink_escape");
});

test("`連結/..` 走的是目標的上一層，不是字串收斂的結果", { skip: POSIX_ONLY }, async () => {
  const { root } = fixture();
  const r = await check("cat src/deep/up/../data.txt", root);
  assert.equal(r.reason, "symlink_escape");
});

test("相對路徑照指令的 cwd 算", { skip: POSIX_ONLY }, async () => {
  const { root } = fixture();
  // 從 src 跑：`notes.txt` 就是那個指到界外的檔案連結
  assert.equal((await check("cat notes.txt", root, { cwd: path.join(root, "src") })).reason, "symlink_escape");
  // 從 root 跑：`notes.txt` 不存在 → 界內
  assert.deepEqual(await check("cat notes.txt", root), { ok: true });
});

test("glob：展開後碰到的連結也算", { skip: POSIX_ONLY }, async () => {
  const { root } = fixture();
  assert.equal((await check("cat link/*", root)).reason, "symlink_escape");
  assert.equal((await check("head -n 3 src/*", root)).reason, "symlink_escape"); // src/notes.txt
  assert.equal((await check("ls *", root)).reason, "symlink_escape"); // root/link
  assert.deepEqual(await check("cat src/*.ts", root), { ok: true }); // 只有 a.ts
});

test("界內的連結、一般指令、/dev/null、斷掉的連結：照舊不問", { skip: POSIX_ONLY }, async () => {
  const { root } = fixture();
  for (const cmd of [
    "ls", "ls -la", "git status", "cat srclink/a.ts", "cat src/a.ts 2>/dev/null", "rg foo src",
    "cat dangling", `cat ${path.join(root, "src", "a.ts")}`, "ls srclink/*.ts", "cat src/deep/../a.ts",
  ]) {
    assert.deepEqual(await check(cmd, root), { ok: true }, cmd);
  }
});

test("授權資料夾本身是符號連結（macOS 的 /tmp → /private/tmp）時，界內照樣界內", { skip: POSIX_ONLY }, async () => {
  const { base, root } = fixture();
  const alias = path.join(base, "root-alias");
  fs.symlinkSync(root, alias);
  assert.deepEqual(await check("cat src/a.ts", alias), { ok: true });
  assert.deepEqual(await check(`cat ${path.join(alias, "src", "a.ts")}`, alias), { ok: true });
  assert.equal((await check("cat link/data.txt", alias)).reason, "symlink_escape");
});

test("證明不了就要核准：查詢出錯、超過上限、逾時、資料夾不在", async () => {
  const root = "/r";
  const okFs = { realpath: async (p) => p, readdir: async () => [] };
  // EACCES 不是 ENOENT —— 不知道那是什麼，不放行
  const denied = { realpath: async (p) => { if (p === "/r/x") throw Object.assign(new Error("no"), { code: "EACCES" }); return p; }, readdir: async () => [] };
  assert.equal((await findSymlinkEscapes("cat x", { root, windows: false, fs: denied })).reason, "unverifiable");
  // 查詢次數上限
  const many = "cat " + Array.from({ length: 10 }, (_, i) => `d${i}/a/b/c`).join(" ");
  const r = await findSymlinkEscapes(many, { root, windows: false, fs: okFs, limits: { maxLookups: 5 } });
  assert.equal(r.reason, "unverifiable");
  assert.match(describeSymlinkCheck(r), /無法確認/);
  // 候選字上限
  assert.equal((await findSymlinkEscapes("cat a b c d", { root, windows: false, fs: okFs, limits: { maxCandidates: 2 } })).reason, "unverifiable");
  // 逾時：一個永遠不回的 realpath（網路磁碟）
  const hang = { realpath: (p) => (p === "/r/slow" ? new Promise(() => {}) : p), readdir: async () => [] };
  const t0 = Date.now();
  const slow = await findSymlinkEscapes("cat slow", { root, windows: false, fs: hang, limits: { timeoutMs: 50 } });
  assert.equal(slow.reason, "unverifiable");
  assert.ok(Date.now() - t0 < 1000);
  // glob 的目錄太大
  const big = { realpath: async (p) => p, readdir: async () => Array.from({ length: 50 }, (_, i) => ({ name: `f${i}`, link: false })) };
  assert.equal((await findSymlinkEscapes("cat *", { root, windows: false, fs: big, limits: { maxDirEntries: 10 } })).reason, "unverifiable");
  // 授權資料夾不見了
  const gone = { realpath: async () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); }, readdir: async () => [] };
  assert.equal((await findSymlinkEscapes("ls", { root, windows: false, fs: gone })).reason, "unverifiable");
  // 引號沒收尾
  assert.equal((await findSymlinkEscapes("cat 'x", { root, windows: false, fs: okFs })).reason, "unverifiable");
});

// ── Windows：路徑邏輯用注入的 fs（大小寫不分、反斜線、磁碟機代號、junction、\\?\ 前綴）──

/** 一個假的 Windows 檔案系統：`links` 是「真路徑（小寫比對）→ 目標」。 */
function winFs({ links = {}, dirs = {}, exists = [] }) {
  const lower = (p) => p.toLowerCase();
  const L = Object.fromEntries(Object.entries(links).map(([k, v]) => [lower(k), v]));
  const E = new Set(exists.map(lower));
  return {
    calls: [],
    async realpath(p) {
      this.calls.push(p);
      const n = path.win32.normalize(p);
      // 逐段解析：前綴命中連結就換成目標
      const parts = n.split("\\");
      let cur = parts[0] + "\\";
      for (const seg of parts.slice(1).filter(Boolean)) {
        cur = path.win32.join(cur, seg);
        const t = L[lower(cur)];
        if (t) cur = t;
        else if (!E.has(lower(cur))) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return `\\\\?\\${cur}`; // 測 \\?\ 前綴會被剝掉
    },
    async readdir(p) {
      const d = dirs[lower(path.win32.normalize(p))];
      if (!d) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return d;
    },
  };
}

const WIN_ROOT = "C:\\Users\\a\\proj";
const winBase = {
  exists: ["C:\\Users", "C:\\Users\\a", WIN_ROOT, `${WIN_ROOT}\\src`, `${WIN_ROOT}\\src\\a.ts`, "C:\\Users\\a\\.ssh", "C:\\Users\\a\\.ssh\\id_rsa", "D:\\data", "D:\\data\\x.txt"],
  links: {
    [`${WIN_ROOT}\\keys`]: "C:\\Users\\a\\.ssh",      // junction 到 ~/.ssh
    [`${WIN_ROOT}\\data`]: "D:\\data",                  // 到別的磁碟機
    [`${WIN_ROOT}\\inner`]: `${WIN_ROOT}\\src`,         // 界內
  },
  dirs: {
    [WIN_ROOT.toLowerCase()]: [{ name: "keys", link: true }, { name: "src", link: false }, { name: "inner", link: true }],
    [`${WIN_ROOT}\\src`.toLowerCase()]: [{ name: "a.ts", link: false }],
  },
};
const wcheck = (cmd, extra = {}) => findSymlinkEscapes(cmd, { root: WIN_ROOT, windows: true, fs: winFs(winBase), ...extra });

test("Windows（注入 fs）：junction／symlink 指到界外要問，反斜線與正斜線都認", async () => {
  for (const cmd of ["cat keys\\id_rsa", "Get-Content keys/id_rsa", "type .\\keys\\id_rsa", "cat data\\x.txt", "Get-Content -Path:keys\\id_rsa"]) {
    const r = await wcheck(cmd);
    assert.equal(r.reason, "symlink_escape", cmd);
  }
  const r = await wcheck("cat keys\\id_rsa");
  assert.equal(r.escapes[0].target, "C:\\Users\\a\\.ssh\\id_rsa"); // \\?\ 前綴剝掉了
});

test("Windows（注入 fs）：大小寫不分、絕對路徑、界內連結照舊不問", async () => {
  for (const cmd of ["cat src\\a.ts", "cat SRC\\A.TS", "cat inner\\a.ts", `cat ${WIN_ROOT}\\src\\a.ts`, `cat c:\\users\\A\\PROJ\\src\\a.ts`, "dir", "cat nope\\x"]) {
    assert.deepEqual(await wcheck(cmd), { ok: true }, cmd);
  }
  assert.equal((await wcheck(`cat ${WIN_ROOT}\\keys\\id_rsa`)).reason, "symlink_escape");
  assert.equal((await wcheck("cat c:/users/a/proj/KEYS/id_rsa")).reason, "symlink_escape");
});

test("Windows（注入 fs）：`連結\\..` 與 glob", async () => {
  assert.equal((await wcheck("cat keys\\..\\x")).reason, "symlink_escape"); // C:\Users\a\x
  assert.equal((await wcheck("cat *")).reason, "symlink_escape");           // 展開到 keys
  assert.deepEqual(await wcheck("cat src\\*"), { ok: true });
  assert.deepEqual(await wcheck("cat inner\\..\\src\\a.ts"), { ok: true }); // inner→src，上一層是 root
});

test("真的 Windows junction", { skip: WINDOWS_ONLY }, async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "symlink-escape-win-")));
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "s.txt"), "s");
  fs.symlinkSync(outside, path.join(root, "j"), "junction");
  const r = await findSymlinkEscapes("Get-Content j\\s.txt", { root });
  assert.equal(r.reason, "symlink_escape");
});

// ── 第二輪驗收（2026-11-12）：Windows 引號裡的萬用字元、回溯式 RegExp、逾時、遞迴跟連結 ──

test("Windows：引號裡的萬用字元 PowerShell 照樣展開 → 分類器要問，walk 也當 glob 查", async () => {
  const fsW = winFs({
    ...winBase,
    exists: [...winBase.exists, "C:\\Users\\a\\.ssh\\dat"],
    dirs: { ...winBase.dirs, ["C:\\Users\\a\\.ssh".toLowerCase()]: [{ name: "dat", link: false }, { name: "id_rsa", link: false }] },
  });
  for (const cmd of [`type "k*\\dat"`, `cat "k?ys\\dat"`, "type 'k[e]ys/dat'", `ls "k*\\*"`]) {
    assert.equal(classifyCommand(cmd, { root: WIN_ROOT }).verdict, "needs_approval", `classify ${cmd}`);
    const r = await findSymlinkEscapes(cmd, { root: WIN_ROOT, windows: true, fs: fsW });
    assert.equal(r.reason, "symlink_escape", `walk ${cmd}`);
  }
  // 沒有萬用字元的引號字串照舊是字面值
  assert.deepEqual(await findSymlinkEscapes(`cat "src\\a.ts"`, { root: WIN_ROOT, windows: true, fs: fsW }), { ok: true });
});

test("glob 比對是線性時間：`*a*a*a*a*a*a*b` 對長檔名不會卡住事件迴圈", async () => {
  const long60 = "a".repeat(60);
  const long100 = "a".repeat(100);
  const names = [long60, long100, "x".repeat(30), ...Array.from({ length: 1990 }, (_, i) => `${"a".repeat(80)}${i}`)];
  const fsBig = { realpath: async (p) => p, readdir: async () => names.map((name) => ({ name, link: false })) };
  for (const pat of ["*a*a*a*a*a*a*b", "*a*a*a*a*a*a*a*a*b", "*a*a*a*a*a*a*a*a*a*a*a*a*a*b", "*".repeat(40) + "b"]) {
    const t0 = Date.now();
    const r = await findSymlinkEscapes(`cat ${pat}`, { root: "/r", windows: false, fs: fsBig });
    const ms = Date.now() - t0;
    assert.ok(ms < 1000, `${pat} 花了 ${ms} ms`);
    assert.deepEqual(r, { ok: true }, pat); // 沒有一個名字以 b 結尾 —— 正確的答案，而且是在時限內得到的
  }
});

test("globMatch：*、?、[...]、[!...]、`]` 開頭、沒收尾的 [、不分大小寫", async () => {
  const { globMatch } = await import("./symlink-walk.mjs");
  const yes = [["*", "x"], ["*", ".hidden"], ["a*b", "ab"], ["a*b", "aXYZb"], ["a?c", "abc"], ["[ab]x", "bx"], ["[a-c]x", "Bx"],
    ["[!a]x", "zx"], ["[]]x", "]x"], ["a[", "a["], ["L*", "link"], ["*.TS", "a.ts"], ["*a*a*b", "aaab"], ["[[:alpha:]]", "q"]];
  const no = [["a*b", "abc"], ["a?c", "ac"], ["[ab]x", "cx"], ["*.ts", "a.tsx"], ["a", "ab"], ["*a*a*a*b", "a".repeat(200)]];
  for (const [p, n] of yes) assert.equal(globMatch(p, n), true, `${p} ~ ${n}`);
  for (const [p, n] of no) assert.equal(globMatch(p, n), false, `${p} !~ ${n}`);
});

test("逾時在 walk 裡面也檢查：時間到了一律要核准，不會回 ok:true", async () => {
  // 檔案系統每次都秒回，但時鐘每被問一次就往前跳 —— 同步的比對迴圈裡 setTimeout 發不出來，只有 walk 自己看得到。
  let t = 0;
  const now = () => (t += 100);
  const fsFast = { realpath: (p) => p, readdir: () => Array.from({ length: 50 }, (_, i) => ({ name: `f${i}`, link: false })) };
  const r = await findSymlinkEscapes("cat * */x", { root: "/r", windows: false, fs: fsFast, now, limits: { timeoutMs: 1000 } });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "unverifiable");
  assert.match(r.detail, /超過 1000 ms/);
});

test("`**`（globstar 往下走好幾層）證明不了 → 要核准", async () => {
  const okFs = { realpath: async (p) => p, readdir: async () => [{ name: "a", link: false }] };
  const r = await findSymlinkEscapes("cat **/x", { root: "/r", windows: false, fs: okFs });
  assert.equal(r.reason, "unverifiable");
});

test("cwd 本身在授權資料夾外面 → 證明不了", async () => {
  const okFs = { realpath: async (p) => p, readdir: async () => [] };
  const r = await findSymlinkEscapes("cat x", { root: "/r", cwd: "/elsewhere", windows: false, fs: okFs });
  assert.equal(r.reason, "unverifiable");
});

test("使用者的 shell 開了 nocaseglob：`L*` 一樣查到 `link`", { skip: POSIX_ONLY }, async () => {
  const { root } = fixture();
  assert.equal((await check("cat L*/data.txt", root)).reason, "symlink_escape");
});

test("檔案系統報不出型別的項目當成連結去 realpath（不是一般檔案）", { skip: POSIX_ONLY }, async () => {
  const { nodeSymlinkFs } = await import("./symlink-walk.mjs");
  const net = await import("node:net");
  const { root } = fixture();
  const sock = path.join(root, "s.sock");
  const server = net.createServer();
  await new Promise((r) => server.listen(sock, r));
  try {
    const entries = await nodeSymlinkFs.readdir(root);
    assert.equal(entries.find((e) => e.name === "s.sock")?.link, true);   // 不是檔案也不是資料夾 → 當連結
    assert.equal(entries.find((e) => e.name === "link")?.link, true);
    assert.equal(entries.find((e) => e.name === "src")?.link, false);
  } finally {
    server.close();
  }
});

test("遞迴時跟著連結走的旗標：分類器直接判要問（字面檢查走不完整棵樹）", { skip: POSIX_ONLY }, () => {
  const { root } = fixture();
  for (const cmd of ["grep -R D .", "grep -R D", "rg --follow D", "rg -L D", "ls -RL .", "du -L .", "tree -l", "find -L . -name x"]) {
    const v = classifyCommand(cmd, { root });
    assert.equal(v.verdict, "needs_approval", cmd);
    assert.match(v.risk, /符號連結/, cmd);
  }
  for (const cmd of ["grep -rn D src", "rg D src", "find . -name x", "du -sh src", "ls -R src"]) {
    assert.equal(classifyCommand(cmd, { root }).verdict, "read_only", cmd);
  }
});

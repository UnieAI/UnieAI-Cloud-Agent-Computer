/**
 * 授權資料夾要綁得住 bash，不只綁得住檔案工具。
 *
 * 實測發現的洞：分級規則看的是**動詞**不是路徑。`cat` 在唯讀允許清單裡，
 * 所以 `cat ~/.ssh/id_rsa` 自動放行 —— 不問核准，也不看路徑在不在授權資料夾裡。
 * 同一個檔案走 readFile 會被 containPath 擋掉。使用者選那個資料夾是為了劃界，
 * 而界只劃到一半。
 *
 * 這個檢查是**啟發式**，而且刻意只做一個方向：把自動放行降級成問一次。
 * 漏看一個路徑 → 回到原本的行為；誤判一個 → 多按一次同意。
 * 兩邊都不會比現狀糟。用它來放行才是危險的，所以沒有那條路。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyCommand, escapesRoot, unprovableInsideRoot } from "./shell-policy.mjs";
import { ROOT_CASES } from "./shell-policy-root-cases.mjs";

const ROOT = "/home/dev/work";

test("唯讀動詞讀界外，要問過人", () => {
  // 這幾條刻意**不含憑證形狀**：它們驗的是「路徑出了授權資料夾」那條規則。
  // 憑證那條（2026-09-11 加的）會先命中，訊息不一樣，兩條各自有自己的測試。
  for (const cmd of [
    "cat /etc/passwd",
    "cat ../機密/筆記.txt",
    "head /home/dev/機密/x",
    "grep -rn TODO /home/other/proj",
  ]) {
    const v = classifyCommand(cmd, { root: ROOT });
    assert.equal(v.verdict, "needs_approval", `${cmd} 竟然自動放行`);
    assert.match(v.risk, /授權資料夾外面/);
  }
});

/**
 * 憑證形狀不需要路徑解析得開。
 *
 * 上面那條要先把 token 變成絕對路徑，而 `$HOME/.npmrc`、`cd ~ && cat .aws/…`
 * 解不開 —— 解不開就照原本分級走，而 `cat` 在唯讀清單裡，所以自動放行。
 * 2026-09-11 的資安審查實測到的就是這個。
 */
test("看起來像憑證的東西，路徑解不開也要問", () => {
  for (const cmd of [
    "cat $HOME/.npmrc",
    "cat $HOME/.config/service/credentials",
    "cat ~/.ssh/id_rsa",
    "cd ~ && cat .aws/credentials",
    "grep -r token .env",
  ]) {
    const v = classifyCommand(cmd, { root: ROOT });
    assert.equal(v.verdict, "needs_approval", `${cmd} 竟然自動放行`);
    assert.match(v.risk, /憑證/);
  }
});

test("憑證那條只降級不升級 —— 一般的唯讀指令不能被它掃到", () => {
  for (const cmd of ["ls -la", "cat README.md", "grep -rn TODO ./src", "cat src/index.ts"]) {
    assert.equal(classifyCommand(cmd, { root: ROOT }).verdict, "read_only", `${cmd} 被誤判了`);
  }
});

test("在授權資料夾裡的唯讀指令照樣不問 —— 不然每一步都要點一次", () => {
  for (const cmd of [
    "ls -la",
    "cat README.md",
    "cat /home/dev/work/src/index.ts",
    "grep -rn TODO ./src",
    "cat ./a/../b.txt",
  ]) {
    assert.equal(classifyCommand(cmd, { root: ROOT }).verdict, "read_only", `${cmd} 被多問了`);
  }
});

test("沒給 root 就跟以前一樣 —— 不能因為漏傳參數就把所有東西擋掉", () => {
  assert.equal(classifyCommand("cat /etc/passwd").verdict, "read_only");
});

test("會寫的指令本來就要問，這個改動不影響它們", () => {
  assert.equal(classifyCommand("rm -rf build", { root: ROOT }).verdict, "needs_approval");
  assert.equal(classifyCommand("echo x > a.txt", { root: ROOT }).verdict, "needs_approval");
});

test("硬性拒絕的還是拒絕，不會被降級成「問一下」", () => {
  const v = classifyCommand("rm -rf /", { root: ROOT });
  assert.equal(v.verdict, "denied");
});

test("escapesRoot：只在看得懂的時候說出界", () => {
  assert.equal(escapesRoot("/etc/passwd", ROOT), true);
  assert.equal(escapesRoot("~", ROOT), true);
  assert.equal(escapesRoot("~/x", ROOT), true);
  assert.equal(escapesRoot("../x", ROOT), true);
  assert.equal(escapesRoot("a/../../x", ROOT), true);
  assert.equal(escapesRoot("/home/dev/work/x", ROOT), false);
  assert.equal(escapesRoot("src/a.ts", ROOT), false);
  assert.equal(escapesRoot("a/../b", ROOT), false);
  // 前綴一樣但不是同一個資料夾
  assert.equal(escapesRoot("/home/dev/work-其他/x", ROOT), true);
  // 看不懂的一律當成沒出界（最壞回到現狀）
  assert.equal(escapesRoot("x", ROOT), false);
  // 2026-11-12 驗收：變數展開證明不了在界內 —— 以前這裡釘的是 false，於是 `cat $HOME/…` 不問就跑。
  assert.equal(escapesRoot("$HOME/.ssh/id_rsa", ROOT), true);
  assert.equal(escapesRoot("$PWD/..", ROOT), true);
  assert.equal(escapesRoot("$env:USERPROFILE\\x", ROOT), true);
})

test("2026-11-12 驗收：有授權資料夾時，用變數的唯讀指令要問", () => {
  for (const cmd of [
    "cat $HOME/Documents/tax.txt",
    "ls $HOME",
    "cat $HOME/.bash_history",
    "grep -r token $HOME/Library",
    "cat $USER",
    "ls $PWD/..",
    'cat "$HOME/notes.txt"',
  ]) {
    const v = classifyCommand(cmd, { root: ROOT });
    assert.equal(v.verdict, "needs_approval", `${cmd} → ${v.verdict}`);
    assert.ok(v.risk, `${cmd}：卡片上要說得出理由`);
  }
  // 單引號不展開、`$1` 與行尾 `$` 不是變數：這些不該多問。
  for (const cmd of ["grep '$HOME' src/a.ts", "grep 'foo$' src/a.ts", "grep -n 'x$1' src/a.ts"]) {
    assert.equal(classifyCommand(cmd, { root: ROOT }).verdict, "read_only", cmd);
  }
  // 沒有授權資料夾時照原本的分級（不是這條規則的範圍）。
  assert.equal(classifyCommand("ls $HOME").verdict, "read_only");
});

test("2026-11-12 驗收：Windows 授權資料夾 —— 磁碟機代號與反斜線路徑會被比對", () => {
  const WIN = "C:/Users/a/proj";
  for (const cmd of [
    "cat C:\\Users\\a\\Documents\\x.txt",
    "cat C:/Users/a/Documents/x.txt",
    "type C:\\x.txt",
    "cat D:\\data\\x.txt",
    "cat ..\\..\\secret.txt",
    "cat \\\\server\\share\\x.txt",
    "cat $env:USERPROFILE\\x.txt",
  ]) {
    const v = classifyCommand(cmd, { root: WIN });
    assert.equal(v.verdict, "needs_approval", `${cmd} → ${v.verdict}`);
  }
  for (const cmd of [
    "cat C:\\Users\\a\\proj\\README.md",
    "cat c:/users/A/PROJ/src/a.ts",
    "cat src\\a.ts",
    "cat src/a.ts",
  ]) {
    assert.equal(classifyCommand(cmd, { root: WIN }).verdict, "read_only", cmd);
  }
  // 反斜線的 root 也一樣
  assert.equal(escapesRoot("C:\\Users\\a\\proj\\x", "C:\\Users\\a\\proj"), false);
  assert.equal(escapesRoot("C:\\Users\\a\\proj-2\\x", "C:\\Users\\a\\proj"), true);
  // POSIX 授權資料夾碰到磁碟機路徑：當界外
  assert.equal(escapesRoot("C:\\x", ROOT), true);
});

test("2026-11-12 第二輪：雙引號裡的 ' 不是單引號，裡外的 $VAR 都要問", () => {
  const P = "/Users/a/proj";
  for (const cmd of [
    `ls "it's" $HOME "it's"`,
    `echo "'" && ls $HOME && echo "'"`,
    `cat "x'" $HISTFILE "'"`,
    `cat "it's $HOME"`,
    `echo \\' $HOME \\'`,
    `cat "x\\" '$HOME' "`,
    `cat "x\\" "'$HOME'"`,
    `cat \\$HOME`,
    `cat “'” $HOME “'”`,
    `cat 'unterminated $HOME`,
    `cat $PROFILE`,
    `cat "$env:USERPROFILE\\x"`,
    `ls ..`,
  ]) {
    const v = classifyCommand(cmd, { root: P });
    assert.equal(v.verdict, "needs_approval", `${cmd} → ${v.verdict}`);
    assert.ok(v.risk, cmd);
  }
  for (const cmd of [`grep '$HOME' src/a.ts`, `grep 'a "$HOME" b' src/a.ts`, `git show HEAD:src/a.ts`]) {
    assert.equal(classifyCommand(cmd, { root: P }).verdict, "read_only", cmd);
  }
});

test("2026-11-12 第二輪：Windows 的 provider 路徑、磁碟機相對路徑、UNC、~、%VAR% 都當界外", () => {
  const WIN = "C:/Users/a/proj";
  for (const [root, cmd] of [
    [WIN, "cat FileSystem::C:\\Users\\a\\Documents\\x.txt"],
    [WIN, "cat Microsoft.PowerShell.Core\\FileSystem::C:\\x.txt"],
    ["D:/work/proj", "type C:Users\\a\\Documents\\x.txt"],
    [WIN, "ls C:"],
    [WIN, "cat \\\\?\\C:\\x.txt"],
    [WIN, "cat //server/share/x.txt"],
    [WIN, "cat ~\\x.txt"],
    [WIN, "cat %USERPROFILE%\\x.txt"],
    [WIN, "cat env:USERPROFILE"],
    [WIN, "cat \\Users\\a\\x.txt"],
  ]) {
    const v = classifyCommand(cmd, { root });
    assert.equal(v.verdict, "needs_approval", `${root} ${cmd} → ${v.verdict}`);
  }
  assert.equal(escapesRoot("FileSystem::C:\\Users\\a\\proj\\x", WIN), true);
  assert.equal(escapesRoot("C:x.txt", WIN), true);
  assert.equal(escapesRoot("C:\\Users\\a\\proj\\x", WIN), false);
});

/**
 * 2026-11-12 第三輪：「每個字都要證明得出在界內」。判定表與引擎那份共用
 * （shell-policy-root-cases.mjs），這裡跑 daemon 這份。
 */
test("2026-11-12 第三輪：共用判定表 —— -Name:value、~ 開頭、引號接起來、大括號、glob、指令替換", () => {
  const wrong = [];
  for (const [root, cmd, want] of ROOT_CASES) {
    const v = classifyCommand(cmd, { root });
    if (v.verdict !== want) wrong.push(`root=${root} ${cmd} → ${v.verdict}（預期 ${want}）`);
    if (want === "needs_approval" && !v.risk) wrong.push(`${cmd}：卡片上沒有理由`);
  }
  assert.deepEqual(wrong, []);
});

test("unprovableInsideRoot：把證明不了的字原樣列出來（給卡片）", () => {
  assert.deepEqual(unprovableInsideRoot(`cat .""./x src/a.ts`, "/Users/a/proj"), [`.""./x`]);
  assert.deepEqual(unprovableInsideRoot("cat -Path:C:\\x.txt src\\a.ts", "C:/Users/a/proj"), ["-Path:C:\\x.txt"]);
  assert.deepEqual(unprovableInsideRoot("cat 'unterminated", "/Users/a/proj"), ["（引號沒收尾）"]);
  assert.deepEqual(unprovableInsideRoot("cat /etc/hosts", ""), []);
  const v = classifyCommand("ls ~+/..", { root: "/Users/a/proj" });
  assert.match(v.risk, /~\+\/\.\./);
});

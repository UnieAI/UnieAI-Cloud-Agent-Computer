/**
 * shell-policy.mjs — the three questions the daemon asks about a command,
 * shared with the app so both sides give the same answer.
 *
 *   1. isReadOnlyCommand — may it run without asking?  (allow-list, every
 *      segment must pass; ported verbatim from lib/agent-code/permission-gate.ts)
 *   2. bashDestructiveRisk — what should the approval card warn about?
 *      (ported verbatim from lib/agent-code/coding-tools-core.ts)
 *   3. isHardDenied — is it refused even with approval? (a guardrail against
 *      catastrophic one-liners slipping through an over-eager click)
 *
 * The app re-exports 1 and 2 from their historical modules, so there is one
 * implementation, not two that drift (see the "同一條規則兩份實作" lesson).
 */

export const READ_ONLY_COMMANDS = new Set([
  "ls", "cat", "head", "tail", "wc", "stat", "file", "pwd",
  "echo", "printf", "date", "which", "whereis", "type", "du", "df", "tree",
  "sort", "uniq", "cut", "tr", "column", "basename", "dirname", "realpath",
  "grep", "egrep", "fgrep", "rg", "ag", "find", "fd", "diff", "cmp", "md5sum",
  "sha1sum", "sha256sum", "jq", "yq", "xxd", "od", "strings", "env", "id",
  "uname", "hostname", "ps", "top", "free", "uptime", "node", "python3",
  "whoami", "groups", "locale", "tty", "readlink", "sleep",
  // `sed` 不在這裡（2026-11-12 驗收）：`e` 指令與 `s///e` 旗標會執行任意 shell 指令，
  // `r`／`R` 會讀執行時才知道的檔名。沒有「安全的 sed」可以只看字串判斷，一律要核准。
  // 只有 `--version` 會過（見 ARGUMENT_GUARDS 裡同名的守門）。列在這裡只是
  // 讓守門有機會被問到 —— 沒有守門的話這一整排都是危險的。
  // 同樣只有 `--version` 會過（見 ARGUMENT_GUARDS 的同名守門）。
  "curl", "wget", "apt-get", "apt", "apk", "yum", "dnf", "brew",
  "npm", "npx", "pnpm", "yarn", "corepack", "bun", "deno",
  "pip", "pip3", "go", "cargo", "rustc", "java", "docker",
]);

/**
 * Anything that sends output somewhere — a write by another name.
 *
 * Any `>` at all. The previous form excused a redirect preceded by a digit,
 * which made `ls 1> out.txt` and `ls 2>&1 > out.txt` read as read-only.
 *
 * Applied to the command AFTER {@link stripHarmlessRedirects} — see there for
 * why, and for the two forms that are stripped.
 */
export const WRITES_VIA_SHELL = />|(\||;|&&)\s*(tee|dd|sponge)\b/;

/**
 * Redirections that write nothing, removed before the write test.
 *
 * **Why this exists.** "Any `>` is a write" is right about files and wrong
 * about two forms that create nothing and change nothing:
 *
 *   · `2>&1`, `1>&2`, `>&2` — duplicating a file descriptor onto another.
 *   · `2>/dev/null`, `&>/dev/null`, `>>/dev/null` — the bit bucket.
 *
 * Treating those as writes is what turned the approval card into a flood. Every
 * command a model runs to LOOK at something carries one: measured on the real
 * classifier 2026-09-06, `which git` auto-allowed while `which git 2>&1` asked,
 * and the same for `ls -la`, `node --version`, `uname -a`, `git status`. The
 * daemon's own audit for one session showed ~70 refusals of exactly this shape,
 * and a user facing seventy cards stops reading them — which is worse for
 * safety than the thing this rule was protecting.
 *
 * **The invariant is unchanged: anything that can reach a real path is still a
 * write.** Only these two forms are removed, and a leftover `>` after the strip
 * still ends the question. `>/dev/stdout`-style targets are deliberately NOT
 * excused — /dev/null is the one target that provably discards.
 */
const HARMLESS_REDIRECTS = [
  // fd duplication: `2>&1`, `1>&2`, `>&2`
  // 後界是 shell 的分隔符，不只是空白：`which git 2>&1; git --version` 裡的
  // 第一個 `2>&1` 後面接的是 `;`，只認空白的話它不會被剝掉，留下的 `>` 就又
  // 被判成寫檔 —— 每一段各自放行、串起來卻要核准（2026-09-06 量到）。
  /(?:^|\s)\d?>&\d(?=[\s;&|)]|$)/g,
  // the bit bucket, with or without a leading fd / `&`, `>` or `>>`, space optional
  /(?:^|\s)(?:\d|&)?>>?\s*\/dev\/null(?=[\s;&|)]|$)/g,
];

/** Remove the redirections above so the write test judges what is left. */
function stripHarmlessRedirects(cmd) {
  let out = String(cmd ?? "");
  for (const re of HARMLESS_REDIRECTS) out = out.replace(re, " ");
  return out;
}

/**
 * Shell syntax this classifier does not attempt to understand. Seeing any of it
 * ends the question: the command needs approval.
 *
 * This is the fix for the whole family of bypasses found on 2026-09-01. The old
 * splitter knew `;`, `&&`, `||` and `|`, so `ls\nrm -rf build` and
 * `ls & rm -rf build` were judged by the word `ls`, and `echo $(rm -rf build)`
 * was judged by `echo` — the payload was never anything's first word.
 *
 * Parsing these properly would mean writing a shell. Refusing them costs a
 * click; getting them wrong costs the user's files.
 */
const UNPARSEABLE = [
  ["\n", "換行"],
  ["\r", "換行"],
  ["$(", "指令替換"],
  ["`", "指令替換"],
  ["<(", "行程替換"],
  [">(", "行程替換"],
  ["${", "參數展開"],
];

/**
 * A lone `&` (background / separator), but not `&&`.
 *
 * **`>&` and `&>` are not separators.** `2>&1` and `&>/dev/null` are
 * redirections, and reading their `&` as "run in the background" is the second
 * half of the approval flood: it made `which git 2>&1` unparseable while
 * `which git` was fine. So those two are removed before the test — and only
 * those two, because the thing this guard exists for is real: `ls & rm -rf
 * build` must never be judged by the word `ls`.
 */
const REDIRECT_AMPERSAND = /\d?>&\d|&>>?/g;
const LONE_AMPERSAND = /(^|[^&])&([^&]|$)/;

function hasUnparseableSyntax(cmd) {
  for (const [token] of UNPARSEABLE) if (cmd.includes(token)) return true;
  return LONE_AMPERSAND.test(String(cmd).replace(REDIRECT_AMPERSAND, " "));
}

/**
 * Commands that run ANOTHER command. Their own name says nothing about what
 * happens, so `env rm -rf build` was read as `env`, which is on the allow-list.
 * There is no safe way to allow these: the payload is the argument.
 */
const RUNS_SOMETHING_ELSE = new Set([
  "env", "nohup", "time", "nice", "ionice", "sudo", "doas", "su", "xargs",
  "command", "exec", "eval", "source", ".", "watch", "timeout", "setsid",
  "stdbuf", "chroot", "unshare", "flatpak-spawn", "script", "expect",
]);

/**
 * Allow-listed commands that write when you read past the first word. Each
 * entry answers "is THIS invocation still read-only?" for one command.
 */
const ARGUMENT_GUARDS = {
  // -delete / -exec / -ok / -execdir / -okdir all run or remove.
  find: (seg) => !/\s-(delete|exec|execdir|ok|okdir|fls|fprint|fprintf|fputs)\b/.test(seg),
  fd: (seg) => !/\s(-x|-X|--exec|--exec-batch)\b/.test(seg),
  // `sed -i` edits in place.
  sed: (seg) => !/\s-[a-zA-Z]*i\b/.test(seg),
  // `sort -o` writes its output to a file.
  // `sort --files0-from` 讀的檔名是執行時才知道的，證明不了在界內。
  sort: (seg) => !/\s-o\b|\s--output\b|\s--files0-from\b|\s--files0|\s--compress-program|\s--compress/.test(seg),
  // 會**執行另一個程式**的選項（2026-11-12 驗收）：rg --pre 對每個檔案跑前處理程式、ag --pager
  // 把輸出交給任意指令。less／more 已經從自動放行拿掉（`+!指令`、`!` 會開 shell）。
  rg: (seg) => !/\s--pre\b|\s--pre=|\s--pre-glob\b|\s--search-zip\b|\s-z\b|\s-[A-Za-z]*z[A-Za-z]*\b/.test(seg),
  ag: (seg) => !/\s--pager\b|\s--pager=/.test(seg),
  // 讀「執行時才知道」的檔名清單。
  du: (seg) => !/\s--files0-from\b|\s--files0/.test(seg),
  wc: (seg) => !/\s--files0-from\b|\s--files0/.test(seg),
  // 寫檔的選項：tree -o 把輸出寫成檔案、yq -i 原地改、file -C 編譯 magic 檔。
  tree: (seg) => !/\s-o\b|\s-[A-Za-z]*o\b/.test(seg),
  yq: (seg) => !/\s-i\b|\s--inplace\b|\s-[A-Za-z]*i\b/.test(seg),
  file: (seg) => !/\s-C\b|\s--compile\b/.test(seg),
  // `uniq IN OUT` 會寫第二個檔案。
  uniq: (seg) => seg.trim().split(/\s+/).slice(1).filter((w) => !w.startsWith("-")).length < 2,
  // `-c` 依清單讀檔：讀哪些檔案是執行時才知道的。
  md5sum: (seg) => !/\s-c\b|\s--check\b|\s-[A-Za-z]*c\b/.test(seg),
  sha1sum: (seg) => !/\s-c\b|\s--check\b|\s-[A-Za-z]*c\b/.test(seg),
  sha256sum: (seg) => !/\s-c\b|\s--check\b|\s-[A-Za-z]*c\b/.test(seg),
  // `xxd -r` reverses a hex dump into bytes, normally into a file.
  xxd: (seg) => !/\s-r\b|\s--revert\b/.test(seg),
  od: () => true,
  // An interpreter is read-only ONLY when it is being asked its version and
  // nothing else. The old check accepted `-v` anywhere on the line, so
  // `python3 -c '<anything>' -v` passed.
  node: (seg) => isVersionQueryOnly(seg),
  python3: (seg) => isVersionQueryOnly(seg),
  python: (seg) => isVersionQueryOnly(seg),
  // 套件管理器：**只有**版本查詢。`isVersionQueryOnly` 要求整段剛好兩個字、
  // 第二個是版本旗標，所以 `npm install`、`npx <任何東西>`、`pnpm add` 一律
  // 落到需要核准 —— 那些會跑安裝腳本，本來就該問。
  //
  // 為什麼特地加它們：「你有哪個版本」是 agent 開工第一件事，稽核裡
  // `npm --version` / `npx --version` / `pnpm --version` / `corepack --version`
  // 一輪就出現四五次，每一次都是一張卡片。這是純粹的雜訊，而雜訊會讓使用者
  // 停止讀卡片 —— 那比這條規則本來要防的事更糟。
  // 「問工具自己的版本」永遠不是一個動作。這些指令本身會做事（curl 下載、
  // apt-get 安裝），所以只有 `--version` 那一種形式進得來 —— `isVersionQueryOnly`
  // 要求整段剛好兩個字。`curl <網址>`、`apt-get install` 一律還是要問。
  curl: (seg) => isVersionQueryOnly(seg),
  wget: (seg) => isVersionQueryOnly(seg),
  "apt-get": (seg) => isVersionQueryOnly(seg),
  apt: (seg) => isVersionQueryOnly(seg),
  apk: (seg) => isVersionQueryOnly(seg),
  yum: (seg) => isVersionQueryOnly(seg),
  dnf: (seg) => isVersionQueryOnly(seg),
  brew: (seg) => isVersionQueryOnly(seg),
  npm: (seg) => isVersionQueryOnly(seg),
  npx: (seg) => isVersionQueryOnly(seg),
  pnpm: (seg) => isVersionQueryOnly(seg),
  yarn: (seg) => isVersionQueryOnly(seg),
  corepack: (seg) => isVersionQueryOnly(seg),
  bun: (seg) => isVersionQueryOnly(seg),
  deno: (seg) => isVersionQueryOnly(seg),
  pip: (seg) => isVersionQueryOnly(seg),
  pip3: (seg) => isVersionQueryOnly(seg),
  // `go version` 與 `java -version` 是它們真正的拼法，共用的
  // `isVersionQueryOnly` 只認 `--version`/-v/-V。與其放寬那條共用規則
  //（那會連帶影響 node/python），不如給這兩個各自一條精確的。
  go: (seg) => /^go\s+(version|--version|-v)$/.test(seg.trim()),
  cargo: (seg) => isVersionQueryOnly(seg),
  rustc: (seg) => isVersionQueryOnly(seg),
  java: (seg) => /^java\s+(-version|--version)$/.test(seg.trim()),
  docker: (seg) => isVersionQueryOnly(seg),
};

/** `<interpreter> --version` (or -v / -V) and nothing besides. */
function isVersionQueryOnly(segment) {
  const words = segment.trim().split(/\s+/);
  return words.length === 2 && /^(-v|-V|--version)$/.test(words[1] ?? "");
}

/**
 * git subcommands that only read. Note what is NOT here any more: `branch`,
 * `tag` and `remote` are read-only only without their delete/rename flags, so
 * they are guarded below rather than listed.
 */
export const READ_ONLY_GIT = new Set([
  // `git --version` / `git version` 只印一行字，是 agent 最常做的探測之一。
  "version", "--version",
  "log", "status", "diff", "show", "blame", "describe", "rev-parse",
  "ls-files", "ls-tree", "cat-file", "shortlog", "branch", "tag", "remote",
]);

/** `git branch -D`, `git tag -d`, `git remote remove` … all mutate. */
const GIT_SUBCOMMAND_GUARDS = {
  branch: (rest) => !/\s-(d|D|m|M|c|C)\b|\s--(delete|move|copy|set-upstream|unset-upstream|edit-description)\b/.test(rest),
  tag: (rest) => !/\s-(d|f)\b|\s--(delete|force)\b/.test(rest) && !/^\s*tag\s+\S/.test(rest),
  remote: (rest) => /^\s*remote\s*(-v|--verbose|show|get-url)?\s*\S*\s*$/.test(rest),
};

function firstWord(segment) {
  return segment.trim().split(/\s+/)[0] ?? "";
}

/**
 * 引號裡的字遮掉（換成 `_`，長度不變），**只為了找分隔符**。
 *
 * 2026-11-24 白板實測：模型搜 `Rabi|rabi|rabbit`，DSH 的 grep 變成
 * `rg '--regexp=Rabi|rabi|rabbit' …`，舊的拆段不看引號，把正規式裡的 `|` 當管線，
 * `rabi`、`rabbit` 成了「未知指令」，唯讀搜尋於是停在核准卡上 6 分鐘。
 *
 * 只遮 shell **不會再解讀**的內容：單引號裡的一切；雙引號裡沒有 `$`、`` ` ``、`\`
 * 的內容（有的話照原樣留著，交給原本的檢查）。換行不遮。引號沒配對 → 原字串
 * 不遮（照舊拆、照舊多問）—— 失敗的方向永遠是多問一次。
 */
function maskQuoted(cmd) {
  const s = String(cmd ?? "");
  // With escaped delimiters, keep the original conservative checks and
  // splitting, including their existing scope and credential diagnostics.
  if (/\\["']/.test(s)) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") { out += s.slice(i, i + 2); i += 2; continue; }
    if (c === "'" || c === '"') {
      const end = s.indexOf(c, i + 1);
      if (end < 0) return s;
      const body = s.slice(i + 1, end);
      const opaque = c === '"' && /[$`\\]/.test(body);
      out += c + (opaque ? body : body.replace(/[^\n\r]/g, "_")) + c;
      i = end + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** 依 `;`、`&&`、`||`、`|` 拆段，引號裡的不算；回傳原字串的片段。 */
function splitSegments(cmd) {
  const s = String(cmd ?? "");
  const masked = maskQuoted(s);
  const parts = [];
  const re = /;|&&|\|\||\|/g;
  let last = 0;
  for (let m; (m = re.exec(masked)); ) {
    parts.push(s.slice(last, m.index));
    last = m.index + m[0].length;
  }
  parts.push(s.slice(last));
  return parts.filter((p) => p.trim());
}

/** 守門看的是 shell 交給程式的字：`'--pre=x'` 交出去的就是 `--pre=x`。 */
function unquoted(segment) {
  return String(segment).replace(/["']/g, "");
}

/**
 * Would this command leave the machine exactly as it found it?
 *
 * Fail closed. Anything this function does not fully understand — unknown
 * syntax, a command that runs another command, an argument it has no rule for —
 * is NOT read-only. A wrong "no" here costs one approval click. A wrong "yes"
 * runs on the user's disk without them ever seeing it.
 */
export function isReadOnlyCommand(raw) {
  const cmd = String(raw ?? "").trim();
  if (!cmd) return false;
  // `2>&1` and `2>/dev/null` write nothing — judge what is left after them.
  // The unparseable-syntax check keeps looking at the ORIGINAL string: the
  // strip must never be able to hide a construct that ends the question.
  if (WRITES_VIA_SHELL.test(stripHarmlessRedirects(maskQuoted(cmd)))) return false;
  if (hasUnparseableSyntax(maskQuoted(cmd))) return false;

  // 分段也看剝過的字串：重導向對參數守門一樣是雜訊。`node` 的守門是
  // `isVersionQueryOnly(seg)`，帶著 `2>&1` 的 `node --version 2>&1` 就過不了 ——
  // 同一個問題的第三種長相。剝掉的只有 `N>&M` 與 `>/dev/null`，塞不進任何酬載。
  const segments = splitSegments(stripHarmlessRedirects(cmd));
  if (!segments.length) return false;

  return segments.every((segment) => {
    const word = firstWord(segment);
    if (!word) return false;
    // A wrapper's own name tells us nothing about what it will run.
    if (RUNS_SOMETHING_ELSE.has(word)) return false;
    if (word === "git") {
      const rest = segment.trim().slice(3);
      const sub = firstWord(rest);
      if (!READ_ONLY_GIT.has(sub)) return false;
      const guard = GIT_SUBCOMMAND_GUARDS[sub];
      return guard ? guard(rest) && guard(unquoted(rest)) : true;
    }
    if (!READ_ONLY_COMMANDS.has(word)) return false;
    const guard = ARGUMENT_GUARDS[word];
    return guard ? guard(segment) && guard(unquoted(segment)) : true;
  });
}

/**
 * What should the approval card warn about? One sentence, or null.
 *
 * A non-null answer does two things downstream: the card shows the ⚠️ line, and
 * `approvalAllowsAlways` withholds "always allow". So a miss here means a
 * destructive command looks exactly like an ordinary write and can be waved
 * through for the rest of the conversation.
 *
 * Rabi Local runs on Windows too, where the model writes PowerShell or cmd:
 * `Remove-Item -Recurse -Force`, `rd /s /q`, `del /s`. Those have to be read the
 * same as `rm -rf`, and so do the git commands that throw away history
 * (force push, filter-branch, reset --hard, clean -f), which look the same in
 * every shell.
 *
 * Everything lives inside this one function on purpose: the engine keeps a
 * copy (`ava-engine/src/command-policy.mjs`, its image cannot import across
 * packages) and `policy-copies-agree.test.mjs` compares the two sources
 * byte-for-byte. Helpers outside the function would escape that check.
 */
export function bashDestructiveRisk(cmd) {
  const c = String(cmd ?? "").trim();
  if (!c) return null;

  const RECURSIVE_DELETE = "⚠️ Permanently deletes files/directories recursively — cannot be undone.";
  const DELETES_GIT_DIR = "⚠️ Deletes a .git folder — the project's whole version history is lost.";
  const DISK = "⚠️ Can wipe or overwrite a disk device — irreversible data loss.";
  const FORCE_PUSH = "⚠️ Force-push rewrites remote history and can destroy commits.";
  const REMOTE_DELETE = "⚠️ Deletes a branch or tag on the remote.";
  const REWRITE_HISTORY = "⚠️ Rewrites git history — commits can be lost for good.";
  const RESET_HARD = "⚠️ git reset --hard throws away uncommitted changes — cannot be undone.";
  const CLEAN = "⚠️ git clean deletes untracked files — they are not in git, so they cannot be restored.";
  const DISCARD = "⚠️ Discards uncommitted changes in the working tree — cannot be undone.";
  const BRANCH_FORCE_DELETE = "⚠️ Force-deletes a git branch even if it was never merged — its commits can be lost.";
  const DROP = "⚠️ Drops/truncates a database object — data is permanently lost.";
  const FORK_BOMB = "⚠️ Looks like a fork bomb — will exhaust the machine.";

  // Split on every separator any of bash, PowerShell or cmd understands. A pipe
  // is kept apart (see the Get-ChildItem rule) so `a | b` is two commands too.
  // Three cuts of the same command, all checked (a union — a cut can only ADD a warning):
  //   · as written (PR #89's rule);
  //   · a backslash-newline joined, since it is a line continuation (`rm -r \` ⏎ `x` is one command);
  //   · `$(…)`, `<(…)`, `>(…)` and backticks opened as commands of their own (`x=$(rm -rf /)`).
  // The last cut alone would lose `rm "$(pwd)/build" -r` (the flag lands in a segment without the verb),
  // so it is added to the others, never a replacement (batch 7.1 review of #89).
  const SEPARATORS = /\r?\n|;|&&|\|\||\||&/;
  const joined = c.replace(/\\\r?\n/g, " ");
  const cut = (text, re) => text.split(re).map((s) => s.trim()).filter(Boolean);
  const segments = [...new Set([
    ...cut(c, SEPARATORS),
    ...cut(joined, SEPARATORS),
    ...cut(joined, /\r?\n|;|&&|\|\||\||&|\$\(|[<>]\(|`/),
  ])];

  /** Words of one command, quotes peeled, so `"Remove-Item"` and `'.git'` read plainly. */
  const wordsOf = (segment) =>
    segment.split(/\s+/).map((w) => w.replace(/^[("'`{[]+|[)"'`}\],]+$/g, "")).filter(Boolean);

  // Every name PowerShell, cmd and POSIX shells use for "delete this".
  // (`rm`, `rmdir`, `rd`, `del`, `erase`, `ri` are all Remove-Item aliases in PowerShell.)
  const DELETE_VERBS = new Set(["rm", "rmdir", "rd", "del", "erase", "ri", "remove-item"]);
  const verbOf = (word) => word.replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();

  /** Index of the first delete verb in the words, skipping wrappers like `sudo` or `cmd /c`. */
  const deleteAt = (words) => words.findIndex((w) => DELETE_VERBS.has(verbOf(w)));

  const isRecursiveFlag = (word) => {
    const w = word
      .replace(/^(-[A-Za-z]+):.*$/, "$1") // PowerShell `-Recurse:$true`
      .replace(/^(-[A-Za-z]+)\$.*$/, "$1"); // a variable glued on: `-rf${IFS}/`, `-r$x`
    return /^--recursive$/i.test(w) ||
    /^-r(ecurse|ecurs|ecur|ecu|ec|e)?$/i.test(w) || // PowerShell accepts any unambiguous prefix of -Recurse
    /^-[fvidIR]*[rR][fvidIR]*$/.test(w) || // POSIX bundles: -rf, -fr, -Rf, -vrf
    /^\/s$/i.test(w); // cmd: rd /s, del /s
  };

  const isGitDir = (w) => /(^|[\\/])\.git[\\/]?$/i.test(w.replace(/^-\w+:/, ""));

  for (const segment of segments) {
    const words = wordsOf(segment);
    // `find … -delete` walks the whole tree it is given.
    if (verbOf(words[0] ?? "") === "find" && words.includes("-delete")) return RECURSIVE_DELETE;
    // `rimraf dist` / `npx rimraf dist` — but not `npm install rimraf`.
    const rim = words.findIndex((w) => verbOf(w) === "rimraf");
    if (rim === 0 || (rim > 0 && /^(npx|bunx|pnpx|dlx)$/.test(verbOf(words[rim - 1])))) return RECURSIVE_DELETE;
    const at = deleteAt(words);
    if (at < 0) continue;
    const verb = verbOf(words[at]);
    const args = words.slice(at + 1);
    if (args.some(isGitDir)) return DELETES_GIT_DIR;
    if (args.some(isRecursiveFlag)) return RECURSIVE_DELETE;
    // `rm -f /etc/x` / `rm -f ~/x`: forced delete of an absolute or home path.
    if (verb === "rm" && args.some((w) => /^-\S*f/.test(w)) && args.some((w) => /^[/~]/.test(w))) return RECURSIVE_DELETE;
    // cmd's `del` with a wildcard and /q deletes everything matched without asking.
    if ((verb === "del" || verb === "erase") && args.some((w) => /^\/q$/i.test(w)) && args.some((w) => /[*?]/.test(w)))
      return RECURSIVE_DELETE;
  }

  // `Get-ChildItem -Recurse | Remove-Item`: the recursion is upstream of the pipe.
  if (/\b(get-childitem|gci|ls|dir)\b[^;&\n|]*\s-r(ecurse)?\b[^;&\n]*\|\s*(remove-item|ri|rm|del|erase)\b/i.test(c))
    return RECURSIVE_DELETE;
  // .NET / Python / Node one-liners that delete a tree.
  if (/\[(system\.)?io\.directory\]::delete\s*\([^)]*,\s*\$true/i.test(c) || /\brmtree\s*\(/.test(c) ||
      /\b(rmSync|rm|rmdirSync)\s*\([^)]*recursive\s*:\s*true/.test(c))
    return RECURSIVE_DELETE;

  if (/\bmkfs\b|\bdd\s+if=|\bshred\b|>\s*\/dev\/[sh]d/.test(c)) return DISK;
  if (/\b(format-volume|clear-disk|initialize-disk)\b|\bdiskpart\b/i.test(c) || /(^|[\s;&|])format(\.com)?\s+[a-z]:/i.test(c))
    return DISK;

  // git: look at each `git … <subcommand> …` with its own arguments. Global
  // options (`-C dir`, `-c k=v`, `--git-dir=…`) may sit in front of the subcommand.
  for (const segment of segments) {
    const words = wordsOf(segment);
    const g = words.findIndex((w) => verbOf(w) === "git");
    if (g < 0) continue;
    let i = g + 1;
    // Options that take their value as the NEXT word (`--git-dir .git push -f`): skip both.
    while (i < words.length && words[i].startsWith("-"))
      i += /^(-[Cc]|--(git-dir|work-tree|namespace|super-prefix|config-env|exec-path))$/.test(words[i]) ? 2 : 1;
    const sub = (words[i] ?? "").toLowerCase();
    const args = words.slice(i + 1);
    const has = (re) => args.some((w) => re.test(w));
    if (sub === "push") {
      if (has(/^--(force|force-with-lease|mirror)(=|$)/) || has(/^-[a-zA-Z]*f[a-zA-Z]*$/) || has(/^\+/)) return FORCE_PUSH;
      if (has(/^(--delete|-d)$/) || has(/^:[^/\\]/)) return REMOTE_DELETE;
    }
    if (sub === "filter-branch" || sub === "filter-repo") return REWRITE_HISTORY;
    if (sub === "reflog" && args[0] === "expire") return REWRITE_HISTORY;
    if (sub === "gc" && has(/^--prune=(now|all)$/)) return REWRITE_HISTORY;
    if (sub === "update-ref" && has(/^-d$/)) return REWRITE_HISTORY;
    if (sub === "reset" && has(/^--hard$/)) return RESET_HARD;
    if (sub === "clean" && (has(/^-[a-zA-Z]*f[a-zA-Z]*$/) || has(/^--force$/)) && !has(/^(-[a-zA-Z]*n[a-zA-Z]*|--dry-run)$/))
      return CLEAN;
    // Whole-tree discards only (`.`, `:/`, `-f`); restoring one named file is routine.
    if ((sub === "checkout" || sub === "restore") && !has(/^(--staged|-S)$/) && (has(/^(\.|:\/)$/) || (sub === "checkout" && has(/^(-f|--force)$/))))
      return DISCARD;
    if (sub === "branch" && (has(/^-D$/) || (has(/^(-d|--delete)$/) && has(/^(-f|--force)$/)))) return BRANCH_FORCE_DELETE;
  }

  if (/\bdrop\s+(table|database|schema)\b/i.test(c) || /\btruncate\s+table\b/i.test(c)) return DROP;
  if (/:\s*\(\s*\)\s*\{.*\|\s*:/.test(c)) return FORK_BOMB;

  // 舊規則 ∪ 新規則（批次 7.1 審查 #89）：這個結果也決定給不給「一律允許」，而且在非本機的路上
  // 回 null 就完全不出核准卡（lib/agent-code/run-bash.ts）。所以新規則只能比批次 7 的四條正則更嚴，
  // 不能更寬 —— 上面認不出來的寫法，舊的正則認得的照舊警告（含它過去的誤報，例如 `rm -Force a.txt`）。
  if (/\brm\s+(-\S*[rR]\S*|--recursive)/.test(c) || /\brm\s+-\S*f\S*\s+[/~]/.test(c)) return RECURSIVE_DELETE;
  if (/\bgit\s+push\b[^|]*(--force|-f\b)/.test(c) || /\bgit\s+push\s+-f/.test(c)) return FORCE_PUSH;
  return null;
}

/**
 * Refused before approval is even asked. Not a security boundary on its own —
 * containment and approval are — just the floor under a mis-click.
 */
/**
 * 每一條都帶著**它自己的理由**，不是一句共用的罐頭。
 *
 * 2026-09-11 實測到的事：`reboot` 被擋下來時使用者讀到的是「這個指令被目前的
 * 權限模式擋下來：」後面一個字都沒有 —— 因為這份清單原本只有 regex，
 * `classifyCommand` 對 denied 回 `risk: null`，而呼叫端寫的是 `${risk ?? ""}`。
 * **最嚴重的那一類拒絕，正好是唯一不說理由的。**
 *
 * 理由跟 regex 放在同一列，是為了讓「加一條規則」與「說得出為什麼」變成同一個
 * 動作 —— 分成兩份清單就會有人只加一半（這棵樹裡「一個概念兩份清單」已經咬過
 * 很多次）。`hardDenyReason` 底下那條測試會盯著每一列都有話講、而且彼此不同。
 */
export const HARD_DENIALS = [
  { re: /\brm\s+-\S*[rR]\S*\s+\/+(?:\s|$)/, why: "這會從根目錄整棵刪掉，救不回來。" },
  { re: /\brm\s+-\S*[rR]\S*\s+(~|\$HOME)\/?(?:\s|$)/, why: "這會把整個家目錄刪掉，救不回來。" },
  { re: /\bmkfs(\.\w+)?\b/, why: "這會把一個磁碟重新格式化，上面的東西全部消失。" },
  { re: /\bdd\b[^\n]*\bof=\/dev\//, why: "這會直接覆寫一個磁碟裝置，覆寫掉的資料拿不回來。" },
  { re: /:\s*\(\s*\)\s*\{.*\|\s*:/, why: "這是 fork bomb，會把整台機器的資源吃光。" },
  { re: /\b(shutdown|reboot|halt|poweroff)\b/, why: "這會關掉或重開整台機器，正在跑的東西會一起中斷。" },
  { re: />\s*\/dev\/(sd|hd|nvme)[a-z0-9]/, why: "這會直接寫進磁碟裝置，等於破壞上面的檔案系統。" },
];

/** 相容用的舊名字：只有 regex 的那一份。新的程式碼請用 `HARD_DENIALS`。 */
export const HARD_DENYLIST = HARD_DENIALS.map((d) => d.re);

export function isHardDenied(cmd) {
  const c = String(cmd ?? "").trim();
  return HARD_DENIALS.some((d) => d.re.test(c));
}

/** 擋下來的理由。沒有被擋就回 null —— 呼叫端用它分辨兩種情況。 */
export function hardDenyReason(cmd) {
  const c = String(cmd ?? "").trim();
  return HARD_DENIALS.find((d) => d.re.test(c))?.why ?? null;
}

/**
 * 指令字串裡看起來像「檔案路徑」的東西。
 *
 * 這是啟發式，而且**不可能完整** —— `$HOME`、`$(...)`、glob、先 `cd` 再讀，
 * 都躲得過。它能成立是因為它只做一個方向的事：**把自動放行降級成問一次**。
 * 漏看一個路徑，結果跟現在一樣（照原本的分級）；誤判一個路徑，代價是使用者
 * 多按一次同意。兩邊都不會比現狀糟。
 *
 * 反過來（用它來放行）就完全不行 —— 所以這個函式的回傳只被用在降級。
 */
function pathLikeTokens(cmd) {
  const out = [];
  // 去掉引號但保留裡面的內容：`cat '/etc/passwd'` 的路徑一樣要看得到。
  // PowerShell 也認彎引號（‘ ’ ‚ ‛ “ ” „），一起去掉。
  const bare = String(cmd ?? "").replace(/['"\u2018\u2019\u201A\u201B\u201C\u201D\u201E]/g, " ");
  for (const tok of bare.split(/[\s;|&<>()]+/)) {
    if (!tok) continue;
    if (tok.startsWith("-")) continue;             // 旗標不是路徑
    // Windows 的路徑（2026-11-12 驗收）：`C:\x`、`C:/x`、`C:x`、`\\server\share`、`..\..\x`、
    // `FileSystem::C:\x`、`env:USERPROFILE`、`%USERPROFILE%\x`。以前只認 `/`、`~`，
    // `cat C:\Users\a\Documents\x.txt` 根本不被當成路徑 —— 在 Windows 上 cat/type 是
    // Get-Content 的別名，整台電腦的檔案都不問就讀。`..` 單獨一個字（`ls ..`）也是路徑。
    // 收進來不等於界外：判斷在 escapesRoot，POSIX 授權資料夾下帶 `:` 的字照舊當相對路徑。
    if (
      tok.startsWith("/") || tok.startsWith("~") || tok.startsWith("..") ||
      tok.includes("/") || tok.includes("\\") || tok.includes(":") || tok.includes("%")
    ) out.push(tok);
  }
  return out;
}

/** `C:\…`、`C:/…` —— 磁碟機代號開頭的**絕對**路徑。 */
const WIN_DRIVE = /^[A-Za-z]:[\\/]/;
/** `C:x`、`C:` —— 磁碟機代號但**相對於那台磁碟機的目前資料夾**，在哪裡要執行才知道。 */
const WIN_DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/;
/** `\\server\share…`、`\\?\C:\…`、`\\.\pipe\…`、`//server/share` —— UNC 與裝置路徑。 */
const WIN_UNC = /^[\\/]{2}/;
/** `FileSystem::C:\x`、`Microsoft.PowerShell.Core\FileSystem::…` —— PowerShell 的 provider 路徑。 */
const PS_PROVIDER = /::/;
/** `env:X`、`HKLM:\…`、`Variable:x`、`Function:` —— PowerShell 的 PSDrive（名字 ≥ 2 個字元）。 */
const PS_DRIVE = /^[A-Za-z][\w.-]+:/;
/** `%USERPROFILE%`、`%APPDATA%` —— cmd.exe 的變數展開（PowerShell 之外的 Windows shell）。 */
const CMD_VAR = /%[A-Za-z_][\w()]*%/;

/** 授權資料夾是 Windows 路徑嗎？那代表指令跑在 Windows 上。 */
function isWindowsRoot(root, aliases = []) {
  return [root, ...aliases].some((r) => /^(?:[A-Za-z]:(?:[\\/]|$)|\\\\)/.test(String(r ?? "")));
}

/** `$` 後面接這些，就是 shell 會展開的東西：變數名、`${…}`、`$(…)`。 */
const EXPANDS_AFTER_DOLLAR = /[A-Za-z_{(]/;
const SINGLE_QUOTES_PS = new Set(["'", "\u2018", "\u2019", "\u201A", "\u201B"]);
const DOUBLE_QUOTES_PS = new Set(['"', "\u201C", "\u201D", "\u201E"]);

/** 從 `$` 開始到下一個分隔符，給卡片顯示（至少帶上 `$` 後面那個字元，escapesRoot 才認得）。 */
function refAt(s, i) {
  let j = i + 2;
  while (j < s.length && !/[\s;|&<>()'"`\u2018-\u201E]/.test(s[j])) j++;
  return s.slice(i, j);
}

/**
 * bash 的引號語意：只有單引號（與 `$'…'`）裡不展開；雙引號裡 `$X`、`$(…)`、反引號照樣展開；
 * 引號外與雙引號裡的 `\$` 是跳脫。回傳 `null` 代表引號沒收尾（看不懂 → 呼叫端當全部都展開）。
 */
function scanBash(s) {
  const refs = [];
  let state = "N"; // N 引號外、S 單引號、A $'…'、D 雙引號
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (state === "S") { if (c === "'") state = "N"; continue; }
    if (state === "A") { if (c === "\\") i++; else if (c === "'") state = "N"; continue; }
    if (state === "N") {
      if (c === "\\") { i++; continue; }
      if (c === "'") { state = "S"; continue; }
      if (c === '"') { state = "D"; continue; }
      if (c === "$" && s[i + 1] === "'") { state = "A"; i++; continue; }
    } else { // D
      if (c === "\\") { if (/[$`"\\\n]/.test(s[i + 1] ?? "")) i++; continue; }
      if (c === '"') { state = "N"; continue; }
    }
    if (c === "`") refs.push("`");
    else if (c === "$" && EXPANDS_AFTER_DOLLAR.test(s[i + 1] ?? "")) refs.push(refAt(s, i));
  }
  return state === "N" ? refs : null;
}

/**
 * PowerShell 的引號語意：單引號（含彎單引號）裡不展開，`''` 是單引號字元；雙引號（含彎雙引號）
 * 裡 `$X`、`$env:X`、`$(…)` 照樣展開，`""` 是雙引號字元；跳脫字元是反引號，**反斜線不是**
 * （`\$HOME` 在 PowerShell 裡會展開）。
 */
function scanPowerShell(s) {
  const refs = [];
  let state = "N";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (state === "S") {
      if (SINGLE_QUOTES_PS.has(c)) { if (SINGLE_QUOTES_PS.has(s[i + 1] ?? "")) i++; else state = "N"; }
      continue;
    }
    if (c === "`") { i++; continue; }
    if (state === "N") {
      if (SINGLE_QUOTES_PS.has(c)) { state = "S"; continue; }
      if (DOUBLE_QUOTES_PS.has(c)) { state = "D"; continue; }
    } else { // D
      if (DOUBLE_QUOTES_PS.has(c)) { if (DOUBLE_QUOTES_PS.has(s[i + 1] ?? "")) i++; else state = "N"; continue; }
    }
    if (c === "$" && EXPANDS_AFTER_DOLLAR.test(s[i + 1] ?? "")) refs.push(refAt(s, i));
  }
  return state === "N" ? refs : null;
}

/** 不管引號：字串裡每一個看起來會展開的 `$`。引號沒收尾時用這個（看不懂就當全部會展開）。 */
function scanAllDollars(s) {
  const refs = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "$" && EXPANDS_AFTER_DOLLAR.test(s[i + 1] ?? "")) refs.push(refAt(s, i));
  }
  return refs;
}

/**
 * 指令裡**會被 shell 展開的變數**：`$HOME/x`、`$USER`、`$PWD/..`、PowerShell 的 `$env:USERPROFILE\x`、
 * `$PROFILE`、雙引號裡的 `"$HOME"`。
 *
 * 2026-11-12 驗收：`cat $HOME/Documents/tax.txt`、`ls $HOME`、`grep -r token $HOME/Library`
 * 全被判成 read_only —— 「$HOME/x」沒有 `..`、不以 `/` 開頭，被當成授權資料夾裡的相對路徑，
 * 於是不問就跑、輸出送給模型。變數展開到哪裡要真的執行才知道，靜態分析證明不了它還在
 * 界內，所以有授權資料夾時**一律問**（只降級不升級：誤判的代價是多按一次同意）。
 *
 * 單引號裡的不算：bash 與 PowerShell 都不展開單引號 —— `grep '$HOME' f` 不該被問。
 * 只看 `$` 後面接字母／底線／`{`／`(`；`$1`、行尾的 `$`（regex 錨點）不是。
 *
 * 第一版用 `/'[^']*'/` 把單引號段剝掉，**不懂雙引號**：`ls "it's" $HOME "it's"` 裡的兩個 `'`
 * 在雙引號裡只是字元，那個 regex 卻把中間的 `" $HOME "` 當成單引號段剝掉，於是 read_only
 * （第二輪驗收）。現在照真的引號語意掃，而且**bash 與 PowerShell 兩種語意都掃、取聯集**：
 * 這支不知道指令會在哪個 shell 跑，任一個 shell 會展開就算。引號沒收尾 → 看不懂 → 全部算。
 */
export function variableReferencesIn(cmd) {
  const s = String(cmd ?? "");
  const bash = scanBash(s);
  const ps = scanPowerShell(s);
  const refs = bash === null || ps === null ? scanAllDollars(s) : [...bash, ...ps];
  return [...new Set(refs)];
}

/**
 * 把絕對路徑裡的 `.` 與 `..` 收乾淨 —— **純字串運算，不碰檔案系統**
 * （這支要能在判定的行程裡跑，而那裡沒有那個資料夾）。
 *
 * 2026-09-10 我為了驗白名單而寫的測試順手抓到的既有漏洞：
 * `cat /workspace/../secret` 被判成 `read_only`。因為底下的判斷對絕對路徑
 * **只比前綴**，而那個字串的前綴是 `/workspace/`，`..` 卻讓它實際解析到
 * `/secret`。相對路徑那一段本來就逐段算過 `..`，絕對路徑那一段沒有。
 *
 * 不處理 symlink —— 那要碰檔案系統，而這裡只做語法上的收斂。少了它仍然比
 * 只比前綴嚴格，多出來的那個洞（symlink 指向界外）記在 OUTSTANDING。
 */
function normalizeAbsolute(t) {
  const out = [];
  for (const seg of t.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { out.pop(); continue; }
    out.push(seg);
  }
  return "/" + out.join("/");
}

/**
 * 這些路徑**不承載任何使用者資料**，所以碰到它們不算跨界。
 *
 * 2026-09-10 實測：`/loop`、`/init`、`/review` 三個指令跑起來各自都停在核准卡上，
 * 理由都是「這個指令要讀授權資料夾外面的東西：/dev/null」—— 而觸發它的是
 * `2>/dev/null`，一個把 stderr 丟掉的慣用寫法。判定在技術上正確（那是絕對路徑、
 * 不在工作區底下）而在語意上錯誤：丟進 /dev/null 的東西沒有人讀得到，
 * 從 /dev/null 讀出來的是空的。
 *
 * 這是**閘門對正確行為變紅**，而它的代價比誤報更高：每一個用了 `2>/dev/null`
 * 的指令都要人按一次，於是人開始無腦按「一律允許」，那道界就真的沒了。
 *
 * 是白名單而不是 `/dev/` 前綴規則 —— `/dev/mem`、`/dev/sda`、`/dev/kmsg`
 * 是真的敏感。`stdin`/`stdout`/`stderr`/`fd/N` 是這個行程自己的流，
 * `random`/`urandom`/`zero`/`null` 是不帶資訊的裝置。
 */
const CARRIES_NO_DATA = new Set([
  "/dev/null",
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
  "/dev/stdin",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/tty",
]);

/** `/dev/fd/3`、`/proc/self/fd/1` —— 都是這個行程自己的檔案描述子。 */
const OWN_FD = /^\/(?:dev\/fd|proc\/self\/fd)\/\d+$/;

/**
 * 這個路徑跑出授權資料夾外面了嗎？
 *
 * `root` 是使用者授權的資料夾（絕對路徑）。判斷刻意保守：
 * 看不懂的一律當成**沒有**出界（那樣只會回到現狀，不會放行本來擋著的東西）。
 */
/**
 * `aliases`：同一個授權資料夾的**其他名字**。雲端對話的工作目錄在系統提示裡叫
 * `/rabi/<對話 id>`，在沙盒裡是指向 `/workspace` 的符號連結 —— 模型照提示寫出來
 * 的路徑用的是那個名字（AGENT-577，見 test/session-alias-is-inside-root.test.mjs）。
 * 檔案工具那條路（`toRelative` 的 `aliases`）早就兩個都收，這裡跟它同一條規則。
 */
export function escapesRoot(token, root, aliases = []) {
  if (!root) return false;
  let t = String(token ?? "");
  if (CARRIES_NO_DATA.has(t) || OWN_FD.test(t)) return false;
  // 變數展開不到我們看得懂的地方 —— 證明不了在界內，就當界外（2026-11-12 驗收）。
  if (/\$(?:env:)?[A-Za-z_{(]/.test(t)) return true;
  // 指令替換（`…`、$(…)、<(…)、>(…)）跑完才知道結果 —— 證明不了在界內（2026-11-12 第三輪）。
  if (/`|[$<>]\(/.test(t)) return true;
  return literalEscapesRoot(t, root, aliases);
}

/**
 * `escapesRoot` 去掉「還沒展開的 shell 語法」那兩條之後的部分：`t` 已經是 shell 還原過的
 * **字面值**（`unprovableInsideRoot` 用）。單引號裡的 `'$HOME'` 還原後是字面上的 `$HOME`，
 * 不是變數 —— 展開與否在拆字時已經判斷過了。
 */
function literalEscapesRoot(token, root, aliases = []) {
  if (!root) return false;
  let t = String(token ?? "");
  if (CARRIES_NO_DATA.has(t) || OWN_FD.test(t)) return false;
  // 以 `~` 開頭的一律界外：`~`、`~/x`、`~\x`，還有 `~root`、`~a/x`（別人的家目錄）、
  // `~+`（$PWD）、`~-`（$OLDPWD）—— 第三輪驗收前只認前三種，`ls ~+/..` 不問就跑。
  if (t.startsWith("~")) return true;
  const winRoot = isWindowsRoot(root, aliases);
  // Windows 的特殊路徑形狀（2026-11-12 第二輪驗收）：全部當界外，不嘗試證明在界內。
  //   `FileSystem::C:\x`、`Microsoft.PowerShell.Core\FileSystem::C:\x` —— provider 路徑，
  //       以前 `::` 前面那段讓它不以磁碟機代號開頭，被當成相對路徑。
  //   `C:Users\a\x` —— 相對於 C: 的「目前資料夾」，在哪裡要執行才知道。
  //   `\\server\share`、`\\?\C:\x`、`\\.\pipe\x` —— UNC 與裝置路徑。
  //   `env:X`、`HKLM:\…` —— PSDrive；`%USERPROFILE%` —— cmd.exe 展開。
  if (PS_PROVIDER.test(t) && (winRoot || /[\\/]/.test(t))) return true;
  if (winRoot) {
    if (WIN_UNC.test(t)) return true;
    if (WIN_DRIVE_RELATIVE.test(t)) return true;
    if (PS_DRIVE.test(t)) return true;
    if (CMD_VAR.test(t)) return true;
  } else if (/^\\\\/.test(t)) {
    return true;
  }
  // Windows 路徑：反斜線換成 `/`，磁碟機代號開頭的照 win32 語意比（不分大小寫），
  // 否則 `C:/Users/a/Documents/x.txt` 不以 `/` 開頭、被當成相對路徑。
  // POSIX 授權資料夾（Mac／Linux）：`\` 不是分隔符，只跳脫下一個字（bash 語意）。以前一律換成 `/`，於是
  // `tr '\n' ' '`、`sed 's/\./x/'`、`grep '\bfoo'` 裡的 `\n` 變成絕對路徑 `/n`，每一條唯讀指令都要問（2026-11-16）。
  // 拿掉反斜線不會拿掉任何 `/`，只會讓 `..` 與開頭的 `/` 更容易出現（`.\./x` → `../x`、`\/etc` → `/etc`），
  // 所以出界照樣抓得到。`C:\…` 這種磁碟機路徑仍走下面 Windows 那條（POSIX 資料夾下一律界外）。
  if (!winRoot && t.includes("\\") && !WIN_DRIVE.test(t.replace(/\\/g, "/"))) {
    t = t.replace(/\\(.?)/gs, "$1");
  } else if (t.includes("\\") || WIN_DRIVE.test(t) || winRoot) {
    t = t.replace(/\\/g, "/");
    if (WIN_DRIVE.test(t)) {
      const win = (p) => {
        const n = String(p).replace(/\\/g, "/");
        if (/^[A-Za-z]:$/.test(n)) return `${n.toLowerCase()}/`;
        return WIN_DRIVE.test(n) ? `${n.slice(0, 2).toLowerCase()}${normalizeAbsolute(n.slice(2)).toLowerCase()}` : null;
      };
      const abs = win(t);
      return ![root, ...aliases].filter(Boolean).some((r) => {
        const rootAbs = win(r);
        if (!rootAbs) return false;
        const base = rootAbs.endsWith("/") ? rootAbs : `${rootAbs}/`;
        return abs === rootAbs || abs.startsWith(base);
      });
    }
    // Windows 授權資料夾下以 `\` 或 `/` 開頭（`\Users\a`）＝目前磁碟機的根，證明不了在界內。
    if (winRoot && t.startsWith("/")) return true;
  }
  if (!t.startsWith("/")) {
    // 相對路徑：只有 `..` 走得出去。逐段算，走到負的就是出界。
    if (!t.includes("..")) return false;
    let depth = 0;
    for (const seg of t.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") { if (--depth < 0) return true; continue; }
      depth++;
    }
    return false;
  }
  // 先收斂再比前綴 —— 只比前綴的話 `/workspace/../secret` 會被當成界內。
  const abs = normalizeAbsolute(t);
  return ![root, ...aliases].filter(Boolean).some((r) => {
    const rootAbs = normalizeAbsolute(r);
    const base = rootAbs.endsWith("/") ? rootAbs : `${rootAbs}/`;
    return abs === rootAbs || abs.startsWith(base);
  });
}

/**
 * 有授權資料夾時，「不用問」要**證明得出**每一個字都在界內 —— 證明不了就問（2026-11-12 第三輪）。
 *
 * 前兩輪是「找出看起來像路徑的字，判斷它是否出界」，而找的那一步一直漏：`-Path:C:\…`
 * 因為以 `-` 開頭被跳過、`.""./x` 與 `.\./x` 在 bash 裡都是 `../x` 卻被當成 `.`／`./x`、
 * `~root`、`~+`、`{/etc/passwd,x}`。每補一個洞就有下一個。這裡改成反過來的規則：
 *
 *   1. 先照 shell 的**字詞語意**把每個參數還原成 shell 真正會交給程式的那個字串：
 *      引號是**接起來**不是換成空白（`.""./x` → `../x`）；POSIX 授權資料夾下用 bash 語意
 *      （`\` 是跳脫，`.\./x` → `../x`），Windows 授權資料夾下用 PowerShell 語意（`\` 是分隔符、
 *      反引號是跳脫、未加引號的 `,` 把一個字拆成多個參數）。
 *   2. 還原過程中只要碰到**靜態證明不了結果**的東西就整個字當界外：變數與指令替換、
 *      `$'\…'` 跳脫序列、括號、PowerShell 的 `{…}`／`@…`／`--%`、帶逗號或 `..` 的大括號展開、
 *      可能匹配到 `..` 的 glob（片段以 `.` 或 `[` 開頭）、`=~`／`:~`。
 *   3. 每個還原後的字，以及它的**值的部分**（`-Name:value`、`--name=value`、`key=value`、
 *      `-f/etc/x` 這種黏在旗標後面的路徑）都要過 `escapesRoot`；以 `~` 開頭的一律界外。
 *
 * 一般的唯讀指令（`ls`、`cat src/x.ts`、`git status`、`rg foo src`、`grep -n x ./a`）
 * 每個字都是界內的相對路徑，照樣不問 —— 那張表在 shell-policy-root-cases.mjs。
 */
// `$?`、`$$`、`$!`、`$#`、`$-` 展開成數字或旗標字母，永遠不是路徑（`echo EXIT:$?` 不該被問）；
// `$@`、`$*`、`$0`–`$9`、`$_` 與具名變數則可以是任何東西。
const BASH_DOLLAR_EXPANDS = /[A-Za-z0-9_{(@*]/;
const WORD_BREAK = /[\s;|&<>]/;
const GLOB_CHARS = /[*?[]/;
const BASH_SQ = new Set(["'"]);
const BASH_DQ = new Set(['"']);

/**
 * 把指令拆成 shell 的字詞，回傳每個字的還原值。`null` 代表引號沒收尾（看不懂）。
 * 每個字：`{ start, end, vals, why, glob, brace }` —— `vals` 是這個字展開成的參數
 *（PowerShell 的 `a,b` 是兩個），`why` 非空代表證明不了。
 */
function lexWords(s, mode) {
  const ps = mode === "ps";
  const SQ = ps ? SINGLE_QUOTES_PS : BASH_SQ;
  const DQ = ps ? DOUBLE_QUOTES_PS : BASH_DQ;
  const words = [];
  let cur = null;
  const begin = (i) => { if (!cur) cur = { start: i, end: i, vals: [""], why: null, glob: false, brace: false }; };
  const add = (i, text) => { begin(i); cur.vals[cur.vals.length - 1] += text; };
  const mark = (i, why) => { begin(i); if (!cur.why) cur.why = why; };
  const finish = (i) => { if (cur) { cur.end = i; words.push(cur); cur = null; } };
  let i = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if (WORD_BREAK.test(c)) { finish(i); continue; }
    if (c === "(" || c === ")") { mark(i, "括號"); continue; }
    if (c === "`") { mark(i, "反引號"); i++; continue; }
    if (SQ.has(c)) {
      let j = i + 1;
      let text = "";
      for (;;) {
        if (j >= s.length) return null;
        if (SQ.has(s[j])) {
          if (ps && SQ.has(s[j + 1] ?? "")) { text += "'"; j += 2; continue; }
          break;
        }
        text += s[j++];
      }
      add(i, text); i = j; continue;
    }
    if (!ps && c === "$" && s[i + 1] === "'") {
      let j = i + 2;
      let text = "";
      for (;;) {
        if (j >= s.length) return null;
        if (s[j] === "\\") { mark(i, "跳脫序列"); j += 2; continue; }
        if (s[j] === "'") break;
        text += s[j++];
      }
      add(i, text); i = j; continue;
    }
    if (DQ.has(c) || (!ps && c === "$" && s[i + 1] === '"')) {
      let j = i + (DQ.has(c) ? 1 : 2);
      let text = "";
      begin(i);
      for (;;) {
        if (j >= s.length) return null;
        const d = s[j];
        if (DQ.has(d)) {
          if (ps && DQ.has(s[j + 1] ?? "")) { text += '"'; j += 2; continue; }
          break;
        }
        if (!ps && d === "\\") {
          const n = s[j + 1] ?? "";
          if (/[$`"\\]/.test(n)) { text += n; j += 2; continue; }
          text += d; j++; continue;
        }
        if (d === "`") { mark(j, "反引號"); j += 2; continue; }
        if (d === "$" && BASH_DOLLAR_EXPANDS.test(s[j + 1] ?? "")) mark(j, "變數展開");
        text += d; j++;
      }
      add(i, text); i = j; continue;
    }
    if (!ps && c === "\\") {
      if (i + 1 >= s.length) { mark(i, "跳脫"); continue; }
      add(i, s[i + 1]); i++; continue;
    }
    if (c === "$" && BASH_DOLLAR_EXPANDS.test(s[i + 1] ?? "")) { mark(i, "變數展開"); add(i, c); continue; }
    if (ps) {
      if (c === "{" || c === "}") { mark(i, "指令區塊"); continue; }
      if (c === "@" && !cur) { mark(i, "展開"); continue; }
      if (c === ",") { begin(i); cur.vals.push(""); continue; }
    } else if (c === "{") {
      begin(i); cur.brace = true;
    }
    if (GLOB_CHARS.test(c)) { begin(i); cur.glob = true; }
    add(i, c);
  }
  finish(i);
  return words;
}

/** 這個字本身，加上它的「值」：`-Name:v`、`--name=v`、`key=v`、`-f/etc/x` 黏在旗標後面的路徑。 */
const DASH_PREFIX = /^[-\u2013\u2014\u2015]/;

function valueCandidates(v) {
  const out = [v];
  let rest = null;
  // PowerShell 也把 – — ―（U+2013/2014/2015）當參數前綴；全都當旗標看。
  if (DASH_PREFIX.test(v)) {
    // 值從第一個 = 或第一個 : 之後開始 —— 兩種切法都檢查（-e:x=/etc/passwd）。
    // 兩個都沒有時，才是黏在短旗標後面的路徑（-f/etc/x），從第一個路徑字元開始。
    const cuts = new Set();
    for (const ch of ["=", ":"]) {
      const k = v.indexOf(ch);
      if (k > 0) cuts.add(k + 1);
    }
    if (cuts.size === 0) {
      const k = v.search(/[/\\~.%]/);
      if (k > 0) cuts.add(k);
    }
    for (const k of cuts) out.push(...valueCandidates(v.slice(k)));
    return out;
  } else {
    const k = v.indexOf("=");
    if (k >= 0) rest = v.slice(k + 1);
  }
  if (rest !== null) out.push(...valueCandidates(rest));
  return out;
}

/** 某個帶 glob 的片段以 `.` 或 `[` 開頭 —— 可能匹配到 `..`，走得出去。 */
function globCouldClimb(v) {
  return v.split(/[/\\]/).some((seg) => GLOB_CHARS.test(seg) && /^[.[]/.test(seg));
}

/**
 * 有授權資料夾時，指令裡**證明不了在界內**的字（原樣，給卡片顯示）。空陣列 = 每個字都證明在界內。
 * 沒有授權資料夾就不判斷（回空陣列）。
 */
export function unprovableInsideRoot(cmd, root, aliases = []) {
  if (!root) return [];
  const s = String(cmd ?? "");
  const ps = isWindowsRoot(root, aliases);
  const words = lexWords(s, ps ? "ps" : "bash");
  if (words === null) return ["（引號沒收尾）"];
  const out = [];
  for (const w of words) {
    const raw = s.slice(w.start, w.end);
    if (w.why) { out.push(raw); continue; }
    // PowerShell：萬用字元是 cmdlet 自己展開的（Get-Content／Get-ChildItem 的 -Path），
    // **引號擋不住** —— `type "k*\dat"` 照樣展開成 `keys\dat`。字串上證明不了展開到誰，就問。
    if (ps && w.vals.some((v) => GLOB_CHARS.test(v))) { out.push(raw); continue; }
    if (w.brace && /,|\.\./.test(w.vals.join(" "))) { out.push(raw); continue; }
    const bad = w.vals.some((v) =>
      v === "--%" ||
      /[=:]~/.test(v) ||
      valueCandidates(v).some((c) => literalEscapesRoot(c, root, aliases) || (w.glob && globCouldClimb(c))),
    );
    if (bad) out.push(raw);
  }
  return out;
}

/**
 * 分級判成「界內」的每一個字面路徑候選 —— 給**資料夾真的在的那一台電腦**
 * 用 realpath 再查一次符號連結（ava-local-protocol 的 symlink-walk.mjs）。
 *
 * 為什麼要第二道：這支分類器只看字串，而它跑的地方（引擎）不一定有那個資料夾。
 * `cat link/x` 的每個字都是界內的相對路徑，但 `link -> /etc` 時作業系統開的是
 * `/etc/x`。字串證明不了這件事，只有在那台電腦上查檔案系統才知道。
 *
 * 回傳每個字（以及 `valueCandidates` 切出來的值，例如 `--file=link/x` 的 `link/x`）
 * 還原後的字面值，與它是不是 glob（`cat link/*` —— 要展開才知道碰到誰）。
 * PowerShell 底下帶 `*?[` 的字不管有沒有引號都算 glob（cmdlet 自己展開）。
 * `/dev/null` 這類不帶資料的路徑不列。`null` ＝ 拆不開（引號沒收尾）→ 呼叫端當證明不了。
 *
 * 兩份複本都有：daemon 自己查（tool-host 的 exec），引擎把候選交給本機代理的
 * native-guard 外掛在使用者的電腦上查（native-approval.mjs 的 nativeBashSymlinkCheck）。
 */
export function literalPathCandidates(cmd, { root = "", aliases = [] } = {}) {
  const s = String(cmd ?? "");
  const ps = isWindowsRoot(root, aliases);
  const words = lexWords(s, ps ? "ps" : "bash");
  if (words === null) return null;
  const out = [];
  const seen = new Set();
  for (const w of words) {
    for (const v of w.vals) {
      for (const c of valueCandidates(v)) {
        if (!c || CARRIES_NO_DATA.has(c) || OWN_FD.test(c)) continue;
        const glob = (ps || w.glob) && GLOB_CHARS.test(c);
        const key = `${glob ? "g" : "l"}:${c}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ text: c, glob });
      }
    }
  }
  return out;
}

/**
 * 遞迴時**自己跟著符號連結走**的旗標（`grep -R`、`rg -L`、`find -L`……）。
 *
 * 上面的字面檢查只看得到指令上寫的路徑；`grep -R x .` 的 `.` 在界內，但 grep 走進
 * `./link` 時讀的是 `link` 指到的地方（/etc、~/.ssh、別的 repo）。要證明它碰不到界外，
 * 得把整棵樹走一遍 —— 那不是有上限的查詢做得到的事。所以有授權資料夾時，帶這種旗標就問。
 *
 * 只看旗標，不看路徑：`grep -r`（只跟指令上寫的連結）、`find`（預設 -P）、`du`（預設 -P）、
 * `rg`／`tree`（預設不跟）不在這裡 —— 那些指令上寫的連結已經由字面檢查查過。
 * 回傳命中的「動詞 旗標」（給卡片顯示）；空陣列 ＝ 沒有。
 */
const LINK_FOLLOWING = {
  grep: { short: "R", long: ["--dereference-recursive"] },
  egrep: { short: "R", long: ["--dereference-recursive"] },
  fgrep: { short: "R", long: ["--dereference-recursive"] },
  rg: { short: "L", long: ["--follow"] },
  ag: { short: "f", long: ["--follow"] },
  fd: { short: "L", long: ["--follow"] },
  ls: { short: "L", long: ["--dereference"] },
  du: { short: "L", long: ["--dereference"] },
  tree: { short: "l", long: [] },
  find: { words: ["-L", "-follow"] },
  cp: { short: "L", long: ["--dereference"] },
  // diff -r 會跟著指向資料夾的連結走；-N 讓「另一邊沒有」的檔案整份印出來。
  diff: { short: "rN", long: ["--recursive", "--new-file", "--unidirectional-new-file"] },
  rsync: { short: "Lk", long: ["--copy-links", "--copy-dirlinks", "--copy-unsafe-links"] },
};
/** PowerShell 的 Get-ChildItem（`ls` 是它的別名）：參數不分大小寫、接受唯一前綴。 */
const PS_LISTERS = new Set(["ls", "dir", "gci", "get-childitem"]);

export function linkFollowingFlags(cmd, { windows = false } = {}) {
  const hits = [];
  const segments = String(cmd ?? "").split(/;|&&|\|\||\||\n/);
  for (const segment of segments) {
    // 引號拿掉再拆字：shell 把 `"-R"` 交給 grep 的就是 `-R`。
    const words = segment.replace(/["'‘-‟]/g, "").trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    const verb = words[0].replace(/^.*[\\/]/, "").toLowerCase().replace(/\.exe$/, "");
    const rule = LINK_FOLLOWING[verb];
    for (const raw of words.slice(1)) {
      if (raw === "--") break;
      // bash 會拿掉反斜線：`-\R` 交給 grep 的就是 `-R`。PowerShell 不會，所以只在 POSIX 拿掉。
      const w = (windows ? raw : raw.replace(/\\(.)/gs, "$1")).replace(/=.*$/s, "");
      if (rule) {
        let hit = false;
        if (rule.words) hit = rule.words.includes(w);
        // GNU getopt 接受唯一前綴（`--deref`），寧可多問：任何前綴都算。
        if (!hit && rule.long && w.startsWith("--") && w.length > 2) hit = rule.long.some((l) => l.startsWith(w));
        if (!hit && rule.short && /^-[A-Za-z0-9]+$/.test(w)) hit = [...rule.short].some((ch) => w.slice(1).includes(ch));
        if (hit) { hits.push(`${verb} ${raw}`); break; }
      }
      if (windows && PS_LISTERS.has(verb)) {
        // `-Recurse:1`、`-Recurse:$true` 冒號後面是值；`-s` 是 -Recurse 的別名。
        const lw = w.replace(/^[–—―]/, "-").replace(/:.*$/s, "").toLowerCase();
        // -FollowSymlink（`-fol` 起就唯一）；Windows PowerShell 5.1 的 -Recurse／-Depth 會走進 junction。
        if (lw === "-s" ||
            (lw.length >= 4 && "-followsymlink".startsWith(lw)) ||
            (lw.length >= 2 && "-recurse".startsWith(lw)) ||
            (lw.length >= 3 && "-depth".startsWith(lw))) {
          hits.push(`${verb} ${raw}`);
          break;
        }
      }
    }
  }
  return [...new Set(hits)];
}

/**
 * One verdict for the daemon's dispatcher:
 *   denied         → refuse, never ask
 *   read_only      → run without asking
 *   needs_approval → require a valid approval token (risk goes on the card)
 *
 * `root` 是使用者授權的資料夾。有給的話，**唯讀指令碰到界外路徑也要問** ——
 * 分級規則本身只看動詞（`cat` 在允許清單裡），所以 `cat ~/.ssh/id_rsa`
 * 原本會自動放行、不問任何人。使用者選那個資料夾就是為了劃界，
 * 而界只劃到檔案工具、沒劃到 bash。
 *
 * 只降級不升級。2026-11-12 第三輪起反過來：「不用問」要每個字都**證明得出**在界內
 * （unprovableInsideRoot），證明不了就問 —— 看不懂的不再當成沒出界。
 */
/**
 * 看起來像憑證的東西。**不管路徑解不解得開，碰到就要問。**
 *
 * 為什麼需要這一條，而不是靠上面那個「出了授權資料夾就問」：那個判斷要先把
 * token 解析成絕對路徑，而 `$HOME/.npmrc`、`~/.aws/credentials`、
 * `cd ~ && cat .ssh/id_rsa` 全都解不開 —— 解不開就照原本的分級走，而 `cat`
 * 在唯讀清單裡，所以**自動放行、不問任何人**。2026-09-11 的資安審查實測到的
 * 就是這個：`cat $HOME/.npmrc` 與 `cat $HOME/.config/service/credentials`
 * 都被判成 read_only。
 *
 * 所以這一條不看路徑，只看**名字**：指令字串裡出現這些形狀就降級成要核准。
 * 跟上面同一個方向 —— 只降級不升級，所以誤判的代價是多按一次同意，
 * 而漏看的代價回到原本的行為。
 *
 * 蓋不到用變數繞開名字的情況（`cat $F`），那需要真的執行才知道，
 * 不是靜態分析做得到的事。這裡只是把最常見、而且一讀就外洩的那幾個補起來。
 */
const CREDENTIAL_SHAPES = [
  /\.ssh\b/i,
  /\bid_(rsa|dsa|ecdsa|ed25519)\b/i,
  /\.aws\b/i,
  /\.npmrc\b/i,
  /\.netrc\b/i,
  /\.pypirc\b/i,
  /\.gnupg\b/i,
  /\.kube\b/i,
  /\.docker\/config\.json/i,
  /\bcredentials?\b/i,
  /\bsecrets?\b/i,
  /\.env(\.[A-Za-z0-9_.-]+)?\b/i,
  /\bkeychain\b/i,
  /\.pem\b/i,
  /\.p12\b/i,
  /\bserviceaccount[^\s]*\.json/i,
];

/** 指令裡提到的憑證形狀（給卡片顯示用，最多幾個）。 */
export function credentialShapesIn(cmd) {
  const c = String(cmd ?? "");
  const hit = [];
  for (const re of CREDENTIAL_SHAPES) {
    const m = re.exec(c);
    if (m) hit.push(m[0]);
  }
  return [...new Set(hit)];
}

export function classifyCommand(cmd, { root = "", aliases = [] } = {}) {
  // 理由跟判定一起回。`risk` 對 denied 曾經一律是 null，於是唯一一句
  // 「不問也不跑」的訊息是所有訊息裡唯一不說原因的那一句（F-28）。
  const denied = hardDenyReason(cmd);
  if (denied) return { verdict: "denied", risk: denied };
  if (isReadOnlyCommand(cmd)) {
    // 憑證形狀優先：它不需要路徑解析得開，而那正是上面那條漏掉的情況。
    const creds = credentialShapesIn(cmd);
    if (creds.length > 0) {
      return {
        verdict: "needs_approval",
        risk: `這個指令看起來要讀憑證：${creds.slice(0, 3).join("、")}`,
        credentials: creds.slice(0, 8),
      };
    }
    // 去重：`cmd 2>/dev/null | x 2>/dev/null` 會讓同一個路徑出現兩次，
    // 而卡片上寫「/dev/null、/dev/null」看起來像兩個不同的東西。
    const outside = root
      ? [...new Set([
          ...[...pathLikeTokens(cmd), ...variableReferencesIn(cmd)].filter((t) => escapesRoot(t, root, aliases)),
          // 反方向的那一條：每個字都要**證明得出**在界內，證明不了的也算（見 unprovableInsideRoot）。
          ...unprovableInsideRoot(cmd, root, aliases),
        ])]
      : [];
    if (outside.length === 0) {
      // 遞迴時自己跟著連結走的旗標：字面上的每個字都在界內也證明不了（見 linkFollowingFlags）。
      const follows = root ? linkFollowingFlags(cmd, { windows: isWindowsRoot(root, aliases) }) : [];
      if (follows.length === 0) return { verdict: "read_only", risk: null };
      return {
        verdict: "needs_approval",
        risk: `這個指令遞迴時會跟著符號連結走，可能讀到授權資料夾外面：${follows.slice(0, 3).join("、")}`,
        followsLinks: follows.slice(0, 8),
      };
    }
    return {
      verdict: "needs_approval",
      risk: `這個指令要讀授權資料夾外面的東西：${outside.slice(0, 3).join("、")}`,
      outsideRoot: outside.slice(0, 8),
    };
  }
  // 不是唯讀的指令本來就要核准，但卡片上該說出**為什麼要小心**。碰到憑證形狀
  // 時把它講出來 —— 「這個指令會改東西」跟「這個指令會讀你的金鑰」是兩種風險，
  // 而使用者是看著那句話按下同意的。
  const creds = credentialShapesIn(cmd);
  const destructive = bashDestructiveRisk(cmd);
  if (creds.length > 0) {
    const note = `這個指令看起來會碰到憑證：${creds.slice(0, 3).join("、")}`;
    return {
      verdict: "needs_approval",
      risk: destructive ? `${destructive}；${note}` : note,
      credentials: creds.slice(0, 8),
    };
  }
  const opaque = opaqueCommandRisk(cmd);
  if (opaque) return { verdict: "needs_approval", risk: destructive ? `${destructive}；${opaque}` : opaque };
  return { verdict: "needs_approval", risk: destructive };
}

/**
 * 看字串說不出它會做什麼的指令（2026-11-12 驗收）：`sed` 的 `e`／`s///e` 會執行指令、`r`／`R`
 * 讀執行時才知道的檔名；`sort --files0-from` 也一樣。卡片要講出為什麼要問。
 */
const OPTION_RISK_VERBS = new Set(["tree", "yq", "file", "uniq", "md5sum", "sha1sum", "sha256sum"]);

function opaqueCommandRisk(cmd) {
  for (const segment of String(cmd ?? "").split(/;|&&|\|\||\||\n/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    const verb = (words[0] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
    if (verb === "sed") return "sed 可能依內容執行指令或讀其他檔案，無法事先確認它會碰到什麼";
    if (verb === "sort" && words.some((w) => w.startsWith("--files0"))) return "sort --files0-from 讀的檔案是執行時才決定的，無法事先確認範圍";
    if (verb === "less" || verb === "more") return `${verb} 可以從裡面下指令開 shell，用 cat 看檔案就不用問`;
    if ((verb === "rg" && words.some((w) => /^--pre|^--search-zip|^-[A-Za-z]*z/.test(w))) ||
        (verb === "ag" && words.some((w) => w.startsWith("--pager"))) ||
        (verb === "sort" && words.some((w) => w.startsWith("--compress")))) return `${verb} 的這個選項會執行其他程式`;
    if ((verb === "du" || verb === "wc") && words.some((w) => w.startsWith("--files0"))) return `${verb} --files0-from 讀的檔案是執行時才決定的，無法事先確認範圍`;
    const guard = OPTION_RISK_VERBS.has(verb) ? ARGUMENT_GUARDS[verb] : null;
    if (guard && !guard(` ${segment.trim()}`)) return `${verb} 的這個用法會改東西、執行其他程式或讀執行時才決定的檔案`;
  }
  return null;
}

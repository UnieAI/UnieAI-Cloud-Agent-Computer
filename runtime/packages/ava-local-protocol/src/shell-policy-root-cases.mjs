/**
 * 授權資料夾界內／界外的判定表 —— daemon（shell-policy.mjs）與引擎（ava-engine/src/command-policy.mjs）
 * **共用同一張**。兩份實作各自都要對每一列給出預期的判定（不只彼此一致：兩份一起錯也會一致）。
 *
 * 用的地方：
 *   - src/shell-policy-root.test.mjs（daemon 那份）
 *   - runtime/apps/ava-engine/test/policy-copies-agree.test.mjs（兩份逐列比）
 *
 * 每一列：[授權資料夾, 指令, 預期判定]。只放 `isReadOnlyCommand` 會放行的指令 —— 這張表驗的是
 * 「唯讀但讀到界外」那一條，不是動詞分級。
 */

export const POSIX_ROOT = "/Users/a/proj";
export const WIN_ROOT = "C:/Users/a/proj";

/** 第三輪驗收（2026-11-12）報告裡的每一條，加上我自己找的對抗性例子。 */
export const ROOT_CASES = [
  // 1. -Name:value / --name=value 的值要看
  [WIN_ROOT, "cat -Path:C:\\Users\\a\\Documents\\x.txt", "needs_approval"],
  // PowerShell 也接受 – — ―（U+2013/2014/2015）當參數前綴
  [WIN_ROOT, "cat \u2013Path:C:\\Users\\a\\Documents\\x.txt", "needs_approval"],
  [WIN_ROOT, "cat \u2014Path:..\\x", "needs_approval"],
  [WIN_ROOT, "cat \u2013Path:\\\\srv\\s\\x", "needs_approval"],
  [WIN_ROOT, "cat \u2015LiteralPath:D:x", "needs_approval"],
  [WIN_ROOT, "cat \u2013Path:src\\x.txt", "read_only"],
  // 黏住的值：不只看第一個 = 或 :
  [POSIX_ROOT, "grep -e:x=/etc/passwd foo", "needs_approval"],
  [POSIX_ROOT, "cat --a=b:/etc/passwd", "needs_approval"],
  [WIN_ROOT, "cat -LiteralPath:C:\\Users\\a\\Documents\\x.txt", "needs_approval"],
  [WIN_ROOT, "cat -Path:\\\\server\\share\\x", "needs_approval"],
  [WIN_ROOT, "cat -Path:..\\x.txt", "needs_approval"],
  [WIN_ROOT, "cat -Path:~\\x.txt", "needs_approval"],
  [WIN_ROOT, "ls -Path:HKLM:\\Software", "needs_approval"],
  [WIN_ROOT, "cat -Path:FileSystem::C:\\x.txt", "needs_approval"],
  [WIN_ROOT, "cat -Path:C:\\Users\\a\\proj\\x.txt", "read_only"],
  [WIN_ROOT, "cat -Path:src\\x.txt", "read_only"],
  [POSIX_ROOT, "grep --file=/etc/passwd x", "needs_approval"],
  [POSIX_ROOT, "grep --file=../x x", "needs_approval"],
  [POSIX_ROOT, "grep -f/etc/passwd x", "needs_approval"],
  [POSIX_ROOT, "grep -f../x x", "needs_approval"],
  [POSIX_ROOT, "rg --ignore-file=~/x foo", "needs_approval"],
  [POSIX_ROOT, "rg foo --glob=../** .", "needs_approval"],
  [POSIX_ROOT, "grep -rn foo --include=*.ts .", "read_only"],
  [POSIX_ROOT, "grep -rn foo --exclude-dir=node_modules src", "read_only"],
  [POSIX_ROOT, "ls --color=auto", "read_only"],

  // 2. 以 ~ 開頭的一律界外
  [POSIX_ROOT, "ls ~+/..", "needs_approval"],
  [POSIX_ROOT, "ls ~-", "needs_approval"],
  [POSIX_ROOT, "cat ~root/.bashrc", "needs_approval"],
  [POSIX_ROOT, "cat ~a/x", "needs_approval"],
  [POSIX_ROOT, "ls ~", "needs_approval"],
  [POSIX_ROOT, "cat a=~/x", "needs_approval"],
  [WIN_ROOT, "ls ~+", "needs_approval"],
  [WIN_ROOT, "cat ~a\\x", "needs_approval"],

  // 3. 引號是接起來、不是換成空白；POSIX 下 \ 是跳脫
  [POSIX_ROOT, `cat .""./x`, "needs_approval"],
  [POSIX_ROOT, "cat .\\./x", "needs_approval"],
  [POSIX_ROOT, "cat .''./x", "needs_approval"],
  [POSIX_ROOT, `cat '.'.'/x'`, "needs_approval"],
  [POSIX_ROOT, `cat "/"etc/hosts`, "needs_approval"],
  [POSIX_ROOT, `cat /e"tc"/hosts`, "needs_approval"],
  [POSIX_ROOT, "cat \\/etc/hosts", "needs_approval"],
  // POSIX 資料夾下 `\` 是跳脫、不是分隔符（2026-11-16）：常見的唯讀指令不用問 ……
  [POSIX_ROOT, "tr '\\n' ' ' README.md", "read_only"],
  [POSIX_ROOT, "grep -c '\\.' a.txt", "read_only"],
  [POSIX_ROOT, "grep -E '\\bfoo' src/a.ts", "read_only"],
  [POSIX_ROOT, "head -c 10 /dev/zero | tr '\\0' 'x'", "read_only"],
  [POSIX_ROOT, "echo 'a\\tb'", "read_only"],
  // …… 拿掉跳脫之後出界的照樣要問
  [POSIX_ROOT, "cat ..\\/..\\/etc/passwd", "needs_approval"],
  [POSIX_ROOT, "cat '..'\\/'..'/etc/passwd", "needs_approval"],
  [POSIX_ROOT, "cat 'C:\\Users\\a\\x'", "needs_approval"],
  [POSIX_ROOT, `cat $'\\x2e\\x2e/x'`, "needs_approval"],
  [POSIX_ROOT, `cat $"../x"`, "needs_approval"],
  [POSIX_ROOT, "cat < /etc/hosts", "needs_approval"],
  [POSIX_ROOT, "cat 0</etc/hosts", "needs_approval"],
  [WIN_ROOT, `cat .""./x`, "needs_approval"],
  [WIN_ROOT, `cat .''.\\x`, "needs_approval"],
  [WIN_ROOT, `cat "C:"\\Windows\\win.ini`, "needs_approval"],
  [WIN_ROOT, "cat src\\a.ts,C:\\Windows\\win.ini", "needs_approval"],   // PowerShell 的 , 是陣列
  [WIN_ROOT, "cat src\\a.ts,src\\b.ts", "read_only"],

  // 4. 大括號展開
  [POSIX_ROOT, "cat {/etc/passwd,x}", "needs_approval"],
  [POSIX_ROOT, "ls {..,.}", "needs_approval"],
  [POSIX_ROOT, "ls {.,.}{.,.}", "needs_approval"],
  [POSIX_ROOT, "cat x{,/../../y}", "needs_approval"],
  [POSIX_ROOT, "cat {a..c}", "needs_approval"],
  [POSIX_ROOT, `cat '{/etc/passwd,x}'`, "read_only"],          // 引號裡不展開
  [POSIX_ROOT, "git show HEAD@{1}", "read_only"],                // 沒有逗號、沒有 .. 不展開
  [WIN_ROOT, "cat {C:\\x}", "needs_approval"],                    // PowerShell 的指令區塊

  // 5. 指令替換、變數
  [POSIX_ROOT, "cat $1/etc/hosts", "needs_approval"],
  [POSIX_ROOT, "cat $@", "needs_approval"],
  [POSIX_ROOT, "cat $_", "needs_approval"],
  [POSIX_ROOT, "cat $0", "needs_approval"],
  [POSIX_ROOT, "ls src; echo EXIT:$?", "read_only"],           // $? 是數字，不是路徑
  [POSIX_ROOT, "echo $$ $#", "read_only"],
  [POSIX_ROOT, `cat "$HOME"/x`, "needs_approval"],
  [WIN_ROOT, "cat @args", "needs_approval"],
  [WIN_ROOT, "cat --% C:\\x", "needs_approval"],

  // glob 可能匹配到 ..
  [POSIX_ROOT, "ls .*", "needs_approval"],
  [POSIX_ROOT, "cat .?/x", "needs_approval"],
  [POSIX_ROOT, "cat [.][.]/x", "needs_approval"],
  [POSIX_ROOT, "cat /???/hosts", "needs_approval"],
  [POSIX_ROOT, "cat */../../x", "needs_approval"],
  [POSIX_ROOT, "ls *", "read_only"],
  [POSIX_ROOT, "cat src/*.ts", "read_only"],
  [POSIX_ROOT, "cat */../x", "read_only"],
  [POSIX_ROOT, `find . -name "*.ts"`, "read_only"],
  [POSIX_ROOT, "find . -name *.ts", "read_only"],

  // PowerShell：萬用字元由 cmdlet 自己展開，引號擋不住（2026-11-12 第二輪驗收：`type "k*\dat"` 經 junction 讀到 ~/.ssh）
  [WIN_ROOT, `type "k*\\dat"`, "needs_approval"],
  [WIN_ROOT, `cat "k?ys\\dat"`, "needs_approval"],
  [WIN_ROOT, "type 'k[e]ys/dat'", "needs_approval"],
  [WIN_ROOT, `ls "k*\\*"`, "needs_approval"],
  [WIN_ROOT, "cat src\\*.ts", "needs_approval"],
  [WIN_ROOT, "cat -LiteralPath 'a[1].txt'", "needs_approval"],      // 寧可多問：不分 -Path／-LiteralPath
  [POSIX_ROOT, `cat "src/*.ts"`, "read_only"],                         // bash 的引號裡不展開

  // 遞迴時自己跟著符號連結走的旗標 → 字面檢查證明不了，問
  [POSIX_ROOT, "grep -R D .", "needs_approval"],
  [POSIX_ROOT, "grep -R D", "needs_approval"],
  [POSIX_ROOT, `grep -R "" .`, "needs_approval"],
  [POSIX_ROOT, "grep -nR D src", "needs_approval"],
  [POSIX_ROOT, "grep --dereference-recursive D .", "needs_approval"],
  [POSIX_ROOT, "grep --deref D .", "needs_approval"],                  // GNU 的唯一前綴
  [POSIX_ROOT, "rg --follow D", "needs_approval"],
  [POSIX_ROOT, "rg -L D", "needs_approval"],
  [POSIX_ROOT, "rg -uL D", "needs_approval"],
  [POSIX_ROOT, "ag --follow D", "needs_approval"],
  [POSIX_ROOT, "fd -L x", "needs_approval"],
  [POSIX_ROOT, "ls -RL .", "needs_approval"],
  [POSIX_ROOT, "ls -L link", "needs_approval"],
  [POSIX_ROOT, "ls --dereference -R", "needs_approval"],
  [POSIX_ROOT, "du -L .", "needs_approval"],
  [POSIX_ROOT, "du -sL src", "needs_approval"],
  [POSIX_ROOT, "tree -l", "needs_approval"],
  [POSIX_ROOT, "find -L . -name x", "needs_approval"],
  [POSIX_ROOT, "find . -follow -name x", "needs_approval"],
  [POSIX_ROOT, "ls src | grep -R D .", "needs_approval"],
  [POSIX_ROOT, `grep "-R" D .`, "needs_approval"],                     // 引號拿掉還是 -R
  [WIN_ROOT, "ls -Recurse", "needs_approval"],                          // Windows PowerShell 5.1 走進 junction
  [WIN_ROOT, "ls -r src", "needs_approval"],
  [WIN_ROOT, "ls -FollowSymlink -Recurse", "needs_approval"],
  [WIN_ROOT, "rg -L D", "needs_approval"],
  [POSIX_ROOT, "grep -rn D src", "read_only"],                         // -r 只跟指令上寫的連結（字面檢查查過）
  [POSIX_ROOT, "grep -r -- -R src", "read_only"],                      // `--` 之後不是旗標
  [POSIX_ROOT, "ls -R src", "read_only"],
  [POSIX_ROOT, "tree -L 2", "read_only"],                              // -L 是層數，-l 才是跟連結
  [POSIX_ROOT, "find . -name x", "read_only"],
  [POSIX_ROOT, "du -sh src", "read_only"],
  [POSIX_ROOT, "rg -n foo src", "read_only"],
  [WIN_ROOT, "ls src", "read_only"],

  // 一般的唯讀指令 —— 不能多問（否則核准卡片又會淹沒使用者）
  [POSIX_ROOT, "ls", "read_only"],
  [POSIX_ROOT, "ls -la", "read_only"],
  [POSIX_ROOT, "cat src/x.ts", "read_only"],
  [POSIX_ROOT, "git status", "read_only"],
  [POSIX_ROOT, "git log --oneline -5", "read_only"],
  [POSIX_ROOT, "git diff HEAD~1", "read_only"],
  [POSIX_ROOT, "git show HEAD~1:src/a.ts", "read_only"],
  [POSIX_ROOT, "rg foo src", "read_only"],
  [POSIX_ROOT, "grep -n x ./a", "read_only"],
  [POSIX_ROOT, `grep -rn "TODO" src`, "read_only"],
  [POSIX_ROOT, `grep -n 'a b' src/x.ts`, "read_only"],
  [POSIX_ROOT, `grep "it's" src/x.ts`, "read_only"],
  [POSIX_ROOT, "grep 'foo$' src/a.ts", "read_only"],
  [POSIX_ROOT, "head -n 20 src/x.ts", "read_only"],
  [POSIX_ROOT, "wc -l src/x.ts 2>/dev/null", "read_only"],
  [POSIX_ROOT, "ls -la 2>&1 | head", "read_only"],
  [POSIX_ROOT, "cat /Users/a/proj/src/x.ts", "read_only"],
  [POSIX_ROOT, "cat ./a/../b.txt", "read_only"],
  [POSIX_ROOT, "sort -t: -k2 src/x.txt", "read_only"],
  [POSIX_ROOT, "node --version", "read_only"],
  [WIN_ROOT, "ls", "read_only"],
  [WIN_ROOT, "cat src\\x.ts", "read_only"],
  [WIN_ROOT, "cat src/x.ts", "read_only"],
  [WIN_ROOT, "git status", "read_only"],
  [WIN_ROOT, "rg foo src", "read_only"],
  [WIN_ROOT, "grep -n x .\\a", "read_only"],
  [WIN_ROOT, `cat "src\\a b.ts"`, "read_only"],
  [WIN_ROOT, `cat 'it''s.txt'`, "read_only"],
  [WIN_ROOT, "cat C:\\Users\\a\\proj\\README.md", "read_only"],
  // 2026-11-12 第三輪複查：sed 會執行指令／讀執行時才知道的檔名，一律要核准
  [POSIX_ROOT, "echo x | sed '1e id'", "needs_approval"],
  [POSIX_ROOT, "sed 's/x/id/e' f", "needs_approval"],
  [POSIX_ROOT, "sed -n '1r a/b/p' sub", "needs_approval"],
  [POSIX_ROOT, "sed -n 1p src/a.ts", "needs_approval"],
  // 反斜線藏起來的跟連結旗標
  [POSIX_ROOT, "grep -\\R S .", "needs_approval"],
  [POSIX_ROOT, "find -\\L . -name p", "needs_approval"],
  // diff 遞迴／-N
  [POSIX_ROOT, "diff -rN a sub", "needs_approval"],
  [POSIX_ROOT, "diff -r a b", "needs_approval"],
  [POSIX_ROOT, "diff --new-file a b", "needs_approval"],
  [POSIX_ROOT, "diff a.txt b.txt", "read_only"],
  // 執行時才知道的檔名
  [POSIX_ROOT, "printf a | sort --files0-from=-", "needs_approval"],
  [POSIX_ROOT, "sort src/a.txt", "read_only"],
  // Windows：-s 是 -Recurse 的別名；冒號帶值
  [WIN_ROOT, "ls -s", "needs_approval"],
  [WIN_ROOT, "ls -Recurse:1", "needs_approval"],
  [WIN_ROOT, "ls src", "read_only"],
  // 會執行其他程式的選項／讀執行時才知道的檔名清單
  [POSIX_ROOT, "rg --pre ./x foo .", "needs_approval"],
  [POSIX_ROOT, "rg --pre=./x foo", "needs_approval"],
  [POSIX_ROOT, "rg -z foo .", "needs_approval"],
  [POSIX_ROOT, "ag --pager=./x foo", "needs_approval"],
  [POSIX_ROOT, "sort --compress-program=./x src/a.txt", "needs_approval"],
  [POSIX_ROOT, "du --files0-from=list", "needs_approval"],
  [POSIX_ROOT, "wc --files0-from=list", "needs_approval"],
  [POSIX_ROOT, "less src/a.ts", "needs_approval"],
  [POSIX_ROOT, "rg -n foo src", "read_only"],
  [POSIX_ROOT, "wc -l src/a.ts", "read_only"],
  // 寫檔／依清單讀檔的選項
  [POSIX_ROOT, "tree -o out.txt", "needs_approval"],
  [POSIX_ROOT, "yq -i '.a=1' src/c.yaml", "needs_approval"],
  [POSIX_ROOT, "file -C -m magic", "needs_approval"],
  [POSIX_ROOT, "uniq src/a.txt src/b.txt", "needs_approval"],
  [POSIX_ROOT, "sha256sum -c sums.txt", "needs_approval"],
  [POSIX_ROOT, "tree src", "read_only"],
  [POSIX_ROOT, "uniq -c src/a.txt", "read_only"],
  [POSIX_ROOT, "sha256sum src/a.txt", "read_only"],
];

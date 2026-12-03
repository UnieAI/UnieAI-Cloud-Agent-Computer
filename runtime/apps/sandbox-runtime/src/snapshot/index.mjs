// A1.4 — opencode-port step snapshot (sandbox side).
//
// Two ops:
//   snapshotCreate(sandboxId)         → { hash }   git write-tree
//   snapshotRestore(sandboxId, hash)  → { ok }     git read-tree + checkout-index
//
// Storage convention (matches opencode's snapshot/index.ts:56-131):
//   GIT_DIR=/snapshots/.git GIT_WORK_TREE=/workspace
//
// The .git directory is intentionally OUTSIDE /workspace so the user's
// real project (if any) keeps its own .git untouched, and so a
// `rm -rf /workspace/*` revert via checkout-index never wipes our
// snapshot history. The directory is created lazily on first
// snapshotCreate call.
//
// Sandbox image requirement: `git` must be on PATH. The cm-agent
// Dockerfile ships it; stub mode uses the host git.

import { getBackend, sandboxTraits } from "../cube/index.mjs";
import { SandboxError } from "../shared/error.mjs";
import { log } from "../shared/log.mjs";
import { chunkDecoder } from "../exec/utf8-chunks.mjs";

const SNAPSHOT_GIT_DIR = "/snapshots/.git";
const SNAPSHOT_WORK_TREE = "/workspace";

// Single `export` block prepended to every snapshot command. Using
// `export` instead of per-command `KEY=VAL git ...` inline assignments
// means subsequent git commands in the same bash invocation inherit
// the env automatically — refactors that drop the explicit prefix on
// one command won't silently produce hashes from the WRONG GIT_DIR.
//
// Reviewers: keep this as a constant header that every snapshot
// command starts with. opencode's snapshot/index.ts uses the same
// pattern.
const GIT_ENV_HEADER =
  `export GIT_DIR=${SNAPSHOT_GIT_DIR}; ` +
  `export GIT_WORK_TREE=${SNAPSHOT_WORK_TREE}; `;

/**
 * Version history runs git against /snapshots INSIDE the sandbox. A backend
 * whose traits say it has neither (`snapshots: false`) answers 501 for the whole
 * family, rather than a 500 from a git that is not there.
 */
function assertSnapshots(sandboxId) {
  if (sandboxTraits(sandboxId).snapshots === false) {
    throw new SandboxError("not_supported", "version history (snapshots) is not available in this sandbox's runtime", 501);
  }
}

/**
 * Run a sandbox bash command, capture stdout, wait for exit. Resolves
 * `{ stdout, stderr, code }`. Rejects on backend error.
 *
 * Not exposed — purely an internal helper for the snapshot ops below.
 */
function runShell(sandboxId, command, { timeoutMs = 30_000 } = {}) {
  return new Promise(async (resolve, reject) => {
    try {
      const backend = getBackend(sandboxId);
      const handle = await backend.execProcess(sandboxId, {
        kind: "bash",
        command,
        timeoutMs
      });
      let stdout = "";
      let stderr = "";
      // One stream each: a CJK path cut between two chunks must not come back as U+FFFD (exec/utf8-chunks.mjs).
      const outText = chunkDecoder();
      const errText = chunkDecoder();
      handle.on("stdout", (c) => { stdout += outText.write(c); });
      handle.on("stderr", (c) => { stderr += errText.write(c); });
      handle.on("exit", ({ code, error }) => {
        stdout += outText.end();
        stderr += errText.end();
        if (error) return reject(new Error(error));
        resolve({ stdout, stderr, code: code === null ? -1 : Number(code) });
      });
      handle.on("error", (err) => reject(err));
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * 每個沙盒的快照操作排成一列（2026-11-12 驗收）。
 *
 * snapshotCreate（`git add -A` 寫 /snapshots/.git/index）、snapshotRestore、snapshotRestoreFile 都會動同一個
 * index。兩個對話共用一台沙盒（byUser 重用、母對話＋子對話、兩個分頁）同時到一輪的邊界，或 app 的輪前快照撞上
 * 開機時的 baseline，其中一個 `git add -A` 拿不到 index.lock 就失敗（正式站 2026-11-12T03:35:29Z
 * `Unable to create '/snapshots/.git/index.lock': File exists`）—— 那一輪沒有基準，回溯／版本歷史跳過它。
 * 同一個行程內排隊就不會互撞；失敗不會卡住後面的。
 */
const _snapshotChains = new Map(); // sandboxId -> tail promise
export function withSnapshotLock(sandboxId, fn) {
  const key = String(sandboxId);
  const prev = _snapshotChains.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  _snapshotChains.set(key, tail);
  tail.then(() => { if (_snapshotChains.get(key) === tail) _snapshotChains.delete(key); });
  return run;
}

/**
 * 等這幾台沙盒**現在排著的**快照操作做完（2026-11-13，沙盒關著也能看版本歷史）。
 *
 * 主機那一端的唯讀查詢（snapshot/host-history.mjs）不拿 git 的任何鎖、也不寫快照倉庫，所以本來就撞不到
 * 沙盒裡的 git；這一道只是讓它不要在同一個工作區的 `git add -A` 正在跑的時候開始讀 —— 讀到的是那一張拍完的
 * 樣子，不是拍到一半的。只等「呼叫的這一刻已經排著的」，不排進隊伍：之後才排進來的不等，也不會被它擋住。
 * 等太久（timeoutMs）就不等了，照樣讀 —— 讀的結果仍然是某一個完整的版本（git 用 lock＋rename 換 index 與 ref）。
 */
export async function awaitSnapshotQuiet(sandboxIds, { timeoutMs = 10_000 } = {}) {
  const tails = [];
  for (const id of sandboxIds || []) {
    const t = _snapshotChains.get(String(id));
    if (t) tails.push(t);
  }
  if (!tails.length) return true;
  let timer = null;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), Math.max(1, timeoutMs)); });
  const done = Promise.all(tails).then(() => true, () => true);
  try {
    return await Promise.race([done, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 被打斷的 git（部署時被認領回來的容器、行程被殺）會留下 index.lock，之後每一次快照都失敗。
 * 只清「超過 2 分鐘、而且沒有 git 在跑」的那一個：排隊之後同一台沙盒裡不會有我們自己的 git 跟它並行，
 * pgrep 再擋使用者自己在跑的 git（沒有 pgrep 就只看年齡）。
 */
const STALE_INDEX_LOCK_CMD =
  `if [ -n "$(find ${SNAPSHOT_GIT_DIR} -maxdepth 1 -name index.lock -mmin +2 2>/dev/null)" ]; then ` +
  `if command -v pgrep >/dev/null 2>&1 && pgrep -x git >/dev/null 2>&1; then :; else rm -f ${SNAPSHOT_GIT_DIR}/index.lock; fi; fi`;

/**
 * Ensure the snapshot git store is initialized without rewriting its config
 * on every snapshot. Reinitializing an existing repo still takes config.lock.
 */
async function ensureSnapshotInit(sandboxId, shell = runShell) {
  // Require a usable repository. A partially created directory still needs init.
  const cmd =
    GIT_ENV_HEADER +
    // 先清殘留的 lock（不影響這一串的結束碼：它在 `;` 前面，後面的 && 鏈照樣決定成敗）。
    `${STALE_INDEX_LOCK_CMD}; ` +
    `mkdir -p ${SNAPSHOT_GIT_DIR} ${SNAPSHOT_WORK_TREE} && { ` +
    `if [ -s ${SNAPSHOT_GIT_DIR}/config ] && git rev-parse --git-dir >/dev/null 2>&1; then :; else git init -q; fi; }`;
  const r = await shell(sandboxId, cmd);
  if (r.code !== 0) {
    throw new SandboxError(
      "snapshot_init_failed",
      `git init failed: ${r.stderr || `exit ${r.code}`}`,
      500
    );
  }
}

/** The commit step reports which of the three things happened, by echoing one. */
const COMMITTED_MARKER = "__snapshot_committed__";
const DEDUPE_MARKER = "__snapshot_dedupe__";

/**
 * Capture a tree snapshot. Returns the git tree hash (40-char hex).
 * Caller persists the hash as part of the tool's emit frame so a
 * future revert can pin to this state.
 */
export function snapshotCreate(sandboxId, opts = {}) {
  assertSnapshots(sandboxId);
  return withSnapshotLock(sandboxId, () => snapshotCreateUnlocked(sandboxId, opts));
}

/**
 * 快照是誰拍的（2026-11-12 roy：「新對話會覆蓋其他對話留在共用工作區的檔案」）。
 *
 * `/snapshots` 是**整個工作區擁有者**一份（users/<id>、groups/<id>、orgs/<id>…），同一個工作區裡的
 * 每個對話、每個成員都往同一條 `refs/heads/snapshots` 上疊。以前的 commit 只寫時間，所以
 * 「回到上一輪」拿到的常常是別的對話拍的那一張，而整棵樹還原（`git clean -fd`）會把那之後
 * **所有人**新增的檔刪掉、改過的檔倒回去。
 *
 * 現在每一張帶 `[session=<id> phase=pre|exec|end]`：
 *   · `pre`  —— 這個對話的一輪**開始動工作區之前**拍的；從這一張到下一張之間的改動，是那一輪的。
 *   · `exec` —— 同一輪中間、一個 shell 指令前後拍的（app 的共用工作區守門，lib/agent-code/exec-overwrite-guard.ts）。
 *              跟 `pre` 一樣代表「這一輪還開著」，但不是回溯點（rewind 只回到 `pre`）。
 *   · `end`  —— 這一輪結束時拍的；之後的改動不屬於它。
 *   · 沒有標籤 —— 開機的 baseline、舊版本留下的；之後的改動「不知道是誰的」。
 * 讀的那一端（lib/agent-code/snapshot-attribution.ts）靠這個判斷一個檔是不是這個對話自己改的。
 *
 * 標籤放在 subject 裡（不是 git trailer）：`%s` 每個 git 版本都有，版本歷史面板本來就讀它。
 */
const SESSION_LABEL_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SNAPSHOT_PHASES = new Set(["pre", "exec", "end"]);
/** 一張 `exec` 最多記幾個「使用者確認要改的別的對話的檔」（見 `accepted`）。 */
export const SNAPSHOT_ACCEPT_MAX = 50;

/** 工作區相對路徑、沒有 `..`、沒有換行／控制字元 —— 進得了標籤的路徑。 */
function acceptablePath(p) {
  if (typeof p !== "string") return null;
  const rel = p.replace(/^\.?\/+/, "").replace(/\/+/g, "/");
  if (!rel || rel.length > 1024 || rel.split("/").includes("..") || /[\x00-\x1f\x7f]/.test(rel)) return null;
  return rel;
}

/**
 * 「這個對話確認要改這幾個別的對話的檔」（2026-11-12 審查：使用者要更新另一個對話的檔，下一輪
 * 又被守門擋回去）。記在快照的標籤裡，跟著歷史走（重開機、換 process 都還在）：
 * `accept=<base64url(JSON 路徑陣列)>`。base64url 只有 [A-Za-z0-9_-]，放進雙引號裡是安全的。
 */
function encodeAccepted(accepted) {
  if (!Array.isArray(accepted)) return "";
  const paths = [...new Set(accepted.map(acceptablePath).filter(Boolean))].slice(0, SNAPSHOT_ACCEPT_MAX);
  if (!paths.length) return "";
  return Buffer.from(JSON.stringify(paths), "utf8").toString("base64url");
}

function decodeAccepted(b64) {
  if (!b64) return [];
  try {
    const v = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
    return Array.isArray(v) ? v.map(acceptablePath).filter(Boolean).slice(0, SNAPSHOT_ACCEPT_MAX) : [];
  } catch {
    return [];
  }
}

/**
 * `{ session, phase, accepted? }` → `[session=… phase=…]`（`exec` 帶確認清單時多一段 ` accept=…`）；
 * session／phase 任何一個不合格就是沒有標籤（null）。
 */
export function snapshotLabel(session, phase, accepted) {
  const s = typeof session === "string" ? session.trim() : "";
  const p = typeof phase === "string" ? phase.trim() : "";
  if (!SESSION_LABEL_RE.test(s) || !SNAPSHOT_PHASES.has(p)) return null;
  const acc = p === "exec" ? encodeAccepted(accepted) : "";
  return acc ? `[session=${s} phase=${p} accept=${acc}]` : `[session=${s} phase=${p}]`;
}

/** subject → `{ session, phase, accepted }`；沒有標籤的是兩個 null、空的 accepted。 */
export function parseSnapshotLabel(subject) {
  const m = /\[session=([A-Za-z0-9_.:-]{1,128}) phase=(pre|exec|end)(?: accept=([A-Za-z0-9_-]{1,16384}))?\]/.exec(String(subject || ""));
  return m ? { session: m[1], phase: m[2], accepted: decodeAccepted(m[3]) } : { session: null, phase: null, accepted: [] };
}

/**
 * 跟 tip 同一棵樹時，哪些 tip 的標籤算「同一張」（不另起一筆）。
 *
 * 一般是一模一樣的標籤。`exec` 多認同一個對話的 `pre`／`exec`：一輪中間每個指令前後各拍一次，
 * 沒有改動的指令不該在歷史上疊一堆空的 commit；它們跟那一輪的 `pre` 講的是同一件事（「這一輪開著」）。
 * 反過來不成立：`pre`（新一輪的回溯點）與 `end`（這一輪收掉）一定要留下來；帶確認清單的 `exec`
 * 也一定要留下來（那份清單只記在這一筆上）。
 * 標籤與 session 都已經驗過（只有 [A-Za-z0-9_.:-]），放進 case 的雙引號裡是安全的。
 */
function dedupePatterns(label, session, phase) {
  if (phase !== "exec" || label.includes(" accept=")) return `*"${label}"`;
  const s = String(session).trim();
  return `*"${label}"|*"[session=${s} phase=pre]"`;
}

/**
 * 「部署之前就在的檔」的起點（2026-11-12 審查：沒有標籤的舊歷史，等於每個舊檔都沒人管）。
 *
 * 第一次拍**帶標籤**的快照、而 tip 還是沒有標籤的那一張時，把那一張記成 `refs/snapshot-meta/legacy`
 * —— 只記一次，之後不再動。那棵樹裡的檔就是「標籤開始之前，別的對話（或使用者）留下來的」；
 * app 的指令守門（lib/agent-code/exec-overwrite-guard.ts）從這一刻起也看著它們，不必等哪一輪
 * 帶標籤地碰過它們一次。
 */
export const LEGACY_REF = "refs/snapshot-meta/legacy";

async function snapshotCreateUnlocked(sandboxId, { shell = runShell, session, phase, accepted } = {}) {
  const label = snapshotLabel(session, phase, accepted);
  await ensureSnapshotInit(sandboxId, shell);
  // `add -A` stages everything (creates / modifies / deletes).
  // `write-tree` then snapshots the index AS a tree object. No commit —
  // we don't need history (orphan trees are fine; periodic git gc
  // cleans up untreed objects every N days, see snapshot/gc.mjs).
  // `--ignore-errors` + `;`：一個讀不到的檔案（例如 root 擁有、0600）不可以讓整個快照失敗 —— 以前
  // `add -A` 一碰到它就 exit 非 0，那個工作區從此每一輪的快照都失敗、版本歷史靜靜斷掉（2026-11-07 正式站
  // `open("mock-api/crm/assets.json"): Permission denied`）。讀不到的那個不進快照，其他照常。
  // 儲存區本身壞掉（唯讀、滿了）時 `write-tree` 寫不出 tree 物件照樣失敗，該吵的照樣吵（readonly-store-alarm）。
  const cmd = GIT_ENV_HEADER + "git add -A --ignore-errors; git write-tree";
  const r = await shell(sandboxId, cmd);
  if (r.code !== 0) {
    throw new SandboxError(
      "snapshot_create_failed",
      `git write-tree failed: ${r.stderr || `exit ${r.code}`}`,
      500
    );
  }
  const hash = String(r.stdout || "").trim();
  // Also record the tree as a COMMIT on refs/heads/snapshots so the history is
  // browsable/restorable with plain git (`git log snapshots`,
  // `git checkout <hash> -- <file>`) — both by the file-panel restore UI and by
  // the agent itself inside the sandbox (the /snapshots store is now durable).
  //
  // THIS BLOCK *IS* THE 版本歷史 LIST. The engine only consumes the write-tree
  // hash above, so a failure here leaves a valid snapshot — which is why it was
  // written as `.catch(() => {}) … || true` and never failed the call. But what
  // the USER loses when it fails is the whole feature: the ref stops moving, so
  // the panel lists nothing new and says "尚無版本記錄", forever, in silence.
  // That is what happened on prod for the 17 snapshot stores still owned by
  // root at mode 0755 (2026-10-08 A2). So: still never throws, but it now
  // REPORTS — one structured log line here, plus `committed` in the response so
  // the app can tell the user the history is not accumulating.
  let committed = true;
  let commitError = null;
  let commitId = null;
  if (/^[0-9a-f]{40}$/.test(hash)) {
    const commitCmd =
      GIT_ENV_HEADER +
      // parent = current tip (if any); message carries an ISO-ish stamp built
      // in-shell (the sandbox clock) so the UI can label turns without a schema.
      // Dedupe: the app triggers a snapshot at EVERY turn boundary, so skip the
      // commit when the tip already points at this exact tree — otherwise idle
      // turns pile up identical entries in the 版本歷史 list.
      // NB: `\${_p...}` / `\$_p` are escaped so JS leaves the shell expansion
      // intact; only `${hash}` is a JS interpolation.
      //
      // The two markers are how "nothing to do" is told apart from "it failed":
      // without them the dedupe branch and a swallowed error both exit 0. And
      // `2>/dev/null` is deliberately NOT on commit-tree/update-ref any more —
      // their stderr ("Permission denied") is the only thing that names the
      // cause. No trailing `|| true`, for the same reason.
      //
      // 帶標籤時，「同一棵樹」還不夠 dedupe：tip 也得是**同一個標籤**。別的對話拍的那一張，
      // 樹一樣也要另起一筆（空的 commit），否則這一輪之後的改動會被算到 tip 那個對話頭上。
      // 空的 commit 不會出現在版本歷史裡（snapshotList 把跟上一筆同一棵樹的收掉）。
      // 標籤只含 [A-Za-z0-9_.:-]（snapshotLabel 驗過），放進雙引號裡是安全的。
      `_p=$(git rev-parse -q --verify refs/heads/snapshots 2>/dev/null); ` +
      // 部署前的檔的起點（LEGACY_REF）：只在帶標籤、tip 沒有標籤、還沒記過的時候記一次。失敗不影響快照。
      (label
        ? `if [ -n "\$_p" ] && ! git rev-parse -q --verify ${LEGACY_REF} >/dev/null 2>&1; then ` +
          `case "$(git log -1 --format=%s "\$_p" 2>/dev/null)" in *"[session="*) ;; *) git update-ref ${LEGACY_REF} "\$_p" 2>/dev/null;; esac; fi; `
        : ``) +
      `_same=; if [ -n "\$_p" ] && [ "$(git rev-parse -q --verify "\$_p^{tree}" 2>/dev/null)" = "${hash}" ]; then ` +
      (label
        ? `case "$(git log -1 --format=%s "\$_p" 2>/dev/null)" in ${dedupePatterns(label, session, phase)}) _same=1;; esac; `
        : `_same=1; `) +
      `fi; ` +
      `if [ -n "\$_same" ]; then echo ${DEDUPE_MARKER}:\$_p; else ` +
      `_c=$(git -c user.name=agent-snapshot -c user.email=agent@snapshot.local commit-tree ${hash} \${_p:+-p \$_p} -m "snapshot $(date -u +%Y-%m-%dT%H:%M:%SZ)${label ? ` ${label}` : ""}") && ` +
      `git update-ref refs/heads/snapshots "$_c" && echo ${COMMITTED_MARKER}:\$_c; fi`;
    // Never throws: a commit hiccup must not break the engine's per-step
    // capture (the tree hash above is already valid and restorable).
    const c = await shell(sandboxId, commitCmd).catch((err) => ({
      stdout: "",
      stderr: String(err?.message || err),
      code: -1
    }));
    const out = String(c?.stdout || "");
    const moved = out.includes(COMMITTED_MARKER) || out.includes(DEDUPE_MARKER);
    // 那一筆 commit（新拍的，或 dedupe 時沿用的 tip）。app 的指令守門拿它當「指令之前」的位置。
    const m = new RegExp(`(?:${COMMITTED_MARKER}|${DEDUPE_MARKER}):([0-9a-f]{40})`).exec(out);
    if (m) commitId = m[1];
    if (c?.code !== 0 || !moved) {
      committed = false;
      commitError =
        String(c?.stderr || "").trim() ||
        `refs/heads/snapshots not updated (exit ${c?.code})`;
      log("warn", "snapshot.history_commit_failed", {
        sandboxId,
        tree: hash,
        exitCode: c?.code ?? null,
        message: commitError.slice(0, 500)
      });
    }
  }
  // SHA-1 only for now (40 hex chars). Git is transitioning to SHA-256
  // (64 hex chars) but we'll widen this regex when we encounter a
  // sandbox image that ships git with `--object-format=sha256`.
  if (!/^[0-9a-f]{40}$/.test(hash)) {
    throw new SandboxError(
      "snapshot_create_failed",
      `git write-tree returned invalid hash: ${hash.slice(0, 64)}`,
      500
    );
  }
  // `committed` is additive: the engine reads only `hash`. The app reads
  // `committed` to decide whether to tell the user their version history has
  // stopped accumulating (lib/agent-next/workspace-snapshot.ts).
  const extra = commitId ? { commit: commitId } : {};
  return commitError ? { hash, committed, commit_error: commitError, ...extra } : { hash, committed, ...extra };
}

/**
 * 整棵樹還原的開關：`SANDBOX_WHOLE_TREE_RESTORE=on|off`，沒設＝`off`。
 *
 * 2026-11-12 roy「新對話會覆蓋其他對話留在共用工作區的檔案」：`/snapshots` 是工作區擁有者一份，
 * 整棵樹還原（`git clean -fd`）會刪掉同一個工作區裡**所有**對話之後新增的檔、倒回它們改過的檔。
 * app 已經不呼叫它（rewind 與檢閱面板都逐檔還原）；留下來只給維運查案時明確打開。
 * 不認得的值一律當 `off` —— 拼錯不可以變成「打開一個會刪別人檔的端點」。
 */
export function wholeTreeRestoreSwitch(env = process.env) {
  const v = String(env?.SANDBOX_WHOLE_TREE_RESTORE ?? "").trim().toLowerCase();
  if (v && v !== "on" && v !== "off") {
    log("warn", "snapshot.whole_tree_restore_switch_invalid", { value: v.slice(0, 40) });
  }
  return v === "on" ? "on" : "off";
}

/**
 * Restore the working tree to the given snapshot hash. Strategy:
 *   1. `git read-tree HASH` updates the index in place.
 *   2. `git checkout-index -f -a` writes the index back to /workspace,
 *      overwriting any unstaged changes. Files present in /workspace
 *      that don't exist in the snapshot tree are NOT removed — we add a
 *      `git clean -fd /workspace` follow-up to handle that.
 *
 * Destructive: any uncommitted file in /workspace that's not in the
 * snapshot is removed. UI must confirm before invoking.
 */
export async function snapshotRestore(sandboxId, hash, { env = process.env } = {}) {
  assertSnapshots(sandboxId);
  if (!/^[0-9a-f]{40}$/.test(String(hash || ""))) {
    throw new SandboxError(
      "bad_request",
      "snapshot restore requires a 40-char git tree hash",
      400
    );
  }
  if (wholeTreeRestoreSwitch(env) !== "on") {
    throw new SandboxError(
      "whole_tree_restore_disabled",
      "whole-tree restore is turned off: the workspace is shared by every conversation of its owner, and resetting the whole tree " +
        "removes and reverts other conversations' files. Restore specific paths with POST /snapshot/restore-file. " +
        "Operators can turn it on for forensics with SANDBOX_WHOLE_TREE_RESTORE=on.",
      410
    );
  }
  return withSnapshotLock(sandboxId, () => snapshotRestoreUnlocked(sandboxId, hash));
}

async function snapshotRestoreUnlocked(sandboxId, hash) {
  if (!/^[0-9a-f]{40}$/.test(String(hash || ""))) {
    throw new SandboxError(
      "bad_request",
      "snapshot restore requires a 40-char git tree hash",
      400
    );
  }
  // Note: we don't call ensureSnapshotInit — restore requires the .git
  // dir to already exist (otherwise the hash couldn't have been minted).
  // If it's missing, git itself errors out clearly.
  const cmd =
    GIT_ENV_HEADER +
    [
      `git read-tree ${hash}`,
      `git checkout-index -f -a`,
      `git clean -fd -- ${SNAPSHOT_WORK_TREE}`
    ].join(" && ");
  const r = await runShell(sandboxId, cmd, { timeoutMs: 60_000 });
  if (r.code !== 0) {
    throw new SandboxError(
      "snapshot_restore_failed",
      `git restore failed: ${r.stderr || `exit ${r.code}`}`,
      500
    );
  }
  return { ok: true, hash };
}

/**
 * Restore SPECIFIC file(s) from a snapshot into /workspace, WITHOUT resetting
 * the rest of the tree and WITHOUT touching the conversation — the "recover an
 * accidentally-deleted file" path (contrast snapshotRestore, which resets the
 * whole work tree and pairs with a session revert).
 *
 * `hash` is a snapshot tree- or commit-ish (the engine records tree hashes per
 * step; refs/heads/snapshots commits also work). `paths` are workspace-relative.
 * `git checkout <hash> -- <path>` writes each path's snapshot version back
 * (recreating a deleted file / reverting a modified one), leaving every other
 * file — and files not present in that snapshot — untouched.
 *
 * `removeMissing`：那張快照裡**沒有**這個路徑時，把工作區裡那一份刪掉 ——
 * 「還原回基準」對一個基準之後才新增的檔案，意思就是它不該存在。檢閱面板的
 * 逐檔還原要的是這個語意（2026-09-26 UAT B1，D2：沒有它，對話新增的檔一按
 * 還原就是 pathspec 不存在）。版本歷史「找回被刪的檔」不帶它，行為不變。
 */
export function snapshotRestoreFile(sandboxId, hash, paths, opts = {}) {
  assertSnapshots(sandboxId);
  return withSnapshotLock(sandboxId, () => snapshotRestoreFileUnlocked(sandboxId, hash, paths, opts));
}

async function snapshotRestoreFileUnlocked(sandboxId, hash, paths, { removeMissing = false, shell = runShell } = {}) {
  if (!/^[0-9a-f]{40}$/.test(String(hash || ""))) {
    throw new SandboxError(
      "bad_request",
      "restore-file requires a 40-char git tree/commit hash",
      400
    );
  }
  const list = (Array.isArray(paths) ? paths : [paths]).filter(
    (p) => typeof p === "string" && p.trim()
  );
  if (list.length === 0) {
    throw new SandboxError("bad_request", "restore-file requires at least one path", 400);
  }
  // Everything is workspace-relative under /workspace (GIT_WORK_TREE). Reject
  // absolute paths and `..` traversal so a leaked path can't aim git outside it.
  for (const p of list) {
    if (p.startsWith("/") || p.split("/").includes("..")) {
      throw new SandboxError("bad_request", `illegal restore path: ${p}`, 400);
    }
  }
  // Single-quote each pathspec (escaping embedded quotes) so filenames with
  // spaces / CJK / shell metacharacters are passed literally.
  const q = (s) => `'${s.replace(/'/g, "'\\''")}'`;
  const quoted = list.map(q).join(" ");
  const cmd = removeMissing
    // 逐檔判斷：`cat-file -e <hash>:<path>` 說基準裡有 → checkout；沒有 → 刪掉。
    // `set -e` 讓任何一個 checkout 失敗都照實回非零，不會被下一個檔蓋掉。
    ? GIT_ENV_HEADER + "set -e; " + list
      .map((p) => `if git cat-file -e ${hash}:${q(p)} 2>/dev/null; then git checkout ${hash} -- ${q(p)}; else rm -f -- ${q(`${SNAPSHOT_WORK_TREE}/${p}`)}; fi`)
      .join("; ")
    : GIT_ENV_HEADER + `git checkout ${hash} -- ${quoted}`;
  const r = await shell(sandboxId, cmd, { timeoutMs: 60_000 });
  if (r.code !== 0) {
    throw new SandboxError(
      "snapshot_restore_file_failed",
      `git checkout failed: ${r.stderr || `exit ${r.code}`}`,
      500
    );
  }
  return { ok: true, hash, restored: list };
}

/**
 * List recent snapshots from refs/heads/snapshots (newest first). Because
 * /snapshots is weed-mounted per WORKSPACE OWNER (users/<id>/.snapshots), this
 * ref accumulates the owner's snapshots ACROSS sessions — so the file panel can
 * browse the full history, not just the current session. Returns
 * `[{ commit, tree, time, subject }]`; the app uses `tree` for restore-file.
 * Empty array if the ref doesn't exist yet (no snapshot taken).
 */
export async function snapshotList(sandboxId, limit = 100, path = "", opts = {}) {
  assertSnapshots(sandboxId);
  const { shell = runShell, detail = false, before = "" } = opts || {};
  const n = Math.max(1, Math.min(500, Number(limit) || 100));
  // Optional per-file filter: only versions in which <path> existed/changed.
  // Without it the panel listed EVERY workspace snapshot, so picking one taken
  // before the file was created made restore-file fail with "pathspec did not
  // match" (observed live on 版本歷史). --diff-filter=d drops the commit that
  // DELETED the file (its tree no longer has it → unrestorable from there);
  // --follow keeps history across renames. Path is shell-quoted below.
  const rel = String(path || "").replace(/^\/+/, "").replace(/^workspace\//, "");
  if (rel && (rel.startsWith("/") || rel.split("/").includes(".."))) {
    throw new SandboxError("bad_request", `illegal snapshot filter path: ${path}`, 400);
  }
  if (detail) {
    if (rel) throw new SandboxError("bad_request", "detail=1 cannot be combined with path", 400);
    const from = String(before || "").trim().toLowerCase();
    if (from && !/^[0-9a-f]{40}$/.test(from)) throw new SandboxError("bad_request", "before must be a 40-char commit hash", 400);
    return snapshotListDetailed(sandboxId, n, shell, from);
  }
  if (before) throw new SandboxError("bad_request", "before is only supported with detail=1", 400);
  const quotedRel = rel ? `'${rel.replace(/'/g, "'\\''")}'` : "";
  const pathFilter = quotedRel ? ` --diff-filter=d --follow -- ${quotedRel}` : "";
  // 帶標籤的快照可能是空的 commit（跟上一筆同一棵樹、只換了是誰拍的）。版本歷史只該列出
  // 「狀態不一樣」的那些，所以多讀一倍、把跟上一筆（較舊那筆）同一棵樹的收掉，留最舊那一筆 ——
  // 跟以前「樹一樣就不 commit」看到的清單一樣。帶 path 的查詢本來就只列有動到那個檔的 commit。
  const fetchN = quotedRel ? n : Math.min(1000, n * 2 + 1);
  // %H commit, %T tree, %cI committer ISO date, %s subject. `-z`-free: subjects
  // are our own "snapshot <iso>" strings (no newlines), so line-splitting is safe.
  const cmd =
    GIT_ENV_HEADER +
    `git rev-parse -q --verify refs/heads/snapshots >/dev/null 2>&1 && ` +
    `git log refs/heads/snapshots -n ${fetchN} --format='%H|%T|%cI|%s'${pathFilter} || true`;
  const r = await shell(sandboxId, cmd);
  if (r.code !== 0) {
    throw new SandboxError(
      "snapshot_list_failed",
      `git log failed: ${r.stderr || `exit ${r.code}`}`,
      500
    );
  }
  const raw = [];
  for (const line of String(r.stdout || "").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const [commit, tree, time, ...rest] = t.split("|");
    if (/^[0-9a-f]{40}$/.test(commit || "") && /^[0-9a-f]{40}$/.test(tree || "")) {
      const subject = rest.join("|");
      raw.push({ commit, tree, time: time || "", subject, ...parseSnapshotLabel(subject) });
    }
  }
  const items = quotedRel ? raw : raw.filter((it, i) => !(raw[i + 1] && raw[i + 1].tree === it.tree));
  return { snapshots: items.slice(0, n) };
}

/** 詳細清單一次最多讀多少輸出。超過就停在那裡，最後一筆標成 `pathsTruncated`。 */
const DETAIL_MAX_BYTES = 4_000_000;
/** 一筆 commit 最多列多少個路徑；超過的那筆標成 `pathsTruncated`（讀的那一端不可以拿它來還原）。 */
const DETAIL_MAX_PATHS = 2000;
const RECORD_SEP = "\x1e";

/**
 * git 的 C 風格引號（`core.quotePath=false` 之後只剩控制字元、雙引號、反斜線會被引）→ 原字串。
 * 解不開的回 null —— 讀的那一端把那一筆當成「不知道動了什麼」。
 */
export function unquoteGitPath(p) {
  if (!p.startsWith('"')) return p;
  if (!p.endsWith('"') || p.length < 2) return null;
  const body = p.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\") { for (const b of Buffer.from(c, "utf8")) bytes.push(b); continue; }
    const d = body[++i];
    const simple = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
    if (d in simple) { bytes.push(simple[d]); continue; }
    if (/[0-7]/.test(d || "") && /^[0-7]{3}$/.test(body.slice(i, i + 3))) { bytes.push(parseInt(body.slice(i, i + 3), 8)); i += 2; continue; }
    return null;
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * 給「誰改了什麼」用的清單（新到舊）：每一筆多帶 `session`/`phase`（標籤）、
 * `paths`（這一筆跟它的上一筆比，動到的檔）、`pathsTruncated`。
 *
 * 不收掉空的 commit：它們是「從這裡開始換人」的記號，正是歸屬要讀的東西。
 * 最舊那一筆（root）沒有上一筆可比，`paths` 是 null —— 那之前發生了什麼沒人知道。
 */
async function snapshotListDetailed(sandboxId, n, shell, before = "") {
  // `before`：下一頁 —— 從那一筆**之前**（較舊）開始，那一筆本身不再列。讀的那一端一頁一頁往回翻，
  // 不會只看得到最新的 N 張（lib/agent-code/snapshot-history.ts）。
  const start = before ? `${before} --skip=1` : "refs/heads/snapshots";
  const cmd =
    GIT_ENV_HEADER +
    `git rev-parse -q --verify refs/heads/snapshots >/dev/null 2>&1 && ` +
    `git -c core.quotePath=false log ${start} -n ${n} --no-renames --name-only ` +
    `--format='%x1e%H|%T|%P|%cI|%s' | head -c ${DETAIL_MAX_BYTES} || true`;
  const r = await shell(sandboxId, cmd, { timeoutMs: 60_000 });
  if (r.code !== 0) {
    throw new SandboxError("snapshot_list_failed", `git log failed: ${r.stderr || `exit ${r.code}`}`, 500);
  }
  const out = String(r.stdout || "");
  const cut = Buffer.byteLength(out, "utf8") >= DETAIL_MAX_BYTES;
  const records = out.split(RECORD_SEP).filter((x) => x.trim());
  const items = [];
  records.forEach((rec, idx) => {
    const lines = rec.split("\n");
    const [commit, tree, parents, time, ...rest] = (lines.shift() || "").split("|");
    if (!/^[0-9a-f]{40}$/.test(commit || "") || !/^[0-9a-f]{40}$/.test(tree || "")) return;
    const subject = rest.join("|");
    const parent = String(parents || "").trim().split(/\s+/).filter(Boolean)[0] || null;
    let truncated = cut && idx === records.length - 1;
    const paths = [];
    for (const l of lines) {
      if (!l) continue;
      const p = unquoteGitPath(l);
      if (p === null) { truncated = true; continue; }
      if (paths.length >= DETAIL_MAX_PATHS) { truncated = true; break; }
      paths.push(p);
    }
    items.push({
      commit, tree, parent, time: time || "", subject, ...parseSnapshotLabel(subject),
      paths: parent ? paths : null,
      pathsTruncated: truncated,
    });
  });
  return { snapshots: items, detail: true };
}

/**
 * 一次 diff 用的臨時索引檔。
 *
 * 為什麼不用共用的那個 index：`snapshotCreate` 是 `git add -A && git write-tree`、
 * `snapshotRestore` 是 `git read-tree`，兩者都把 `/snapshots/.git/index` 當成自己的
 * 工作區。審閱面板是使用者隨時會按的東西 —— 它如果也去 `git add -A` 同一個 index，
 * 就可能在一次快照或還原的中間把索引換掉。`GIT_INDEX_FILE` 讓這次比較有自己的
 * 索引，用完就刪，兩邊互不相干（已實測：跑完之後共用 index 仍停在 base）。
 *
 * `$$` 是遠端 shell 自己的 pid，所以兩個併發的請求不會共用同一個檔名。
 */
const DIFF_INDEX = `${SNAPSHOT_GIT_DIR}/.uac2-diff-index.$$`;

/**
 * 一段前綴：確認 base 真的存在，指到臨時索引，然後把工作區當下的狀態整個 stage 起來。
 *
 * 三件事都是必要的：
 *
 * · **base 要先驗**。指向不存在的物件時 git 會直接 `fatal: bad object` ——
 *   而「這個 session 還沒有 baseline」是完全正常的狀態（第一個工具還沒跑），
 *   不該變成一個錯誤畫面。驗不過就印 nobase 記號並正常結束，讓上層回空清單。
 *
 * · **要 `git add -A`**，因為「現在」不是某個 commit 而是工作區當下。不 stage 的話
 *   `git diff --cached` 看到的是空的，而新建的檔案會完全不出現在結果裡 ——
 *   偏偏「agent 新增了哪些檔案」正是審閱最想看的東西。
 *
 * · **`core.quotePath=false`**，否則含中文或空白的檔名會被跳脫成
 *   `"dir/\346\252\224..."`，使用者在面板上看到的會是亂碼。
 *
 * 已知邊界：`git add -A` 會遵守 `.gitignore`，所以被專案忽略的檔案不會出現在
 * 審閱清單裡。這跟 `snapshotCreate` 的規則一致（base 和現在用同一把尺），
 * 所以結果是自洽的，只是它講的是「會被版控的那些檔案」。
 */
function diffPrelude(base, nobaseMark) {
  return (
    `export GIT_INDEX_FILE=${DIFF_INDEX}; rm -f "$GIT_INDEX_FILE"; ` +
    `git rev-parse -q --verify '${base}^{tree}' >/dev/null 2>&1 || ` +
    `{ printf '%s' '${nobaseMark}'; rm -f "$GIT_INDEX_FILE"; exit 0; }; ` +
    `git add -A >/dev/null 2>&1; `
  );
}

/** 40 hex 才放得進指令。base 是外面傳進來的，這是它進到 shell 之前唯一的一道。 */
function assertHash(hash, what) {
  if (!/^[0-9a-f]{40}$/.test(String(hash || ""))) {
    throw new SandboxError("bad_request", `${what} requires a 40-char git tree/commit hash`, 400);
  }
}

/** 工作區相對路徑；擋掉絕對路徑與 `..`，跟 snapshotRestoreFile 同一套規則。 */
function assertRelPath(path) {
  const rel = String(path || "").replace(/^\/+/, "").replace(/^workspace\//, "");
  if (!rel) throw new SandboxError("bad_request", "path is required", 400);
  if (rel.split("/").includes("..")) {
    throw new SandboxError("bad_request", `illegal diff path: ${path}`, 400);
  }
  return rel;
}

/**
 * 解析 `--numstat -z` 的輸出。格式（實測確認）：
 *
 *   一般   `<add>\t<del>\t<path>\0`
 *   二進位 `-\t-\t<path>\0`            → 行數用 null，不是 0：
 *                                          「不知道」和「沒有變」是兩件事
 *   改名   `<add>\t<del>\t\0<src>\0<dst>\0`   ← 第三欄是空的，後面接兩個路徑
 */
function parseNumstat(raw) {
  const parts = String(raw || "").split("\0");
  const out = new Map();
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    const tab1 = rec.indexOf("\t");
    if (tab1 < 0) continue;
    const tab2 = rec.indexOf("\t", tab1 + 1);
    if (tab2 < 0) continue;
    const add = rec.slice(0, tab1);
    const del = rec.slice(tab1 + 1, tab2);
    let path = rec.slice(tab2 + 1);
    if (path === "") {
      // 改名：路徑在後面兩個欄位，記在新名字底下（使用者要點開的是新的那個）。
      const src = parts[++i];
      const dst = parts[++i];
      if (!dst) continue;
      out.set(dst, { additions: num(add), deletions: num(del), from: src || null });
      continue;
    }
    out.set(path, { additions: num(add), deletions: num(del), from: null });
  }
  return out;
}

function num(v) {
  return v === "-" ? null : Number(v) || 0;
}

/**
 * 解析 `--name-status -z`：`<status>\0<path>\0`，改名是 `R100\0<src>\0<dst>\0`。
 * 狀態只留第一個字母 —— R100 / R087 的相似度對面板沒有意義。
 */
function parseNameStatus(raw) {
  const parts = String(raw || "").split("\0").filter((x) => x !== "");
  const out = new Map();
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i];
    if (!/^[A-Z]/.test(status)) continue;
    const letter = status[0];
    if (letter === "R" || letter === "C") {
      const src = parts[++i];
      const dst = parts[++i];
      if (dst) out.set(dst, { status: letter, from: src || null });
    } else {
      const path = parts[++i];
      if (path) out.set(path, { status: letter, from: null });
    }
  }
  return out;
}

/**
 * 這個 base 之後，工作區到現在改了哪些檔案。
 *
 * 兩個 git 呼叫塞在同一次 exec 裡，用一個**每次隨機產生**的分隔記號切開 ——
 * 兩次 round trip 在 SSH 模式下是實打實的兩次網路往返，而隨機記號是唯一不可能
 * 跟檔名撞到的分隔（固定字串如 `__SPLIT__` 會被一個剛好叫那個名字的檔案騙過去）。
 *
 * 回 `{ base, files: [{ path, status, additions, deletions, from }] }`。
 * base 還不存在時回空清單而不是錯誤 —— 那是「這個 session 還沒動過任何東西」。
 */
export async function snapshotDiff(sandboxId, base) {
  assertSnapshots(sandboxId);
  assertHash(base, "snapshot diff");
  const nonce = `--uac2-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}--`;
  const nobase = `${nonce}NOBASE`;
  const cmd =
    GIT_ENV_HEADER +
    diffPrelude(base, nobase) +
    `git -c core.quotePath=false diff --cached --numstat -z --find-renames ${base}; ` +
    `printf '%s' '${nonce}'; ` +
    `git -c core.quotePath=false diff --cached --name-status -z --find-renames ${base}; ` +
    `rm -f "$GIT_INDEX_FILE"`;
  const r = await runShell(sandboxId, cmd, { timeoutMs: 60_000 });
  if (r.code !== 0) {
    throw new SandboxError(
      "snapshot_diff_failed",
      `git diff failed: ${r.stderr || `exit ${r.code}`}`,
      500
    );
  }
  return assembleDiff(base, String(r.stdout || ""), nonce, nobase);
}

/**
 * `numstat ＋ 記號 ＋ name-status` 的輸出 → `{ base, files }`。沙盒裡的 snapshotDiff 與主機那一端的
 * 唯讀比對（snapshot/host-history.mjs）共用這一段，兩條路列出來的清單不會長得不一樣。
 */
export function assembleDiff(base, stdout, nonce, nobase) {
  if (stdout.startsWith(nobase)) return { base, files: [] };

  const cut = stdout.indexOf(nonce);
  const numstat = parseNumstat(cut < 0 ? stdout : stdout.slice(0, cut));
  const status = parseNameStatus(cut < 0 ? "" : stdout.slice(cut + nonce.length));

  const files = [];
  for (const [path, st] of status) {
    const n = numstat.get(path);
    files.push({
      path,
      status: st.status,
      // 二進位檔的 additions/deletions 是 null（git 給 `-`）。面板要顯示
      // 「二進位」而不是「+0 −0」，所以這個區別不能在這裡被壓平成 0。
      additions: n ? n.additions : null,
      deletions: n ? n.deletions : null,
      from: st.from ?? (n ? n.from : null),
    });
  }
  // numstat 有、name-status 沒有的（理論上不該發生）也補進去，寧可多列一個檔案
  // 也不要讓使用者以為某個改動沒發生。
  for (const [path, n] of numstat) {
    if (!status.has(path)) {
      files.push({ path, status: "M", additions: n.additions, deletions: n.deletions, from: n.from });
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { base, files };
}

/**
 * 這個 base 之後工作區**現在**改了哪些檔：`[{ path, status: "A"|"M"|"D"|… }]`，不偵測改名
 * （`mv a b` ＝ a 刪掉、b 新增 —— 守門要知道的正是「a 不見了」）。
 *
 * 給 app 的共用工作區指令守門用（lib/agent-code/exec-overwrite-guard.ts）：每個 shell 指令跑完
 * 問一次「指令之前那張快照之後，動到了什麼」。所以它要便宜：臨時索引**從共用的那個 index 複製**，
 * `git add -A` 只重新雜湊 stat 變了的檔，不是整個工作區重算一次（snapshotDiff 是從空的索引開始）。
 * 共用的 index 是 git 用 lock＋rename 換的，複製到的一定是某一個完整的版本；版本舊一點只是多雜湊幾個檔。
 *
 * base 不存在 → `{ base, files: null }`（說不出來，不是「沒有改動」）。
 */
export async function snapshotChanges(sandboxId, base, { shell = runShell } = {}) {
  assertSnapshots(sandboxId);
  assertHash(base, "snapshot changes");
  const nonce = `--uac2-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}--`;
  const nobase = `${nonce}NOBASE`;
  const cmd =
    GIT_ENV_HEADER +
    `export GIT_INDEX_FILE=${DIFF_INDEX}; rm -f "$GIT_INDEX_FILE"; ` +
    `git rev-parse -q --verify '${base}^{tree}' >/dev/null 2>&1 || ` +
    `{ printf '%s' '${nobase}'; rm -f "$GIT_INDEX_FILE"; exit 0; }; ` +
    `cp -p ${SNAPSHOT_GIT_DIR}/index "$GIT_INDEX_FILE" 2>/dev/null || true; ` +
    `git add -A --ignore-errors >/dev/null 2>&1; ` +
    `git -c core.quotePath=false diff --cached --name-status -z --no-renames ${base}; _rc=$?; ` +
    `rm -f "$GIT_INDEX_FILE"; exit $_rc`;
  const r = await shell(sandboxId, cmd, { timeoutMs: 60_000 });
  if (r.code !== 0) {
    throw new SandboxError("snapshot_diff_failed", `git diff failed: ${r.stderr || `exit ${r.code}`}`, 500);
  }
  const stdout = String(r.stdout || "");
  if (stdout.startsWith(nobase)) return { base, files: null };
  const files = [];
  for (const [path, st] of parseNameStatus(stdout)) files.push({ path, status: st.status });
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { base, files };
}

/**
 * 重新產生得出來的資料夾（套件、快取、虛擬環境）。指令守門不看它們：`npm install` 改到別的對話的
 * `node_modules` 是正常的，一半放回去、一半留著只會把套件弄壞（2026-11-12 審查）。
 * app 那一端（lib/agent-code/exec-overwrite-guard.ts 的 GENERATED_DIRS）用同一份清單。
 */
export const WATCH_GENERATED_DIRS = [
  "node_modules", "__pycache__", ".venv", "venv", ".git", ".next", ".cache",
  ".pytest_cache", ".mypy_cache", ".turbo", ".parcel-cache", "site-packages",
];
const GENERATED_ERE = `(^|/)(${WATCH_GENERATED_DIRS.map((d) => d.replace(/\./g, "\\.")).join("|")})/`;
const GENERATED_RE = new RegExp(GENERATED_ERE);
/**
 * 請求裡一次最多幾個路徑（app 的 EXEC_GUARD_WATCH_PATHS_MAX 不可以比它大）。超過 → 一個都不看，回
 * `truncated: true, reason: "too_many_paths"`。**沒有「整個工作區比一次」的退路**（2026-11-12 審查：
 * 那條退路讓大工作區每個指令都走兩次完整的 `git add -A`，app 不等了 runtime 還在跑）。
 */
export const WATCH_PATHS_MAX = 2000;
/** 部署前的檔最多看幾個（文件類優先，見 LEGACY_PRIORITY_ERE）。清單是快取的，不是每次掃。 */
export const WATCH_LEGACY_MAX = 2000;
/** 一次 watch 最多跑多久（stage＋diff）。超過 → `truncated: true, reason: "timeout"`，app 照實說「沒檢查完」。 */
export const WATCH_TIMEOUT_MS = 5000;
/** 部署前的檔的清單多久重算一次（去掉之後被帶標籤的快照改過的）。每個工作區一份，存在快照 git 目錄裡。 */
export const LEGACY_LIST_REFRESH_MS = 6 * 60 * 60 * 1000;
/** 重算那份清單（只比兩棵樹，不走工作區）最多跑多久；超過就沿用舊的那份（沒有就這次不看部署前的檔）。 */
const LEGACY_LIST_BUILD_TIMEOUT_MS = 3000;
/** 部署前的檔超過上限時，先留這些（交付物：文件、表格、簡報、資料）。 */
const LEGACY_PRIORITY_ERE = "\\.(xlsx|xlsm|xls|csv|tsv|docx|doc|pptx|ppt|pdf|md|txt|json|html|htm|odt|ods|odp|rtf|key|numbers|pages)$";
/**
 * 請求裡的路徑清單直接放進指令（here-doc）。Linux 單一個參數最多 128 KiB（MAX_ARG_STRLEN），
 * 留一點給指令本身；清單更大 → 跟超過個數一樣，一個都不看。
 */
const WATCH_INLINE_MAX_BYTES = 100_000;
/** 回應最多讀多少。超過 → `truncated: true`。 */
const WATCH_MAX_OUTPUT_BYTES = 2_000_000;
/** 部署前的檔的清單快取（快照 git 目錄裡）：`<list>` 一行一個路徑、`<list>.meta` 是 `legacy commit\n算的時間(秒)\n總數`。 */
const LEGACY_LIST_FILE = `${SNAPSHOT_GIT_DIR}/.uac2-legacy-paths`;

/** 路徑能不能放進清單：相對、沒有 `..`、沒有控制字元，也沒有 git 會加引號的 `"` 與 `\`。 */
function watchablePath(p) {
  const rel = acceptablePath(p);
  if (!rel || /["\\]/.test(rel) || GENERATED_RE.test(rel)) return null;
  return rel;
}

/**
 * 這幾個檔（加上 `legacy` 時：部署前就在的那些，LEGACY_REF 那棵樹）從 `base` 之後，現在有沒有被改／刪。
 *
 * 給 app 的指令守門每個會寫東西的指令前後各問一次。成本有上限，跟工作區多大無關：
 *
 *   · 只 stage 清單裡的路徑（臨時索引從共用的那個複製，stat 沒變的不重新雜湊）—— 最多
 *     WATCH_PATHS_MAX ＋ WATCH_LEGACY_MAX 個 lstat。清單太長 → 一個都不看（`too_many_paths`），**不會**
 *     退回整個工作區比一次。
 *   · 部署前的檔不是每次 `ls-tree` 整棵樹：清單算一次存在 LEGACY_LIST_FILE，每 LEGACY_LIST_REFRESH_MS
 *     重算一次（`ls-tree` 那棵舊樹、減掉 `diff-tree` 到現在被改過的 —— 只比樹，不走工作區）。
 *   · 整段有自己的時限（WATCH_TIMEOUT_MS，每一步用 `timeout` 砍掉）。時間到 → `reason: "timeout"`。
 *   · 只回 M／D／T（新增的檔不是「改到別人的」）。每一筆帶 `legacy`：它在部署前那份清單裡。
 *
 * base 不存在 → `{ base, files: null }`。
 */
export async function snapshotWatch(sandboxId, base, { paths = [], legacy = false, shell = runShell, timeoutMs = WATCH_TIMEOUT_MS, refreshMs = LEGACY_LIST_REFRESH_MS } = {}) {
  assertSnapshots(sandboxId);
  assertHash(base, "snapshot watch");
  if (!Array.isArray(paths)) throw new SandboxError("bad_request", "paths must be an array", 400);
  const list = [...new Set(paths.map(watchablePath).filter(Boolean))];
  const inline = list.join("\n");
  if (list.length > WATCH_PATHS_MAX || Buffer.byteLength(inline, "utf8") > WATCH_INLINE_MAX_BYTES) {
    return { base, mode: "scoped", legacy: null, files: [], truncated: true, reason: "too_many_paths" };
  }
  const nonce = `UAC2W${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const nobase = `--${nonce}-NOBASE--`;
  const W = `${SNAPSHOT_GIT_DIR}/.uac2-watch.$$`;
  const LC = LEGACY_LIST_FILE;
  const refreshS = Math.max(0, Math.floor(refreshMs / 1000));
  const toMs = Math.max(1, Math.floor(timeoutMs));
  const cmd =
    GIT_ENV_HEADER +
    `export GIT_LITERAL_PATHSPECS=1; export GIT_INDEX_FILE=${DIFF_INDEX}.w$$; _W=${W}; ` +
    `trap 'rm -f "$GIT_INDEX_FILE" "$_W".*' EXIT; rm -f "$GIT_INDEX_FILE" "$_W".*; ` +
    `cd ${SNAPSHOT_WORK_TREE} || exit 1; ` +
    // 時限：從這裡開始算，每一步只給剩下的時間；沒有 `timeout` 指令就不包（外面的 runShell 還有一層）。
    `_dl=$(( $(date +%s%3N) + ${toMs} )); ` +
    `_left() { _x=$(( _dl - $(date +%s%3N) )); [ "$_x" -lt 50 ] && _x=50; printf '%d.%03d' $((_x/1000)) $((_x%1000)); }; ` +
    `_to() { if command -v timeout >/dev/null 2>&1; then timeout -k 1 "$(_left)" "$@"; else "$@"; fi; }; ` +
    `_late() { [ "$(date +%s%3N)" -ge "$_dl" ]; }; ` +
    `git rev-parse -q --verify '${base}^{tree}' >/dev/null 2>&1 || { printf '%s' '${nobase}'; exit 0; }; ` +
    `_L=$(git rev-parse -q --verify ${LEGACY_REF} 2>/dev/null); ` +
    `_LT=; [ -n "$_L" ] && _LT=$(git log -1 --format=%cI "$_L" 2>/dev/null); ` +
    `printf 'LEGACY:%s:%s\\n' "$_L" "$_LT"; ` +
    `cat > "$_W.req" <<'${nonce}'\n${inline}\n${nonce}\n` +
    `: > "$_W.leg"; ` +
    (legacy
      ? // 部署前的檔的清單：快取過期（或換了 legacy commit）才重算，重算有自己的時限，失敗就沿用舊的。
        `if [ -n "$_L" ]; then ` +
        `_mc=$(sed -n 1p "${LC}.meta" 2>/dev/null); _mt=$(sed -n 2p "${LC}.meta" 2>/dev/null); _now=$(date +%s); ` +
        `case "$_mt" in ''|*[!0-9]*) _mt=0;; esac; ` +
        `if [ "$_mc" != "$_L" ] || [ $(( _now - _mt )) -ge ${refreshS} ] || [ ! -f "${LC}" ]; then ` +
        `_T=$(git rev-parse -q --verify refs/heads/snapshots 2>/dev/null); ` +
        `if command -v timeout >/dev/null 2>&1; then _B="timeout -k 1 ${(LEGACY_LIST_BUILD_TIMEOUT_MS / 1000).toFixed(3)}"; else _B=; fi; ` +
        `if $_B git -c core.quotePath=false ls-tree -r --name-only "$_L" > "$_W.lall" 2>/dev/null && ` +
        `{ [ -z "$_T" ] || $_B git -c core.quotePath=false diff-tree -r --name-only --no-renames "$_L" "$_T" > "$_W.lchg" 2>/dev/null; }; then ` +
        `[ -f "$_W.lchg" ] || : > "$_W.lchg"; ` +
        `awk 'FILENAME==ARGV[1]{c[$0]=1;next} !($0 in c)' "$_W.lchg" "$_W.lall" | grep -v -E '${GENERATED_ERE}' | grep -v '^"' | grep -v '\\\\' > "$_W.lkeep"; ` +
        `{ grep -i -E '${LEGACY_PRIORITY_ERE}' "$_W.lkeep"; grep -v -i -E '${LEGACY_PRIORITY_ERE}' "$_W.lkeep"; } | head -n ${WATCH_LEGACY_MAX} > "$_W.lnew"; ` +
        `_lt=$(wc -l < "$_W.lkeep"); ` +
        `mv -f "$_W.lnew" "${LC}" && printf '%s\\n%s\\n%s\\n' "$_L" "$_now" "$_lt" > "${LC}.meta"; ` +
        `printf 'LEGACYLIST:built\\n'; ` +
        `fi; fi; ` +
        `if [ "$(sed -n 1p "${LC}.meta" 2>/dev/null)" = "$_L" ] && [ -f "${LC}" ]; then head -n ${WATCH_LEGACY_MAX} "${LC}" > "$_W.leg"; ` +
        `printf 'LEGACYCOUNT:%s:%s\\n' "$(wc -l < "$_W.leg" | tr -d ' ')" "$(sed -n 3p "${LC}.meta" 2>/dev/null)"; fi; ` +
        `fi; `
      : ``) +
    `cat "$_W.req" "$_W.leg" | grep -v '^$' | sort -u > "$_W.all"; ` +
    `cp -p ${SNAPSHOT_GIT_DIR}/index "$GIT_INDEX_FILE" 2>/dev/null || true; ` +
    `printf 'MODE:scoped\\n'; ` +
    // pathspec 一個都對不到（不在索引、也不在磁碟上）git add 會整個 fatal —— 先篩成「在索引裡，或檔案還在」。
    `git -c core.quotePath=false ls-files > "$_W.idx" 2>/dev/null; ` +
    `awk 'FILENAME==ARGV[1]{a[$0]=1;next} ($0 in a)' "$_W.idx" "$_W.all" > "$_W.in"; ` +
    `awk 'FILENAME==ARGV[1]{a[$0]=1;next} !($0 in a)' "$_W.idx" "$_W.all" | ` +
    `while IFS= read -r _p; do if [ -e "$_p" ] || [ -L "$_p" ]; then printf '%s\\n' "$_p"; fi; done >> "$_W.in"; ` +
    `if [ -s "$_W.in" ]; then _to git add -A --ignore-errors --pathspec-from-file="$_W.in" >/dev/null 2>&1; _rc=$?; ` +
    `if [ "$_rc" = 124 ] || [ "$_rc" = 137 ] || _late; then printf 'TIMEOUT\\n'; exit 0; fi; fi; ` +
    `_to git -c core.quotePath=false diff --cached --name-status --no-renames --diff-filter=MDT ${base} > "$_W.diff"; _rc=$?; ` +
    `if [ "$_rc" = 124 ] || [ "$_rc" = 137 ]; then printf 'TIMEOUT\\n'; exit 0; fi; [ "$_rc" = 0 ] || exit 3; ` +
    `awk -F'\\t' 'FILENAME==ARGV[1]{l[$0]=1;next} FILENAME==ARGV[2]{w[$0]=1;next} ` +
    `($2 in w) {print $1 "\\t" (($2 in l)?"L":"-") "\\t" $2}' "$_W.leg" "$_W.all" "$_W.diff" | head -c ${WATCH_MAX_OUTPUT_BYTES}`;
  // 外層的保險（`timeout` 指令不在、或 shell 自己卡住）：時限加上重算清單的時間再多一點。
  const r = await shell(sandboxId, cmd, { timeoutMs: toMs + LEGACY_LIST_BUILD_TIMEOUT_MS + 2000 });
  if (r.code !== 0) {
    throw new SandboxError("snapshot_watch_failed", `snapshot watch failed: ${r.stderr || `exit ${r.code}`}`, 500);
  }
  const out = String(r.stdout || "");
  if (out.startsWith(nobase)) return { base, mode: null, legacy: null, files: null, truncated: false };
  let truncated = Buffer.byteLength(out, "utf8") >= WATCH_MAX_OUTPUT_BYTES;
  let reason = truncated ? "output" : null;
  const lines = out.split("\n");
  let legacyRef = null;
  let mode = null;
  let legacyWatched = null;
  let legacyTotal = null;
  let legacyListBuilt = false;
  const files = [];
  const lastComplete = truncated ? lines.length - 1 : lines.length;
  for (let i = 0; i < lastComplete; i++) {
    const line = lines[i];
    if (!line) continue;
    if (line.startsWith("LEGACY:")) {
      const [, commit, ...time] = line.split(":");
      if (/^[0-9a-f]{40}$/.test(commit || "")) legacyRef = { commit, time: time.join(":") };
      continue;
    }
    if (line.startsWith("LEGACYCOUNT:")) {
      const [, n, total] = line.split(":");
      legacyWatched = Number.parseInt(n, 10) || 0;
      legacyTotal = Number.parseInt(total, 10) || legacyWatched;
      continue;
    }
    if (line === "LEGACYLIST:built") {
      legacyListBuilt = true;
      continue;
    }
    if (line.startsWith("MODE:")) {
      mode = "scoped";
      continue;
    }
    if (line === "TIMEOUT") {
      truncated = true;
      reason = "timeout";
      files.length = 0;
      break;
    }
    const [st, flag, ...rest] = line.split("\t");
    const p = unquoteGitPath(rest.join("\t"));
    if (!p || !/^[MDT]/.test(st || "")) continue;
    if (GENERATED_RE.test(p)) continue;
    files.push({ path: p, status: st[0], legacy: flag === "L" });
  }
  return {
    base,
    mode,
    legacy: legacyRef,
    files,
    truncated,
    ...(reason ? { reason } : {}),
    ...(legacyWatched !== null ? { legacyWatched, legacyTotal } : {}),
    ...(legacyListBuilt ? { legacyListBuilt: true } : {}),
  };
}

/**
 * 單一檔案從 base 到現在的 unified diff 文字。
 *
 * 二進位檔 git 只會說 `Binary files ... differ` —— 就照原樣回去，讓面板顯示
 * 那句話，而不是在這裡編一段假的 diff。
 */
export async function snapshotFileDiff(sandboxId, base, path) {
  assertSnapshots(sandboxId);
  assertHash(base, "snapshot file diff");
  const rel = assertRelPath(path);
  const quoted = `'${rel.replace(/'/g, "'\\''")}'`;
  const nonce = `--uac2-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}--`;
  const nobase = `${nonce}NOBASE`;
  const cmd =
    GIT_ENV_HEADER +
    diffPrelude(base, nobase) +
    `git -c core.quotePath=false diff --cached --name-status -z --find-renames ${base} -- ${quoted}; ` +
    `printf '%s' '${nonce}'; ` +
    `git -c core.quotePath=false diff --cached --find-renames ${base} -- ${quoted}; ` +
    `rm -f "$GIT_INDEX_FILE"`;
  const r = await runShell(sandboxId, cmd, { timeoutMs: 60_000 });
  if (r.code !== 0) {
    throw new SandboxError(
      "snapshot_diff_failed",
      `git diff failed: ${r.stderr || `exit ${r.code}`}`,
      500
    );
  }
  return assembleFileDiff(rel, String(r.stdout || ""), nonce, nobase);
}

/** `name-status ＋ 記號 ＋ unified diff` → `{ path, status, diff }`。跟 assembleDiff 一樣兩條路共用。 */
export function assembleFileDiff(rel, stdout, nonce, nobase) {
  if (stdout.startsWith(nobase)) return { path: rel, status: null, diff: "" };
  const cut = stdout.indexOf(nonce);
  const status = parseNameStatus(cut < 0 ? "" : stdout.slice(0, cut));
  return {
    path: rel,
    status: status.get(rel)?.status ?? null,
    diff: cut < 0 ? stdout : stdout.slice(cut + nonce.length),
  };
}

export const _internal = {
  GIT_ENV_HEADER,
  SNAPSHOT_GIT_DIR,
  SNAPSHOT_WORK_TREE,
  runShell,
  parseNumstat,
  parseNameStatus,
  COMMITTED_MARKER,
  DEDUPE_MARKER
};

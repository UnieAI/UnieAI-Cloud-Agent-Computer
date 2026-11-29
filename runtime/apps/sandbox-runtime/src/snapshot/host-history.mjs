// 沙盒關著也能看版本歷史與檢閱（2026-11-13 roy：「我想回去察看不行？」）。
//
// 快照 git（`GIT_DIR=/snapshots/.git`、`GIT_WORK_TREE=/workspace`）以前只能在**活著的**沙盒裡跑：
// snapshot/index.mjs 每一個操作都是對那台沙盒 exec 一段 bash。沙盒閒置被回收之後，檢閱面板只能說
// 「現在比對不了」，版本歷史則為了列一張清單去開一台新的沙盒（十秒、將近 1 GB）。
//
// 但資料本來就不在沙盒裡：`/workspace` 與 `/snapshots` 是工作區擁有者在 filer 上的兩個兄弟資料夾
// （`<bucket>/users/<id>/workspace`、`<bucket>/users/<id>/.snapshots`；共用的是 groups/ orgs/ projects/），
// 由主機上那棵樹（正式站 `/mnt/ava-prod/tree`，host-premounted）bind 進沙盒。這裡直接對主機上那兩個資料夾
// 跑**唯讀的** git，跟沙盒裡那一份是同一套指令（snapshotList 原封不動重用），所以兩條路的答案一樣。
//
// ── 為什麼預設是「一次性容器」而不是直接在這個行程跑 git ─────────────────────────
//
// 這個行程（uid 1000）**刻意**走不進租戶的資料夾（host-filer-exposure.mjs、workspace-dir.mjs 的 F-GRP
// 圍籬）：主機上任何一個沒有權限的行程都不該讀得到別人的檔。所以正式站用的是跟圍籬同一套辦法 —— 讓 dockerd
// 只把**這一個擁有者**的兩個資料夾以唯讀 bind 進一個用完即丟的容器（沙盒映像，裡面有 git）：沒有網路、
// 唯讀根目錄、只有 /tmp 可寫、uid 1000、資源有上限。它不是一台沙盒：不進池子、不算配額、不留下任何東西。
// `direct`（在這個行程裡直接跑）只給測試與沒有圍籬的開發機用，要明講才會開。
//
// ── 不會撞到正在跑的沙盒 ─────────────────────────────────────────────────────
//
// 這裡**什麼都不寫**進快照倉庫：比對用的索引在 /tmp（從共用的 index 複製，只為了不必重新雜湊每個檔），
// `git add -A` 產生的物件寫進 /tmp 的物件資料夾（`GIT_OBJECT_DIRECTORY`，舊的物件從 alternates 讀），
// `GIT_OPTIONAL_LOCKS=0` 讓 git 連順手更新 index 都不做。（`direct` 模式下 git 會順手「刷新」倉庫裡已經有的物件的
// mtime —— 只有時間，內容不動；正式站的 bind 是唯讀的，連這個都做不到。）所以它拿不到、也不需要 `index.lock`；沙盒裡同時在跑的
// `git add -A` 與 `update-ref` 用 lock＋rename 換檔，這裡讀到的永遠是某一個完整的版本。另外，開始之前先等同一個
// 擁有者那些活著的沙盒**已經排著的**快照操作做完（awaitSnapshotQuiet），同一個擁有者的主機查詢彼此排隊
// （withSnapshotLock，鍵是 `history:<owner>`），全部加起來同時最多 HISTORY_MAX_CONCURRENT 個。
//
// ── 錯誤要說得出是哪一種 ─────────────────────────────────────────────────────
//
//   · 還沒有快照（資料夾不在、不是 git 倉庫）→ 空清單／沒有基準，跟沙盒那一條一樣。
//   · 主機上那棵樹掛掉了（ENOTCONN、EIO、mount 不在）→ 503 `workspace_unavailable`：面板要說「現在讀不到儲存空間」，
//     不是「沒有版本」。
//   · 這個部署沒有主機那棵樹（in-guest）或關掉了 → 501 `host_history_off`：app 退回舊的做法。

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";

import { SandboxError } from "../shared/error.mjs";
import { log } from "../shared/log.mjs";
import {
  resolveHostMountConfig,
  hostMountPathFor,
  WORKSPACE_MOUNT_HOST_PREMOUNTED,
} from "../cube/host-mount.mjs";
import { resolveWorkspaceGid } from "../cube/workspace-group.mjs";
import { resolveTenantStore } from "../workspace/tenant-store.mjs";
import {
  snapshotList,
  withSnapshotLock,
  awaitSnapshotQuiet,
  assembleDiff,
  assembleFileDiff,
  _internal,
} from "./index.mjs";

const { GIT_ENV_HEADER } = _internal;

/** 同時最多幾個主機端查詢（每一個在正式站是一個一次性容器）。 */
export const HISTORY_MAX_CONCURRENT = 4;
/** 排隊最多幾個；再多就回 503 `history_busy`，不要讓一個卡住的 filer 把請求堆到記憶體爆掉。 */
export const HISTORY_MAX_QUEUED = 32;
/** 一個檔案的內容最多回多少。 */
export const HISTORY_FILE_MAX_BYTES = 2 * 1024 * 1024;
/** 單檔 diff 最多回多少。 */
export const HISTORY_DIFF_MAX_BYTES = 4 * 1024 * 1024;
/** 任何一次查詢最多收多少輸出（超過就砍掉那個行程）。 */
const HISTORY_OUTPUT_MAX_BYTES = 12 * 1024 * 1024;
/** 路徑最多多長（位元組）。 */
export const HISTORY_PATH_MAX_BYTES = 1024;

const LIST_TIMEOUT_MS = 30_000;
const DETAIL_TIMEOUT_MS = 60_000;
const DIFF_TIMEOUT_MS = 60_000;
const FILE_TIMEOUT_MS = 30_000;

/**
 * 每一段指令在 GIT_ENV_HEADER 之後接的這一段：
 *   · GIT_OPTIONAL_LOCKS=0 —— diff／status 不順手寫 index（那會要 index.lock）。
 *   · safe.directory=* —— 以命令列設定的等級給（GIT_CONFIG_COUNT），倉庫擁有者跟執行者不同人時 git 不拒絕。
 *   · 不讀系統設定、不問密碼。
 */
const READONLY_ENV =
  "export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 " +
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'; ";

/**
 * 先確認快照倉庫讀得到，**不吞 stderr**（2026-11-13 複審）。後面那幾段為了分辨「沒有基準」「沒有這個物件」「還沒有快照」，
 * 會把 `rev-parse` 的失敗改成一個標記、stderr 丟掉 —— 倉庫讀不了（權限不對、FUSE 掛一半）的時候，那就變成
 * 「這個對話還沒有改過任何檔案」「尚無版本記錄」，正是 2026-09-26 UAT 抱怨的那句假話。
 * 所以先問一次：`.snapshots` 進得去、`.git` 在的話 HEAD 讀得到而且 git 認得它。不行就 exit 75，
 * exec() 把它變成 503 `workspace_unavailable`（帶上原本的 stderr）。`.git` 還不在 ＝ 真的還沒有快照，照舊。
 */
export const STORE_UNREADABLE_EXIT = 75;
const STORE_PROBE =
  `( cd "\${GIT_DIR%/*}" ) || { echo 'uac2-hist: snapshot store is not readable' >&2; exit ${STORE_UNREADABLE_EXIT}; }; ` +
  `if [ -e "$GIT_DIR" ]; then ` +
  `{ [ -r "$GIT_DIR/HEAD" ] && git rev-parse --git-dir >/dev/null; } || { echo 'uac2-hist: snapshot store is not readable' >&2; exit ${STORE_UNREADABLE_EXIT}; }; ` +
  `fi; `;

/**
 * `SANDBOX_HOST_HISTORY=oneshot|direct|off`。沒設：主機那棵樹存在的部署（host／host-premounted）是 `oneshot`，
 * 其他是 `off`。不認得的值一律 `off`（拼錯不可以變成「在這個行程裡讀租戶的檔」）。
 */
export function hostHistoryMode(env = process.env) {
  const raw = String(env?.SANDBOX_HOST_HISTORY ?? "").trim().toLowerCase();
  if (raw === "oneshot" || raw === "direct" || raw === "off") return raw;
  if (raw) log("warn", "history.mode_invalid", { value: raw.slice(0, 40), note: "SANDBOX_HOST_HISTORY must be oneshot|direct|off; using off" });
  if (raw) return "off";
  // 只有 host-premounted：那棵樹由主機上的 unit 一直掛著。`host`（這個行程每台沙盒自己掛）沒有沙盒的時候
  // 什麼都沒掛，讀那個資料夾讀到的是空的 —— 那會變成「沒有版本」的假答案。
  return resolveHostMountConfig(env).mode === WORKSPACE_MOUNT_HOST_PREMOUNTED ? "oneshot" : "off";
}

/** `user:<id>`／`<id>`／`group:…`／`org:…`／`project:…` → 同一種寫法（池子裡的 workspaceOwner 也是這樣寫）。 */
export function normalizeHistoryOwner(owner) {
  const s = String(owner || "").trim();
  if (!s) return "";
  return /^(?:user|group|org|project):/.test(s) ? s : `user:${s}`;
}

/** 40 hex 的 commit／tree。外面傳進來的 hash 進指令之前只過這一道。 */
function assertHash(hash, what) {
  const h = String(hash || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(h)) throw new SandboxError("bad_request", `${what} requires a 40-char git hash`, 400);
  return h;
}

/** 工作區相對路徑：沒有絕對路徑、沒有 `..`、沒有控制字元、長度有上限。中文與空白照收。 */
export function historyRelPath(path, { required = true } = {}) {
  const rel = String(path ?? "").normalize("NFC").replace(/^\/+/, "").replace(/^workspace\//, "").replace(/\/+/g, "/").replace(/\/$/, "");
  if (!rel) {
    if (required) throw new SandboxError("bad_request", "path is required", 400);
    return "";
  }
  if (Buffer.byteLength(rel, "utf8") > HISTORY_PATH_MAX_BYTES) throw new SandboxError("bad_request", "path is too long", 400);
  if (/[\x00-\x1f\x7f]/.test(rel)) throw new SandboxError("bad_request", "path has control characters", 400);
  if (rel.split("/").some((seg) => seg === ".." || seg === ".")) throw new SandboxError("bad_request", `illegal path: ${path}`, 400);
  return rel;
}

const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/** 讀的時候碰到「儲存空間掛掉」的那幾種錯誤字樣。 */
const DEAD_STORE_RE = /Transport endpoint is not connected|Input\/output error|Stale file handle|Software caused connection abort/i;
/** docker 說 bind 的來源不存在（`--mount` 不會像 `-v` 那樣替我們建一個 root 擁有的空資料夾）。 */
const MISSING_BIND_RE = /bind source path does not exist/i;

function nonceOf() {
  return `--uac2-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}--`;
}

// ── 執行 ─────────────────────────────────────────────────────────────────────

/**
 * 收一個子行程的輸出（Buffer）。超過上限就砍掉它、標成 overflow；超過時限也砍掉（`onTimeout` 給 docker 用來
 * 把容器一起殺掉）。
 */
function collect(child, { timeoutMs, maxBytes = HISTORY_OUTPUT_MAX_BYTES, onTimeout = null }) {
  return new Promise((resolve) => {
    const out = [];
    let outBytes = 0;
    let err = "";
    let overflow = false;
    let timedOut = false;
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(out), stderr: err, code, overflow, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      try { onTimeout?.(); } catch { /* best effort */ }
      finish(-1);
    }, Math.max(1, timeoutMs));
    child.stdout?.on("data", (c) => {
      if (overflow) return;
      outBytes += c.length;
      if (outBytes > maxBytes) {
        overflow = true;
        out.push(c.subarray(0, Math.max(0, c.length - (outBytes - maxBytes))));
        try { child.kill("SIGKILL"); } catch { /* gone */ }
        return;
      }
      out.push(c);
    });
    child.stderr?.on("data", (c) => { if (err.length < 64_000) err += String(c); });
    child.on("error", (e) => { err += String(e?.message || e); finish(-1); });
    child.on("close", (code) => finish(code === null ? -1 : Number(code)));
  });
}

/**
 * 在這個行程裡直接跑（`direct`）：把指令開頭的 GIT_ENV_HEADER 換成主機上的兩個資料夾。
 * 只換開頭那一段；後面要是還出現 `/snapshots/` 或 `/workspace` 的字面路徑，代表有人寫了一段不能在主機上跑的
 * 指令 —— 直接拒絕，不要猜著替換。
 */
export function createDirectRunner({ spawnImpl = spawn, tmpDir = process.env.TMPDIR || "/tmp", statImpl = (p) => fsp.stat(p) } = {}) {
  return async function run(cmd, { snapDir, workDir, timeoutMs, maxBytes }) {
    if (!cmd.startsWith(GIT_ENV_HEADER)) throw new Error("host history: command does not start with the snapshot git header");
    const body = cmd.slice(GIT_ENV_HEADER.length);
    if (/\/snapshots\/|(^|[\s'"=:])\/workspace(\/|\s|'|"|$)/.test(body)) {
      throw new Error("host history: command names a sandbox path literally");
    }
    for (const [which, dir] of [["snapshots", snapDir], ["workspace", workDir]]) {
      if (!dir) continue;
      try {
        const st = await statImpl(dir);
        if (!st.isDirectory()) return { missing: which };
      } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return { missing: which };
        if (DEAD_STORE_RE.test(String(err?.message)) || ["ENOTCONN", "EIO", "ESTALE"].includes(err?.code)) {
          return { stdout: Buffer.alloc(0), stderr: String(err?.message || err), code: -1, dead: true };
        }
        throw err;
      }
    }
    const header =
      `export GIT_DIR=${q(`${snapDir}/.git`)}; ` +
      `export GIT_WORK_TREE=${q(workDir || tmpDir)}; `;
    const child = spawnImpl("bash", ["-c", header + body], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin", HOME: tmpDir, TMPDIR: tmpDir, LANG: "C.UTF-8" },
    });
    return collect(child, { timeoutMs, maxBytes });
  };
}

/**
 * 正式站（`oneshot`）：一個用完即丟的容器，只 bind 這一個擁有者的兩個資料夾（唯讀）。
 * `--mount` 而不是 `-v`：來源不存在時 `-v` 會替我們建一個 root:root 0755 的空資料夾 —— 看歷史不可以
 * 是改動租戶資料夾的那個動作（workspace-dir.mjs 寫了那個坑）。
 */
export function buildOneShotArgs({ name, image, snapDir, workDir, cmd, workspaceGid = null, uid = 1000 }) {
  const args = [
    "run", "--rm", "--name", name,
    "--label", "unieai.history=1",
    "--network", "none",
    "--read-only",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", "128",
    "--memory", "512m",
    "--cpus", "1",
    "--user", `${uid}:${uid}`,
  ];
  if (Number.isInteger(workspaceGid) && workspaceGid > 0) args.push("--group-add", String(workspaceGid));
  args.push("--mount", `type=bind,src=${snapDir},dst=/snapshots,readonly`);
  // 不需要工作區的查詢（清單、看某一版的檔）不 bind 它，但 GIT_WORK_TREE 指的地方要存在，git 才不會拒絕。
  if (workDir) args.push("--mount", `type=bind,src=${workDir},dst=/workspace,readonly`);
  else args.push("--tmpfs", "/workspace:ro,size=64k");
  args.push(
    "-e", "HOME=/tmp", "-e", "TMPDIR=/tmp", "-e", "LANG=C.UTF-8",
    "--entrypoint", "bash",
    image,
    "-c", cmd,
  );
  return args;
}

export function createOneShotRunner({
  spawnImpl = spawn,
  dockerBin = process.env.DOCKER_BIN || "docker",
  // 跟沙盒同一個映像（cube/docker.mjs 的預設也是這個）：它裡面一定有 git 與 bash —— 沙盒的快照就是靠它們拍的。
  image = process.env.SANDBOX_DOCKER_IMAGE || "cm-agent-sandbox:weed-mount",
  workspaceGid = resolveWorkspaceGid(process.env),
} = {}) {
  return async function run(cmd, { snapDir, workDir, timeoutMs, maxBytes }) {
    if (!image) throw new SandboxError("host_history_off", "SANDBOX_DOCKER_IMAGE is unset; no image to read history with", 501);
    for (const p of [snapDir, workDir]) {
      // hostMountPathFor 已經擋過，這裡再擋一次 `--mount` 的分隔字元：一個逗號就能多塞一個選項進去。
      if (p && /[,\s]/.test(p)) {
        throw new SandboxError("bad_request", "host path not usable in a bind", 400);
      }
    }
    const name = `history-${randomUUID().slice(0, 12)}`;
    const args = buildOneShotArgs({ name, image, snapDir, workDir, cmd, workspaceGid });
    const child = spawnImpl(dockerBin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const r = await collect(child, {
      // 容器開機也算在時限裡：多給 15 秒（主機忙的時候 docker run 本身就要好幾秒，filer-probe 那次就是這樣）。
      timeoutMs: timeoutMs + 15_000,
      maxBytes,
      onTimeout: () => {
        const k = spawnImpl(dockerBin, ["rm", "-f", name], { stdio: "ignore" });
        k.on?.("error", () => {});
      },
    });
    if (r.code === 125 && MISSING_BIND_RE.test(r.stderr)) {
      const missing = workDir && r.stderr.includes(workDir) ? "workspace" : "snapshots";
      return { missing };
    }
    return r;
  };
}

// ── 找到資料夾 ───────────────────────────────────────────────────────────────

/**
 * 擁有者 → 主機上的 `{ snapDir, workDir }`。跟配置沙盒同一個解析器（resolveTenantStore：bucket 與前綴一起，
 * 隔離過的租戶在自己的 bucket），所以這裡讀的就是沙盒會 bind 進去的那兩個資料夾。
 *
 * 主機那棵樹掛掉 → 503 `workspace_unavailable`（details.cause 是原本的代碼）。
 */
export function createLocator({ hostMount = null, mode = "oneshot", config = resolveHostMountConfig(), env = process.env, statImpl = (p) => fsp.stat(p) } = {}) {
  return async function locate(owner) {
    let bucket, prefix;
    try {
      ({ bucket, prefix } = resolveTenantStore(owner, { env }));
    } catch (err) {
      throw new SandboxError("host_history_off", `cannot resolve the workspace location: ${err?.message || err}`, 501);
    }
    if (!bucket || !prefix) throw new SandboxError("bad_request", `cannot derive workspace location for "${owner}"`, 400);
    const snapSubpath = String(prefix).replace(/(^|\/)workspace$/, "$1.snapshots");
    let snapDir;
    let workDir;
    try {
      if (hostMount?.locate) {
        snapDir = (await hostMount.locate({ bucket, subpath: snapSubpath })).mountPath;
        workDir = hostMountPathFor(config.mountRoot, bucket, prefix);
      } else if (mode === "direct") {
        snapDir = hostMountPathFor(config.mountRoot, bucket, snapSubpath);
        workDir = hostMountPathFor(config.mountRoot, bucket, prefix);
        // 沒有管理員可問：至少問一次那棵樹（`<root>/<bucket>`）答不答。
        await statImpl(snapDir.slice(0, snapDir.length - snapSubpath.length - 1));
      } else {
        throw new SandboxError("host_history_off", "this deployment has no always-mounted workspace tree to read history from", 501);
      }
    } catch (err) {
      if (err instanceof SandboxError && (err.status === 400 || err.status === 501)) throw err;
      throw new SandboxError(
        "workspace_unavailable",
        `the workspace storage is not answering: ${String(err?.message || err).slice(0, 300)}`,
        503,
        { cause: err?.code || null },
      );
    }
    return { snapDir, workDir, bucket };
  };
}

// ── 排隊 ─────────────────────────────────────────────────────────────────────

function createGate(max = HISTORY_MAX_CONCURRENT, maxQueued = HISTORY_MAX_QUEUED) {
  let running = 0;
  const waiting = [];
  return async function gate(fn) {
    if (running >= max) {
      if (waiting.length >= maxQueued) {
        throw new SandboxError("history_busy", "too many history reads in flight; try again shortly", 503, { retry_after: 2 });
      }
      await new Promise((resolve) => waiting.push(resolve));
    }
    running += 1;
    try {
      return await fn();
    } finally {
      running -= 1;
      const next = waiting.shift();
      if (next) next();
    }
  };
}

// ── 對外 ─────────────────────────────────────────────────────────────────────

/**
 * `createHostHistory()` → `{ mode, list, diff, file }`。每一個都帶 `owner`（已經過授權的那一個）。
 *
 * 依賴都能注入（測試用暫存資料夾＋真的 git 跑 `direct`）。`liveSandboxesFor(owner)` 回同一個擁有者活著的沙盒 id，
 * 用來等它們排著的快照操作（見檔頭）。
 */
export function createHostHistory({
  mode = hostHistoryMode(),
  locate = null,
  run = null,
  liveSandboxesFor = () => [],
  quietTimeoutMs = 10_000,
  maxConcurrent = HISTORY_MAX_CONCURRENT,
} = {}) {
  const gate = createGate(maxConcurrent);
  const runner = run || (mode === "direct" ? createDirectRunner() : createOneShotRunner());
  let locator = locate;
  async function where(owner) {
    if (!locator) {
      const { getHostMountManager } = await import("../cube/index.mjs");
      locator = createLocator({ hostMount: getHostMountManager(), mode });
    }
    return locator(owner);
  }

  async function withOwner(owner, fn) {
    if (mode === "off") {
      throw new SandboxError("host_history_off", "reading history without a sandbox is not enabled on this deployment", 501);
    }
    const o = normalizeHistoryOwner(owner);
    if (!o) throw new SandboxError("bad_request", "owner is required", 400);
    const loc = await where(o);
    await awaitSnapshotQuiet(liveSandboxesFor(o) || [], { timeoutMs: quietTimeoutMs });
    return withSnapshotLock(`history:${o}`, () => gate(() => fn(loc)));
  }

  /** 跑一段指令；把「資料夾不在」「儲存掛掉」「逾時」「輸出太多」各自變成說得出來的結果。 */
  async function exec(loc, cmd, { needWork = false, timeoutMs, maxBytes, allowOverflow = false }) {
    const r = await runner(cmd, { snapDir: loc.snapDir, workDir: needWork ? loc.workDir : null, timeoutMs, maxBytes });
    if (r.missing) return r;
    if (r.timedOut) throw new SandboxError("history_timeout", `reading history took longer than ${Math.round(timeoutMs / 1000)}s`, 504);
    if (r.dead || DEAD_STORE_RE.test(r.stderr || "")) {
      throw new SandboxError("workspace_unavailable", `the workspace storage is not answering: ${String(r.stderr || "").trim().slice(0, 300)}`, 503);
    }
    if (r.code === STORE_UNREADABLE_EXIT) {
      throw new SandboxError("workspace_unavailable", `the snapshot store is not readable: ${String(r.stderr || "").trim().slice(0, 300)}`, 503);
    }
    if (r.overflow && !allowOverflow) throw new SandboxError("history_too_large", "the answer is larger than this endpoint returns", 413);
    if (r.code !== 0 && !(r.overflow && allowOverflow)) {
      throw new SandboxError("history_failed", `git failed: ${String(r.stderr || "").trim().slice(0, 500) || `exit ${r.code}`}`, 500);
    }
    return r;
  }

  /**
   * 快照清單 —— 跟 `GET /v1/sandboxes/:id/snapshots` 同一個答案（同一個 snapshotList，只換執行的地方）。
   * 還沒有快照 → 空清單。
   */
  async function list(owner, { limit = 100, path = "", detail = false, before = "" } = {}) {
    const rel = path ? historyRelPath(path) : "";
    return withOwner(owner, async (loc) => {
      let missing = false;
      const shell = async (_id, cmd, opts = {}) => {
        // snapshotList 的指令是 `rev-parse && git log || true`：讀不了的倉庫會被它說成空清單，所以先探一次。
        const probed = cmd.startsWith(GIT_ENV_HEADER) ? GIT_ENV_HEADER + STORE_PROBE + cmd.slice(GIT_ENV_HEADER.length) : cmd;
        const r = await exec(loc, probed, { timeoutMs: opts.timeoutMs || (detail ? DETAIL_TIMEOUT_MS : LIST_TIMEOUT_MS) });
        if (r.missing) { missing = true; return { stdout: "", stderr: "", code: 0 }; }
        return { stdout: r.stdout.toString("utf8"), stderr: r.stderr, code: r.code };
      };
      const out = await snapshotList(`history:${owner}`, limit, rel, { shell, detail, before });
      return missing ? { ...out, snapshots: [], store: "missing" } : out;
    });
  }

  /**
   * 基準之後工作區**現在**改了什麼（沒有 path）或一個檔的 unified diff（有 path）——
   * 跟 `GET /v1/sandboxes/:id/diff` 同一個形狀。完全唯讀：索引與新物件都在暫存資料夾。
   */
  async function diff(owner, base, path = "") {
    const b = assertHash(base, "history diff");
    const rel = path ? historyRelPath(path) : "";
    const nonce = nonceOf();
    const nobase = `${nonce}NOBASE`;
    const prelude =
      GIT_ENV_HEADER + READONLY_ENV +
      `_T=$(mktemp -d "\${TMPDIR:-/tmp}/uac2-hist.XXXXXX") || exit 70; trap 'rm -rf "$_T"' EXIT; ` +
      `export GIT_INDEX_FILE="$_T/index" GIT_OBJECT_DIRECTORY="$_T/objects" GIT_ALTERNATE_OBJECT_DIRECTORIES="$GIT_DIR/objects"; ` +
      `mkdir -p "$_T/objects" || exit 70; ` +
      STORE_PROBE +
      `git rev-parse -q --verify '${b}^{tree}' >/dev/null 2>&1 || { printf '%s' '${nobase}'; exit 0; }; ` +
      // 共用的 index 是 git 用 lock＋rename 換的，複製到的一定是某一個完整的版本；舊一點只是多雜湊幾個檔。
      `cp "$GIT_DIR/index" "$GIT_INDEX_FILE" 2>/dev/null || true; ` +
      `git add -A --ignore-errors >/dev/null 2>&1; `;
    return withOwner(owner, async (loc) => {
      if (!rel) {
        const cmd = prelude +
          `git -c core.quotePath=false diff --cached --numstat -z --find-renames ${b} || exit 3; ` +
          `printf '%s' '${nonce}'; ` +
          `git -c core.quotePath=false diff --cached --name-status -z --find-renames ${b} || exit 3`;
        const r = await exec(loc, cmd, { needWork: true, timeoutMs: DIFF_TIMEOUT_MS });
        if (r.missing === "snapshots") return { base: b, files: [] };
        if (r.missing === "workspace") throw new SandboxError("workspace_not_found", "this workspace has no files directory", 404);
        return assembleDiff(b, r.stdout.toString("utf8"), nonce, nobase);
      }
      const cmd = prelude +
        `export GIT_LITERAL_PATHSPECS=1; ` +
        `git -c core.quotePath=false diff --cached --name-status -z --find-renames ${b} -- ${q(rel)} || exit 3; ` +
        `printf '%s' '${nonce}'; ` +
        `git -c core.quotePath=false diff --cached --find-renames ${b} -- ${q(rel)} | head -c ${HISTORY_DIFF_MAX_BYTES + 1}`;
      const r = await exec(loc, cmd, { needWork: true, timeoutMs: DIFF_TIMEOUT_MS, maxBytes: HISTORY_DIFF_MAX_BYTES + 64_000, allowOverflow: true });
      if (r.missing === "snapshots") return { path: rel, status: null, diff: "" };
      if (r.missing === "workspace") throw new SandboxError("workspace_not_found", "this workspace has no files directory", 404);
      const out = assembleFileDiff(rel, r.stdout.toString("utf8"), nonce, nobase);
      if (Buffer.byteLength(out.diff, "utf8") > HISTORY_DIFF_MAX_BYTES || r.overflow) {
        return { ...out, diff: Buffer.from(out.diff, "utf8").subarray(0, HISTORY_DIFF_MAX_BYTES).toString("utf8"), truncated: true };
      }
      return out;
    });
  }

  /**
   * 一個檔在某一張快照裡的內容（`hash` 是那張快照的 commit 或 tree）。
   * `{ path, hash, exists, kind?, size, truncated, binary, encoding: "utf8"|"base64", content }`。
   * 那張快照裡沒有這個檔 → `exists: false`（不是錯誤：版本歷史裡它可能是後來才建的）。
   */
  async function file(owner, hash, path) {
    const h = assertHash(hash, "history file");
    const rel = historyRelPath(path);
    const nonce = nonceOf();
    const cmd =
      GIT_ENV_HEADER + READONLY_ENV + STORE_PROBE +
      `git rev-parse -q --verify '${h}^{object}' >/dev/null 2>&1 || { printf '%s' '${nonce}NOOBJ'; exit 0; }; ` +
      `_o='${h}':${q(rel)}; ` +
      `_t=$(git cat-file -t "$_o" 2>/dev/null) || { printf '%s' '${nonce}NOPATH'; exit 0; }; ` +
      `[ "$_t" = blob ] || { printf '%s' "${nonce}KIND:$_t"; exit 0; }; ` +
      `_s=$(git cat-file -s "$_o") || exit 3; printf '%s' "${nonce}BLOB:$_s:"; ` +
      `git cat-file blob "$_o" | head -c ${HISTORY_FILE_MAX_BYTES}`;
    return withOwner(owner, async (loc) => {
      const r = await exec(loc, cmd, { timeoutMs: FILE_TIMEOUT_MS, maxBytes: HISTORY_FILE_MAX_BYTES + 4096 });
      if (r.missing) throw new SandboxError("not_found", "no snapshot store for this workspace yet", 404);
      const buf = r.stdout;
      const marker = Buffer.from(nonce, "utf8");
      if (!buf.subarray(0, marker.length).equals(marker)) throw new SandboxError("history_failed", "unexpected git output", 500);
      const rest = buf.subarray(marker.length);
      const head = rest.subarray(0, 64).toString("latin1");
      if (head.startsWith("NOOBJ")) throw new SandboxError("not_found", "that snapshot is not in this workspace's history", 404);
      if (head.startsWith("NOPATH")) return { path: rel, hash: h, exists: false };
      if (head.startsWith("KIND:")) return { path: rel, hash: h, exists: true, kind: head.slice(5).trim() || "tree", size: null, truncated: false, binary: false, encoding: "utf8", content: "" };
      const m = /^BLOB:(\d+):/.exec(head);
      if (!m) throw new SandboxError("history_failed", "unexpected git output", 500);
      const size = Number(m[1]);
      const content = rest.subarray(m[0].length);
      const truncated = size > content.length;
      const binary = content.subarray(0, 8000).includes(0) || !isUtf8(content, truncated);
      return {
        path: rel, hash: h, exists: true, kind: "blob", size, truncated, binary,
        encoding: binary ? "base64" : "utf8",
        content: binary ? content.toString("base64") : content.toString("utf8"),
      };
    });
  }

  return { mode, list, diff, file };
}

/** 是不是合法的 UTF-8。截斷的時候最後幾個位元組可能剛好切在一個字中間 —— 那不算二進位。 */
function isUtf8(buf, truncated) {
  const body = truncated ? buf.subarray(0, Math.max(0, buf.length - 3)) : buf;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(body);
    return true;
  } catch {
    return false;
  }
}

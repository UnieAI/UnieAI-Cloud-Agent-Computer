/**
 * relay/registry.mjs — live Rabi Local connections and invoke/result correlation.
 *
 * Descended from llm-runtime's desktop-relay registry (salvaged in M0, see git
 * history for the userId-keyed original). Re-keyed by machineId because one
 * user may pair several machines and the sandbox, not the user, decides which
 * one a call goes to.
 *
 * Owns three things:
 *   · machineId -> live connection   (the downstream `send` channel + hello info)
 *   · invocation correlation         (invokeId -> pending promise, with
 *                                     streamed partial results for exec)
 *   · nothing about auth             (the app verifies the daemon's token and
 *                                     forwards machineId/userId as headers;
 *                                     sandbox-runtime trusts its internal token)
 *
 * TRANSPORT-AGNOSTIC: a connection is `{ send(frame) }`. routes.mjs wires it to
 * an SSE writer; a WebSocket upgrade could register the same shape.
 *
 * PROCESS-LOCAL by design: sandbox-runtime is a single service instance per
 * deployment, and every cube call for a machine lands here, so no Redis tier.
 */

import crypto from "node:crypto";

import { log } from "../shared/log.mjs";

const DEFAULT_INVOKE_TIMEOUT_MS = 120_000;

/**
 * 指令跑完之後，還要等多久才承認「輸出到齊了」。
 *
 * WHAT THE USER SAW (2026-09-06)。在自己的電腦上，**指令的輸出會隨機整段不見**：
 * `cat package.json` 回 exit 0 而輸出是空的、`stat <目錄>` 空的、
 * `ls -la <目錄> | head` 空的，而同一個目錄的第一個 `ls` 好好的。模型於是開始
 * 猜環境（「是不是沙箱路徑跟真實路徑不一致」），然後照著猜測繼續做事。
 * 在 roy-linux-box 上直接打這一層重現：連五次 `echo`，兩次 stdout 整個不見。
 *
 * WHY。daemon 把輸出與結果**分兩發獨立的 HTTP** 送回來
 * （`ava-local/src/transport.ts`）：
 *
 *   host.dispatch(frame, (p) => { void post("result", { partial: true, … }) })  ← 射後不理
 *   await post("result", { ok, output })                                        ← 立刻送、而且等它
 *
 * 兩發之間沒有任何順序保證，指令越快、結束那一發越容易超車。而下面的
 * `resolveInvocation` 一收到最終結果就把那筆 pending 刪掉 —— 晚到的輸出找不到
 * 歸屬，`if (!entry) return false`，安靜地掉了。
 *
 * WHAT THIS DOES。收到最終結果時，**帶著輸出串流的呼叫**（有 `onEvent` 的那些）
 * 不立刻結算，先留一個很短的窗給還在路上的輸出。窗內來的照原順序送出去
 * （不插隊、不重複），窗過了才結算。
 *
 * 這是**擋在伺服器這一端**的修法：真正的修在 daemon（把 partial 串成一條鏈，
 * 最終結果等鏈跑完再送），但那要每一個使用者重裝一次小程序。
 *
 * 代價是每一條有串流的指令多等這麼久。所以它要短 —— 只夠蓋住「同一時刻送出、
 * 但被連線排序打亂」的那幾毫秒，不是拿來等一個慢吞吞的行程。
 */
const OUTPUT_GRACE_MS = Number(process.env.AVA_RELAY_OUTPUT_GRACE_MS || 120);

/**
 * 這條連線要不要等那個窗。瀏覽器電腦（hello 帶 `browserVm: true`，app 的 lib/browser-vm/server/handlers.ts 寫死的）不用：
 * 它的 daemon（lib/browser-vm/daemon.ts）每個 invocation 一條佇列，輸出與最後的結果**依序**一個一個 POST、等前一個回應
 * 才送下一個 —— 結果不可能超車，等的 120 ms 只是每個指令白白多花的時間（`true` 端對端 202 ms 裡的 120）。
 * 待領的（orphans）沒有 hello 資訊，照舊等。
 */
export function outputGraceMs(conn) {
  return conn?.info?.browserVm === true ? 0 : OUTPUT_GRACE_MS;
}

/** 窗內又來了輸出就重新計時 —— 但總共不會超過這個上限。 */
const OUTPUT_GRACE_MAX_MS = Number(process.env.AVA_RELAY_OUTPUT_GRACE_MAX_MS || 1_000);

/** machineId -> connection */
const connections = new Map();

/**
 * 連線斷了、但 daemon 那邊**還在跑**的呼叫（2026-11-12 驗收）。
 *
 * WHAT WENT WRONG。SSE 串流掉了（換 wifi、90 秒沒讀到、代理重置）或 daemon 重連、
 * 新連線取代半死的舊連線時，`closeConnection` 以前立刻對每一筆 pending 回
 * `machine_disconnected, retryable:true`。但 daemon 的指令還在跑（transport.ts 串流結束
 * 只重連、不取消），跑完把結果 POST 回來時，`resolveInvocation` 只查**現在那條**連線的
 * pending —— 找不到，丟掉。模型被告知「指令失敗、可以重試」，於是 `git commit && git push`、
 * migration、部署腳本做了兩次，而逐字稿說第一次失敗了。線上 24 小時內 12 次 stream closed、
 * 3 次 superseded。
 *
 * WHAT THIS DOES。結果會自己找路回來：daemon 的結果走獨立的 HTTP，不走那條斷掉的串流。
 * 所以會改東西的呼叫在斷線時不結算，移到這台機器的「待領」區等一段時間：
 *   · 結果在窗內回來（新連線或沒有連線都一樣）→ 照常結算，模型拿到真的結果；
 *   · 窗過了還沒回來 → `outcome_unknown`、**retryable:false** —— 說清楚「不知道跑了沒」，
 *     不要說「失敗了、再試一次」。
 * 讀取類（`SAFE_TO_REPEAT`）照舊立刻回斷線：重讀一次沒有副作用，cube/relay.mjs 會自己重試。
 *
 * machineId -> { machineId, pending: Map<invokeId, entry> }
 */
const orphans = new Map();
const ORPHAN_WINDOW_MS = Number(process.env.AVA_RELAY_ORPHAN_MS || 60_000);
/** 跟 cube/relay.mjs 的 SAFE_TO_REPEAT 同一份意思：重做一次沒有副作用。 */
const SAFE_TO_REPEAT = new Set(["readFile", "readFileBytes", "statFile", "listFiles"]);

function orphanHolder(machineId) {
  let holder = orphans.get(machineId);
  if (!holder) {
    holder = { machineId, id: "orphans", orphans: true, pending: new Map() };
    orphans.set(machineId, holder);
  }
  return holder;
}

function armOrphanTimer(holder, invokeId, entry) {
  if (entry.timer) clearTimeout(entry.timer);
  const wait = Math.max(1, Math.min(ORPHAN_WINDOW_MS, entry.timeoutMs || ORPHAN_WINDOW_MS));
  entry.timer = setTimeout(() => {
    holder.pending.delete(invokeId);
    if (holder.pending.size === 0 && orphans.get(holder.machineId) === holder) orphans.delete(holder.machineId);
    log("warn", "relay.orphan_outcome_unknown", { machineId: holder.machineId.slice(0, 8), op: entry.op, reason: entry.orphanReason });
    entry.resolve({
      ok: false,
      output: structuredError(
        "outcome_unknown",
        `The connection to the machine dropped while "${entry.op}" was running (${entry.orphanReason}), and its result never came back. It may or may not have run to completion on the machine. Do NOT run it again automatically — check its effects first (for example git status / git log, or read the files it would have changed).`,
        { retryable: false },
      ),
    });
  }, wait);
}

/** Model-facing structured error (same shape the old desktop relay used). */
export function structuredError(code, message, { retryable = false } = {}) {
  return {
    error: {
      code: String(code || "machine_error"),
      message: String(message || "The machine could not run this."),
      retryable,
    },
  };
}

/**
 * Register a live connection for a machine. Last connect wins: a laptop that
 * slept and reconnected must not be blocked by its own stale socket.
 */
export function registerMachineConnection({ machineId, userId, send }) {
  const mid = String(machineId || "").trim();
  if (!mid) throw new Error("registerMachineConnection: machineId required");
  if (typeof send !== "function") throw new Error("registerMachineConnection: send must be a function");

  const prev = connections.get(mid);
  if (prev && !prev.closed) {
    log("info", "relay.evict_previous", { machineId: mid.slice(0, 8), connId: prev.id.slice(0, 8) });
    closeConnection(prev, "superseded by a newer connection");
  }

  const conn = {
    id: crypto.randomUUID(),
    machineId: mid,
    userId: String(userId || "").trim() || null,
    send,
    info: null,
    ops: [],
    pending: new Map(), // invokeId -> { resolve, timer, timeoutMs, onEvent }
    closed: false,
    connectedAt: Date.now(),
    lastSeenAt: Date.now(),
  };
  connections.set(mid, conn);
  log("info", "relay.connected", { machineId: mid.slice(0, 8), connId: conn.id.slice(0, 8) });
  return conn;
}

/** The daemon's `hello`: what it is and which operations it serves. */
export function setMachineInfo(conn, info, ops) {
  if (!conn || conn.closed) return;
  conn.info = info && typeof info === "object" ? { ...info } : null;
  conn.ops = Array.isArray(ops) ? ops.map(String) : [];
  conn.lastSeenAt = Date.now();
  log("info", "relay.hello", {
    machineId: conn.machineId.slice(0, 8),
    platform: conn.info?.platform,
    daemonVersion: conn.info?.daemonVersion,
    // **截斷要說出來。** 這一行原本是 `conn.ops.slice(0, 12)` 而沒有任何標記,
    // 於是每一筆日誌都剛好 12 個 op、darwin 那批剛好結尾在 `terminalClose`
    // (`terminalReplay` 的前一個) —— 我因此差點報出「所有 Mac 都不支援終端機
    // 重播」這個不存在的缺陷。被截掉的那一段長得跟「這台機器沒有那個能力」
    // 一模一樣,而這兩件事的處理方式完全相反。
    opCount: conn.ops.length,
    ops: conn.ops.length > 12 ? [...conn.ops.slice(0, 12), `…+${conn.ops.length - 12} more`] : conn.ops,
  });
}

export function touchMachine(machineId) {
  const conn = connections.get(String(machineId || "").trim());
  if (conn && !conn.closed) conn.lastSeenAt = Date.now();
}

export function getMachineConnection(machineId) {
  const conn = connections.get(String(machineId || "").trim());
  return conn && !conn.closed ? conn : null;
}

export function isMachineOnline(machineId) {
  return getMachineConnection(machineId) !== null;
}

/**
 * 這台電腦上的 daemon 有沒有這個 op。
 *
 * **為什麼要在動手之前先問。** daemon 在 `hello` 裡就報了它服務哪些 op
 * （tool-host.ts 的 `ops: Object.keys(ops)`），所以「這個版本做不做得到」
 * 是一個**開口前**就知道的事實，不必先開一個終端機再從錯誤裡推。
 *
 * 這個差別對終端機特別重要：一個開起來但打不出字的黑框，使用者會一直打、
 * 一直等，然後以為是自己的電腦壞了。先問一句就能換成一句人看得懂的話
 *（「這台電腦上的 Rabi Local 版本還不支援終端機，請更新」）。
 *
 * 沒連線時回 false —— 呼叫端本來就要先處理離線，這裡不需要第三種答案。
 */
export function machineSupportsOp(machineId, op) {
  const conn = getMachineConnection(machineId);
  if (!conn) return false;
  return Array.isArray(conn.ops) && conn.ops.includes(String(op || ""));
}

/** 這台電腦報上來的 daemon 版本（沒有就 null）—— 錯誤訊息要說得出「舊到什麼程度」。 */
export function machineDaemonVersion(machineId) {
  return getMachineConnection(machineId)?.info?.daemonVersion ?? null;
}

export function listMachineConnections() {
  return [...connections.values()]
    .filter((c) => !c.closed)
    .map((c) => ({
      machineId: c.machineId,
      userId: c.userId,
      connId: c.id,
      connectedAt: c.connectedAt,
      lastSeenAt: c.lastSeenAt,
      info: c.info,
      pending: c.pending.size,
    }));
}

function armTimer(conn, invokeId, entry) {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    conn.pending.delete(invokeId);
    entry.resolve({
      ok: false,
      output: structuredError(
        "machine_timeout",
        `The machine did not answer "${entry.op}" within ${entry.timeoutMs}ms.`,
        { retryable: true },
      ),
    });
  }, entry.timeoutMs);
}

/**
 * Push an operation to a machine and await its final result. NEVER rejects:
 * offline / timeout / transport failures come back as `{ ok:false, output:
 * { error } }` so the cube backend can turn them into a SandboxError with a
 * code the app already understands.
 *
 * `onEvent` receives partial results (exec stdout/stderr chunks) as they
 * arrive; each partial resets the idle timer, so a long-running command is
 * bounded by silence, not by total duration (the daemon enforces the hard
 * deadline it was given).
 */
export function invoke({ machineId, op, args, approval = null, timeoutMs = DEFAULT_INVOKE_TIMEOUT_MS, onEvent = null, invokeId: requestedId = null } = {}) {
  const conn = getMachineConnection(machineId);
  if (!conn) {
    return Promise.resolve({
      ok: false,
      output: structuredError("machine_offline", `This machine is not connected, so "${op}" cannot run.`),
    });
  }
  // The caller may name the invocation. It matters for anything the caller
  // needs to refer to LATER: the daemon registers a running child under this
  // frame's id (`running.set(frame.id, ...)`) and `cancel` looks it up by that
  // id, so a caller that cannot name the invocation cannot stop it. Minted here
  // when nobody asked, which is every call that is a single request/response.
  const invokeId = typeof requestedId === "string" && requestedId ? requestedId : crypto.randomUUID();
  const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_INVOKE_TIMEOUT_MS;

  return new Promise((resolve) => {
    const entry = { resolve, timer: null, timeoutMs: limit, op: String(op || ""), onEvent };
    conn.pending.set(invokeId, entry);
    armTimer(conn, invokeId, entry);
    const frame = { type: "invoke", id: invokeId, op: String(op || ""), args: args ?? {}, deadlineMs: limit };
    if (approval) frame.approval = approval;
    try {
      conn.send(frame);
    } catch (err) {
      conn.pending.delete(invokeId);
      clearTimeout(entry.timer);
      resolve({
        ok: false,
        output: structuredError("machine_send_failed", `Could not send "${op}" to the machine: ${err?.message || err}.`),
      });
    }
  });
}

/**
 * Deliver a daemon result. `partial: true` streams an event and keeps the
 * invocation open; anything else settles it. Unknown ids and ids that belong
 * to another machine are ignored (late, duplicate, or misrouted).
 */
export function resolveInvocation({ machineId, id, ok, output, partial = false }) {
  const mid = String(machineId || "").trim();
  const live = connections.get(mid) ?? null;
  // 現在那條連線上沒有 → 看看是不是斷線前送出去、結果才回來的那些（見 `orphans`）。
  let conn = live;
  let entry = live?.pending.get(id);
  if (!entry) {
    const held = orphans.get(mid);
    const hit = held?.pending.get(id);
    if (hit) { conn = held; entry = hit; }
  }
  if (!conn) return false;
  if (!entry) {
    // **掉了一段輸出。** 這條路以前是靜靜地 return false，而那正是那個 bug 能活
    // 這麼久的原因：沒有任何一端會說出「我剛剛丟掉了使用者指令的輸出」。
    // 寬限窗已經關掉的晚到輸出走到這裡；留一行，數量看得出來就知道窗夠不夠短。
    if (partial && output?.stream) {
      log("warn", "relay.late_output_dropped", {
        machineId: conn.machineId.slice(0, 8),
        stream: String(output.stream),
        bytes: String(output.data ?? "").length,
      });
    }
    return false;
  }
  if (live) live.lastSeenAt = Date.now();
  if (partial) {
    // 結算中又來了輸出 —— 這就是寬限窗在等的東西。照原順序送出去，然後重新計時
    // （總長有上限，見 OUTPUT_GRACE_MAX_MS）。
    if (entry.settling) {
      entry.settling.rescued += 1;
      deliverPartial(conn, entry, output);
      armGrace(conn, id, entry);
      return true;
    }
    // 待領的那些還在出輸出 ＝ 指令還活著：重新計時，不要在它還在講話的時候宣告「不知道」。
    if (conn.orphans) armOrphanTimer(conn, id, entry);
    else armTimer(conn, id, entry);
    deliverPartial(conn, entry, output);
    return true;
  }
  // 已經在結算窗裡又收到一個最終結果（重送／重複）—— 認第一個就好。
  if (entry.settling) return true;
  clearTimeout(entry.timer);
  entry.timer = null;
  // **有輸出串流的呼叫先不結算。** 見 OUTPUT_GRACE_MS 的說明：daemon 的輸出與
  // 結果是兩發獨立的 HTTP，結果超車的時候輸出還在路上。沒有 `onEvent` 的呼叫
  // （檔案操作那些）沒有這個問題，立刻結算，不要無謂地多等。
  if (conn.orphans) log("info", "relay.orphan_result_recovered", { machineId: conn.machineId.slice(0, 8), op: entry.op });
  if (entry.onEvent && outputGraceMs(conn) > 0) {
    entry.settling = { ok: ok !== false, output, startedAt: Date.now(), rescued: 0 };
    armGrace(conn, id, entry);
    return true;
  }
  conn.pending.delete(id);
  dropEmptyOrphans(conn);
  entry.resolve({ ok: ok !== false, output });
  return true;
}

function dropEmptyOrphans(holder) {
  if (holder?.orphans && holder.pending.size === 0 && orphans.get(holder.machineId) === holder) orphans.delete(holder.machineId);
}

/** 把一段輸出交給呼叫端。它自己爆掉不該連累這條連線。 */
function deliverPartial(conn, entry, output) {
  try {
    entry.onEvent?.(output ?? {});
  } catch (err) {
    log("warn", "relay.on_event_failed", { machineId: conn.machineId.slice(0, 8), message: err?.message });
  }
}

/** 結算窗：到時間就真的結算。窗內又有輸出就重新計時，但總長有上限。 */
function armGrace(conn, invokeId, entry) {
  if (entry.graceTimer) clearTimeout(entry.graceTimer);
  const elapsed = Date.now() - entry.settling.startedAt;
  const left = Math.max(0, Math.min(OUTPUT_GRACE_MS, OUTPUT_GRACE_MAX_MS - elapsed));
  entry.graceTimer = setTimeout(() => settleNow(conn, invokeId, entry), left);
}

/** 結算：把 pending 拆掉，把留著的最終結果交出去。 */
function settleNow(conn, invokeId, entry) {
  if (entry.graceTimer) clearTimeout(entry.graceTimer);
  entry.graceTimer = null;
  const settling = entry.settling;
  entry.settling = null;
  conn.pending.delete(invokeId);
  dropEmptyOrphans(conn);
  // 救回來過就講一聲。這一行是這個修法唯一的證據 —— 沒有它，下一個人只會看到
  // 「輸出有時候會不見」又從頭查一次。
  if (settling?.rescued > 0) {
    log("info", "relay.output_after_exit", {
      machineId: conn.machineId.slice(0, 8),
      op: entry.op,
      frames: settling.rescued,
      waitedMs: Date.now() - settling.startedAt,
    });
  }
  entry.resolve(settling ? { ok: settling.ok, output: settling.output } : { ok: true, output: {} });
}

/**
 * Tear down a connection, mark closed. Reads fail at once as `machine_disconnected`;
 * anything with side effects waits in `orphans` for its real result (see there).
 * `orphan: false` (revoke, tests) fails everything at once: a revoked daemon cancels its work.
 */
export function closeConnection(conn, reason = "closed", { orphan = true } = {}) {
  if (!conn || conn.closed) return;
  conn.closed = true;
  for (const [invokeId, entry] of conn.pending) {
    clearTimeout(entry.timer);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    // 正在等輸出到齊的那些，**結果已經在手上了** —— 連線斷掉不該把它改寫成
    // 「機器斷線了」。那會把一條跑完的指令說成失敗，而使用者的檔案已經改了。
    if (entry.settling) {
      entry.resolve({ ok: entry.settling.ok, output: entry.settling.output });
      continue;
    }
    if (orphan && !SAFE_TO_REPEAT.has(entry.op)) {
      entry.orphanReason = reason;
      const holder = orphanHolder(conn.machineId);
      holder.pending.set(invokeId, entry);
      armOrphanTimer(holder, invokeId, entry);
      continue;
    }
    entry.resolve({
      ok: false,
      output: structuredError("machine_disconnected", `The machine disconnected before "${entry.op}" returned (${reason}).`, { retryable: true }),
    });
  }
  conn.pending.clear();
  if (connections.get(conn.machineId) === conn) connections.delete(conn.machineId);
  log("info", "relay.closed", { machineId: conn.machineId.slice(0, 8), connId: conn.id.slice(0, 8), reason });
}

/** Push a `revoke` frame and drop the connection (the app revoked the machine). */
export function revokeMachine(machineId, reason = "revoked") {
  const conn = getMachineConnection(machineId);
  if (!conn) return false;
  try {
    conn.send({ type: "revoke", reason });
  } catch {
    /* the close below is what matters */
  }
  closeConnection(conn, reason, { orphan: false });
  return true;
}

/** Test/diagnostic helper: drop all connections. */
export function _resetForTest() {
  for (const conn of connections.values()) closeConnection(conn, "reset", { orphan: false });
  connections.clear();
  for (const holder of orphans.values()) {
    for (const entry of holder.pending.values()) clearTimeout(entry.timer);
    holder.pending.clear();
  }
  orphans.clear();
}

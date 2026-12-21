/**
 * cube/exec-failure.mjs — 一個指令失敗，是不是因為沙盒的行程數滿了？
 *
 * ## 它在修什麼（2026-10-30 線上對話）
 *
 * agent 反覆開 Playwright/Chromium。Chromium 的 `chrome_crashpad_handler` 等小孩
 * 變成孤兒、被過繼給 PID 1 —— 而那時 PID 1 是 `sleep infinity`，從來不 wait()，
 * 於是每一個都變成永遠收不掉的殭屍，佔著 `--pids-limit` 的名額（409→512/512）。
 * 之後**每一個**指令都失敗，而且失敗得看不出原因：
 *
 *   · `bash` 回 **exit 2、沒有任何輸出** —— 是 containerExecWrapper 那層 dash：
 *     `mkdir -p … 2>/dev/null` 要 fork，fork 失敗時 dash 印 "Cannot fork"
 *     （到被導向 /dev/null 的 stderr）然後以 2 離開。量過：pids 39/40 的容器裡
 *     原樣重現 `exit=2`、零位元組輸出。
 *   · `OCI runtime exec failed: exec failed: unable to start container process:
 *     procReady not received: unknown`（exit 126/128）—— 連 exec 的那一支都起不來。
 *   · `bash: fork: retry: Resource temporarily unavailable`、Chromium 的
 *     `pthread_create: Resource temporarily unavailable (11)`。
 *
 * agent 只看到這些，就卡在那裡直到對話結束。這個模組把它們認出來，並用從主機那一側
 * 讀到的數字（`docker stats` 的 PIDs —— 不需要在容器裡 fork）換成一句講得出原因與
 * 解法的話。
 *
 * 純函式：吃離開碼、輸出、量到的 pids，回 null 或一段要附加到 stderr 的說明。
 */

/** 一看就知道是「起不了新行程／執行緒」的字串。命中其中之一，數字讀不到也照樣判定。 */
export const STRONG_EXHAUSTION_PATTERNS = [
  /procReady not received/i,
  /fork: retry/i,
  /fork: Resource temporarily unavailable/i,
  /Cannot fork/i,
  /can't fork/i,
  /fork failed/i,
  /pthread_create: Resource temporarily unavailable/i,
  /Resource temporarily unavailable \(11\)/i,
];

/**
 * 可能是、也可能不是的字串。`Resource temporarily unavailable` 也是非阻塞 I/O 的
 * EAGAIN（Python 的 BlockingIOError），所以只有在主機那一側量到行程數確實接近
 * 上限時才算。
 */
export const WEAK_EXHAUSTION_PATTERNS = [
  /Resource temporarily unavailable/i,
  /\bEAGAIN\b/,
  /unable to start container process/i,
];

/** 「接近上限」：剩下的名額不夠開一個像樣的指令（bash -lc 本身就要好幾個）。 */
export function pidsNearLimit(pids) {
  const current = Number(pids?.current);
  const max = Number(pids?.max);
  if (!Number.isFinite(current) || !Number.isFinite(max) || max <= 0) return false;
  const margin = Math.max(8, Math.ceil(max * 0.03));
  return current >= max - margin;
}

/**
 * 這個結果值不值得去主機那一側量一次 pids？（量一次是一個 `docker stats`，
 * 一兩秒 —— 只在失敗、而且長得像的時候才付。）
 */
export function shouldProbeForExhaustion({ code, outputText = "", sawOutput = false } = {}) {
  if (code === 0 || code == null) return false;
  if (code === 2 && !sawOutput) return true;
  const text = String(outputText || "");
  return STRONG_EXHAUSTION_PATTERNS.some((re) => re.test(text))
    || WEAK_EXHAUSTION_PATTERNS.some((re) => re.test(text));
}

/**
 * 判定。回 null（不是這件事）或 `{ reason: "pids_exhausted", current, max, message }`。
 *
 * - 強字串：判定。有數字就帶數字。
 * - 弱字串、或「exit 2 且沒有輸出」：**只有**量到的 pids 接近上限才判定 —— 一個
 *   使用者自己的 `exit 2` 不能被說成「沙盒滿了」。
 */
export function classifyExecFailure({ code, outputText = "", sawOutput = false, pids = null } = {}) {
  if (code === 0 || code == null) return null;
  const text = String(outputText || "");
  const strong = STRONG_EXHAUSTION_PATTERNS.some((re) => re.test(text));
  const weak = WEAK_EXHAUSTION_PATTERNS.some((re) => re.test(text));
  const silent2 = code === 2 && !sawOutput;
  const near = pidsNearLimit(pids);
  if (!strong && !((weak || silent2) && near)) return null;
  // 量到了、而且明明還很空：強字串也不講成「滿了」（那是別的原因，例如 ulimit -u）。
  if (strong && pids && Number.isFinite(Number(pids.current)) && Number(pids.max) > 0 && !near
      && Number(pids.current) < Number(pids.max) * 0.5) {
    return null;
  }
  const current = Number.isFinite(Number(pids?.current)) ? Number(pids.current) : null;
  const max = Number(pids?.max) > 0 ? Number(pids.max) : null;
  return { reason: "pids_exhausted", current, max, message: pidsExhaustedMessage({ current, max }) };
}

/** 附加在 stderr 的那段話。給人看（zh-TW）也給模型看（工具名）。 */
export function pidsExhaustedMessage({ current = null, max = null } = {}) {
  const count = current != null && max != null ? `（${current}/${max}）` : "";
  const countEn = current != null && max != null ? ` (${current}/${max} pids)` : "";
  return [
    `[sandbox] 沙盒的行程數已滿${count}，多半是之前的程式沒結束（瀏覽器、背景 server）或殭屍行程；請重新啟動沙盒。`,
    `[sandbox] The sandbox has run out of processes${countEn}, so new commands cannot start. `
      + "Call the sandbox_restart tool to restart it: files in /workspace are kept, running processes and background servers stop. "
      + "Then retry, and close browsers (browser.close()) when done.",
  ].join("\n");
}

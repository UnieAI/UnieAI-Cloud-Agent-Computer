/**
 * cpu-tuner.mjs — 「依主機負載動態調整 CPU」（平台設定的開關，pool/policy.mjs 的 dynamicCpu）。
 *
 * roy 2026-10-29：「如果沒有很多人用，有機會做動態調整？不要寫死 CPU？這個可以寫一個開關。」
 *
 * 關著（預設）＝ 今天的行為：每台沙盒開機時拿固定的 SANDBOX_DEFAULT_CPUS（2 核），之後不動。
 * 開著 ＝ 每 30 秒量一次主機負載與活著的雲端沙盒數，用 `docker update --cpus` 就地改每一台的上限：
 *
 *   - 主機閒（每核負載 < 0.5）：把空著的核分出去 —— 每台拿「核心數 ÷ 台數」，至少是固定值，
 *     最多是固定值 × 2（也不超過整台的核心數）。人少的時候 build 跑得比較快。
 *   - 一般（0.5–1.0）：回到固定值。
 *   - 主機忙（> 1.0）：往下收 —— 「固定值與平分值取小的」再除以負載，最少到 minCpus（預設 0.5），
 *     讓同一台機器上的每個人都還跑得動，而不是一個人的 build 吃光大家。
 *
 * 量不到負載就不動（回固定值），跟 host-admission.mjs 同一個規矩：量測失靈不該變成懲罰。
 * 改不動的那一台（容器剛好沒了、後端沒有 setCpus）跳過，不影響其他台。
 * 開關從開切回關：只把**被這裡改過**的那幾台改回固定值，一次。
 */
import os from "node:os";

import { log } from "../shared/log.mjs";
import { getPoolPolicy } from "./policy.mjs";
import { readLoadPerCore } from "./host-admission.mjs";

export const CPU_TUNE_INTERVAL_MS = 30_000;

const round1 = (n) => Math.round(n * 10) / 10;

/**
 * 純函式：這一刻每台沙盒該拿幾核。
 * @param {{ baseCpus:number, hostCores:number, loadPerCore:number|null, liveCount:number, minCpus:number, maxCpus?:number|null }} p
 * `maxCpus`: a hard ceiling (a namespaced caller's limits.per_sandbox.cpus) the burst never passes.
 * @returns {number|null} null ＝ 不要動（固定值是「不限」、或輸入不合理）
 */
export function computeDynamicCpus({ baseCpus, hostCores, loadPerCore, liveCount, minCpus, maxCpus = null }) {
  const base = Number(baseCpus);
  const cores = Number(hostCores);
  if (!(base > 0) || !(cores > 0)) return null;
  const hard = Number(maxCpus) > 0 ? Number(maxCpus) : Infinity;
  const ceiling = Math.max(0.1, Math.min(base * 2, cores, hard));
  const floor = Math.min(Math.max(0.1, Number(minCpus) || 0.5), ceiling);
  const clamp = (n) => round1(Math.min(ceiling, Math.max(floor, n)));
  const load = Number(loadPerCore);
  if (loadPerCore === null || loadPerCore === undefined || !Number.isFinite(load)) return clamp(base);
  const fair = cores / Math.max(1, Number(liveCount) || 0);
  if (load < 0.5) return clamp(Math.max(base, fair));
  if (load <= 1.0) return clamp(base);
  return clamp(Math.min(base, fair) / load);
}

/** 被這裡改過的沙盒（關掉開關時要改回去的那幾台）。 */
const tuned = new Set();

/**
 * 跑一輪。`list()` 回此刻活著的雲端沙盒 id；`backendOf(id)` 回它的後端（要有 cpuLimits／setCpus）。
 * `ceilingOf(id)`：這台不可超過的核數（呼叫端的 per_sandbox.cpus；沒有就 null）。
 * 都可以注入，測試不碰 docker。回這一輪改了哪些：[{ sandboxId, from, to }]。
 */
export async function runCpuTunePass({
  list,
  backendOf,
  ceilingOf = () => null,
  policy = getPoolPolicy(),
  hostCores = os.cpus().length,
  loadPerCore = readLoadPerCore(),
} = {}) {
  const ids = list();
  const changes = [];
  const enabled = policy?.dynamicCpu?.enabled === true;
  for (const id of ids) {
    let backend;
    try { backend = backendOf(id); } catch { continue; }
    if (typeof backend?.cpuLimits !== "function" || typeof backend?.setCpus !== "function") continue;
    const limits = backend.cpuLimits(id);
    if (!limits || !(limits.base > 0)) continue;
    let target;
    if (enabled) {
      let maxCpus = null;
      try { maxCpus = ceilingOf(id); } catch { maxCpus = null; }
      target = computeDynamicCpus({ baseCpus: limits.base, hostCores, loadPerCore, liveCount: ids.length, minCpus: policy.dynamicCpu.minCpus, maxCpus });
    } else {
      if (!tuned.has(id)) continue;
      target = limits.base;
    }
    if (target === null || Math.abs(target - limits.current) < 0.05) {
      if (!enabled) tuned.delete(id);
      continue;
    }
    try {
      await backend.setCpus(id, target);
      changes.push({ sandboxId: id, from: limits.current, to: target });
      if (enabled && target !== limits.base) tuned.add(id);
      else tuned.delete(id);
    } catch (err) {
      log("warn", "pool.cpu_tune_failed", { sandboxId: id, target, error: err?.message || String(err) });
    }
  }
  // 已經不在的沙盒不用記著。
  for (const id of tuned) if (!ids.includes(id)) tuned.delete(id);
  if (changes.length) log("info", "pool.cpu_tuned", { enabled, loadPerCore, hostCores, live: ids.length, changes });
  return changes;
}

/** 測試用。 */
export function _resetCpuTunerForTests() { tuned.clear(); }

let timer = null;
let running = false;
export function startCpuTuner({ list, backendOf, ceilingOf, intervalMs = CPU_TUNE_INTERVAL_MS } = {}) {
  if (timer) return;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    runCpuTunePass({ list, backendOf, ceilingOf })
      .catch((err) => log("warn", "pool.cpu_tune_pass_failed", { error: err?.message || String(err) }))
      .finally(() => { running = false; });
  }, intervalMs);
  timer.unref?.();
}

export function stopCpuTuner() {
  if (timer) clearInterval(timer);
  timer = null;
}

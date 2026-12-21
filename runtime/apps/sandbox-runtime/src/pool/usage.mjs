/**
 * pool/usage.mjs — 概覽「環境」卡的即時用量（GET /v1/sandboxes/:id/usage）。
 *
 * 只讀：走後端的 resourceUsage（docker 後端是一次 `docker exec cat /sys/fs/cgroup/...`），
 * **不走 /exec、不 touchActivity** —— 輪詢要是算成活動，沙盒就永遠不會被閒置回收。
 *
 * CPU 是累計的微秒數，要兩次讀數相減才有「現在用幾核」。上一次的讀數記在這裡
 * （每台一筆），所以第一次呼叫的 cpu 是 null；沙盒釋放後那一筆跟著丟掉。
 */
import { getBackend } from "../cube/index.mjs";
import { getActive, onPoolEvent, releasingTombstone, sandboxPhase } from "./manager.mjs";

const _lastCpu = new Map(); // sandboxId -> { usec, at }
// 釋放了就丟掉那一筆，沒人再輪詢的沙盒不會留在表裡。
onPoolEvent((ev) => { if (ev?.kind === "released") _lastCpu.delete(ev.entry?.sandboxId); });

/** 兩次讀數 → 用了幾核（保留兩位小數，不超過上限）。間隔太短或倒退回 null。 */
export function coresFromSamples(prev, next, limitCores = null) {
  if (!prev || !next) return null;
  const dtMs = next.at - prev.at;
  const dUsec = next.usec - prev.usec;
  if (!(dtMs >= 200) || !(dUsec >= 0)) return null;
  let cores = dUsec / (dtMs * 1000);
  if (Number.isFinite(limitCores) && limitCores > 0) cores = Math.min(cores, limitCores);
  return Math.round(cores * 100) / 100;
}

function isoOrNull(ms) {
  return typeof ms === "number" ? new Date(ms).toISOString() : null;
}

/**
 * 一台沙盒的階段＋用量。不在 active 也不在墓碑裡 → 拋 404（呼叫端照舊）。
 * 只有 docker 後端量得到；其他後端（ssh、relay、測試假後端）cpu／memory 是 null。
 */
export async function sandboxUsage(sandboxId, { now = Date.now() } = {}) {
  let entry = null;
  try { entry = getActive(sandboxId); } catch (err) {
    if (releasingTombstone(sandboxId)) {
      _lastCpu.delete(sandboxId);
      return { phase: "releasing", cpu: null, memory: null, idleAt: null, ttlAt: null };
    }
    _lastCpu.delete(sandboxId);
    throw err;
  }
  const phase = sandboxPhase(entry, now);
  const base = { phase, cpu: null, memory: null, idleAt: isoOrNull(entry.idleAt), ttlAt: isoOrNull(entry.ttlAt) };
  if (phase === "releasing" || entry.machineKind) return base;

  let backend = null;
  try { backend = getBackend(sandboxId); } catch { backend = null; }
  if (typeof backend?.resourceUsage !== "function") return base;
  const raw = await Promise.resolve(backend.resourceUsage(sandboxId)).catch(() => null);
  if (!raw) return base;

  const limitCores = Number(raw.cpuLimitCores) > 0 ? Number(raw.cpuLimitCores) : null;
  let usedCores = null;
  if (Number.isFinite(raw.cpuUsageUsec)) {
    const sample = { usec: raw.cpuUsageUsec, at: now };
    usedCores = coresFromSamples(_lastCpu.get(sandboxId), sample, limitCores);
    // 間隔太短（兩個分頁同時在輪詢）就不覆蓋，下一次仍拿較早那一筆相減。
    const prev = _lastCpu.get(sandboxId);
    if (!prev || usedCores !== null || sample.usec < prev.usec) _lastCpu.set(sandboxId, sample);
  }
  return {
    ...base,
    cpu: usedCores === null && limitCores === null ? null : { usedCores, limitCores },
    memory: Number.isFinite(raw.memoryCurrentBytes)
      ? { usedBytes: raw.memoryCurrentBytes, limitBytes: Number(raw.memoryMaxBytes) > 0 ? Number(raw.memoryMaxBytes) : null }
      : null,
  };
}

export function _resetUsageForTests() { _lastCpu.clear(); }

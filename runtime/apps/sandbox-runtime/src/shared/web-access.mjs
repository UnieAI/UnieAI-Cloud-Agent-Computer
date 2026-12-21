/**
 * web-access.mjs —— 「這個部署有沒有外網」的唯一開關：AGENT_CODE_WEB_ACCESS（true／false）。
 *
 * app 用同一個值決定 AI 的上網工具要不要掛上（lib/agent-code/web-access-env.mjs）；sandbox-runtime 用它推導兩件事：
 *   · 新沙盒還原套件：關閉時只用本機快取（pip --no-index、npm --offline）、最多等 30 秒、失敗不逐一重試（env-capture/restore.mjs）；
 *   · 沙盒映像不見時：關閉時不去 registry 拉（docker run --pull never），直接報 sandbox.image_missing（cube/docker.mjs）。
 * 版別（客戶版／完整版）不在程式裡判斷：預設值只來自 compose／env.example（客戶版 false，完整版沒設 = true）。
 *
 * 值：true／false（不分大小寫），舊的 1／0 照樣接受。沒設或空字串＝沒有答案（呼叫端用預設 true，完整版行為不變）。
 * 其他任何值一律當 false 並印一次警告 —— 打錯字不能悄悄變成「開著」。
 * ⚠ 這段邏輯在 lib/agent-code/web-access-env.mjs 還有一份（兩邊是不同的映像，不能互相 import）；
 *   lib/agent-code/__tests__/web-access-env.test.ts 用同一張表逐一比對兩份。
 */
import { log } from "./log.mjs";

/** @returns {{ value: boolean | undefined, warning: string | null }} */
export function parseWebAccess(raw) {
  if (raw === undefined || raw === null) return { value: undefined, warning: null };
  const text = String(raw).trim();
  if (text === "") return { value: undefined, warning: null };
  const lower = text.toLowerCase();
  if (lower === "true" || lower === "1") return { value: true, warning: null };
  if (lower === "false" || lower === "0") return { value: false, warning: null };
  return { value: false, warning: `AGENT_CODE_WEB_ACCESS=${JSON.stringify(text.slice(0, 40))} is not true/false (or 1/0): treated as false` };
}

const warned = new Set();

/** 這個部署有沒有外網（沒設＝true）。無法解析的值回 false 並警告一次。 */
export function webAccessEnabled(env = process.env) {
  const { value, warning } = parseWebAccess(env.AGENT_CODE_WEB_ACCESS);
  if (warning && !warned.has(warning)) {
    warned.add(warning);
    log("warn", "web_access.invalid_value", { message: warning });
  }
  return value ?? true;
}

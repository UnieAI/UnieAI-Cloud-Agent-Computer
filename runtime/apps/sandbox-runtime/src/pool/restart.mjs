/**
 * pool/restart.mjs — POST /v1/sandboxes/:id/restart：原地重開一台沙盒。
 *
 * 為什麼要有它（2026-10-30）：行程數被殭屍與漏掉的瀏覽器塞滿（512/512）之後，
 * 沙盒裡一個新行程都起不來 —— 連 `kill`、`pkill` 都是新行程。agent 唯一能做的
 * 只剩「請管理員去後台釋放」，於是它卡到對話結束。這一條讓擁有者（agent 透過
 * app 的 sandbox_restart 工具）自己解開。
 *
 * 跟 DELETE /v1/sandboxes/:id 的差別：那條把容器丟掉、對話的下一個指令再配一台
 * （新的 id —— 而 app 在一輪裡記住了舊的 id，同一輪的下一個指令會撞 404）。這條
 * 保留同一個容器與 id，只有行程重來，所以同一輪接著就能用。
 *
 * 只有 docker 後端做得到；使用者自己的電腦（ssh / relay）不是我們能重開的東西，
 * 回 not_applicable。
 */
import { getBackend } from "../cube/index.mjs";
import { SandboxError } from "../shared/error.mjs";
import { getActive, touchActivity } from "./manager.mjs";

export async function restartSandbox(sandboxId, { backendOf = getBackend, activeOf = getActive } = {}) {
  const entry = activeOf(sandboxId); // 404 when gone
  if (entry.machineKind) {
    throw new SandboxError(
      "not_applicable",
      "this conversation runs on the user's own computer, which the platform cannot restart",
      400,
    );
  }
  const backend = backendOf(sandboxId);
  if (typeof backend?.restartSandbox !== "function") {
    throw new SandboxError("not_supported", `restart is not supported by the ${backend?.backend || "current"} backend`, 501);
  }
  const result = await backend.restartSandbox(sandboxId);
  touchActivity(sandboxId);
  return {
    sandbox_id: sandboxId,
    restarted: true,
    pids_before: result?.pidsBefore ?? null,
    pids_after: result?.pidsAfter ?? null,
  };
}

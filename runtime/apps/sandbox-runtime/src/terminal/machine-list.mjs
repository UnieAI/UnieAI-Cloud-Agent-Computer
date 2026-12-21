/**
 * 一台電腦上現在開著的終端機，跨沙盒（GET /v1/machines/:machineId/terminals）。
 * 誰看得到跟 GET /v1/sandboxes 一樣：有身分只列自己的；沒身分時開了 enforcement 是空的。
 *
 * @param {object} args
 * @param {Array<{sandboxId: string, machineId?: string|null, userId?: string|null, sessionId?: string|null, root?: string|null}>} args.sandboxes relay 的 listSandboxes()
 * @param {string} args.machineId
 * @param {string|null} args.caller
 * @param {boolean} args.enforceOwnership
 * @param {(sandboxId: string) => Array<Record<string, unknown>>} args.listTerminals registry 的 listTerminals
 * @param {Array<{id: string, foreground?: string, command?: string|null, idleMs?: number}>|null} [args.status]
 *   daemon 的 terminalStatus（舊 daemon 沒有這個 op → null：清單照列，只是少「有沒有在跑東西」）
 */
export function listMachineTerminals({ sandboxes, machineId, caller, enforceOwnership, listTerminals, status = null }) {
  const byHandle = new Map((status ?? []).filter((s) => typeof s?.id === "string").map((s) => [s.id, s]));
  const mine = sandboxes.filter((s) => s.machineId === machineId && (caller ? s.userId === caller : !enforceOwnership));
  const out = [];
  for (const s of mine) {
    for (const t of listTerminals(s.sandboxId)) {
      if (!t.live) continue;
      const st = typeof t.handle_id === "string" ? byHandle.get(t.handle_id) : undefined;
      const { handle_id: _handle, ...rest } = t;
      out.push({
        ...rest,
        sandbox_id: s.sandboxId,
        session_id: s.sessionId ?? null,
        cwd: t.cwd ?? s.root ?? null,
        ...(st ? {
          foreground: ["idle", "busy"].includes(st.foreground) ? st.foreground : "unknown",
          command: typeof st.command === "string" ? st.command : null,
          idle_ms: Number.isFinite(st.idleMs) ? st.idleMs : null,
        } : {}),
      });
    }
  }
  return out;
}

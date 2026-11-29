export type HarnessCall = { action: "status" | "read" | "models" | "configure" | "send" | "stop" | "approve" | "reconcile"; sessionId?: string; provider?: "claude" | "codex"; cwd?: string; requestId?: string; text?: string; rabi?: boolean; model?: string | null; effort?: string | null; approvalId?: string; decision?: "accept" | "decline" };
/** `efforts`：這個模型支援的思考深度（廠商回報的，由淺到深）；`defaultEffort`：廠商的預設。 */
export type HarnessModel = { id: string; label: string; description?: string; isDefault?: boolean; efforts?: string[]; defaultEffort?: string };
export type HarnessModels = { signedIn: boolean; models: HarnessModel[] };
export const HARNESS_READ_ACTIONS: readonly string[];
export function parseHarnessCall(value: unknown): HarnessCall;
export function harnessApprovalArgs(call: HarnessCall): { server: string; tool: string; arguments: HarnessCall };

export type HarnessView = { sessionId: string; provider: "claude" | "codex"; cwd: string; state: "idle" | "running" | "approval" | "uncertain";
  revision: number; messages: HarnessRow[];
  approvals: { id: string; title: string; detail: string }[]; model?: string | null; effort?: string | null; error?: string; requestId?: string; nativeTurnId?: string };
/**
 * 一列逐字稿。`text` 一直都在（舊網頁只讀它）；`tool`／`reasoning` 是 2026-10-26 加的完整內容，
 * 網頁用它畫成跟 Rabi 同一套的工具卡（lib/agent-next/harness-transcript.ts）。
 * `at`：第一次出現的時間（epoch 毫秒），用來算「工作了 N 秒」。
 */
export type HarnessRow = { id: string; role: "user" | "assistant" | "tool" | "reasoning"; text: string; at?: number; tool?: HarnessTool };
export type HarnessTool = { name: string; input?: unknown; output?: string; status: "running" | "completed" | "error"; error?: string };

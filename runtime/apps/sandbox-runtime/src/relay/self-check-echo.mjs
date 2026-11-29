/**
 * `selfCheckEcho` —— 平台自我檢驗的「指令送得到這台電腦」（批次 7.1，docs/ava/2026-11-21-batch7-1-platform-self-check.md §4.8 local.machine.exec）。
 *
 * 跟 `gitRead` 同一個做法：這扇門收的是**意圖，不是指令**。指令在這裡組成
 * `echo rabi-selfcheck-<runId>`，呼叫端插不進任何字元 —— body 裡帶 `command` 或別的欄位一律忽略，
 * runId 只收小寫十六進位與連字號（uuid 的形狀）。daemon 收到後自己再分級：`echo` 是唯讀，不需要核准票。
 */
export const SELF_CHECK_RUN_ID = /^[0-9a-f][0-9a-f-]{7,63}$/

/** 組出唯一一種指令；runId 不合格回 null。 */
export function selfCheckEchoCommand(runId) {
  if (typeof runId !== "string" || !SELF_CHECK_RUN_ID.test(runId)) return null
  return `echo rabi-selfcheck-${runId}`
}

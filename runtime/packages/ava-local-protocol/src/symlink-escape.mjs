/**
 * symlink-escape.mjs — 「每個字都在授權資料夾裡」在**這台電腦的檔案系統上**也成立嗎？
 *
 * 分級規則（shell-policy.mjs 的 classifyCommand）只看字串。`cat link/x` 的每個字都是
 * 界內的相對路徑，於是判成 read_only、不問就跑 —— 但 `link -> /etc` 或 `link -> ~/.ssh`
 * 時，作業系統開的是界外的檔案。daemon 跑在資料夾真的在的那台電腦上，所以在「不問就跑」
 * 之前，把分類器認為在界內的每一個字（literalPathCandidates）用 realpath 實際走一遍。
 *
 * 走的那一半在 symlink-walk.mjs（純 node: 內建模組，本機代理的 native-guard 外掛也用同一份）。
 * 這支只負責「從指令字串切出候選」那一步。
 */

import { literalPathCandidates } from "./shell-policy.mjs";
import { checkPathCandidates } from "./symlink-walk.mjs";

export { SYMLINK_CHECK_LIMITS, nodeSymlinkFs, describeSymlinkCheck, checkPathCandidates, globMatch } from "./symlink-walk.mjs";

/**
 * 檢查一條指令在這台電腦上會不會經由符號連結讀到授權資料夾外面。
 *
 * @param {string} command
 * @param {Parameters<typeof checkPathCandidates>[1]} opts
 * @returns {ReturnType<typeof checkPathCandidates>}
 */
export async function findSymlinkEscapes(command, opts) {
  const candidates = literalPathCandidates(command, { root: opts.root, aliases: opts.aliases ?? [] });
  return checkPathCandidates(candidates, opts);
}

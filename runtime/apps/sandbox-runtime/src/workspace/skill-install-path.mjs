/**
 * `.unieai/skills/<slug>` —— load_skill(install) 把技能的腳本寫在這裡（工作區一般路徑，沙箱掛載看得到）。
 * 這個檔只做一件事：判斷一條工作區相對路徑是不是「正好是一個合法 slug 的資料夾」。
 * 刪除保護（userStore）與刪除授權（shared/auth）都用它，所以放在兩邊都能 import 的葉模組。
 */

/** 單一層、不含 `..`／斜線／前導點或減號、最長 100。 */
const SKILL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SKILL_INSTALL_PREFIX = ".unieai/skills/";

/** `.unieai/skills/<slug>` 的 slug；不是那個形狀（或 slug 不合法）就回 null。 */
export function skillInstallSlugOf(relPath) {
  const rel = String(relPath || "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!rel.startsWith(SKILL_INSTALL_PREFIX)) return null;
  const slug = rel.slice(SKILL_INSTALL_PREFIX.length);
  if (!SKILL_SLUG_RE.test(slug) || slug.includes("..")) return null;
  return slug;
}

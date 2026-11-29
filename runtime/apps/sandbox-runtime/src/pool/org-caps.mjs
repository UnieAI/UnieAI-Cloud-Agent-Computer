/**
 * org-caps.mjs — 每間公司（組織）同時開著的雲端沙盒上限。
 *
 * roy 2026-10-29：「平台後台要能限制公司的沙盒使用量＝專案＋用戶量×2」。
 *
 * 誰算哪間公司、上限是多少，都是 app 決定的（組織、群組、專案、成員都住在 app 的資料庫）；
 * app 把結果推過來（POST /v1/pool/org-caps，跟 /v1/pool/policy、/v1/workspace-quota/limits
 * 同一個形狀）。這裡不解析成員資格，只做兩件只有這裡做得到的事：
 *
 *   1. **數**：此刻活著的雲端沙盒裡，workspaceOwner 屬於這間公司的有幾個。
 *   2. **在對的時間點擋**：只有「要開一台新的」才擋。接回同一個對話、同一個擁有者那台
 *      （manager.mjs 的 reuse 兩段）在這之前就回去了，永遠不會被這個上限擋到 ——
 *      這件事只有 sandbox-runtime 知道，app 從外面猜一定會猜錯。
 *
 * 沒推過（runtime 剛重啟、app 還沒推）＝ 沒有任何公司上限，跟今天一樣。
 * 一間公司的沙盒＝ owner 是 `org:<id>`、或屬於它的 `group:<id>`／`project:<id>`；
 * 個人空間（`user:<id>`）不算任何公司的。使用者自己的電腦（machineKind）也不算 ——
 * 它不吃我們的主機。
 */

const OWNER_RE = /^(?:org|group|project):[A-Za-z0-9_-]+$/;
const ORG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** owner → orgId、orgId → 上限。沒推過是 null。 */
let state = null;

/**
 * 收 app 推來的整包 `{ orgs: { <orgId>: { max, owners: ["org:…","group:…","project:…"] } } }`。
 * 整包合法才換；任何一格不合法就整包不收（回 false），維持現狀 —— 半套的上限比舊的危險。
 * max 可以是 0：一間沒有成員也沒有專案的公司，算出來就是 0，那是真的「不開」，不是「不限」。
 */
export function setOrgCaps(input) {
  if (!input || typeof input !== "object" || !input.orgs || typeof input.orgs !== "object" || Array.isArray(input.orgs)) return false;
  const limits = new Map();
  const ownerToOrg = new Map();
  for (const [orgId, spec] of Object.entries(input.orgs)) {
    if (!ORG_ID_RE.test(orgId) || !spec || typeof spec !== "object") return false;
    const max = Number(spec.max);
    if (!Number.isInteger(max) || max < 0 || max > 100_000) return false;
    if (!Array.isArray(spec.owners)) return false;
    limits.set(orgId, max);
    for (const owner of spec.owners) {
      if (typeof owner !== "string" || !OWNER_RE.test(owner)) return false;
      ownerToOrg.set(owner, orgId);
    }
    // 公司自己的共用空間一定算它的，就算 app 漏列。
    ownerToOrg.set(`org:${orgId}`, orgId);
  }
  state = { limits, ownerToOrg, pushedAt: Date.now() };
  return true;
}

/** 測試用：回到「沒推過」。 */
export function resetOrgCapsForTests() { state = null; }

/** 這個 owner 屬於哪間公司；不屬於任何一間（個人、沒推過）回 null。 */
export function orgOfOwner(owner) {
  if (!state || typeof owner !== "string") return null;
  return state.ownerToOrg.get(owner) ?? null;
}

/**
 * 每間公司此刻佔著幾台雲端沙盒。`entries` 是 pool 的 entry（或開機中的佔位），
 * 只看 `workspaceOwner` 與 `machineKind`（使用者自己的電腦不算）。純函式，測試直接餵。
 */
export function countByOrg(entries, ownerToOrg = state?.ownerToOrg) {
  const counts = new Map();
  if (!ownerToOrg) return counts;
  for (const e of entries) {
    if (!e || e.machineKind) continue;
    const org = ownerToOrg.get(e.workspaceOwner);
    if (org) counts.set(org, (counts.get(org) || 0) + 1);
  }
  return counts;
}

/**
 * 要為 `workspaceOwner` 開一台**新的**雲端沙盒，放不放行。
 * 不屬於任何公司、或那間公司沒有上限 → 放行。
 * @returns {{ allow: boolean, orgId: string|null, active: number, limit: number|null }}
 */
export function orgCapVerdict(workspaceOwner, entries) {
  const orgId = orgOfOwner(workspaceOwner);
  if (!orgId || !state.limits.has(orgId)) return { allow: true, orgId, active: 0, limit: null };
  const limit = state.limits.get(orgId);
  const activeCount = countByOrg(entries).get(orgId) || 0;
  return { allow: activeCount < limit, orgId, active: activeCount, limit };
}

/** 給 GET：每間公司的上限與此刻用量。沒推過回 pushed:false。 */
export function orgCapsSnapshot(entries) {
  if (!state) return { pushed: false, orgs: {} };
  const counts = countByOrg(entries);
  const orgs = {};
  for (const [orgId, limit] of state.limits) orgs[orgId] = { limit, active: counts.get(orgId) || 0 };
  return { pushed: true, pushedAt: state.pushedAt, orgs };
}

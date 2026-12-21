// 沙盒關著也能看的版本歷史／檢閱 —— HTTP 那一層（snapshot/host-history.mjs 是做事的那一層）。
//
//   GET /v1/users/:userId/workspace/history/snapshots?limit=&path=&detail=1&before=
//         → 跟 GET /v1/sandboxes/:id/snapshots 同一個形狀
//   GET /v1/users/:userId/workspace/history/diff?base=&path=
//         → 跟 GET /v1/sandboxes/:id/diff 同一個形狀
//   GET /v1/users/:userId/workspace/history/file?hash=&path=
//         → { path, hash, exists, kind, size, truncated, binary, encoding, content }
//
// 授權三道，缺一不放行：
//   1. internal token（通用守門）。
//   2. `:userId` 是呼叫者本人（通用守門的 pathUser，SANDBOX_ENFORCE_OWNERSHIP 開著時不一致就 403）。
//   3. 工作區（`x-workspace-owner`）跟 app 簽的 JWT 裡的 owner 一致（verifyWorkspaceOwnerClaim）。
//      「這個人是不是那個群組／專案的成員或檢視者」是 app 的事（authorizeSession），這裡驗的是 app 真的這樣說過。
//
// 全部都是**讀**：沒有任何一條會寫進工作區或快照倉庫，也不會開一台沙盒。

import { SandboxError } from "../shared/error.mjs";
import { log } from "../shared/log.mjs";
import { verifyWorkspaceOwnerClaim } from "../shared/auth.mjs";

const SHARED_OWNER_RE = /^(?:group|org|project):[A-Za-z0-9_-]+$/;

/** `:userId` ＋ 標頭 → 這次要讀的工作區。不合格的共用名字當作沒帶（＝個人），跟其他使用者路由一樣。 */
function ownerOf(req, userId) {
  const raw = req.headers["x-workspace-owner"];
  const hdr = Array.isArray(raw) ? raw[0] : raw;
  if (typeof hdr === "string" && SHARED_OWNER_RE.test(hdr)) return { owner: hdr, shared: true };
  return { owner: `user:${userId}`, shared: false };
}

export function historyRoutes({ hostHistory, enforceOwnership = () => true, writeJson }) {
  function authorize(req, ctx) {
    const userId = ctx.params.userId;
    if (!userId || userId.length > 128) throw new SandboxError("bad_request", "userId required", 400);
    const { owner, shared } = ownerOf(req, userId);
    const verdict = verifyWorkspaceOwnerClaim(req, { owner, shared });
    if (!verdict.ok) {
      if (enforceOwnership()) {
        log("warn", "sandbox.ownership_denied", { requestId: ctx.requestId, path: ctx.url.pathname, scope: "workspaceOwner", owner, reason: verdict.reason });
        throw new SandboxError("forbidden", "workspace owner check failed", 403, { reason: verdict.reason });
      }
      log("warn", "sandbox.ownership_mismatch", { requestId: ctx.requestId, path: ctx.url.pathname, scope: "workspaceOwner", owner, reason: verdict.reason });
    }
    return owner;
  }

  return [
    {
      method: "GET",
      pattern: /^\/v1\/users\/(?<userId>[^/]+)\/workspace\/history\/snapshots\/?$/,
      handler: async (req, res, ctx) => {
        const owner = authorize(req, ctx);
        const sp = ctx.url.searchParams;
        const out = await hostHistory.list(owner, {
          limit: sp.get("limit"),
          path: sp.get("path") || "",
          detail: sp.get("detail") === "1",
          before: sp.get("before") || "",
        });
        writeJson(res, 200, { ...out, via: "history" }, ctx.requestId);
      },
    },
    {
      method: "GET",
      pattern: /^\/v1\/users\/(?<userId>[^/]+)\/workspace\/history\/diff\/?$/,
      handler: async (req, res, ctx) => {
        const owner = authorize(req, ctx);
        const sp = ctx.url.searchParams;
        const out = await hostHistory.diff(owner, sp.get("base") || "", sp.get("path") || "");
        writeJson(res, 200, { ...out, via: "history" }, ctx.requestId);
      },
    },
    {
      method: "GET",
      pattern: /^\/v1\/users\/(?<userId>[^/]+)\/workspace\/history\/file\/?$/,
      handler: async (req, res, ctx) => {
        const owner = authorize(req, ctx);
        const sp = ctx.url.searchParams;
        const out = await hostHistory.file(owner, sp.get("hash") || "", sp.get("path") || "");
        writeJson(res, 200, { ...out, via: "history" }, ctx.requestId);
      },
    },
  ];
}

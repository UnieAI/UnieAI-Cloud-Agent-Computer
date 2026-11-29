// 「這台現在開不開得了雲端沙盒」的摘要（批次 7.1 C1）。GET /v1/sandboxes 的 cloud_allocation 欄位用它。

/**
 * The allocation verdict, reduced to { allowed, code } (batch 7.1 C1). `allowed` is null while the
 * filer probe is still pending (unknown is not "refused"). A dead host-premounted tree counts as not
 * allowed: once the cloud sandbox is switched on, that is the failure a customer actually meets.
 */
export function summarizeCloudAllocation(exposure, workspace) {
  if (exposure?.cloud_allocation_allowed === false) return { allowed: false, code: exposure.code ?? "filer_exposure_refused" };
  if (workspace?.state === "dead") return { allowed: false, code: workspace.code || "workspace_tree_unavailable" };
  if (exposure?.cloud_allocation_allowed === true) return { allowed: true, code: null };
  return { allowed: null, code: null };
}


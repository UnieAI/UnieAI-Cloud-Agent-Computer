/**
 * cube/k8s/gpu-policy.mjs — which GPU a sandbox pod may ask for.
 *
 * Sandboxes sometimes need a GPU (rendering, small inference). The rule that
 * decides HOW they may get one is about isolation, not capacity:
 *
 *   - A whole card ("exclusive") is isolated by construction: any tenant.
 *   - MIG slices and NVIDIA vGPU are hardware/driver partitions with their own
 *     memory and fault isolation: any tenant, public sandboxes included.
 *   - Software sharing ("shared": time-slicing or a software memory split) is
 *     NOT a security boundary — sandboxes on one card see each other's timing
 *     and can exhaust each other's memory. Only one tenant's own sandboxes may
 *     share a card. A public (multi-tenant) sandbox asking for it is refused
 *     with `gpu_share_not_isolated`; it never gets downgraded or upgraded
 *     silently.
 *
 * What a target cluster offers comes in as `offer` (from the cluster's node
 * inventory; Studio's Fabric knows it). Nothing is assumed about a card the
 * offer does not list.
 *
 * Pure: returns the pod resource limits and the RuntimeClass choice, or throws
 * SandboxError. No kube calls here.
 */

import { SandboxError } from "../../shared/error.mjs";

export const GPU_MODES = Object.freeze(["exclusive", "shared", "mig", "vgpu"]);
export const TENANT_SCOPES = Object.freeze(["private", "public"]);

/** Modes that are an isolation boundary between tenants. */
const ISOLATED_MODES = new Set(["exclusive", "mig", "vgpu"]);

const MIG_PROFILE = /^[1-9]g\.[0-9]+gb(\+me)?$/;

function refuse(code, message, details) {
  return new SandboxError(code, message, code === "gpu_share_not_isolated" ? 403 : 400, details);
}

/**
 * @param {object} args
 * @param {null|{count?: number, mode?: string, profile?: string}} args.gpu  the request (null/undefined → no GPU)
 * @param {"private"|"public"} args.tenantScope  private = only this tenant's sandboxes can land on the card
 * @param {object} [args.offer]  what the target offers
 * @param {string} [args.offer.exclusiveResource]  default "nvidia.com/gpu"
 * @param {string|null} [args.offer.sharedResource]  e.g. "nvidia.com/gpu.shared"; null → not offered
 * @param {string[]} [args.offer.migProfiles]  e.g. ["1g.10gb", "3g.40gb"]
 * @param {string|null} [args.offer.vgpuResource]  resource name vGPU guests advertise; null → not offered
 * @param {number} [args.offer.maxCount]  default 8
 * @returns {{ limits: Record<string,string>, gpu: boolean, mode: string|null, isolated: boolean }}
 */
export function resolveGpuRequest({ gpu, tenantScope, offer = {} } = {}) {
  if (!TENANT_SCOPES.includes(tenantScope)) {
    throw refuse("bad_request", `tenantScope must be one of ${TENANT_SCOPES.join(", ")}`, { tenantScope });
  }
  if (gpu == null || gpu === false || (typeof gpu === "object" && gpu.count === undefined && gpu.mode === undefined)) {
    return { limits: {}, gpu: false, mode: null, isolated: true };
  }
  if (typeof gpu !== "object") throw refuse("bad_request", "gpu must be an object { count, mode, profile? }");
  const mode = gpu.mode || "exclusive";
  if (!GPU_MODES.includes(mode)) throw refuse("bad_request", `gpu.mode must be one of ${GPU_MODES.join(", ")}`, { mode });
  const count = gpu.count ?? 1;
  const maxCount = offer.maxCount ?? 8;
  if (!Number.isInteger(count) || count < 1 || count > maxCount) {
    throw refuse("bad_request", `gpu.count must be a whole number 1..${maxCount}`, { count });
  }

  if (mode === "shared" && tenantScope !== "private") {
    throw refuse(
      "gpu_share_not_isolated",
      "A public sandbox cannot share a GPU by software split: that is not an isolation boundary between tenants. Use a whole card, a MIG slice or vGPU.",
      { mode, tenantScope },
    );
  }

  let resource;
  switch (mode) {
    case "exclusive":
      resource = offer.exclusiveResource || "nvidia.com/gpu";
      break;
    case "shared":
      if (!offer.sharedResource) throw refuse("gpu_mode_unavailable", "This target does not offer GPU sharing.", { mode });
      resource = offer.sharedResource;
      break;
    case "mig": {
      const profile = String(gpu.profile || "");
      if (!MIG_PROFILE.test(profile)) throw refuse("bad_request", "gpu.profile must be a MIG profile such as 1g.10gb", { profile });
      if (!(offer.migProfiles || []).includes(profile)) {
        throw refuse("gpu_mode_unavailable", `This target offers no MIG slice ${profile}.`, { mode, profile, offered: offer.migProfiles || [] });
      }
      resource = `nvidia.com/mig-${profile}`;
      break;
    }
    case "vgpu":
      if (!offer.vgpuResource) throw refuse("gpu_mode_unavailable", "This target does not offer vGPU.", { mode });
      resource = offer.vgpuResource;
      break;
  }
  return { limits: { [resource]: String(count) }, gpu: true, mode, isolated: ISOLATED_MODES.has(mode) };
}

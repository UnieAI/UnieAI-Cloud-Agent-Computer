import { SandboxError } from "../shared/error.mjs";

export const LIBRARY_MOUNT = "/opt/cac-library";
export const LIBRARY_LABEL = "unieai.library-image";
const PINNED = /^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/;

export function validateLibraryImage(ref, repository) {
  if (typeof ref !== "string" || !PINNED.test(ref) ||
      (repository && ref.split("@")[0] !== repository)) {
    throw new SandboxError("library_invalid_image", "Shared library must be an approved OCI repository pinned by SHA-256 digest", 503);
  }
  return ref;
}

/** Only operator configuration controls the library; callers cannot select a mount. */
export async function resolveLibraryImage(env = process.env, fetcher = fetch) {
  const pinned = env.SANDBOX_LIBRARY_IMAGE?.trim();
  const url = env.SANDBOX_LIBRARY_CATALOG_URL?.trim();
  if (!pinned && !url) return null;
  if (pinned && url) throw new SandboxError("library_config", "Configure one shared-library source", 503);
  if (pinned) return validateLibraryImage(pinned);
  const repository = env.SANDBOX_LIBRARY_REPOSITORY?.trim();
  if (!repository) throw new SandboxError("library_config", "SANDBOX_LIBRARY_REPOSITORY is required for a library catalog", 503);
  let data;
  try {
    const endpoint = new URL(url);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error("Invalid catalog URL");
    const response = await fetcher(endpoint, { signal: AbortSignal.timeout(5000), redirect: "error", cache: "no-store" });
    if (!response.ok) throw new Error("Catalog unavailable");
    data = await response.json();
  } catch {
    throw new SandboxError("library_catalog_unavailable", "Shared-library catalog is unavailable", 503);
  }
  return validateLibraryImage(data?.image, repository);
}

/** Pull once per host on demand, or require a preloaded image in offline deployments. */
export function createLibraryPreparer(dockerRunner, pullPolicy) {
  const inFlight = new Map();
  return async function prepare(ref) {
    if (!ref) return;
    if (inFlight.has(ref)) return inFlight.get(ref);
    const operation = (async () => {
      try {
        await dockerRunner(["image", "inspect", ref], { timeoutMs: 10000 });
      } catch {
        if (pullPolicy() === "never") {
          throw new SandboxError("library_image_missing", "Shared-library image must be preloaded on this offline host", 503);
        }
        try {
          await dockerRunner(["pull", ref], { timeoutMs: 120000 });
        } catch {
          throw new SandboxError("library_image_missing", "Shared-library image could not be pulled by the host", 503);
        }
      }
    })().finally(() => inFlight.delete(ref));
    inFlight.set(ref, operation);
    return operation;
  };
}

export function libraryEnvironment(env) {
  const append = (value, path) => value ? `${value}:${path}` : path;
  return {
    ...env,
    PYTHONPATH: append(env?.PYTHONPATH, `${LIBRARY_MOUNT}/python`),
    NODE_PATH: append(env?.NODE_PATH, `${LIBRARY_MOUNT}/node/node_modules`),
  };
}

export function libraryMountArgs(ref) {
  return ["--mount", `type=image,source=${validateLibraryImage(ref)},target=${LIBRARY_MOUNT},readonly`,
    "--label", `${LIBRARY_LABEL}=${ref}`];
}

/** An adopted container keeps the immutable library it started with. */
export function validLibraryMount(inspect) {
  const ref = inspect?.Config?.Labels?.[LIBRARY_LABEL];
  const mount = inspect?.HostConfig?.Mounts?.find((m) => m.Target === LIBRARY_MOUNT);
  const actual = inspect?.Mounts?.find((m) => m.Destination === LIBRARY_MOUNT);
  if (!ref) return !mount && !actual;
  try { validateLibraryImage(ref); } catch { return false; }
  return mount?.Type === "image" && mount.Source === ref && mount.ReadOnly === true &&
    actual?.Type === "image" && actual.RW === false;
}

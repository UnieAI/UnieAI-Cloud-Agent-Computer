import { SandboxError } from "../shared/error.mjs";
import { log } from "../shared/log.mjs";

export const LIBRARY_MOUNT = "/opt/cac-library";
export const LIBRARY_LABEL = "unieai.library-image";
export const LIBRARY_BASE_LABEL = "unieai.library.base";
export const LIBRARY_PYTHON_LABEL = "unieai.library.python";
const PYTHON_SITE_LABEL = "unieai.library-python-site";
const PYTHON_SITE_FILE = "python-library.pth";
const PINNED = /^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/;
const PYTHON_SITE = /^\/usr\/(?:local\/)?lib\/python[0-9.]+\/(?:site|dist)-packages$/;

export function validateLibraryImage(ref, repository) {
  if (typeof ref !== "string" || !PINNED.test(ref) ||
      (repository && ref.split("@")[0] !== repository)) {
    throw new SandboxError("library_invalid_image", "Shared library must be an approved OCI repository pinned by SHA-256 digest", 503);
  }
  return ref;
}

/** Only operator configuration controls the library; callers cannot select a mount.
 * `lastKnown` (one Map per runtime) keeps allocations working through a catalog
 * outage with the release it last served; that release is digest-pinned and was
 * validated. An answer naming an unapproved image is still refused, never masked.
 */
export async function resolveLibraryImage(env = process.env, fetcher = fetch, lastKnown = null) {
  const pinned = env.SANDBOX_LIBRARY_IMAGE?.trim();
  const url = env.SANDBOX_LIBRARY_CATALOG_URL?.trim();
  if (!pinned && !url) return null;
  if (pinned && url) throw new SandboxError("library_config", "Configure one shared-library source", 503);
  if (pinned) return validateLibraryImage(pinned);
  const repository = env.SANDBOX_LIBRARY_REPOSITORY?.trim();
  if (!repository) throw new SandboxError("library_config", "SANDBOX_LIBRARY_REPOSITORY is required for a library catalog", 503);
  const cacheKey = `${url}\0${repository}`;
  let data;
  try {
    const endpoint = new URL(url);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error("Invalid catalog URL");
    const response = await fetcher(endpoint, { signal: AbortSignal.timeout(5000), redirect: "error", cache: "no-store" });
    if (!response.ok) throw new Error("Catalog unavailable");
    data = await response.json();
  } catch {
    const previous = lastKnown?.get(cacheKey);
    if (previous) {
      log("warn", "shared_library.catalog_unavailable_using_last_known", { image: previous });
      return previous;
    }
    throw new SandboxError("library_catalog_unavailable", "Shared-library catalog is unavailable", 503);
  }
  const image = validateLibraryImage(data?.image, repository);
  lastKnown?.set(cacheKey, image);
  return image;
}

/** The builder base must be the same immutable image that will execute the packages.
 * Docker's image ID and repository digests can differ (manifest vs config), and
 * a locally loaded image may be addressed by its ID rather than a registry name.
 */
export function validateLibraryCompatibility(library, base) {
  const labels = library?.Config?.Labels ?? {};
  const expected = validateLibraryImage(labels[LIBRARY_BASE_LABEL]);
  const digest = expected.split("@")[1];
  const baseDigests = [base?.Id, base?.Descriptor?.digest, ...(base?.RepoDigests ?? []).map((ref) => ref.split("@")[1])];
  if (!baseDigests.includes(digest) || library.Os !== base?.Os || library.Architecture !== base?.Architecture ||
      library.Os !== "linux" || !["0", "1"].includes(labels[LIBRARY_PYTHON_LABEL])) {
    throw new SandboxError("library_incompatible_base", "Shared-library artifact does not match the standard sandbox image and platform", 503);
  }
  return { python: labels[LIBRARY_PYTHON_LABEL] === "1" };
}

function validatePythonSite(path) {
  if (!PYTHON_SITE.test(path ?? "")) {
    throw new SandboxError("library_python_site_invalid", "Cannot locate a supported Python installation in the standard sandbox image", 503);
  }
  return path;
}

/** Pull once per host on demand, or require a preloaded image in offline deployments. */
export function createLibraryPreparer(dockerRunner, pullPolicy) {
  const inFlight = new Map();
  const siteProbes = new Map();
  const inspectArgs = (ref) => ["image", "inspect", "--format", "{{json .}}", ref];
  async function inspect(ref) {
    const result = await dockerRunner(inspectArgs(ref), { timeoutMs: 10000 });
    return JSON.parse(result);
  }

  async function pythonSite(base) {
    // Probe the actual base interpreter, not the runtime container's Python.
    // Cache by immutable image plus architecture so updating a mutable base tag
    // cannot reuse a path discovered from another image.
    const key = `${base.Id}/${base.Architecture}`;
    if (!siteProbes.has(key)) {
      const probe = dockerRunner(["run", "--rm", "--pull", "never", "--network", "none", "--read-only",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "65534:65534",
        "--memory", "128m", "--cpus", "0.5", "--pids-limit", "32", "--entrypoint", "python3", base.Id,
        "-I", "-c", "import os, sys, sysconfig; p=sysconfig.get_path('purelib'); assert p in sys.path and os.path.isdir(p); print(p)"], { timeoutMs: 15000 })
        .then((result) => validatePythonSite(result.trim()))
        .catch(() => {
          siteProbes.delete(key);
          throw new SandboxError("library_python_site_invalid", "Cannot locate a supported Python installation in the standard sandbox image", 503);
        });
      siteProbes.set(key, probe);
    }
    return siteProbes.get(key);
  }

  return async function prepare(ref, baseImage) {
    if (!ref) return null;
    const key = `${ref}\0${baseImage}`;
    if (inFlight.has(key)) return inFlight.get(key);
    const operation = (async () => {
      let base;
      try {
        base = await inspect(baseImage);
      } catch {
        throw new SandboxError("library_base_missing", "Preload the standard sandbox image before enabling shared libraries", 503);
      }
      let library;
      try {
        library = await inspect(ref);
      } catch {
        if (pullPolicy() === "never") {
          throw new SandboxError("library_image_missing", "Shared-library image must be preloaded on this offline host", 503);
        }
        try {
          await dockerRunner(["pull", ref], { timeoutMs: 120000 });
          library = await inspect(ref);
        } catch {
          throw new SandboxError("library_image_missing", "Shared-library image could not be pulled by the host", 503);
        }
      }
      const { python } = validateLibraryCompatibility(library, base);
      // The .pth file is mounted into the base's global site directory. Python's
      // own site initialization keeps a user's site and virtualenv independent.
      return python ? await pythonSite(base) : null;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, operation);
    return operation;
  };
}

export function libraryEnvironment(env) {
  const path = `${LIBRARY_MOUNT}/node/node_modules`;
  return {
    ...env,
    NODE_PATH: env?.NODE_PATH ? `${env.NODE_PATH}:${path}` : path,
  };
}

export function libraryMountArgs(ref, pythonSite = null) {
  const args = ["--mount", `type=image,source=${validateLibraryImage(ref)},target=${LIBRARY_MOUNT},readonly`,
    "--label", `${LIBRARY_LABEL}=${ref}`];
  if (pythonSite) {
    const site = validatePythonSite(pythonSite);
    args.push("--mount", `type=image,source=${ref},target=${site}/cac-library.pth,image-subpath=${PYTHON_SITE_FILE},readonly`,
      "--label", `${PYTHON_SITE_LABEL}=${site}`);
  }
  return args;
}

/** An adopted container keeps the immutable library it started with. */
export function validLibraryMount(inspect) {
  const labels = inspect?.Config?.Labels ?? {};
  const ref = labels[LIBRARY_LABEL];
  const pythonSite = labels[PYTHON_SITE_LABEL];
  const configured = inspect?.HostConfig?.Mounts ?? [];
  const actual = inspect?.Mounts ?? [];
  const findConfig = (path) => configured.find((m) => m.Target === path);
  const findActual = (path) => actual.find((m) => m.Destination === path);
  if (!ref) return !pythonSite && !findConfig(LIBRARY_MOUNT) && !findActual(LIBRARY_MOUNT);
  try {
    validateLibraryImage(ref);
    if (pythonSite) validatePythonSite(pythonSite);
  } catch { return false; }
  function matches(path, subpath) {
    const mount = findConfig(path);
    const observed = findActual(path);
    return mount?.Type === "image" && mount.Source === ref && mount.ReadOnly === true &&
      (mount.ImageOptions?.Subpath ?? "") === subpath &&
      observed?.Type === "image" && observed.RW === false && observed.Name === ref;
  }
  if (!matches(LIBRARY_MOUNT, "")) return false;
  if (pythonSite) return matches(`${pythonSite}/cac-library.pth`, PYTHON_SITE_FILE);
  return !configured.some((m) => m.ImageOptions?.Subpath === PYTHON_SITE_FILE);
}

import { SandboxError } from "../shared/error.mjs";
import { log } from "../shared/log.mjs";

export const LIBRARY_MOUNT = "/opt/cac-library";
export const LIBRARY_LABEL = "unieai.library-image";
export const LIBRARY_BASE_LABEL = "unieai.library.base";
/** The same base by image ID: what a host knows an image by when it was loaded from a tar, not pulled. */
export const LIBRARY_BASE_IDS_LABEL = "unieai.library.base-ids";
const PINNED = /^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/;

export function validateLibraryImage(ref, repository) {
  if (typeof ref !== "string" || !PINNED.test(ref) ||
      (repository && ref.split("@")[0] !== repository)) {
    throw new SandboxError("library_invalid_image", "Shared library must be an approved OCI repository pinned by SHA-256 digest", 503);
  }
  return ref;
}

/** Only operator configuration controls the library; callers cannot select a mount.
 * Null when nothing is configured, or when the catalog answers that it has no
 * release for this base.
 */
export async function resolveLibraryImage(env = process.env, fetcher = fetch, baseDigests = []) {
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
    for (const digest of baseDigests) endpoint.searchParams.append("base", digest);
    const response = await fetcher(endpoint, { signal: AbortSignal.timeout(5000), redirect: "error", cache: "no-store" });
    data = await response.json();
    if (response.status === 404 && data?.error === "no_release") {
      log("warn", "shared_library.no_release_for_base", { baseDigests });
      return null;
    }
    if (!response.ok) throw new Error("Catalog unavailable");
  } catch {
    throw new SandboxError("library_catalog_unavailable", "Shared-library catalog is unavailable", 503);
  }
  return validateLibraryImage(data?.image, repository);
}

const imageDigests = (image) => [...new Set([image?.Id, image?.Descriptor?.digest,
  ...(image?.RepoDigests ?? []).map((ref) => ref.split("@")[1])].filter(Boolean))];

/** The builder base must be the same immutable image that will execute the packages.
 * Docker's image ID and repository digests can differ (manifest vs config), and
 * a locally loaded image may be addressed by its ID rather than a registry name.
 */
export function validateLibraryCompatibility(library, base) {
  const labels = library?.Config?.Labels;
  const built = [validateLibraryImage(labels?.[LIBRARY_BASE_LABEL]).split("@")[1], ...(labels[LIBRARY_BASE_IDS_LABEL] ?? "").split(",").filter(Boolean)];
  if (!imageDigests(base).some((digest) => built.includes(digest)) || library.Os !== "linux" || library.Os !== base?.Os ||
      library.Architecture !== base?.Architecture) {
    throw new SandboxError("library_incompatible_base", "Shared-library artifact does not match the standard sandbox image and platform", 503);
  }
}

/** The library saves downloads; it is never a reason to refuse a sandbox. Whatever
 * goes wrong (catalog, registry, a docker without image mounts, a mismatched base)
 * the sandbox gets the last release proven on this host, or none, and the cause is
 * logged. A slow pull keeps running after `waitMs` (`refreshMs` when there is an older
 * release to use meanwhile) and nobody else waits for it.
 */
export function createLibraryPreparer(dockerRunner, pullPolicy, { env = process.env, fetcher = fetch, waitMs = 20_000, refreshMs = 3_000, retryMs = 30_000 } = {}) {
  const ready = new Map(); // sandbox image ID → release that mounted successfully on it
  const loading = new Map();
  const adopted = new Map(); // sandbox image ID → search for a release a previous process left on this host
  let retryAt = 0;
  const inspect = async (ref) => JSON.parse(await dockerRunner(["image", "inspect", "--format", "{{json .}}", ref], { timeoutMs: 10000 }));

  async function load(ref, base) {
    let library = await inspect(ref).catch(() => null);
    if (!library) {
      if (pullPolicy() === "never") {
        throw new SandboxError("library_image_missing", "Shared-library image must be preloaded on this offline host", 503);
      }
      try {
        await dockerRunner(["pull", ref], { timeoutMs: 15 * 60_000 });
        library = await inspect(ref);
      } catch {
        throw new SandboxError("library_image_missing", "Shared-library image could not be pulled by the host", 503);
      }
    }
    if (ready.get(base.Id) === ref) return ref;
    await prove(ref, library, base);
    ready.set(base.Id, ref);
    return ref;
  }

  async function prove(ref, library, base) {
    validateLibraryCompatibility(library, base);
    try {
      // Docker before 28 has no image mounts; find out here, not in the user's sandbox.
      await dockerRunner(["run", "--rm", "--pull", "never", "--network", "none", "--read-only",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "65534:65534",
        "--memory", "64m", "--cpus", "0.5", "--pids-limit", "16", ...libraryMountArgs(ref),
        "--entrypoint", "/bin/sh", base.Id, "-c", `test -d ${LIBRARY_MOUNT}/python`], { timeoutMs: 5 * 60_000 });
    } catch (error) {
      // The first container of a new sandbox image can take docker a long time to unpack;
      // `waitMs` bounds what a user waits, so a slow host is not mistaken for an old one.
      throw new SandboxError("library_mount_failed", `This Docker host did not mount the shared library (Docker 28 or newer is required): ${String(error?.details?.stderr || error?.message).slice(0, 300)}`, 503);
    }
  }

  /** After a restart nothing is proven yet, but the host may well have a release. Without
   * this, a registry outage at that moment costs everyone the wait and the library. */
  async function adopt(base) {
    const repository = env.SANDBOX_LIBRARY_REPOSITORY?.trim();
    if (!repository) return;
    // --all: current docker CLIs hide images that were pulled by digest and carry no tag.
    const listed = await dockerRunner(["image", "ls", "--all", "--digests", "--format", "{{.Repository}}@{{.Digest}}", repository], { timeoutMs: 10000 });
    for (const ref of [...new Set(listed.split("\n").map((line) => line.trim()))].filter((line) => PINNED.test(line)).slice(0, 5)) { // newest first
      try {
        await prove(ref, await inspect(ref), base);
        if (!ready.has(base.Id)) ready.set(base.Id, ref);
        return;
      } catch { /* another base, or damaged: try the next one */ }
    }
  }

  async function current(base) {
    const ref = await resolveLibraryImage(env, fetcher, imageDigests(base));
    if (!ref) return null;
    const key = `${ref}\0${base.Id}`;
    if (!loading.has(key)) loading.set(key, load(ref, base).finally(() => loading.delete(key)));
    return loading.get(key);
  }

  async function prepare(baseImage) {
    if (!env.SANDBOX_LIBRARY_IMAGE?.trim() && !env.SANDBOX_LIBRARY_CATALOG_URL?.trim()) return null;
    const base = await inspect(baseImage).catch(() => null);
    if (!base) return null; // not on this host yet: docker run fetches it, the next sandbox gets the library
    const deadline = Date.now() + waitMs;
    if (!ready.has(base.Id)) {
      if (!adopted.has(base.Id)) adopted.set(base.Id, adopt(base).catch(() => {}));
      let timer;
      await Promise.race([adopted.get(base.Id), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
    }
    if (Date.now() >= retryAt) {
      let timer;
      const work = current(base);
      try {
        const late = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new SandboxError("library_not_ready", "Shared library is still being prepared", 503)), Math.max(0, ready.has(base.Id) ? Math.min(refreshMs, waitMs) : deadline - Date.now()));
        });
        return await Promise.race([work, late]);
      } catch (error) {
        retryAt = Date.now() + retryMs;
        if (error?.code === "library_not_ready") {
          retryAt = Infinity; // until this attempt ends; every part of it has a time limit
          work.then(() => { retryAt = 0; }, () => { retryAt = Date.now() + retryMs; });
        }
        log("error", "shared_library.unavailable", { code: error?.code, message: error?.message, using: ready.get(base.Id) ?? null });
      } finally {
        clearTimeout(timer);
      }
    }
    const previous = ready.get(base.Id);
    return previous ? inspect(previous).then(() => previous, () => null) : null;
  }

  /** A sandbox did not start with this release but did without it (a damaged or just
   * removed image): stop using it until the mount check passes again. */
  prepare.failed = (ref, error) => {
    for (const [id, using] of ready) if (using === ref) ready.delete(id);
    retryAt = Date.now() + retryMs;
    log("error", "shared_library.unavailable", { code: "library_mount_failed", message: String(error?.details?.stderr || error?.message).slice(0, 300), using: null });
  };
  return prepare;
}

/** One mount only: Docker 28 refuses the same image twice in one container. The
 * sandbox image itself knows the path (docker/sandbox-template/library-hook.sh).
 */
export function libraryMountArgs(ref) {
  return ["--mount", `type=image,source=${validateLibraryImage(ref)},target=${LIBRARY_MOUNT},readonly`,
    "--label", `${LIBRARY_LABEL}=${ref}`];
}

/** An adopted container keeps the immutable library it started with. */
export function validLibraryMount(inspect) {
  const ref = inspect?.Config?.Labels?.[LIBRARY_LABEL];
  const configured = (inspect?.HostConfig?.Mounts ?? []).find((m) => m.Target === LIBRARY_MOUNT);
  const actual = (inspect?.Mounts ?? []).find((m) => m.Destination === LIBRARY_MOUNT);
  if (!ref) return !configured && !actual;
  return PINNED.test(ref) &&
    configured?.Type === "image" && configured.Source === ref && configured.ReadOnly === true &&
    actual?.Type === "image" && actual.RW === false && actual.Name === ref;
}

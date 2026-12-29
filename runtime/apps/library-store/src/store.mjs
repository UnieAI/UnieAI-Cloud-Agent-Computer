import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const REPO = /^[a-z0-9][a-z0-9._:/-]*$/;
const PYTHON = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const NPM = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION = /^[0-9][a-zA-Z0-9.+_-]*$/;

export function parsePackage(ecosystem, spec) {
  const separator = ecosystem === "python" ? "==" : ecosystem === "npm" ? "@" : null;
  if (!separator) throw new Error("Choose python or npm");
  const index = spec.lastIndexOf(separator);
  const name = spec.slice(0, index);
  const version = spec.slice(index + separator.length);
  if (index <= 0 || !(ecosystem === "python" ? PYTHON : NPM).test(name) || !VERSION.test(version) || (ecosystem === "npm" && !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(version))) {
    throw new Error("Specify one exact package version (python name==version, npm name@version)");
  }
  return { ecosystem, name: ecosystem === "python" ? name.toLowerCase().replace(/[-_.]+/g, "-") : name, version };
}

export function pinnedImage(repository, digest) {
  if (!REPO.test(repository) || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid repository or digest");
  return `${repository}@${digest}`;
}

export const baseDigest = (base) => base.split("@")[1];

/** `current` maps a sandbox base digest to its active release, so the library for
 * the next base can be published before that base is deployed. `base` is the digest
 * later commands work on: the first one published for, then the last rebase. */
export async function readCatalog(directory) {
  let catalog;
  try {
    catalog = JSON.parse(await readFile(join(directory, "catalog.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return { current: {}, releases: [] };
    throw error;
  }
  if (typeof catalog.current === "string") { // first catalog format: one release for one base
    const active = catalog.releases.find((r) => r.id === catalog.current);
    catalog.current = active ? { [baseDigest(active.base)]: active.id } : {};
  }
  if (!catalog.base && catalog.releases.length) catalog.base = baseDigest(catalog.releases.at(-1).base);
  return catalog;
}

/** A release is filed under its base's registry digest; the base's image ID finds it as well. */
const filedUnder = (catalog, digest) => catalog.current[digest] ? digest
  : catalog.releases.filter((r) => r.baseIds?.includes(digest)).map((r) => baseDigest(r.base)).findLast((base) => catalog.current[base]);

/** Active release for the first of `digests` that has one; the catalog's own base when none is asked for. */
export function activeRelease(catalog, digests = null) {
  const wanted = digests ?? [catalog.base];
  const id = wanted.map((digest) => catalog.current[filedUnder(catalog, digest)]).find(Boolean);
  return catalog.releases.find((r) => r.id === id) ?? null;
}

async function writeCatalog(directory, catalog) {
  const temporary = join(directory, `.catalog-${randomUUID()}.json`);
  try {
    await writeFile(temporary, JSON.stringify(catalog, null, 2) + "\n", { mode: 0o644, flag: "wx" });
    await rename(temporary, join(directory, "catalog.json"));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function exclusive(directory, action) {
  await mkdir(directory, { recursive: true });
  const lock = join(directory, ".publish-lock");
  try { await mkdir(lock); } catch (error) {
    if (error.code === "EEXIST") throw new Error(`A library publication is already in progress. If none is running (it was killed), remove ${lock}`);
    throw error;
  }
  try { return await action(await readCatalog(directory)); }
  finally { await rm(lock, { recursive: true, force: true }); }
}

function validateTarget({ repository, base, platform }) {
  if (!REPO.test(repository ?? "") || !/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(base ?? "") ||
      !/^linux\/(amd64|arm64)(,linux\/(amd64|arm64))?$/.test(platform ?? "")) {
    throw new Error("Configure repository, digest-pinned builder base and Linux platform");
  }
}

async function release(directory, catalog, { repository, base, platform, packages }, publish) {
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  // Publish first. A failed build/push must leave the active digest untouched.
  const baseIds = (await publish.baseIds?.({ base, platform })) ?? [];
  const digest = await publish({ id, repository, base, baseIds, platform, packages });
  const next = { id, image: pinnedImage(repository, digest), repository, base, baseIds, platform, packages, createdAt: new Date().toISOString() };
  await writeCatalog(directory, { base: catalog.base ?? baseDigest(base), current: { ...catalog.current, [baseDigest(base)]: id }, releases: [...catalog.releases, next] });
  return next;
}

/** Repository, base and platform are needed once; the catalog remembers them. */
export async function addPackages(directory, { ecosystem, specs, repository, base, platform }, publish) {
  const added = specs.map((spec) => parsePackage(ecosystem, spec));
  if (!added.length) throw new Error("Specify at least one package");
  return exclusive(directory, async (catalog) => {
    const active = base ? activeRelease(catalog, [baseDigest(base)]) : activeRelease(catalog);
    if (!active && catalog.releases.length) throw new Error("No library for this base yet: run rebase first");
    const target = { repository: repository || active?.repository, base: base || active?.base, platform: platform || active?.platform || "linux/amd64" };
    validateTarget(target);
    if (active && (active.repository !== target.repository || active.platform !== target.platform)) {
      throw new Error("Use a separate catalog directory for a different platform or repository");
    }
    const key = (p) => `${p.ecosystem}/${p.name}`;
    const packages = new Map((active?.packages ?? []).map((p) => [key(p), p]));
    if (added.every((p) => packages.get(key(p))?.version === p.version)) return active;
    for (const p of added) packages.set(key(p), p);
    const sorted = [...packages.values()].sort((a, b) => a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name));
    return release(directory, catalog, { ...target, packages: sorted }, publish);
  });
}

/** Republish the whole current package set for another sandbox base. The old base keeps its own release. */
export async function rebase(directory, { base, platform }, publish) {
  return exclusive(directory, async (catalog) => {
    const from = activeRelease(catalog);
    if (!from) throw new Error("Nothing to rebase: add a package first");
    const target = { repository: from.repository, base, platform: platform || from.platform };
    validateTarget(target);
    const existing = activeRelease(catalog, [baseDigest(base)]);
    const next = { ...catalog, base: baseDigest(base) };
    if (existing && existing.platform === target.platform && JSON.stringify(existing.packages) === JSON.stringify(from.packages)) {
      await writeCatalog(directory, next);
      return existing;
    }
    return release(directory, next, { ...target, packages: from.packages }, publish);
  });
}

export async function rollback(directory, id) {
  return exclusive(directory, async (catalog) => {
    const target = catalog.releases.find((r) => r.id === id);
    if (!target) throw new Error("Unknown library release");
    await writeCatalog(directory, { ...catalog, current: { ...catalog.current, [baseDigest(target.base)]: target.id } });
    return target;
  });
}

/** Make a release that was tried from another catalog (a test one) active here. It is the
 * same image, not a rebuild: a rebuild could resolve other transitive versions. */
export async function promote(directory, source, id) {
  const from = await readCatalog(source);
  const tested = id ? from.releases.find((r) => r.id === id) : activeRelease(from);
  if (!tested) throw new Error("Unknown library release in the source catalog");
  return exclusive(directory, async (catalog) => {
    const last = catalog.releases.at(-1);
    if (last && (last.repository !== tested.repository || last.platform !== tested.platform)) {
      throw new Error("Both catalogs must use the same repository and platform");
    }
    const base = baseDigest(tested.base);
    const releases = catalog.releases.some((r) => r.id === tested.id) ? catalog.releases : [...catalog.releases, tested];
    await writeCatalog(directory, { base: catalog.base ?? base, current: { ...catalog.current, [base]: tested.id }, releases });
    return tested;
  });
}

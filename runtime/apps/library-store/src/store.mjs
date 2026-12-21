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

export async function readCatalog(directory) {
  try {
    return JSON.parse(await readFile(join(directory, "catalog.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return { current: null, releases: [] };
    throw error;
  }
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
    if (error.code === "EEXIST") throw new Error("A library publication is already in progress");
    throw error;
  }
  try { return await action(await readCatalog(directory)); }
  finally { await rm(lock, { recursive: true, force: true }); }
}

export async function addPackage(directory, { ecosystem, spec, repository, base, platform }, publish) {
  const pkg = parsePackage(ecosystem, spec);
  if (!REPO.test(repository) || !/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(base) ||
      !/^linux\/(amd64|arm64)(,linux\/(amd64|arm64))?$/.test(platform)) {
    throw new Error("Configure repository, digest-pinned builder base and Linux platform");
  }
  return exclusive(directory, async (catalog) => {
    const active = catalog.releases.find((r) => r.id === catalog.current);
    if (active && (active.repository !== repository || active.base !== base || active.platform !== platform)) {
      throw new Error("Use a separate catalog directory for a different base, platform, or repository");
    }
    const existing = active?.packages.find((p) => p.ecosystem === pkg.ecosystem && p.name === pkg.name);
    if (existing?.version === pkg.version) return active;
    const packages = (active?.packages ?? []).filter((p) => !(p.ecosystem === pkg.ecosystem && p.name === pkg.name));
    packages.push(pkg);
    packages.sort((a, b) => a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name));
    const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    // Publish first. A failed build/push must leave the active digest untouched.
    const digest = await publish({ id, repository, base, platform, packages });
    const release = { id, image: pinnedImage(repository, digest), repository, base, platform, packages, createdAt: new Date().toISOString() };
    await writeCatalog(directory, { current: id, releases: [...catalog.releases, release] });
    return release;
  });
}

export async function rollback(directory, id) {
  return exclusive(directory, async (catalog) => {
    const release = catalog.releases.find((r) => r.id === id);
    if (!release) throw new Error("Unknown library release");
    await writeCatalog(directory, { ...catalog, current: release.id });
    return release;
  });
}

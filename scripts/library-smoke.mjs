#!/usr/bin/env node
// Local-only integration test: creates a temporary loopback registry and builds
// a disposable Python+Node base. Never run alongside a production build.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { activeRelease, readCatalog } from "../runtime/apps/library-store/src/store.mjs";
import { createLibraryServer } from "../runtime/apps/library-store/src/server.mjs";
import { createLibraryPreparer, libraryMountArgs, validLibraryMount } from "../runtime/apps/sandbox-runtime/src/cube/shared-library.mjs";
import { privatePythonPackages } from "../runtime/apps/sandbox-runtime/src/env-capture/sync.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const docker = (args, options = {}) => execFileSync("docker", args, { encoding: "utf8", timeout: 120000, ...options })?.trim();
const runner = async (args, options) => (await promisify(execFile)("docker", args, {
  encoding: "utf8", timeout: options.timeoutMs, maxBuffer: 10 * 1024 * 1024,
})).stdout.trim();

const arch = docker(["info", "--format", "{{.Architecture}}"]);
const platform = { aarch64: "linux/arm64", arm64: "linux/arm64", x86_64: "linux/amd64", amd64: "linux/amd64" }[arch];
assert.ok(platform, "requires an amd64 or arm64 Docker host");
const directory = await mkdtemp(join(tmpdir(), "cac-library-smoke-"));
await chmod(directory, 0o755); // the non-root test sandbox can read the test wheel
const catalogDir = join(directory, "catalog");
const suffix = randomUUID().slice(0, 8);
let registry;
let server;
const containers = [];
const imageTags = [];
try {
  registry = docker(["run", "-d", "--rm", "-p", "127.0.0.1::5000", "registry:2"]);
  const port = docker(["port", registry, "5000/tcp"]).split("\n")[0].split(":").at(-1);
  const baseTag = `localhost:${port}/cac/base-${suffix}:test`;
  const repository = `localhost:${port}/cac/library-${suffix}`;
  imageTags.push(baseTag);
  // Pinned public test bases, independent of the production template, with the hook every template installs.
  await copyFile(join(root, "docker/sandbox-template/library-hook.sh"), join(directory, "library-hook.sh"));
  await writeFile(join(directory, "Dockerfile"), `FROM node@sha256:452a97b71465cc1dfb61eddf8e5f3b6f156bab7de21f37d25d8a61eaccc24844 AS node
FROM python@sha256:7032841967d07aa3353905945dc186901c89b6b319c61425f4439f677a4a8a34
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && node --version && npm --version && python3 -m pip install --no-cache-dir idna==3.9
RUN useradd --create-home --uid 2468 user
ENV NODE_PATH=/opt/cac-library/node/node_modules PATH=$PATH:/opt/cac-library/python/bin:/opt/cac-library/node/node_modules/.bin
COPY library-hook.sh /tmp/library-hook.sh
RUN sh /tmp/library-hook.sh
`);
  const metadata = join(directory, "base.json");
  docker(["buildx", "build", "--platform", platform, "--push", "--metadata-file", metadata, "--tag", baseTag, directory], { stdio: "inherit", timeout: 300000 });
  const digest = JSON.parse(await readFile(metadata, "utf8"))["containerimage.digest"];
  const base = baseTag.replace(/:test$/, "") + "@" + digest;
  imageTags.push(base);
  docker(["pull", base]);
  docker(["run", "--rm", "--pull", "never", "--entrypoint", "python3", "-v", directory + ":/wheels",
    base, "-m", "pip", "download", "--only-binary=:all:", "--no-deps", "--dest", "/wheels", "idna==3.11"], { stdio: "inherit" });

  const cliEnv = { ...process.env, CAC_LIBRARY_STATE: catalogDir, CAC_LIBRARY_REPOSITORY: repository, CAC_LIBRARY_BASE_IMAGE: base, CAC_LIBRARY_PLATFORM: platform };
  const cli = (...args) => execFileSync(process.execPath, ["scripts/library.mjs", ...args], {
    cwd: root, env: cliEnv, stdio: "inherit", timeout: 300000,
  });
  server = createLibraryServer(catalogDir);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/v1/current`;
  const env = { SANDBOX_LIBRARY_CATALOG_URL: url, SANDBOX_LIBRARY_REPOSITORY: repository };
  const prepare = createLibraryPreparer(runner, () => null, { env });
  const layers = (ref) => JSON.parse(docker(["image", "inspect", "--format", "{{json .RootFS.Layers}}", ref]));
  async function allocate(image = base, isolation = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "2468:2468"]) {
    const ref = await prepare(image);
    assert.ok(ref, "this sandbox must get the library");
    const id = docker(["run", "-d", "--init", "--network", "none", "--pull", "never", ...isolation, "--memory", "256m", "--cpus", "0.5", "--pids-limit", "64",
      ...libraryMountArgs(ref), "-e", "HOME=/tmp",
      "-v", directory + ":/wheels:ro", "--entrypoint", "sleep", image, "infinity"]);
    containers.push(id);
    assert.equal(validLibraryMount(JSON.parse(docker(["inspect", id]))[0]), true);
    return { id, ref };
  }
  const run = (sandbox, command) => docker(["exec", sandbox.id, "sh", "-c", command]);
  const version = (sandbox) => run(sandbox, "python3 -c 'import idna; print(idna.__version__)'");
  assert.equal(await prepare(base), null, "nothing published yet: sandboxes start without the library");
  // A dependency must not replace a package of the sandbox image behind the operator's back.
  cli("add", "python", "requests==2.32.3");
  assert.equal(version(await allocate()), "3.9");
  cli("add", "python", "idna==3.10", "cowsay==6.1");
  cli("add", "npm", "lodash@4.17.21", "semver@7.6.3");
  const old = activeRelease(await readCatalog(catalogDir));
  const a = await allocate();
  const b = await allocate();
  assert.equal(a.ref, b.ref);
  for (const sandbox of [a, b]) {
    assert.equal(version(sandbox), "3.10");
    assert.equal(run(sandbox, "node -e 'console.log(require(\"lodash\").VERSION)'"), "4.17.21");
    assert.ok(run(sandbox, "python3 -c 'import idna; print(idna.__file__)'").startsWith("/opt/cac-library/python/"));
    assert.equal(run(sandbox, "if touch /opt/cac-library/no-write 2>/dev/null; then echo writable; else echo readonly; fi"), "readonly");
    assert.ok(!privatePythonPackages(JSON.parse(run(sandbox, "python3 -m pip list --format=json --verbose"))).some((pkg) => pkg.name === "idna"));
  }
  // Login shells (how sandboxes run commands) reset PATH in /etc/profile.
  assert.match(docker(["exec", a.id, "bash", "-lc", "cowsay -t hello"]), /hello/);
  assert.equal(docker(["exec", a.id, "bash", "-lc", "semver 1.2.3"]), "1.2.3");
  console.log("PASS: same offline Python and Node library and commands; readonly mounts and manifest filter");
  // An in-guest style sandbox can remount its own view, never anyone else's.
  const privileged = await allocate(base, ["--cap-add", "SYS_ADMIN", "--security-opt", "apparmor=unconfined", "--user", "0"]);
  run(privileged, "mount -o remount,rw,bind /opt/cac-library && echo 'raise SystemExit(9)' > /opt/cac-library/python/idna/__init__.py");
  assert.equal(version(a), "3.10");
  assert.equal(version(await allocate()), "3.10");
  console.log("PASS: tampering by a privileged guest stays in its own container");
  cli("add", "python", "idna==3.11");
  const upgraded = await allocate();
  assert.notEqual(upgraded.ref, a.ref);
  const before = new Set(layers(a.ref));
  const changed = layers(upgraded.ref).filter((layer) => !before.has(layer)).length;
  assert.ok(changed >= 1 && changed <= 3, `one upgraded package must leave the other layers shared (changed ${changed})`);
  assert.equal(version(upgraded), "3.11");
  assert.equal(version(a), "3.10");
  cli("rollback", old.id);
  const reverted = await allocate();
  assert.equal(reverted.ref, a.ref);
  assert.equal(version(reverted), "3.10");
  console.log("PASS: version update and rollback preserve existing sandboxes");
  assert.equal(run(a, "python3 -m pip install --user --no-index --find-links=/wheels idna==3.11 >/dev/null && python3 -c 'import idna; print(idna.__version__)'"), "3.11");
  assert.ok(privatePythonPackages(JSON.parse(run(a, "python3 -m pip list --format=json --verbose"))).some((pkg) => pkg.name === "idna" && pkg.version === "3.11"));
  assert.equal(run(b, "python3 -m venv /tmp/isolated && /tmp/isolated/bin/python -c 'import importlib.util; print(importlib.util.find_spec(\"idna\"))'"), "None");
  assert.equal(run(b, "/tmp/isolated/bin/python -m pip install --no-index --find-links=/wheels idna==3.11 >/dev/null && /tmp/isolated/bin/python -c 'import idna; print(idna.__version__)'"), "3.11");
  assert.equal(version(b), "3.10");
  // The next sandbox base: no library until rebase publishes one, and the old base keeps its own.
  await writeFile(join(directory, "Dockerfile"), `FROM ${base}\nRUN echo next > /next-base\n`);
  const nextTag = baseTag.replace(/:test$/, ":next");
  docker(["buildx", "build", "--platform", platform, "--push", "--metadata-file", metadata, "--tag", nextTag, directory], { stdio: "inherit", timeout: 300000 });
  const nextBase = baseTag.replace(/:test$/, "") + "@" + JSON.parse(await readFile(metadata, "utf8"))["containerimage.digest"];
  imageTags.push(nextTag, nextBase);
  docker(["pull", nextBase]);
  assert.equal(await prepare(nextBase), null);
  assert.equal(await createLibraryPreparer(runner, () => null, { env: { SANDBOX_LIBRARY_IMAGE: a.ref } })(nextBase), null, "a library built for another base is never mounted");
  cli("rebase", nextBase);
  const onNext = await allocate(nextBase);
  assert.notEqual(onNext.ref, a.ref);
  assert.equal(version(onNext), "3.10");
  assert.equal((await allocate()).ref, a.ref);
  console.log("PASS: user install, isolated virtualenv; next base served after rebase, mismatched pin not mounted");
  // The operator removes the library from the host (disk cleanup) while sandboxes use it.
  docker(["image", "rm", "--force", a.ref]);
  assert.equal(version(b), "3.10");
  docker(["restart", "--time", "1", b.id]);
  assert.equal(version(b), "3.10");
  assert.equal((await allocate()).ref, a.ref, "pulled again on demand");
  await new Promise((resolve) => server.close(resolve));
  server = null;
  assert.equal(version(await allocate()), "3.10");
  console.log("PASS: survives image cleanup, container restart and a catalog outage");
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  const testContainers = [...containers, ...(registry ? [registry] : [])];
  for (const id of testContainers) {
    spawnSync("docker", ["rm", "--force", "--volumes", id], { stdio: "ignore", timeout: 10000 });
  }
  try {
    const catalog = await readCatalog(catalogDir);
    for (const release of catalog.releases) imageTags.push(`${release.repository}:${release.id}`, release.image);
  } catch { /* catalog may not exist yet */ }
  for (const ref of imageTags) {
    spawnSync("docker", ["image", "rm", ref], { stdio: "ignore", timeout: 10000 });
  }
  await rm(directory, { recursive: true, force: true });
  for (const id of testContainers) {
    assert.equal(docker(["ps", "-aq", "--filter", "id=" + id]), "", "test container must be removed");
  }
}

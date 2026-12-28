import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDockerRunArgs, createDockerClient } from "./docker.mjs";
import { createLibraryPreparer, resolveLibraryImage, validLibraryMount, validateLibraryCompatibility } from "./shared-library.mjs";

const repository = "registry.example.com/cac/libraries";
const ref = repository + "@sha256:" + "a".repeat(64);
const nextRef = repository + "@sha256:" + "d".repeat(64);
const baseRef = "registry.example.com/cac/sandbox@sha256:" + "b".repeat(64);
const baseImage = "sandbox:local";
const base = { Id: "sha256:" + "c".repeat(64), RepoDigests: [baseRef], Os: "linux", Architecture: "arm64" };
const lib = { Os: "linux", Architecture: "arm64", Config: { Labels: { "unieai.library.base": baseRef } } };
const env = { SANDBOX_LIBRARY_CATALOG_URL: "http://catalog/v1/current", SANDBOX_LIBRARY_REPOSITORY: repository };

/** A docker host: which library images it has, and what breaks on it. */
function host({ images = [], library = lib, pull = async () => {}, mount = async () => "" } = {}) {
  const present = new Set(images);
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    if (args[0] === "pull") { await pull(); present.add(args[1]); return ""; }
    if (args[0] === "run") return mount(args);
    if (args[1] === "ls") return !args.includes("--all") ? "" : [...present].join("\n");
    if (args.at(-1) === baseImage) return JSON.stringify(base);
    if (!present.has(args.at(-1))) throw new Error("No such image");
    return JSON.stringify(library);
  };
  return { runner, present, count: (verb) => calls.filter((args) => args[0] === verb).length, calls };
}

test("library is opt-in and catalog accepts only an immutable approved image", async () => {
  assert.equal(await resolveLibraryImage({}), null);
  assert.equal(await resolveLibraryImage({ SANDBOX_LIBRARY_IMAGE: ref }), ref);
  assert.equal(await resolveLibraryImage(env, async () => Response.json({ image: ref })), ref);
  await assert.rejects(resolveLibraryImage(env, async () => Response.json({ image: "other.example.com/lib@sha256:" + "a".repeat(64) })), { code: "library_invalid_image" });
  await assert.rejects(resolveLibraryImage(env, async () => Response.json({ image: repository + ":latest" })), { code: "library_invalid_image" });
  await assert.rejects(resolveLibraryImage(env, async () => Response.json(null)), { code: "library_invalid_image" });
  await assert.rejects(resolveLibraryImage(env, async () => new Response(null, { status: 503 })), { code: "library_catalog_unavailable" });
  await assert.rejects(resolveLibraryImage(env, async () => new Response("<html>")), { code: "library_catalog_unavailable" });
  await assert.rejects(resolveLibraryImage(env, async () => Response.json({ error: "not_found" }, { status: 404 })), { code: "library_catalog_unavailable" });
  await assert.rejects(resolveLibraryImage({ ...env, SANDBOX_LIBRARY_IMAGE: ref }), { code: "library_config" });
});

test("the catalog is asked for this sandbox image's release; none means no library", async () => {
  const asked = [];
  const prepare = createLibraryPreparer(host().runner, () => null, { env, fetcher: async (url) => {
    asked.push(new URL(url).searchParams.getAll("base"));
    return Response.json({ error: "no_release" }, { status: 404 });
  } });
  assert.equal(await prepare(baseImage), null);
  assert.deepEqual(asked, [[base.Id, baseRef.split("@")[1]]]);
});

test("not configured: no docker call at all; parallel allocations share one pull and one mount check", async () => {
  const docker = host();
  assert.equal(await createLibraryPreparer(docker.runner, () => null, { env: {} })(baseImage), null);
  assert.equal(docker.calls.length, 0);
  const prepare = createLibraryPreparer(docker.runner, () => null, { env: { SANDBOX_LIBRARY_IMAGE: ref } });
  assert.deepEqual(await Promise.all([prepare(baseImage), prepare(baseImage), prepare(baseImage)]), [ref, ref, ref]);
  assert.equal(await prepare(baseImage), ref);
  assert.equal(docker.count("pull"), 1);
  assert.equal(docker.count("run"), 1);
});

test("nothing that goes wrong with the library stops a sandbox", async () => {
  const pinned = { SANDBOX_LIBRARY_IMAGE: ref };
  const down = async () => { throw new TypeError("fetch failed"); };
  const start = (docker, options, policy = null) => createLibraryPreparer(docker.runner, () => policy, options)(baseImage);
  assert.equal(await start(host(), { env, fetcher: down }), null, "catalog down");
  assert.equal(await start(host(), { env: { ...env, SANDBOX_LIBRARY_IMAGE: ref } }), null, "two sources configured");
  assert.equal(await start(host({ images: [ref], mount: down }), { env: pinned }), null, "docker without image mounts");
  assert.equal(await start(host({ pull: down }), { env: pinned }), null, "registry down");
  const offline = host();
  assert.equal(await start(offline, { env: pinned }, "never"), null, "offline host without the image");
  assert.equal(offline.count("pull"), 0);
  assert.equal(await start(host({ images: [ref], library: { ...lib, Architecture: "amd64" } }), { env: pinned }), null, "built for another platform");
  assert.equal(await createLibraryPreparer(async () => { throw new Error("No such image"); }, () => null, { env: pinned })(baseImage), null, "sandbox image not pulled yet");
});

test("an outage keeps the release that worked, is not asked again at once, and never uses an unapproved one", async () => {
  const docker = host({ images: [ref] });
  let answer = async () => Response.json({ image: ref });
  let asked = 0;
  const prepare = createLibraryPreparer(docker.runner, () => null, { env, retryMs: 40, fetcher: (...args) => { asked += 1; return answer(...args); } });
  assert.equal(await prepare(baseImage), ref);
  answer = async () => Response.json({ image: "other.example.com/lib@sha256:" + "a".repeat(64) });
  assert.equal(await prepare(baseImage), ref);
  assert.equal(await prepare(baseImage), ref);
  assert.equal(asked, 2, "a catalog that hangs must not slow down every allocation");
  docker.present.delete(ref);
  assert.equal(await prepare(baseImage), null, "removed from the host meanwhile");
  await new Promise((resolve) => setTimeout(resolve, 50));
  answer = async () => Response.json({ image: ref });
  assert.equal(await prepare(baseImage), ref, "recovers by itself");
});

test("a slow pull delays nobody: the previous release is used until the new one is ready", async () => {
  let finish;
  const docker = host({ images: [ref], pull: () => new Promise((resolve) => { finish = resolve; }) });
  let image = ref;
  const prepare = createLibraryPreparer(docker.runner, () => null, { env, waitMs: 20, retryMs: 60_000, fetcher: async () => Response.json({ image }) });
  assert.equal(await prepare(baseImage), ref);
  image = nextRef;
  assert.equal(await prepare(baseImage), ref);
  assert.equal(await prepare(baseImage), ref);
  finish();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await prepare(baseImage), nextRef);
  assert.equal(docker.count("pull"), 1);
});

test("the first container of a large new image is slow: the check is not cut short, the next sandbox gets the library", async () => {
  let unpacked, limit;
  const docker = host({ images: [ref], mount: () => new Promise((resolve) => { unpacked = resolve; }) });
  const runner = (args, options) => { if (args[0] === "run") limit = options.timeoutMs; return docker.runner(args); };
  const prepare = createLibraryPreparer(runner, () => null, { env: { SANDBOX_LIBRARY_IMAGE: ref }, waitMs: 20 });
  assert.equal(await prepare(baseImage), null);
  assert.ok(limit >= 60_000, `mount check limited to ${limit} ms`);
  unpacked("");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await prepare(baseImage), ref);
  assert.equal(docker.count("run"), 1);
});

test("library base and architecture must match the running sandbox image", () => {
  validateLibraryCompatibility(lib, base);
  validateLibraryCompatibility(lib, { ...base, Id: baseRef.split("@")[1], RepoDigests: [] });
  assert.throws(() => validateLibraryCompatibility(lib, { ...base, Architecture: "amd64" }), { code: "library_incompatible_base" });
  assert.throws(() => validateLibraryCompatibility(lib, { ...base, RepoDigests: [] }), { code: "library_incompatible_base" });
  assert.throws(() => validateLibraryCompatibility({ ...lib, Config: {} }, base), { code: "library_invalid_image" });
});

test("docker arguments mount the pinned library once, read-only", () => {
  const args = buildDockerRunArgs({ image: "sandbox:local", library: ref, fuseFlags: false });
  assert.deepEqual(args.filter((x) => x.startsWith("type=image")), ["type=image,source=" + ref + ",target=/opt/cac-library,readonly"]);
  assert.ok(args.includes("unieai.library-image=" + ref));
  assert.ok(!buildDockerRunArgs({ image: "sandbox:local" }).some((x) => x.includes("/opt/cac-library")));
  assert.throws(() => buildDockerRunArgs({ image: "sandbox:local", library: "evil,target=/etc" }), { code: "library_invalid_image" });
});

test("adoption accepts the original library only when Docker confirms its read-only image mount", () => {
  const configured = { Type: "image", Source: ref, Target: "/opt/cac-library", ReadOnly: true };
  const actual = { Type: "image", Name: ref, Destination: "/opt/cac-library", RW: false };
  const container = (labels, mounts, observed) => ({ Config: { Labels: labels }, HostConfig: { Mounts: mounts }, Mounts: observed });
  const labels = { "unieai.library-image": ref };
  assert.equal(validLibraryMount(container(labels, [configured], [actual])), true);
  assert.equal(validLibraryMount({}), true);
  assert.equal(validLibraryMount(container({}, [configured], [actual])), false, "unlabelled mount");
  assert.equal(validLibraryMount(container(labels, [configured], [])), false);
  assert.equal(validLibraryMount(container(labels, [], [actual])), false);
  assert.equal(validLibraryMount(container(labels, [configured], [{ ...actual, RW: true }])), false);
  assert.equal(validLibraryMount(container(labels, [configured], [{ ...actual, Name: nextRef }])), false);
  assert.equal(validLibraryMount(container(labels, [{ ...configured, ReadOnly: false }], [actual])), false);
  assert.equal(validLibraryMount(container(labels, [{ ...configured, Source: repository + ":latest" }], [actual])), false);
});

test("allocation prepares and mounts the library only for the standard image, in every mount mode", async (t) => {
  const keys = ["SANDBOX_LIBRARY_IMAGE", "SANDBOX_LIBRARY_CATALOG_URL", "SANDBOX_IMAGE_ALLOWLIST", "SANDBOX_NO_NEW_PRIVILEGES"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.SANDBOX_LIBRARY_IMAGE = ref;
  delete process.env.SANDBOX_LIBRARY_CATALOG_URL;
  process.env.SANDBOX_IMAGE_ALLOWLIST = "localhost/bench/*";
  process.env.SANDBOX_NO_NEW_PRIVILEGES = "1";
  const calls = [];
  const dockerRunner = async (args) => {
    calls.push(args);
    if (args[0] === "image") return JSON.stringify(args.at(-1) === ref ? lib : base);
    if (args[0] === "run" && args.includes("65534:65534")) return "";
    if (args[0] === "run") throw new Error("stop after docker run");
    return "";
  };
  const hostMount = { async acquire({ bucket, subpath }) {
    return { mountPath: `/mnt/${bucket}/${subpath}`, release() {} };
  } };
  const params = { workspaceMountPath: "/mnt/agent-fs/users/test/workspace" };
  const client = createDockerClient({ dockerRunner, workspaceMountMode: "host", hostMount, capDropAll: true });
  await assert.rejects(client.createSandbox(params), /stop after docker run/);
  assert.ok(calls.some((args) => args[0] === "image" && args[1] === "inspect" && args.at(-1) === ref));
  const withLibrary = (args) => args[0] === "run" && args.includes("unieai.library-image=" + ref);
  assert.ok(calls.filter((args) => args[0] === "run" && !args.includes("65534:65534")).some(withLibrary));
  assert.ok(!withLibrary(calls.at(-1)), "the second try is without the library");
  calls.length = 0;
  await assert.rejects(client.createSandbox({ ...params, image: "localhost/bench/custom:1" }), /stop after docker run/);
  assert.ok(!calls.some((args) => args.includes(ref) || args.includes("unieai.library-image=" + ref)));
  calls.length = 0;
  // The mount is a private layer per container, so in-guest deployments get it too.
  const guest = createDockerClient({ dockerRunner, workspaceMountMode: "in-guest" }); // its own memory of what works
  await assert.rejects(guest.createSandbox(params), /stop after docker run/);
  assert.ok(calls.some((args) => args.includes("SYS_ADMIN") && args.includes("unieai.library-image=" + ref)));
});

test("a library image that is damaged on the host costs one retry, not the sandbox", async (t) => {
  const previous = process.env.SANDBOX_LIBRARY_IMAGE;
  t.after(() => { if (previous === undefined) delete process.env.SANDBOX_LIBRARY_IMAGE; else process.env.SANDBOX_LIBRARY_IMAGE = previous; });
  process.env.SANDBOX_LIBRARY_IMAGE = ref;
  const tries = [], removed = [];
  const dockerRunner = async (args) => {
    if (args[0] === "image") return JSON.stringify(args.at(-1) === ref ? lib : base);
    if (args[0] === "rm") removed.push(args.at(-1));
    if (args[0] !== "run" || args.includes("65534:65534")) return "";
    const mounted = args.includes("unieai.library-image=" + ref);
    tries.push([args[args.indexOf("--name") + 1], mounted]);
    if (mounted) throw new Error("failed to mount: no such file or directory");
    return "container-id";
  };
  const hostMount = { async acquire() { return { mountPath: "/mnt/w", release() {} }; } };
  const client = createDockerClient({ dockerRunner, workspaceMountMode: "host", hostMount, capDropAll: true });
  const params = { workspaceMountPath: "/mnt/agent-fs/users/test/workspace" };
  const first = await client.createSandbox(params);
  assert.deepEqual(tries, [[first.sandboxId, true], [first.sandboxId, false]]);
  assert.deepEqual(removed, [first.sandboxId], "the container docker left behind has the same name");
  await client.createSandbox(params);
  assert.equal(tries.length, 3, "the next sandbox does not try it again");
  assert.equal(tries[2][1], false);
});

test("a sandbox image loaded from a tar is recognised by its ID", async () => {
  const loaded = { ...base, RepoDigests: [] };
  assert.throws(() => validateLibraryCompatibility(lib, loaded), { code: "library_incompatible_base" });
  const ids = (value) => ({ ...lib, Config: { Labels: { "unieai.library.base": baseRef, "unieai.library.base-ids": value } } });
  validateLibraryCompatibility(ids(base.Id), loaded);
  validateLibraryCompatibility(ids(`sha256:${"e".repeat(64)},${base.Id}`), loaded);
  assert.throws(() => validateLibraryCompatibility(ids("sha256:" + "e".repeat(64)), loaded), { code: "library_incompatible_base" });
});

test("while a new release is being pulled, only the first sandbox waits, and briefly", async () => {
  let finish;
  const docker = host({ images: [ref], pull: () => new Promise((resolve) => { finish = resolve; }) });
  let image = ref, asked = 0;
  const prepare = createLibraryPreparer(docker.runner, () => null, { env, waitMs: 5_000, refreshMs: 30, retryMs: 1, fetcher: async () => { asked += 1; return Response.json({ image }); } });
  await prepare(baseImage);
  image = nextRef;
  const started = Date.now();
  assert.equal(await prepare(baseImage), ref);
  assert.ok(Date.now() - started < 1_000, "an older release is there: no reason to wait for the new one");
  await new Promise((resolve) => setTimeout(resolve, 20)); // retryMs has passed, the pull has not ended
  assert.equal(await prepare(baseImage), ref);
  assert.equal(asked, 2);
  finish();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await prepare(baseImage), nextRef);
});

test("restarted while the registry is down: the release already on the host is used at once", async () => {
  const catalog = async () => Response.json({ image: nextRef });
  const hang = () => new Promise(() => {});
  const docker = host({ images: [ref], pull: hang });
  const prepare = createLibraryPreparer(docker.runner, () => "missing", { env, fetcher: catalog, waitMs: 5_000, refreshMs: 10 });
  const started = Date.now();
  assert.deepEqual(await Promise.all([prepare(baseImage), prepare(baseImage)]), [ref, ref]);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(docker.count("run"), 1);

  // A release for another sandbox image, or one that no longer mounts, is not picked up.
  const other = { ...lib, Config: { Labels: { "unieai.library.base": "registry.example.com/x@sha256:" + "e".repeat(64) } } };
  for (const broken of [host({ images: [ref], library: other, pull: hang }), host({ images: [ref], pull: hang, mount: async () => { throw new Error("damaged"); } })]) {
    assert.equal(await createLibraryPreparer(broken.runner, () => "missing", { env, fetcher: catalog, waitMs: 30 })(baseImage), null);
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDockerRunArgs, createDockerClient } from "./docker.mjs";
import { createLibraryPreparer, libraryEnvironment, resolveLibraryImage, validLibraryMount, validateLibraryCompatibility } from "./shared-library.mjs";

const repository = "registry.example.com/cac/libraries";
const ref = repository + "@sha256:" + "a".repeat(64);
const baseRef = "registry.example.com/cac/sandbox@sha256:" + "b".repeat(64);
const baseImage = "sandbox:local";
const base = { Id: "sha256:" + "c".repeat(64), RepoDigests: [baseRef], Os: "linux", Architecture: "arm64", Config: { Env: ["PATH=/usr/local/bin:/usr/bin"] } };
const lib = { Os: "linux", Architecture: "arm64", Config: { Labels: { "unieai.library.base": baseRef, "unieai.library.python": "1", "unieai.library.profile": "1" } } };
const site = "/usr/local/lib/python3.11/site-packages";


test("library is opt-in and catalog accepts only an immutable approved image", async () => {
  assert.equal(await resolveLibraryImage({}), null);
  assert.equal(await resolveLibraryImage({ SANDBOX_LIBRARY_IMAGE: ref }), ref);
  const env = { SANDBOX_LIBRARY_CATALOG_URL: "http://catalog/v1/current", SANDBOX_LIBRARY_REPOSITORY: repository };
  assert.equal(await resolveLibraryImage(env, async () => Response.json({ image: ref })), ref);
  await assert.rejects(resolveLibraryImage(env, async () => Response.json({ image: "other.example.com/lib@sha256:" + "a".repeat(64) })), { code: "library_invalid_image" });
  await assert.rejects(resolveLibraryImage(env, async () => Response.json({ image: repository + ":latest" })), { code: "library_invalid_image" });
  await assert.rejects(resolveLibraryImage(env, async () => new Response(null, { status: 503 })), { code: "library_catalog_unavailable" });
  await assert.rejects(resolveLibraryImage({ ...env, SANDBOX_LIBRARY_IMAGE: ref }), { code: "library_config" });
});

test("a catalog outage reuses the last validated release, but never masks an unapproved answer", async () => {
  const env = { SANDBOX_LIBRARY_CATALOG_URL: "http://catalog/v1/current", SANDBOX_LIBRARY_REPOSITORY: repository };
  const lastKnown = new Map();
  const down = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(resolveLibraryImage(env, down, lastKnown), { code: "library_catalog_unavailable" });
  assert.equal(await resolveLibraryImage(env, async () => Response.json({ image: ref }), lastKnown), ref);
  assert.equal(await resolveLibraryImage(env, down, lastKnown), ref);
  await assert.rejects(resolveLibraryImage(env, async () => Response.json({ image: "other.example.com/lib@sha256:" + "a".repeat(64) }), lastKnown), { code: "library_invalid_image" });
  const other = { ...env, SANDBOX_LIBRARY_REPOSITORY: repository + "-other" };
  await assert.rejects(resolveLibraryImage(other, down, lastKnown), { code: "library_catalog_unavailable" });
});

test("offline miss fails closed; parallel allocations share one host pull and one Python probe", async () => {
  const calls = [];
  let pulled = false;
  const runner = async (args) => {
    calls.push(args);
    if (args[0] === "image" && args.at(-1) === baseImage) return JSON.stringify(base);
    if (args[0] === "image" && !pulled) throw new Error("missing");
    if (args[0] === "image") return JSON.stringify(lib);
    if (args[0] === "pull") { pulled = true; return ""; }
    if (args[0] === "run") return site;
    throw new Error("unexpected docker command");
  };
  const env = { SANDBOX_LIBRARY_IMAGE: ref };
  assert.equal(await createLibraryPreparer(runner, () => null, { env: {} })(baseImage), null);
  assert.equal(calls.length, 0, "not configured: no docker call at all");
  await assert.rejects(createLibraryPreparer(runner, () => "never", { env })(baseImage), { code: "library_image_missing" });
  calls.length = 0;
  const prepare = createLibraryPreparer(runner, () => null, { env });
  const expected = { ref, pythonSite: site, profile: true, basePath: "/usr/local/bin:/usr/bin" };
  assert.deepEqual(await Promise.all([prepare(baseImage), prepare(baseImage)]), [expected, expected]);
  assert.equal(calls.filter((args) => args[0] === "pull").length, 1);
  assert.deepEqual(await prepare(baseImage), expected);
  assert.equal(calls.filter((args) => args[0] === "run").length, 1, "immutable base probe is reused");
});

test("a base without a release starts without the library; an unreachable catalog does not", async () => {
  const runner = async () => JSON.stringify(base);
  const env = { SANDBOX_LIBRARY_CATALOG_URL: "http://catalog/v1/current", SANDBOX_LIBRARY_REPOSITORY: repository };
  const asked = [];
  const answer = (status, body) => createLibraryPreparer(runner, () => null, { env, fetcher: async (url) => {
    asked.push(new URL(url).searchParams.getAll("base"));
    return Response.json(body, { status });
  } })(baseImage);
  assert.equal(await answer(404, { error: "no_release" }), null);
  assert.deepEqual(asked[0], [base.Id, baseRef.split("@")[1]]);
  await assert.rejects(answer(404, { error: "not_found" }), { code: "library_catalog_unavailable" });
  await assert.rejects(answer(503, { error: "catalog_unavailable" }), { code: "library_catalog_unavailable" });
});

test("library base and architecture must match the running sandbox image", () => {
  assert.deepEqual(validateLibraryCompatibility(lib, base), { python: true, profile: true });
  assert.deepEqual(validateLibraryCompatibility(lib, { ...base, Id: baseRef.split("@")[1], RepoDigests: [] }), { python: true, profile: true });
  assert.throws(() => validateLibraryCompatibility(lib, { ...base, Architecture: "amd64" }), { code: "library_incompatible_base" });
  assert.throws(() => validateLibraryCompatibility(lib, { ...base, RepoDigests: [] }), { code: "library_incompatible_base" });
  assert.throws(() => validateLibraryCompatibility({ ...lib, Config: {} }, base), { code: "library_invalid_image" });
});

test("docker arguments mount the pinned library read-only and expose both language paths", () => {
  const args = buildDockerRunArgs({ image: "sandbox:local", env: { PYTHONPATH: "/workspace/lib" }, library: { ref, pythonSite: site, profile: true, basePath: "/usr/bin" }, fuseFlags: false });
  assert.ok(args.includes("type=image,source=" + ref + ",target=/opt/cac-library,readonly"));
  assert.ok(args.includes("unieai.library-image=" + ref));
  assert.ok(args.includes("PYTHONPATH=/workspace/lib"));
  assert.ok(args.includes("type=image,source=" + ref + ",target=" + site + "/cac-library.pth,image-subpath=python-library.pth,readonly"));
  assert.ok(args.includes("type=image,source=" + ref + ",target=/etc/profile.d/cac-library.sh,image-subpath=library-profile.sh,readonly"));
  assert.ok(args.includes("PATH=/usr/bin:/opt/cac-library/python/bin:/opt/cac-library/node/node_modules/.bin"));
  assert.ok(args.includes("NODE_PATH=/opt/cac-library/node/node_modules"));
  assert.ok(!buildDockerRunArgs({ image: "sandbox:local" }).some((x) => x.includes("/opt/cac-library")));
  assert.equal(libraryEnvironment({ PATH: "/mine" }, "/usr/bin").PATH.split(":")[0], "/mine");
  assert.ok(!("PATH" in libraryEnvironment({})));
});

test("adoption accepts the original library only when Docker confirms its read-only image mount", () => {
  const inspect = {
    Config: { Labels: { "unieai.library-image": ref, "unieai.library-python-site": site } },
    HostConfig: { Mounts: [
      { Type: "image", Source: ref, Target: "/opt/cac-library", ReadOnly: true },
      { Type: "image", Source: ref, Target: site + "/cac-library.pth", ReadOnly: true, ImageOptions: { Subpath: "python-library.pth" } },
    ] },
    Mounts: [
      { Type: "image", Name: ref, Destination: "/opt/cac-library", RW: false },
      { Type: "image", Name: ref, Destination: site + "/cac-library.pth", RW: false },
    ],
  };
  assert.equal(validLibraryMount(inspect), true);
  assert.equal(validLibraryMount({ ...inspect, Mounts: [inspect.Mounts[0]] }), false, "missing Python hook is refused");
  assert.equal(validLibraryMount({ ...inspect, Mounts: [inspect.Mounts[0], { ...inspect.Mounts[1], RW: true }] }), false);
  const profile = { Type: "image", Source: ref, Target: "/etc/profile.d/cac-library.sh", ReadOnly: true, ImageOptions: { Subpath: "library-profile.sh" } };
  const withProfile = { Config: { Labels: { ...inspect.Config.Labels, "unieai.library.profile": "1" } }, HostConfig: { Mounts: [...inspect.HostConfig.Mounts, profile] },
    Mounts: [...inspect.Mounts, { Type: "image", Name: ref, Destination: profile.Target, RW: false }] };
  assert.equal(validLibraryMount(withProfile), true);
  assert.equal(validLibraryMount({ ...withProfile, HostConfig: inspect.HostConfig }), false);
  assert.equal(validLibraryMount({ ...withProfile, Config: inspect.Config }), false, "unlabelled profile mount is refused");
  assert.equal(validLibraryMount({}), true);
  assert.equal(validLibraryMount({ ...inspect, Config: {} }), false);
  assert.equal(validLibraryMount({ ...inspect, Mounts: [{ ...inspect.Mounts[0], RW: true }] }), false);
  assert.equal(validLibraryMount({ ...inspect, HostConfig: { Mounts: [{ ...inspect.HostConfig.Mounts[0], Source: repository + ":latest" }] } }), false);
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
    if (args[0] === "run" && args.includes("python3")) return site;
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
  assert.ok(calls.find((args) => args[0] === "run" && args.includes("unieai.library-image=" + ref)).includes("unieai.library-image=" + ref));
  calls.length = 0;
  await assert.rejects(client.createSandbox({ ...params, image: "localhost/bench/custom:1" }), /stop after docker run/);
  assert.ok(!calls.some((args) => args.includes(ref) || args.includes("unieai.library-image=" + ref)));
  calls.length = 0;
  // The mount is a private layer per container, so in-guest deployments get it too.
  const guest = createDockerClient({ dockerRunner, workspaceMountMode: "in-guest" });
  await assert.rejects(guest.createSandbox(params), /stop after docker run/);
  assert.ok(calls.some((args) => args.includes("SYS_ADMIN") && args.includes("unieai.library-image=" + ref)));
});

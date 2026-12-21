import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDockerRunArgs, createDockerClient } from "./docker.mjs";
import { createLibraryPreparer, libraryEnvironment, resolveLibraryImage, validLibraryMount } from "./shared-library.mjs";

const repository = "registry.example.com/cac/libraries";
const ref = repository + "@sha256:" + "a".repeat(64);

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

test("offline miss fails closed; parallel allocations share one host pull", async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    if (args[0] === "image") throw new Error("missing");
  };
  await assert.rejects(createLibraryPreparer(runner, () => "never")(ref), { code: "library_image_missing" });
  assert.equal(calls.length, 1);
  calls.length = 0;
  const prepare = createLibraryPreparer(runner, () => null);
  await Promise.all([prepare(ref), prepare(ref)]);
  assert.deepEqual(calls, [["image", "inspect", ref], ["pull", ref]]);
});

test("docker arguments mount the pinned library read-only and expose both language paths", () => {
  const args = buildDockerRunArgs({ image: "sandbox:local", env: { PYTHONPATH: "/workspace/lib" }, libraryImage: ref, fuseFlags: false });
  assert.ok(args.includes("type=image,source=" + ref + ",target=/opt/cac-library,readonly"));
  assert.ok(args.includes("unieai.library-image=" + ref));
  assert.ok(args.includes("PYTHONPATH=/workspace/lib:/opt/cac-library/python"));
  assert.ok(args.includes("NODE_PATH=/opt/cac-library/node/node_modules"));
  assert.ok(!buildDockerRunArgs({ image: "sandbox:local" }).some((x) => x.includes("/opt/cac-library")));
  assert.deepEqual(libraryEnvironment({ PATH: "/usr/bin" }).PATH, "/usr/bin");
});

test("adoption accepts the original library only when Docker confirms its read-only image mount", () => {
  const inspect = {
    Config: { Labels: { "unieai.library-image": ref } },
    HostConfig: { Mounts: [{ Type: "image", Source: ref, Target: "/opt/cac-library", ReadOnly: true }] },
    Mounts: [{ Type: "image", Destination: "/opt/cac-library", RW: false }],
  };
  assert.equal(validLibraryMount(inspect), true);
  assert.equal(validLibraryMount({}), true);
  assert.equal(validLibraryMount({ ...inspect, Config: {} }), false);
  assert.equal(validLibraryMount({ ...inspect, Mounts: [{ ...inspect.Mounts[0], RW: true }] }), false);
  assert.equal(validLibraryMount({ ...inspect, HostConfig: { Mounts: [{ ...inspect.HostConfig.Mounts[0], Source: repository + ":latest" }] } }), false);
});

test("allocation prepares and mounts the library only for the standard isolated image", async (t) => {
  const keys = ["SANDBOX_LIBRARY_IMAGE", "SANDBOX_LIBRARY_CATALOG_URL", "SANDBOX_IMAGE_ALLOWLIST"];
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
  const calls = [];
  const dockerRunner = async (args) => {
    calls.push(args);
    if (args[0] === "run") throw new Error("stop after docker run");
    return "";
  };
  const hostMount = { async acquire({ bucket, subpath }) {
    return { mountPath: `/mnt/${bucket}/${subpath}`, release() {} };
  } };
  const params = { workspaceMountPath: "/mnt/agent-fs/users/test/workspace" };
  const client = createDockerClient({ dockerRunner, workspaceMountMode: "host", hostMount, capDropAll: true });
  await assert.rejects(client.createSandbox(params), /stop after docker run/);
  assert.ok(calls.some((args) => args[0] === "image" && args[1] === "inspect" && args[2] === ref));
  assert.ok(calls.find((args) => args[0] === "run").includes("unieai.library-image=" + ref));
  calls.length = 0;
  await assert.rejects(client.createSandbox({ ...params, image: "localhost/bench/custom:1" }), /stop after docker run/);
  assert.ok(!calls.some((args) => args.includes(ref) || args.includes("unieai.library-image=" + ref)));
  calls.length = 0;
  const guest = createDockerClient({ dockerRunner, workspaceMountMode: "in-guest" });
  await assert.rejects(guest.createSandbox(params), { code: "library_isolation_required" });
  assert.equal(calls.length, 0);
});

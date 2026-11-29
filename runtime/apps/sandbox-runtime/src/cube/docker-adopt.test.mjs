/**
 * cube/docker-adopt.test.mjs — a restart ADOPTS running sandboxes instead of
 * reaping them.
 *
 * 2026-10-29: a sandbox-runtime redeploy `docker rm -f`'d every user sandbox,
 * including a long video render mid-run. These tests drive the docker
 * backend's adoptRunningSandboxes against a fake dockerd (injected
 * dockerRunner): which containers come back, what the rebuilt record says,
 * and which ones still get reaped (and why).
 */
process.env.S3_BUCKET = process.env.S3_BUCKET || "agent-fs";

import test from "node:test";
import assert from "node:assert/strict";

import {
  ADOPT_LABEL_VERSION,
  SANDBOX_INSTANCE_LABEL,
  adoptionLabels,
  buildContainerEnv,
  createDockerClient,
  planAdoption,
  resolveWorkspaceLocation,
} from "./docker.mjs";

const INSTANCE = "cac"; // CAC's default instance (resolveSandboxInstance)
const UID = "871b0000-0000-4000-8000-000000000001";

function locFor(owner) {
  return resolveWorkspaceLocation({ workspaceMode: "user", workspaceOwner: owner });
}

/** A `docker inspect` object shaped like the real one (only the fields we read). */
function inspectOf({
  id, sandboxId, labels, owner = `user:${UID}`, env = null, running = true, status = "running",
  created = "2026-10-29T01:00:00.000000000Z", nanoCpus = 2e9, memory = 2048 * 1024 * 1024, networkMode = DEPLOYMENT_NETWORK,
  mounts = [],
}) {
  const { bucket, subpath } = locFor(owner);
  return {
    Id: id,
    Name: `/${sandboxId}`,
    Created: created,
    State: { Status: status, Running: running, Paused: false, Restarting: false, Dead: status === "dead" },
    Config: {
      Image: DEPLOYMENT_IMAGE,
      Labels: labels,
      Env: env || [`WORKSPACE_BUCKET=${bucket}`, `WORKSPACE_PATH=${subpath}`, "S3_ENDPOINT=http://x:8333"],
    },
    HostConfig: { NanoCpus: nanoCpus, Memory: memory, NetworkMode: networkMode },
    Mounts: mounts,
  };
}

/** The label set the OLD code put on a container (the live example from prod). */
function legacyLabels(sandboxId, { userId = UID, sessionId = "s_3d3c879c5f0d3569", owner = `user:${userId}`, instance = INSTANCE } = {}) {
  const l = {
    "unieai.sandbox": "1",
    "unieai.sandbox-id": sandboxId,
    "unieai.session-id": sessionId,
    "unieai.owner": owner,
  };
  if (userId) l["unieai.user-id"] = userId;
  if (instance !== null) l[SANDBOX_INSTANCE_LABEL] = instance;
  return l;
}

function newLabels(sandboxId, opts = {}, extra = {}) {
  const labels = { ...legacyLabels(sandboxId, opts) };
  for (const [k, v] of Object.entries(adoptionLabels({
    workspaceMode: "user", ttlSec: 7200, idleTimeoutSec: 600, endUserId: "eu-1",
    resourceQuota: { cpus: 1, memMb: 1024 }, createdAt: 1_761_700_000_000, ...extra,
  }))) {
    if (v !== "") labels[`unieai.${k}`] = v;
  }
  return labels;
}

/** Fake dockerd: ps -a (label filter), inspect, exec (probe/cgroup), rm. */
function daemon(containers, { probeFails = new Set() } = {}) {
  const removed = [];
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    if (args[0] === "ps") {
      assert.ok(args.includes("-a"), "adoption lists exited remnants too");
      const f = args[args.indexOf("--filter") + 1];
      const eq = f.indexOf("=", "label=".length);
      const [k, v] = [f.slice("label=".length, eq), f.slice(eq + 1)];
      return Object.entries(containers)
        .filter(([, c]) => c.Config.Labels[k] === v)
        .map(([id, c]) => `${id}\t${c.Config.Labels[SANDBOX_INSTANCE_LABEL] ?? ""}`)
        .join("\n");
    }
    if (args[0] === "inspect") {
      const c = containers[args[1]];
      if (!c) throw new Error("No such object");
      return JSON.stringify([c]);
    }
    if (args[0] === "exec") {
      const id = args[1];
      if (args.at(-1).includes("mountpoint")) {
        if (probeFails.has(id)) throw new Error("exit 1: Transport endpoint is not connected");
        return "";
      }
      if (args.at(-1).includes("cpu.stat")) return "usage_usec 123456\n";
      return "";
    }
    if (args[0] === "rm") { removed.push(args.at(-1)); return ""; }
    if (args[0] === "kill") return "";
    throw new Error(`unexpected docker ${args.join(" ")}`);
  };
  return { runner, removed, calls };
}

/**
 * The deployment image these fixtures run (inspectOf's Config.Image). Passed explicitly: createDockerClient otherwise reads
 * SANDBOX_DOCKER_IMAGE, which the runtime-services suite pins to "" (scripts/run-runtime-service-tests.mjs HERMETIC_ENV) and a
 * tree with a deployment `.env` fills with the live image id — either way every fixture was reaped as image_not_allowed.
 */
const DEPLOYMENT_IMAGE = "cm-agent-sandbox:weed-mount";
/** Same reason for the network (SANDBOX_DOCKER_NETWORK): the fixtures' NetworkMode, so the network_changed check is satisfied, not skipped. */
const DEPLOYMENT_NETWORK = "sandbox-net";

function client(d) {
  return createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: DEPLOYMENT_IMAGE, network: DEPLOYMENT_NETWORK });
}

test("a container with the new labels is adopted with a faithful record", async () => {
  const d = daemon({
    c1: inspectOf({ id: "c1", sandboxId: "docker-aaaaaaaa", labels: newLabels("docker-aaaaaaaa") }),
  });
  const be = client(d);
  const { adopted, reaped } = await be.adoptRunningSandboxes({ instance: INSTANCE });
  assert.equal(reaped.length, 0);
  assert.equal(d.removed.length, 0, "nothing is rm -f'd");
  assert.equal(adopted.length, 1);
  const r = adopted[0];
  assert.equal(r.sandboxId, "docker-aaaaaaaa");
  assert.equal(r.containerId, "c1");
  assert.equal(r.userId, UID);
  assert.equal(r.sessionId, "s_3d3c879c5f0d3569");
  assert.equal(r.workspaceOwner, `user:${UID}`);
  assert.equal(r.workspaceMode, "user");
  assert.equal(r.idleTimeoutSec, 600);
  assert.equal(r.ttlSec, 7200);
  assert.equal(r.endUserId, "eu-1");
  assert.deepEqual(r.resourceQuota, { cpus: 1, memMb: 1024 });
  assert.deepEqual(r.limits, { cpus: 2, memoryMb: 2048 });
  assert.equal(r.createdAt, 1_761_700_000_000);
  assert.equal(r.legacy, false);
  // The backend now knows it: calls against the sandbox id reach the container.
  assert.ok(be._internal.sandboxes.has("docker-aaaaaaaa"));
  assert.equal(await be.cpuUsageUsec("docker-aaaaaaaa"), 123456);
  const execTargets = d.calls.filter((a) => a[0] === "exec").map((a) => a[1]);
  assert.ok(execTargets.every((t) => t === "c1"));
});

test("an OLD container (only sandbox-id/user-id/session-id/owner labels) is adopted with defaults", async () => {
  const d = daemon({
    old: inspectOf({ id: "old", sandboxId: "docker-47183460", labels: legacyLabels("docker-47183460") }),
  });
  const { adopted, reaped } = await client(d).adoptRunningSandboxes({ instance: INSTANCE });
  assert.equal(reaped.length, 0);
  assert.equal(adopted.length, 1);
  const r = adopted[0];
  assert.equal(r.legacy, true);
  assert.equal(r.workspaceMode, "user", "inferred, and verified against the container's WORKSPACE_PATH");
  assert.equal(r.idleTimeoutSec, null, "no caller window recorded → manager uses the policy default");
  assert.equal(r.ttlSec, null);
  assert.equal(r.endUserId, null);
  assert.equal(r.resourceQuota, null);
  assert.equal(r.createdAt, Date.parse("2026-10-29T01:00:00.000Z"), "birth time from inspect .Created");
});

// CAC differs from copilot-v2 here on purpose: copilot-v2 adopts a container
// from before the instance label existed. On a dockerd CAC shares with
// copilot-v2 production, such a container is copilot-v2's — CAC neither
// adopts nor reaps it (see selectOwnSandboxes in docker.mjs).
test("a pre-instance-label container is not this deployment's: neither adopted nor reaped", async () => {
  const d = daemon({
    pre: inspectOf({ id: "pre", sandboxId: "docker-bbbbbbbb", labels: legacyLabels("docker-bbbbbbbb", { instance: null }) }),
    mine: inspectOf({ id: "mine", sandboxId: "docker-cccccccc", labels: newLabels("docker-cccccccc") }),
  });
  const { adopted, reaped } = await client(d).adoptRunningSandboxes({ instance: INSTANCE });
  assert.deepEqual(adopted.map((r) => r.sandboxId), ["docker-cccccccc"], "precondition: a labelled one IS adopted");
  assert.deepEqual(reaped, []);
  assert.ok(!d.removed.includes("pre"), "an unlabeled sandbox is never removed");
});

test("containers that cannot be vouched for are reaped, each with its reason; another instance's is untouched", async () => {
  const other = `user:${UID}`;
  const wrongPath = locFor("user:someone-else");
  const d = daemon({
    noUser: inspectOf({ id: "noUser", sandboxId: "docker-00000001", labels: legacyLabels("docker-00000001", { userId: "", owner: "" }) }),
    exited: inspectOf({ id: "exited", sandboxId: "docker-00000002", labels: newLabels("docker-00000002"), running: false, status: "exited" }),
    moved: inspectOf({
      id: "moved", sandboxId: "docker-00000003", labels: legacyLabels("docker-00000003"), owner: other,
      env: [`WORKSPACE_BUCKET=${wrongPath.bucket}`, `WORKSPACE_PATH=${wrongPath.subpath}`],
    }),
    forged: inspectOf({ id: "forged", sandboxId: "docker-00000004", labels: legacyLabels("docker-00000004", { owner: "user:not-the-user-id" }) }),
    deadMount: inspectOf({ id: "deadMount", sandboxId: "docker-00000005", labels: newLabels("docker-00000005") }),
    noId: inspectOf({ id: "noId", sandboxId: "not-a-sandbox-id", labels: legacyLabels("not-a-sandbox-id") }),
    good: inspectOf({ id: "good", sandboxId: "docker-00000006", labels: newLabels("docker-00000006") }),
    other: inspectOf({ id: "other", sandboxId: "docker-00000007", labels: legacyLabels("docker-00000007", { instance: "copilot-v2" }) }),
  }, { probeFails: new Set(["deadMount"]) });
  const { adopted, reaped } = await client(d).adoptRunningSandboxes({ instance: INSTANCE });
  assert.deepEqual(adopted.map((r) => r.sandboxId), ["docker-00000006"]);
  const why = Object.fromEntries(reaped.map((r) => [r.containerId, r.reason]));
  assert.deepEqual(why, {
    noUser: "no_user_id",
    exited: "not_running:exited",
    moved: "legacy_location_unverifiable",
    forged: "owner_unverifiable",
    deadMount: "workspace_not_live",
    noId: "no_sandbox_id",
  });
  assert.deepEqual(d.removed.sort(), Object.keys(why).sort());
  assert.ok(!d.removed.includes("other"), "another deployment's sandbox is never touched");
});

test("a labelled user-mode container whose owner now resolves elsewhere (tenant migrated) is reaped", () => {
  const plan = planAdoption(
    inspectOf({ id: "x", sandboxId: "docker-cccccccc", labels: newLabels("docker-cccccccc"), env: ["WORKSPACE_BUCKET=old-bucket", "WORKSPACE_PATH=workspace"] }),
    { instance: INSTANCE },
  );
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, "workspace_location_changed");
});

test("adoption labels round-trip: what createSandbox writes is what planAdoption reads", async () => {
  let runArgs = null;
  const runner = async (args) => {
    if (args[0] === "info") return "overlay2";
    if (args[0] === "run") { runArgs = args; return "cid-roundtrip"; }
    if (args[0] === "exec") return "";
    throw new Error(`unexpected docker ${args.join(" ")}`);
  };
  const be = createDockerClient({ dockerRunner: runner, workspaceMountMode: "in-guest" });
  const { sandboxId } = await be.createSandbox({
    userId: UID, sessionId: "s_rt", workspaceMode: "user", workspaceOwner: `user:${UID}`,
    ttlSec: 900, idleTimeoutSec: 600, resourceQuota: { pids: 256 }, metadata: { end_user_id: "eu-9" },
  });
  const labels = {};
  const env = [];
  runArgs.forEach((a, i) => {
    if (runArgs[i - 1] === "--label") { const eq = a.indexOf("="); labels[a.slice(0, eq)] = a.slice(eq + 1); }
    if (runArgs[i - 1] === "-e") env.push(a);
  });
  assert.equal(labels["unieai.adopt-v"], ADOPT_LABEL_VERSION);
  const plan = planAdoption({
    Id: "cid-roundtrip", Name: `/${sandboxId}`, Created: new Date().toISOString(),
    State: { Status: "running", Running: true },
    Config: { Image: "img", Labels: labels, Env: env },
    HostConfig: { NanoCpus: 2e9, Memory: 2048 * 1024 * 1024 },
    Mounts: [],
  }, { instance: INSTANCE });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.record.sandboxId, sandboxId);
  assert.equal(plan.record.idleTimeoutSec, 600);
  assert.equal(plan.record.ttlSec, 900);
  assert.equal(plan.record.endUserId, "eu-9");
  assert.deepEqual(plan.record.resourceQuota, { pids: 256 });
  assert.equal(plan.record.legacy, false);
  // No secrets in labels: the credential lives in env only.
  assert.ok(!Object.values(labels).some((v) => /secret|access_key/i.test(v)));
});

test("buildContainerEnv still carries the workspace location adoption verifies against", () => {
  const env = buildContainerEnv({ callerEnv: {}, bucket: "b", subpath: "users/u/workspace", s3CredentialMode: "omit" });
  assert.equal(env.WORKSPACE_BUCKET, "b");
  assert.equal(env.WORKSPACE_PATH, "users/u/workspace");
});

test("host-mount mode: adoption re-takes the hold on the container's bind source, and reaps on a mismatch", async () => {
  const held = [];
  const released = [];
  const hostMount = {
    async acquire({ bucket, subpath }) {
      const mountPath = `/var/lib/unieai/mounts/${bucket}/${subpath}`;
      held.push(mountPath);
      return { mountPath, release() { released.push(mountPath); } };
    },
    async reconcile() { return { adopted: [], staleUnmounted: [], removedDirs: [], errors: [] }; },
  };
  const { bucket, subpath } = locFor(`user:${UID}`);
  const good = `/var/lib/unieai/mounts/${bucket}/${subpath}`;
  const d = daemon({
    ok: inspectOf({ id: "ok", sandboxId: "docker-dddddddd", labels: newLabels("docker-dddddddd"), mounts: [{ Type: "bind", Source: good, Destination: "/workspace" }] }),
    bad: inspectOf({ id: "bad", sandboxId: "docker-eeeeeeee", labels: newLabels("docker-eeeeeeee", { sessionId: "s_other" }), mounts: [{ Type: "bind", Source: "/somewhere/else", Destination: "/workspace" }] }),
  });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "host", hostMount, workspaceGid: 0, image: DEPLOYMENT_IMAGE, network: DEPLOYMENT_NETWORK });
  const { adopted, reaped } = await be.adoptRunningSandboxes({ instance: INSTANCE, concurrency: 1 });
  assert.deepEqual(adopted.map((r) => r.sandboxId), ["docker-dddddddd"]);
  assert.deepEqual(reaped.map((r) => [r.containerId, r.reason]), [["bad", "host_mount_path_mismatch"]]);
  assert.ok(released.includes(good), "the mismatched container's hold was given back");
  // Destroying the adopted sandbox releases its hold, exactly like a created one.
  const before = released.length;
  await be.destroySandbox("docker-dddddddd");
  assert.equal(released.length, before + 1);
});

test("a project-space sandbox (owner project:<id>) is adopted, not reaped as unverifiable", async () => {
  // 2026-10-29：專案空間上線時這裡只認 group/org，一次重啟就會把每個專案的沙盒當成冒名的收掉。
  const owner = "project:9f1c2d3e-0000-4000-8000-0000000000aa";
  const d = daemon({
    proj: inspectOf({ id: "proj", sandboxId: "docker-0000000a", owner, labels: newLabels("docker-0000000a", { owner }) }),
  });
  const { adopted, reaped } = await client(d).adoptRunningSandboxes({ instance: INSTANCE });
  assert.deepEqual(reaped, []);
  assert.deepEqual(adopted.map((r) => r.sandboxId), ["docker-0000000a"]);
});

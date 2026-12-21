/**
 * cube/docker-adopt-edges.test.mjs — the containers boot-time adoption must
 * NOT hand back to a user, and the ones it must not give up on too early.
 *
 * docker-adopt.test.mjs covers the happy path and identity/ownership refusals.
 * This file covers "is it still what this deployment would create today?":
 * privileged / unhealthy / image / network / mount-mode drift, the snapshot
 * bind, SANDBOX_ADOPT_REQUIRE_CURRENT_IMAGE, and a container the previous
 * process left mid-start. All against a fake dockerd (injected dockerRunner);
 * no real docker is touched.
 */
process.env.S3_BUCKET = process.env.S3_BUCKET || "agent-fs";
// Per-request images are refused unless allowlisted (cube/image-allowlist.mjs).
// The override cases below are about adoption, so they run under an operator
// allowlist that keeps the image's own user (the fake inspect carries none).
process.env.SANDBOX_IMAGE_ALLOWLIST = "localhost/cm-agent-sandbox/*;user=image";

import test from "node:test";
import assert from "node:assert/strict";

import {
  IMAGE_OVERRIDE_MAX_LEN,
  SANDBOX_INSTANCE_LABEL,
  adoptionLabels,
  createDockerClient,
  planAdoption,
  resolveWorkspaceLocation,
  snapshotSubpathFor,
  validateImageOverride,
} from "./docker.mjs";

const INSTANCE = "cac"; // CAC's default instance (resolveSandboxInstance)
const UID = "871b0000-0000-4000-8000-0000000000e1";
const IMAGE = "cm-agent-sandbox:weed-mount";
const IMAGE_ID_NOW = "sha256:" + "a".repeat(64);
const IMAGE_ID_OLD = "sha256:" + "b".repeat(64);

function loc(owner = `user:${UID}`) {
  return resolveWorkspaceLocation({ workspaceMode: "user", workspaceOwner: owner });
}

function labels(sandboxId, extra = {}, { sessionId = `s_${sandboxId.slice(-8)}` } = {}) {
  const l = {
    "unieai.sandbox": "1",
    "unieai.sandbox-id": sandboxId,
    "unieai.session-id": sessionId,
    "unieai.owner": `user:${UID}`,
    "unieai.user-id": UID,
    [SANDBOX_INSTANCE_LABEL]: INSTANCE,
  };
  for (const [k, v] of Object.entries(adoptionLabels({ workspaceMode: "user", createdAt: Date.now() - 60_000, ...extra }))) {
    if (v !== "") l[`unieai.${k}`] = v;
  }
  return l;
}

function inspectOf({
  id, sandboxId, lbl = labels(sandboxId), image = IMAGE, imageId = IMAGE_ID_NOW, networkMode = "sandbox-net",
  privileged = false, health = null, mounts = [], startedAt = "2026-11-12T00:00:00.000000000Z", env = null,
}) {
  const { bucket, subpath } = loc();
  return {
    Id: id,
    Name: `/${sandboxId}`,
    Created: "2026-11-12T00:00:00.000000000Z",
    Image: imageId,
    State: {
      Status: "running", Running: true, Paused: false, Restarting: false, Dead: false, StartedAt: startedAt,
      ...(health ? { Health: { Status: health } } : {}),
    },
    Config: { Image: image, Labels: lbl, Env: env || [`WORKSPACE_BUCKET=${bucket}`, `WORKSPACE_PATH=${subpath}`] },
    HostConfig: { NanoCpus: 1e9, Memory: 1024 * 1024 * 1024, NetworkMode: networkMode, Privileged: privileged },
    Mounts: mounts,
  };
}

/** Fake dockerd. `probe(id, attempt)` decides the workspace probe; default ok. */
function daemon(containers, { probe = () => true, imageId = IMAGE_ID_NOW, imageLookupFails = false, imageIds = null } = {}) {
  const removed = [];
  const probes = {};
  const lookups = [];
  const runner = async (args) => {
    if (args[0] === "ps") {
      return Object.entries(containers).map(([id, c]) => `${id}\t${c.Config.Labels[SANDBOX_INSTANCE_LABEL] ?? ""}`).join("\n");
    }
    if (args[0] === "image" && args[1] === "inspect") {
      if (imageLookupFails) throw new Error("No such image");
      if (imageIds) {
        const ref = args.at(-1);
        lookups.push(ref);
        if (!(ref in imageIds)) throw new Error("No such image");
        return `${imageIds[ref]}\n`;
      }
      return `${imageId}\n`;
    }
    if (args[0] === "inspect") {
      const c = containers[args[1]];
      if (!c) throw new Error("No such object");
      return JSON.stringify([c]);
    }
    if (args[0] === "exec") {
      const id = args[1];
      if (args.at(-1).includes("mountpoint")) {
        probes[id] = (probes[id] || 0) + 1;
        if (!probe(id, probes[id])) throw new Error("exit 1: not a mountpoint");
      }
      return "";
    }
    if (args[0] === "rm" || args[0] === "kill") { if (args[0] === "rm") removed.push(args.at(-1)); return ""; }
    throw new Error(`unexpected docker ${args.join(" ")}`);
  };
  return { runner, removed, probes, lookups };
}

function reasons(result) {
  return Object.fromEntries(result.reaped.map((r) => [r.containerId, r.reason]));
}

test("drift checks: privileged, unhealthy, foreign image, moved network are reaped with their reason", async () => {
  const d = daemon({
    priv: inspectOf({ id: "priv", sandboxId: "docker-e0000001", privileged: true }),
    sick: inspectOf({ id: "sick", sandboxId: "docker-e0000002", health: "unhealthy" }),
    alien: inspectOf({ id: "alien", sandboxId: "docker-e0000003", image: "someone/else:latest" }),
    moved: inspectOf({ id: "moved", sandboxId: "docker-e0000004", networkMode: "bridge" }),
    fine: inspectOf({ id: "fine", sandboxId: "docker-e0000005", health: "healthy" }),
  });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", network: "sandbox-net", image: IMAGE });
  const res = await be.adoptRunningSandboxes({ instance: INSTANCE, requireCurrentImage: false });
  assert.deepEqual(res.adopted.map((r) => r.sandboxId), ["docker-e0000005"]);
  assert.deepEqual(reasons(res), {
    priv: "privileged",
    sick: "unhealthy",
    alien: "image_not_allowed",
    moved: "network_changed",
  });
  assert.deepEqual(d.removed.sort(), ["alien", "moved", "priv", "sick"]);
});

test("egress_deny must still be --network none; a deny sandbox on a real network is reaped", () => {
  const { bucket, subpath } = loc();
  const deny = inspectOf({
    id: "d", sandboxId: "docker-e0000010", lbl: labels("docker-e0000010", { networkPolicy: "egress_deny" }),
    networkMode: "sandbox-net",
    mounts: [{ Type: "bind", Source: `/m/${bucket}/${subpath}`, Destination: "/workspace" }],
  });
  const plan = planAdoption(deny, { instance: INSTANCE, hostMountMode: true, expectedNetwork: "sandbox-net" });
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, "network_policy_violated");

  const ok = planAdoption({ ...deny, HostConfig: { ...deny.HostConfig, NetworkMode: "none" } },
    { instance: INSTANCE, hostMountMode: true, expectedNetwork: "sandbox-net" });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record.networkPolicy, "egress_deny");
});

test("mount mode switched across the restart: in-guest ↔ host containers are not carried over", () => {
  const { bucket, subpath } = loc();
  const inGuest = inspectOf({ id: "g", sandboxId: "docker-e0000020" });
  const hostBound = inspectOf({
    id: "h", sandboxId: "docker-e0000021",
    mounts: [{ Type: "bind", Source: `/m/${bucket}/${subpath}`, Destination: "/workspace" }],
  });
  assert.equal(planAdoption(inGuest, { instance: INSTANCE, hostMountMode: true }).reason, "mount_mode_changed",
    "an in-guest container (SYS_ADMIN + filer route) is not kept after switching to host mounts");
  assert.equal(planAdoption(hostBound, { instance: INSTANCE, hostMountMode: false }).reason, "mount_mode_changed");
  assert.equal(planAdoption(inGuest, { instance: INSTANCE, hostMountMode: false }).ok, true);
  assert.equal(planAdoption(hostBound, { instance: INSTANCE, hostMountMode: true }).ok, true);
});

test("planAdoption without deployment facts keeps its old behaviour (no drift checks)", () => {
  const plan = planAdoption(inspectOf({ id: "x", sandboxId: "docker-e0000030", networkMode: "whatever", image: "any:tag" }), { instance: INSTANCE });
  assert.equal(plan.ok, true, plan.reason);
});

test("SANDBOX_ADOPT_REQUIRE_CURRENT_IMAGE=on: only containers on today's image ID are adopted", async () => {
  const d = daemon({
    now: inspectOf({ id: "now", sandboxId: "docker-e0000040", imageId: IMAGE_ID_NOW }),
    old: inspectOf({ id: "old", sandboxId: "docker-e0000041", imageId: IMAGE_ID_OLD }),
  });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: IMAGE });
  const res = await be.adoptRunningSandboxes({ instance: INSTANCE, requireCurrentImage: true });
  assert.deepEqual(res.adopted.map((r) => r.sandboxId), ["docker-e0000040"]);
  assert.deepEqual(reasons(res), { old: "image_outdated" });
});

test("SANDBOX_ADOPT_REQUIRE_CURRENT_IMAGE=off (default): a retagged image does not reap running sandboxes", async () => {
  const d = daemon({ old: inspectOf({ id: "old", sandboxId: "docker-e0000042", imageId: IMAGE_ID_OLD }) });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: IMAGE });
  const res = await be.adoptRunningSandboxes({ instance: INSTANCE, requireCurrentImage: false });
  assert.deepEqual(res.adopted.map((r) => r.sandboxId), ["docker-e0000042"]);
  assert.deepEqual(res.reaped, []);
});

test("require-current-image with an unresolvable image: nothing can be vouched for → image_unverifiable", async () => {
  const d = daemon({ c: inspectOf({ id: "c", sandboxId: "docker-e0000043" }) }, { imageLookupFails: true });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: IMAGE });
  const res = await be.adoptRunningSandboxes({ instance: INSTANCE, requireCurrentImage: true });
  assert.deepEqual(reasons(res), { c: "image_unverifiable" });
});

test("mid-start: a YOUNG container whose mount is not ready yet is re-probed, then adopted", async () => {
  const d = daemon({
    young: inspectOf({ id: "young", sandboxId: "docker-e0000050", startedAt: new Date(Date.now() - 500).toISOString() }),
  }, { probe: (_id, n) => n >= 3 });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: IMAGE });
  const res = await be.adoptRunningSandboxes({ instance: INSTANCE, startGraceMs: 10_000, probeRetryMs: 5 });
  assert.deepEqual(res.adopted.map((r) => r.sandboxId), ["docker-e0000050"]);
  assert.equal(d.probes.young, 3, "probed until the mount came up");
  assert.deepEqual(d.removed, []);
});

test("mid-start: a young container that never mounts is reaped once the start window is over (no hang)", async () => {
  const d = daemon({
    stuck: inspectOf({ id: "stuck", sandboxId: "docker-e0000051", startedAt: new Date().toISOString() }),
  }, { probe: () => false });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: IMAGE });
  const t0 = Date.now();
  const res = await be.adoptRunningSandboxes({ instance: INSTANCE, startGraceMs: 80, probeRetryMs: 10 });
  assert.ok(Date.now() - t0 < 2_000, "bounded by the start window");
  assert.deepEqual(reasons(res), { stuck: "workspace_not_live" });
  assert.ok(d.probes.stuck >= 2, "it was given more than one chance");
});

test("an OLD container with a dead mount gets exactly one probe", async () => {
  const d = daemon({
    old: inspectOf({ id: "old", sandboxId: "docker-e0000052", startedAt: "2026-11-01T00:00:00Z" }),
  }, { probe: () => false });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: IMAGE });
  const res = await be.adoptRunningSandboxes({ instance: INSTANCE, startGraceMs: 40_000, probeRetryMs: 5 });
  assert.equal(d.probes.old, 1);
  assert.deepEqual(reasons(res), { old: "workspace_not_live" });
});

test("host mode: a /snapshots bind that is not this owner's snapshot store is reaped and both holds are returned", async () => {
  const { bucket, subpath } = loc();
  const ws = `/m/${bucket}/${subpath}`;
  const snapGood = `/m/${bucket}/${snapshotSubpathFor(subpath)}`;
  const held = [];
  const released = [];
  const hostMount = {
    async acquire({ bucket: b, subpath: s }) {
      const mountPath = `/m/${b}/${s}`;
      held.push(mountPath);
      return { mountPath, release() { released.push(mountPath); } };
    },
    async reconcile() { return { adopted: [], staleUnmounted: [], removedDirs: [], errors: [] }; },
  };
  const d = daemon({
    good: inspectOf({
      id: "good", sandboxId: "docker-e0000060",
      mounts: [{ Type: "bind", Source: ws, Destination: "/workspace" }, { Type: "bind", Source: snapGood, Destination: "/snapshots" }],
    }),
    bad: inspectOf({
      id: "bad", sandboxId: "docker-e0000061", lbl: labels("docker-e0000061", {}, { sessionId: "s_bad" }),
      mounts: [{ Type: "bind", Source: ws, Destination: "/workspace" }, { Type: "bind", Source: "/m/other/tenant/.snapshots", Destination: "/snapshots" }],
    }),
  });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "host", hostMount, workspaceGid: 0, image: IMAGE });
  const res = await be.adoptRunningSandboxes({ instance: INSTANCE, concurrency: 1 });
  assert.deepEqual(res.adopted.map((r) => r.sandboxId), ["docker-e0000060"]);
  assert.deepEqual(reasons(res), { bad: "snapshot_mount_path_mismatch" });
  // The bad one took two holds and gave both back; the good one keeps its two.
  assert.equal(held.length, 4);
  assert.equal(released.length, 2);
});

test("adoption run twice registers each sandbox once", async () => {
  const d = daemon({ c: inspectOf({ id: "c", sandboxId: "docker-e0000070" }) });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: IMAGE });
  const a = await be.adoptRunningSandboxes({ instance: INSTANCE });
  const b = await be.adoptRunningSandboxes({ instance: INSTANCE });
  assert.equal(a.adopted.length, 1);
  assert.equal(b.adopted.length, 0);
  assert.deepEqual(d.removed, [], "the second pass does not reap what the first adopted");
});

test("mid-start: retries stop early enough that adoption ends inside the request wait (SANDBOX_ADOPT_WAIT_MS)", async () => {
  // Start window 40s (createSandbox's), but requests only wait ~1.2s here. The
  // container never mounts; adoption must give up in time, not after 40s.
  const d = daemon({
    young: inspectOf({ id: "young", sandboxId: "docker-e0000080", startedAt: new Date().toISOString() }),
  }, { probe: () => false });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: IMAGE });
  const t0 = Date.now();
  const deadline = t0 + 2_300; // 2s margin + 100ms probe timeout → ~200ms of retries
  const res = await be.adoptRunningSandboxes({
    instance: INSTANCE, startGraceMs: 40_000, probeRetryMs: 20, probeTimeoutMs: 100, deadline,
  });
  assert.ok(Date.now() < deadline, `adoption finished ${Date.now() - deadline}ms after the wait ran out`);
  assert.ok(d.probes.young >= 2, "it was still retried while there was time");
  assert.deepEqual(reasons(res), { young: "workspace_not_ready_in_adopt_window" });
});

test("mid-start: a deadline already spent means one probe, no retries", async () => {
  const d = daemon({
    young: inspectOf({ id: "young", sandboxId: "docker-e0000081", startedAt: new Date().toISOString() }),
  }, { probe: () => false });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: IMAGE });
  const res = await be.adoptRunningSandboxes({ instance: INSTANCE, startGraceMs: 40_000, probeRetryMs: 5, deadline: Date.now() });
  assert.equal(d.probes.young, 1);
  assert.equal(reasons(res).young, "workspace_not_ready_in_adopt_window");
});

test("per-request image override: recorded in the labels and adopted on restart; a mislabelled image is still reaped", async () => {
  const OVERRIDE = "localhost/cm-agent-sandbox/gpu:1";
  const lbl = labels("docker-e0000090", { imageOverride: OVERRIDE });
  assert.equal(lbl["unieai.image-override"], OVERRIDE);
  assert.equal(adoptionLabels({}).hasOwnProperty("image-override"), true);
  assert.equal(adoptionLabels({})["image-override"], "", "no override → empty (label skipped)");
  const d = daemon({
    ovr: inspectOf({ id: "ovr", sandboxId: "docker-e0000090", lbl, image: OVERRIDE }),
    // Labelled with one override but running another image: not what was created.
    liar: inspectOf({
      id: "liar", sandboxId: "docker-e0000091", image: "someone/else:latest",
      lbl: labels("docker-e0000091", { imageOverride: OVERRIDE }, { sessionId: "s_liar" }),
    }),
  });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: IMAGE });
  const res = await be.adoptRunningSandboxes({ instance: INSTANCE, requireCurrentImage: false });
  assert.deepEqual(res.adopted.map((r) => r.sandboxId), ["docker-e0000090"]);
  assert.deepEqual(reasons(res), { liar: "image_not_allowed" });
});

test("createSandbox records a per-request image override in the container labels", async () => {
  const seen = [];
  const runner = async (args) => {
    if (args[0] === "run") { seen.push(args); throw new Error("stop here"); }
    return "";
  };
  const be = createDockerClient({ dockerRunner: runner, workspaceMountMode: "in-guest", image: IMAGE });
  await be.createSandbox({ userId: UID, sessionId: "s1", image: "localhost/cm-agent-sandbox/gpu:1", workspaceMountPath: "/mnt/agent-fs/u/s1" }).catch(() => {});
  await be.createSandbox({ userId: UID, sessionId: "s2", workspaceMountPath: "/mnt/agent-fs/u/s2" }).catch(() => {});
  assert.equal(seen.length, 2, "both reached docker run");
  assert.ok(seen[0].includes("unieai.image-override=localhost/cm-agent-sandbox/gpu:1"), seen[0].join(" "));
  assert.ok(!seen[1].some((a) => String(a).startsWith("unieai.image-override=")), "no override, no image recorded");
});

test("REQUIRE_CURRENT_IMAGE=on: an override sandbox is judged by what ITS ref points at now, not the deployment image", async () => {
  const GPU = "localhost/cm-agent-sandbox/gpu:1";
  const GPU_NOW = "sha256:" + "c".repeat(64);
  const GPU_OLD = "sha256:" + "d".repeat(64);
  const NOREF = "localhost/cm-agent-sandbox/gone:1";
  const d = daemon({
    fresh: inspectOf({ id: "fresh", sandboxId: "docker-e00000a0", image: GPU, imageId: GPU_NOW, lbl: labels("docker-e00000a0", { imageOverride: GPU }) }),
    // Same ref, a second container: the lookup is shared.
    fresh2: inspectOf({ id: "fresh2", sandboxId: "docker-e00000a3", image: GPU, imageId: GPU_NOW, lbl: labels("docker-e00000a3", { imageOverride: GPU }) }),
    stale: inspectOf({ id: "stale", sandboxId: "docker-e00000a1", image: GPU, imageId: GPU_OLD, lbl: labels("docker-e00000a1", { imageOverride: GPU }) }),
    gone: inspectOf({ id: "gone", sandboxId: "docker-e00000a2", image: NOREF, imageId: GPU_NOW, lbl: labels("docker-e00000a2", { imageOverride: NOREF }) }),
    base: inspectOf({ id: "base", sandboxId: "docker-e00000a4" }),
  }, { imageIds: { [IMAGE]: IMAGE_ID_NOW, [GPU]: GPU_NOW } });
  const be = createDockerClient({ dockerRunner: d.runner, workspaceMountMode: "in-guest", image: IMAGE });
  const res = await be.adoptRunningSandboxes({ instance: INSTANCE, requireCurrentImage: true });
  assert.deepEqual(res.adopted.map((r) => r.sandboxId).sort(), ["docker-e00000a0", "docker-e00000a3", "docker-e00000a4"]);
  assert.deepEqual(reasons(res), { stale: "image_outdated", gone: "image_unverifiable" });
  assert.equal(d.lookups.filter((r) => r === GPU).length, 1, "one lookup per override ref");
});

test("planAdoption: an override container with no resolved ID for its ref is unverifiable, never compared to the deployment ID", () => {
  const GPU = "localhost/cm-agent-sandbox/gpu:1";
  const insp = inspectOf({ id: "x", sandboxId: "docker-e00000b0", image: GPU, imageId: IMAGE_ID_NOW, lbl: labels("docker-e00000b0", { imageOverride: GPU }) });
  const plan = planAdoption(insp, { instance: INSTANCE, allowedImages: [IMAGE], currentImageId: IMAGE_ID_NOW, requireCurrentImage: true });
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, "image_unverifiable");
});

test("image override is validated, never cleaned up: the label is exactly the ref docker ran", async () => {
  assert.equal(validateImageOverride(undefined), null);
  assert.equal(validateImageOverride(""), null);
  assert.equal(validateImageOverride("registry.example/team/img@sha256:" + "e".repeat(64)), "registry.example/team/img@sha256:" + "e".repeat(64));
  const long = "r/" + "a".repeat(IMAGE_OVERRIDE_MAX_LEN);
  for (const bad of [long, "img:tag\nx", "img tag", 42, {}, "--privileged", "-v", "-"]) {
    assert.throws(() => validateImageOverride(bad), (err) => err?.status === 400 || err?.statusCode === 400 || err?.code === "bad_request", String(bad).slice(0, 20));
  }
  // A ref exactly at the limit round-trips through the labels unchanged.
  const edge = "r/" + "a".repeat(IMAGE_OVERRIDE_MAX_LEN - 2);
  assert.equal(adoptionLabels({ imageOverride: edge })["image-override"], edge);

  const ran = [];
  const runner = async (args) => { if (args[0] === "run") { ran.push(args); throw new Error("stop here"); } return ""; };
  const be = createDockerClient({ dockerRunner: runner, workspaceMountMode: "in-guest", image: IMAGE });
  await assert.rejects(
    be.createSandbox({ userId: UID, sessionId: "s_long", image: long, workspaceMountPath: "/mnt/agent-fs/u/s_long" }),
    (err) => err?.code === "bad_request",
  );
  assert.equal(ran.length, 0, "an invalid ref never reaches docker run");
});

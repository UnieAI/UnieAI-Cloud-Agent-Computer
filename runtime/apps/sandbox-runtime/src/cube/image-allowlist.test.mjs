/**
 * cube/image-allowlist.test.mjs — per-sandbox images are refused unless the
 * operator allowlisted them, and an allowlisted one runs as uid 1000 unless its
 * entry explicitly keeps the image's own user. No real docker: the runner is
 * injected and stops at `docker run`.
 */
process.env.S3_BUCKET = process.env.S3_BUCKET || "agent-fs";
delete process.env.SANDBOX_IMAGE_ALLOWLIST;

import test from "node:test";
import assert from "node:assert/strict";

import {
  IMAGE_ALLOWLIST_ENV,
  OVERRIDE_DEFAULT_USER,
  authorizeImageOverride,
  matchImageAllowlist,
  parseAllowlistEntry,
  parseImageAllowlist,
} from "./image-allowlist.mjs";
import { SANDBOX_INSTANCE_LABEL, adoptionLabels, buildDockerRunArgs, createDockerClient, planAdoption, resolveWorkspaceLocation } from "./docker.mjs";

const DIGEST = "ghcr.io/acme/bench/task-a@sha256:" + "a".repeat(64);
const IMAGE = "cm-agent-sandbox:weed-mount";

test("entry formats: digest pins and registry-namespace prefixes only", () => {
  assert.deepEqual(parseAllowlistEntry(DIGEST), { kind: "digest", pattern: DIGEST, imageUser: false });
  assert.deepEqual(parseAllowlistEntry("ghcr.io/acme/bench/*"), { kind: "prefix", pattern: "ghcr.io/acme/bench/", imageUser: false });
  assert.deepEqual(parseAllowlistEntry("localhost/tbench/*;user=image"), { kind: "prefix", pattern: "localhost/tbench/", imageUser: true });
  assert.equal(parseAllowlistEntry("registry.internal:5000/bench/*").kind, "prefix");
  for (const bad of [
    "ubuntu:22.04", // a bare tag is mutable and unscoped
    "acme/*", // no registry host → silently Docker Hub
    "ghcr.io/*", // a whole public registry
    "*",
    "ghcr.io/acme/bench/*;user=root", // unknown option
    "ghcr.io/Acme/*", // not a valid namespace
    "ghcr.io/acme/img@sha256:abc", // short digest
  ]) {
    assert.ok(parseAllowlistEntry(bad).error, `${bad} must be refused`);
  }
  const { entries, invalid } = parseImageAllowlist(` ${DIGEST} , acme/* ,, localhost/tbench/*;user=image`);
  assert.equal(entries.length, 2);
  assert.deepEqual(invalid.map((i) => i.entry), ["acme/*"]);
});

test("matching: a digest matches only itself; a prefix matches only below its namespace", () => {
  const { entries } = parseImageAllowlist(`${DIGEST},ghcr.io/acme/tasks/*`);
  assert.ok(matchImageAllowlist(DIGEST, entries));
  assert.equal(matchImageAllowlist("ghcr.io/acme/bench/task-a:latest", entries), null, "same repo, a tag → not the pinned digest");
  assert.equal(matchImageAllowlist("ghcr.io/acme/bench/task-a@sha256:" + "b".repeat(64), entries), null);
  assert.ok(matchImageAllowlist("ghcr.io/acme/tasks/hello:1", entries));
  assert.equal(matchImageAllowlist("ghcr.io/acme/tasks-evil/hello:1", entries), null, "prefix is matched at the namespace boundary");
  assert.equal(matchImageAllowlist("ghcr.io/acme/tasks/", entries), null);
  assert.equal(matchImageAllowlist("ghcr.io/acme/hello:1", entries), null);
});

test("authorize: unset/empty allowlist refuses every override (403), absent image is the deployment image", () => {
  assert.equal(authorizeImageOverride(undefined, { env: {} }), null);
  assert.equal(authorizeImageOverride("", { env: {} }), null);
  for (const env of [{}, { [IMAGE_ALLOWLIST_ENV]: "" }, { [IMAGE_ALLOWLIST_ENV]: "acme/*" }]) {
    assert.throws(() => authorizeImageOverride(DIGEST, { env }), (err) => err.code === "image_not_allowed" && err.status === 403);
  }
  // A malformed ref is a 400 even when the namespace is allowlisted.
  assert.throws(
    () => authorizeImageOverride("--privileged", { env: { [IMAGE_ALLOWLIST_ENV]: "ghcr.io/acme/*" } }),
    (err) => err.code === "bad_request",
  );
});

test("authorize: allowlisted → uid 1000 by default, the image's own user only with user=image", () => {
  const env = { [IMAGE_ALLOWLIST_ENV]: `${DIGEST},localhost/tbench/*;user=image` };
  assert.deepEqual(authorizeImageOverride(DIGEST, { env }), { ref: DIGEST, runAsUser: OVERRIDE_DEFAULT_USER });
  assert.deepEqual(authorizeImageOverride("localhost/tbench/hello:1", { env }), { ref: "localhost/tbench/hello:1", runAsUser: null });
});

test("buildDockerRunArgs: --user only when asked, numeric only", () => {
  const base = { image: IMAGE, env: {}, name: "docker-00000001" };
  assert.ok(!buildDockerRunArgs(base).includes("--user"), "deployment image: no --user, exactly as before");
  const a = buildDockerRunArgs({ ...base, user: "1000:1000" });
  assert.equal(a[a.indexOf("--user") + 1], "1000:1000");
  assert.ok(a.indexOf("--user") < a.indexOf(IMAGE), "a flag, not an argument to the image");
  assert.throws(() => buildDockerRunArgs({ ...base, user: "root" }), (err) => err.code === "bad_request");
  assert.throws(() => buildDockerRunArgs({ ...base, user: "0 --privileged" }), (err) => err.code === "bad_request");
});

function capturingClient() {
  const runs = [];
  const runner = async (args) => {
    if (args[0] === "run") { runs.push(args); throw new Error("stop here"); }
    return "";
  };
  return { runs, be: createDockerClient({ dockerRunner: runner, workspaceMountMode: "in-guest", image: IMAGE }) };
}
const create = (be, extra) => be.createSandbox({ userId: "u1", sessionId: "s1", workspaceMountPath: "/mnt/agent-fs/u/s1", ...extra });

test("createSandbox: an override not in the allowlist never reaches docker run", async () => {
  delete process.env[IMAGE_ALLOWLIST_ENV];
  const { runs, be } = capturingClient();
  await assert.rejects(create(be, { image: DIGEST }), (err) => err.code === "image_not_allowed" && err.status === 403);
  assert.equal(runs.length, 0);
  // No image → unchanged: reaches docker run on the deployment image, no --user.
  await create(be, {}).catch(() => {});
  assert.equal(runs.length, 1);
  assert.equal(runs[0].at(-1) === IMAGE || runs[0].includes(IMAGE), true);
  assert.ok(!runs[0].includes("--user"));
});

test("createSandbox: an allowlisted override runs as 1000:1000, or as the image's user when the entry says so", async () => {
  process.env[IMAGE_ALLOWLIST_ENV] = `${DIGEST},localhost/tbench/*;user=image`;
  try {
    const { runs, be } = capturingClient();
    await create(be, { image: DIGEST }).catch(() => {});
    await create(be, { image: "localhost/tbench/hello:1", sessionId: "s2" }).catch(() => {});
    assert.equal(runs.length, 2);
    assert.equal(runs[0][runs[0].indexOf("--user") + 1], "1000:1000");
    assert.ok(runs[0].includes(DIGEST));
    assert.ok(runs[0].includes(`unieai.image-override=${DIGEST}`));
    assert.ok(!runs[1].includes("--user"), "user=image keeps the image's default user");
    assert.ok(runs[1].includes("localhost/tbench/hello:1"));
  } finally {
    delete process.env[IMAGE_ALLOWLIST_ENV];
  }
});

test("planAdoption: an override no longer allowlisted (or no longer allowed its own user) is not handed back", () => {
  const UID = "871b0000-0000-4000-8000-0000000000f1";
  const lbl = {
    "unieai.sandbox": "1",
    "unieai.sandbox-id": "docker-f0000001",
    "unieai.session-id": "s_f1",
    "unieai.owner": `user:${UID}`,
    "unieai.user-id": UID,
    [SANDBOX_INSTANCE_LABEL]: "copilot-v2",
  };
  for (const [k, v] of Object.entries(adoptionLabels({ workspaceMode: "user", imageOverride: DIGEST }))) if (v !== "") lbl[`unieai.${k}`] = v;
  const { bucket, subpath } = resolveWorkspaceLocation({ workspaceMode: "user", workspaceOwner: `user:${UID}` });
  const inspect = (user) => ({
    Id: "c1", Name: "/docker-f0000001", Image: "sha256:" + "c".repeat(64),
    State: { Status: "running", Running: true },
    Config: { Image: DIGEST, Labels: lbl, Env: [`WORKSPACE_BUCKET=${bucket}`, `WORKSPACE_PATH=${subpath}`], ...(user ? { User: user } : {}) },
    HostConfig: { NetworkMode: "sandbox-net" },
    Mounts: [],
  });
  const opts = (raw) => ({
    instance: "copilot-v2",
    allowedImages: [IMAGE],
    overrideAllowed: (ref) => matchImageAllowlist(ref, parseImageAllowlist(raw).entries),
  });
  assert.equal(planAdoption(inspect("1000:1000"), opts("")).reason, "image_override_not_allowed");
  assert.equal(planAdoption(inspect(""), opts(DIGEST)).reason, "image_override_user_mismatch");
  const ok = planAdoption(inspect("1000:1000"), opts(DIGEST));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.record.imageOverride, DIGEST, "the pool keys its slot on this");
  assert.equal(planAdoption(inspect(""), opts(`${DIGEST};user=image`)).ok, true);
});

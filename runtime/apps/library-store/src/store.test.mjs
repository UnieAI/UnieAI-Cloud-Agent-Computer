import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { request } from "node:http";
import { writeFileSync } from "node:fs";
import { activeRelease, addPackages, parsePackage, promote, readCatalog, rebase, rollback } from "./store.mjs";
import { baseIds, buildInputs, publishImage } from "./publish.mjs";
import { createLibraryServer } from "./server.mjs";

const options = { repository: "registry.example.com/cac/libs", base: "registry.example.com/cac/sandbox@sha256:" + "b".repeat(64), platform: "linux/amd64" };
const digest = (char) => "sha256:" + char.repeat(64);

test("package commands accept pinned specs and reject ranges or arbitrary sources", () => {
  assert.deepEqual(parsePackage("python", "Scikit_Learn==1.9.1"), { ecosystem: "python", name: "scikit-learn", version: "1.9.1" });
  assert.deepEqual(parsePackage("npm", "@scope/package@1.2.3"), { ecosystem: "npm", name: "@scope/package", version: "1.2.3" });
  for (const spec of ["numpy", "numpy>=2", "numpy==https://evil.example/a", "numpy==1;ls"]) {
    assert.throws(() => parsePackage("python", spec));
  }
  for (const spec of ["lodash@latest", "lodash@^4.1.0", "lodash@4", "https://example.com/pkg@4.1.0"]) assert.throws(() => parsePackage("npm", spec));
});

test("publication is atomic, operator-only, versioned and reversible", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "library-store-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = createLibraryServer(directory);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/v1/current`;
  assert.equal((await fetch(url)).status, 404);
  const health = url.replace("/v1/current", "/healthz");
  assert.deepEqual(await (await fetch(health)).json(), { service: "library-store", release: null });
  const first = await addPackages(directory, { ...options, ecosystem: "python", specs: ["requests==2.32.0"] }, async () => digest("a"));
  assert.equal((await (await fetch(url)).json()).image, first.image);
  assert.equal((await (await fetch(health)).json()).release, first.id);
  const repeat = await addPackages(directory, { ...options, ecosystem: "python", specs: ["REQUESTS==2.32.0"] }, async () => {
    assert.fail("adding the active version must not rebuild or publish it");
  });
  assert.equal(repeat.id, first.id);
  assert.equal((await readCatalog(directory)).releases.length, 1);
  await assert.rejects(addPackages(directory, { ...options, ecosystem: "npm", specs: ["lodash@4.17.21"] }, async () => { throw new Error("push failed"); }));
  assert.equal(activeRelease(await readCatalog(directory)).id, first.id);
  let unblock;
  const blocked = new Promise((resolve) => { unblock = resolve; });
  let started;
  const entry = new Promise((resolve) => { started = resolve; });
  const secondPromise = addPackages(directory, { ...options, ecosystem: "npm", specs: ["lodash@4.17.21"] }, async (release) => {
    assert.equal(release.packages.length, 2);
    started();
    await blocked;
    return digest("c");
  });
  await entry;
  await assert.rejects(addPackages(directory, { ...options, ecosystem: "python", specs: ["numpy==2.4.6"] }, async () => digest("d")), /already in progress/);
  unblock();
  const second = await secondPromise;
  assert.equal((await (await fetch(url)).json()).image, second.image);
  assert.equal((await fetch(url, { method: "POST" })).status, 405);
  await rollback(directory, first.id);
  assert.equal((await (await fetch(url)).json()).image, first.image);
  assert.equal((await readCatalog(directory)).releases.length, 2);
});

test("publisher produces only the installation tree and obtains the registry digest from buildx", async () => {
  const release = { ...options, id: "version", packages: [parsePackage("python", "requests==2.32.0"), parsePackage("npm", "lodash@4.17.21")] };
  const inputs = buildInputs(release);
  assert.equal(inputs["requirements.txt"], "requests==2.32.0\n");
  assert.deepEqual(JSON.parse(inputs["package.json"]).dependencies, { lodash: "4.17.21" });
  assert.match(inputs.Dockerfile, /FROM scratch\nLABEL unieai.library.base=/);
  assert.equal(inputs.Dockerfile.match(/^COPY --link --from=builder \/layers\/\d+\/ \/$/gm).length, 33);
  // Each ecosystem is built only when it has packages.
  assert.ok(!buildInputs({ ...release, packages: [release.packages[1]] }).Dockerfile.includes("pip install"));
  assert.ok(!buildInputs({ ...release, packages: [release.packages[0]] }).Dockerfile.includes("npm install"));
  const actual = await publishImage(release, (_command, args) => {
    assert.ok(args.includes("--push"));
    assert.ok(args.includes(options.repository + ":version"));
    // Fake only the external buildx command; the CLI must read the real metadata file.
    const file = args[args.indexOf("--metadata-file") + 1];
    writeFileSync(file, JSON.stringify({ "containerimage.digest": digest("a") }));
  });
  assert.equal(actual, digest("a"));
});

test("the next base gets its own release before rollout; both bases stay served", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "library-store-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = createLibraryServer(directory);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const served = (...digests) => fetch(`http://127.0.0.1:${server.address().port}/v1/current?` + digests.map((d) => "base=" + d).join("&"));
  const nextBase = "registry.example.com/cac/sandbox@" + digest("e");
  await assert.rejects(rebase(directory, { base: nextBase }, async () => digest("a")), /Nothing to rebase/);
  const old = await addPackages(directory, { ...options, ecosystem: "python", specs: ["idna==3.10", "six==1.17.0"] }, async () => digest("a"));
  assert.equal(old.packages.length, 2);
  await assert.rejects(addPackages(directory, { ...options, base: nextBase, ecosystem: "python", specs: ["idna==3.10"] }, async () => digest("b")), /rebase/);
  const next = await rebase(directory, { base: nextBase }, async (release) => {
    assert.deepEqual(release.packages, old.packages);
    return digest("c");
  });
  assert.equal((await rebase(directory, { base: nextBase }, async () => assert.fail("already published"))).id, next.id);
  assert.equal((await (await served(digest("b"))).json()).id, old.id);
  assert.equal((await (await served(digest("9"), digest("e"))).json()).id, next.id);
  const missing = await served(digest("9"));
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, "no_release");
  // Repository, base and platform are remembered after the first publication.
  const more = await addPackages(directory, { ecosystem: "npm", specs: ["lodash@4.17.21"] }, async () => digest("d"));
  assert.equal(more.base, nextBase);
  assert.equal(more.packages.length, 3);
  // A fix for the old base does not silently make it the default again.
  await addPackages(directory, { base: options.base, ecosystem: "python", specs: ["six==1.17.1"] }, async () => digest("f"));
  assert.equal(activeRelease(await readCatalog(directory)).base, nextBase);
  await rollback(directory, old.id);
  await rollback(directory, next.id);
  assert.equal((await (await served(digest("e"))).json()).id, next.id);
  assert.equal((await (await served(digest("b"))).json()).id, old.id, "rollback touches only its own base");
});

test("a catalog written in the first format keeps its active release", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "library-store-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "catalog.json"), JSON.stringify({ current: "r1", releases: [{ id: "r1", ...options, packages: [] }] }));
  assert.equal(activeRelease(await readCatalog(directory)).id, "r1");
});

test("a malformed request does not take the catalog down", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "library-store-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = createLibraryServer(directory);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  for (const path of ["//", "http://[", "/v1/current?base=%E0%A4%A"]) {
    const [response] = await once(request({ port, host: "127.0.0.1", path }).end(), "response");
    response.resume();
    assert.equal(response.statusCode, 404, path);
  }
  writeFileSync(join(directory, "catalog.json"), "{ half a fi");
  assert.equal((await fetch(`http://127.0.0.1:${port}/v1/current`)).status, 503);
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 503);
});

test("a host that knows the sandbox image only by its ID gets the same release", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cac-library-ids-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const platforms = { "linux/amd64": digest("1"), "linux/arm64": digest("2"), "unknown/unknown": digest("3") };
  const run = (_command, args) => {
    const at = args.at(-1).split("@")[1];
    if (at === digest("b")) return JSON.stringify({ manifests: Object.entries(platforms).map(([p, d]) => ({ digest: d, platform: { os: p.split("/")[0], architecture: p.split("/")[1] } })) });
    return JSON.stringify({ config: { digest: at === digest("9") ? digest("8") : at.replace(/.$/, "f") } });
  };
  const id = (d) => d.replace(/.$/, "f");
  assert.deepEqual(baseIds({ base: options.base, platform: "linux/amd64" }, run), [id(digest("1"))]);
  assert.deepEqual(baseIds({ base: options.base, platform: "linux/amd64,linux/arm64" }, run), [id(digest("1")), id(digest("2"))]);
  assert.deepEqual(baseIds({ base: "r.example.com/x@" + digest("9"), platform: "linux/amd64" }, run), [digest("8")], "a single-platform image has no index");
  const warnings = [];
  assert.deepEqual(baseIds({ base: options.base, platform: "linux/s390x" }, run, (w) => warnings.push(w)), []);
  assert.deepEqual(baseIds(options, () => { throw Object.assign(new Error("x"), { stderr: "ERROR: server gave HTTP response to HTTPS client\n" }); }, (w) => warnings.push(w)), [], "a plain-HTTP registry can still be published to");
  assert.match(warnings.join("\n"), /no linux\/s390x variant[^]*HTTP response/);

  let ids = [digest("7")], built;
  const publish = Object.assign(async (release) => { built = release; return digest("a"); }, { baseIds: () => ids });
  const one = await addPackages(directory, { ...options, ecosystem: "python", specs: ["idna==3.10"] }, publish);
  assert.match(buildInputs(built).Dockerfile, new RegExp(`unieai.library.base-ids="${digest("7")}"`));
  assert.equal(activeRelease(await readCatalog(directory), [digest("7")]).id, one.id);
  const two = await addPackages(directory, { ecosystem: "python", specs: ["idna==3.11"] }, publish);
  assert.equal(activeRelease(await readCatalog(directory), [digest("7")]).id, two.id, "follows updates");
  await rollback(directory, one.id);
  assert.equal(activeRelease(await readCatalog(directory), [digest("7")]).id, one.id, "and rollbacks");
  ids = [digest("6")];
  const next = await rebase(directory, { base: "registry.example.com/cac/sandbox@" + digest("e") }, publish);
  assert.equal(activeRelease(await readCatalog(directory), [digest("6")]).id, next.id);
  assert.equal(activeRelease(await readCatalog(directory), [digest("7")]).id, one.id);
  assert.equal(activeRelease(await readCatalog(directory), [digest("5")]), null);
});

test("a release is tried in a test catalog and promoted unchanged; production is untouched until then", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "library-store-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [trial, live] = [join(root, "test"), join(root, "live")];
  const first = await addPackages(trial, { ...options, ecosystem: "python", specs: ["requests==2.32.0"] }, async () => digest("a"));
  await promote(live, trial);
  const second = await addPackages(trial, { ecosystem: "python", specs: ["requests==2.33.0"] }, async () => digest("c"));
  assert.equal(activeRelease(await readCatalog(live)).image, first.image);
  assert.equal((await promote(live, trial, second.id)).image, second.image);
  assert.deepEqual(activeRelease(await readCatalog(live)), second);
  await rollback(live, first.id);
  assert.equal(activeRelease(await readCatalog(live)).id, first.id);
  assert.equal(activeRelease(await readCatalog(trial)).id, second.id);
  await promote(live, trial);
  assert.equal((await readCatalog(live)).releases.length, 2);

  // Releases for another sandbox image are promoted by ID and leave this one alone.
  const next = "registry.example.com/cac/sandbox@sha256:" + "d".repeat(64);
  await promote(live, trial, (await rebase(trial, { base: next }, async () => digest("e"))).id);
  const catalog = await readCatalog(live);
  assert.equal(activeRelease(catalog, [next.split("@")[1]]).image.split("@")[1], digest("e"));
  assert.equal(activeRelease(catalog, [options.base.split("@")[1]]).id, second.id);

  await assert.rejects(promote(live, trial, "nope"), /Unknown/);
  await assert.rejects(promote(live, join(root, "empty")), /Unknown/);
  const other = join(root, "other");
  await addPackages(other, { ...options, repository: "registry.example.com/cac/else", ecosystem: "python", specs: ["idna==3.10"] }, async () => digest("f"));
  await assert.rejects(promote(live, other), /same repository/);
});

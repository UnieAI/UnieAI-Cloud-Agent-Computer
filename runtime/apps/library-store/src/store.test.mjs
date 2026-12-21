import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { addPackage, parsePackage, readCatalog, rollback } from "./store.mjs";
import { buildInputs, publishImage } from "./publish.mjs";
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
  assert.equal((await fetch(url)).status, 503);
  const health = url.replace("/v1/current", "/healthz");
  assert.equal((await fetch(health)).status, 503);
  const first = await addPackage(directory, { ...options, ecosystem: "python", spec: "requests==2.32.0" }, async () => digest("a"));
  assert.equal((await (await fetch(url)).json()).image, first.image);
  assert.equal((await (await fetch(health)).json()).release, first.id);
  const repeat = await addPackage(directory, { ...options, ecosystem: "python", spec: "REQUESTS==2.32.0" }, async () => {
    assert.fail("adding the active version must not rebuild or publish it");
  });
  assert.equal(repeat.id, first.id);
  assert.equal((await readCatalog(directory)).releases.length, 1);
  await assert.rejects(addPackage(directory, { ...options, ecosystem: "npm", spec: "lodash@4.17.21" }, async () => { throw new Error("push failed"); }));
  assert.equal((await readCatalog(directory)).current, first.id);
  let unblock;
  const blocked = new Promise((resolve) => { unblock = resolve; });
  let started;
  const entry = new Promise((resolve) => { started = resolve; });
  const secondPromise = addPackage(directory, { ...options, ecosystem: "npm", spec: "lodash@4.17.21" }, async (release) => {
    assert.equal(release.packages.length, 2);
    started();
    await blocked;
    return digest("c");
  });
  await entry;
  await assert.rejects(addPackage(directory, { ...options, ecosystem: "python", spec: "numpy==2.4.6" }, async () => digest("d")), /already in progress/);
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
  assert.match(inputs.Dockerfile, /COPY --from=builder \/out\/ \//);
  assert.match(inputs["python-library.pth"], /sys.prefix == sys.base_prefix/);
  const actual = await publishImage(release, (_command, args) => {
    assert.ok(args.includes("--push"));
    assert.ok(args.includes(options.repository + ":version"));
    // Fake only the external buildx command; the CLI must read the real metadata file.
    const file = args[args.indexOf("--metadata-file") + 1];
    writeFileSync(file, JSON.stringify({ "containerimage.digest": digest("a") }));
  });
  assert.equal(actual, digest("a"));
});

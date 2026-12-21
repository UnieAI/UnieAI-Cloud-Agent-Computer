import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceScanCache } from "./scan-cache.mjs";

const personal = { bucket: "personal", key: "workspace/" };
const shared = { bucket: "shared", key: "workspace/" };

test("a connected workspace shares its pending and completed inventory with consumers", async () => {
  let loads = 0;
  const scan = Promise.withResolvers();
  const cache = createWorkspaceScanCache(() => { loads++; return scan.promise; });
  const background = cache.get(personal);
  assert.equal(cache.get({ ...personal }), background);
  scan.resolve({ objs: ["a.txt"], truncated: false });
  assert.deepEqual((await cache.get(personal)).objs, ["a.txt"]);
  assert.equal(loads, 1);
});

test("different buckets never share a scan and an invalidated in-flight scan cannot repopulate the cache", async () => {
  const old = Promise.withResolvers();
  let count = 0;
  const cache = createWorkspaceScanCache(async ({ bucket }) => {
    if (bucket === "shared") return { objs: ["shared"] };
    if (++count === 1) return old.promise;
    return { objs: ["new"] };
  });
  const pending = cache.get(personal);
  assert.deepEqual((await cache.get(shared)).objs, ["shared"]);
  cache.invalidate(personal);
  assert.deepEqual((await cache.get(personal)).objs, ["new"]);
  old.resolve({ objs: ["old"] });
  assert.deepEqual((await pending).objs, ["old"]);
  assert.deepEqual((await cache.get(personal)).objs, ["new"]);
});

test("fresh, expired, failed and truncated scans are fetched again when needed", async () => {
  let calls = 0;
  let now = 0;
  const cache = createWorkspaceScanCache(async () => {
    calls++;
    if (calls === 1) throw new Error("storage unavailable");
    return { truncated: calls === 2, calls };
  }, { now: () => now });
  await assert.rejects(cache.get(personal), /storage unavailable/);
  assert.equal((await cache.get(personal)).truncated, true);
  assert.equal((await cache.get(personal)).calls, 3);
  assert.equal((await cache.get(personal, { fresh: true })).calls, 4);
  now = 9_000;
  assert.equal((await cache.get(personal)).calls, 5);
});

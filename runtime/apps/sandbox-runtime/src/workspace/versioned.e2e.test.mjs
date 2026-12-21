/**
 * The workspace file API's preconditions (workspace/versioned.mjs), through the real
 * server.mjs against the storage engine's local-fs backend: version tokens on the
 * listing / stat / write reply, If-None-Match and If-Match on a write, If-Match on a
 * delete, 412 `precondition_failed` with the current token, the old paths unchanged,
 * and concurrent conditional writers (exactly one wins).
 *
 * The same file runs in copilot-v2 (in-tree runtime) and in CAC; keep them identical.
 *
 * By default the store is the storage engine's local-fs backend. With VERSIONED_E2E_S3=<endpoint> it is a REAL
 * S3 (e.g. SeaweedFS 4.41 / 4.53: their conditional PUT/DELETE and the 404-vs-412 difference on a missing key are
 * exactly what this file pins down), bucket VERSIONED_E2E_BUCKET (created if missing), credentials "any".
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const S3_ENDPOINT = process.env.VERSIONED_E2E_S3 || "";
const STORE = mkdtempSync(path.join(os.tmpdir(), "ws-versioned-"));
const RUN = Date.now().toString(36);
for (const k of ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY", "S3_SECRET_KEY", "SANDBOX_IDENTITY_SECRET", "SANDBOX_ISOLATED_TENANTS", "STORAGE_LOCAL_FS"]) delete process.env[k];
Object.assign(process.env, {
  SANDBOX_MODE: "cube", SANDBOX_PORT: "0", SANDBOX_INTERNAL_TOKEN: "versioned-token", SANDBOX_ENFORCE_OWNERSHIP: "1",
  SANDBOX_USER_MAX_ACTIVE: "0", SANDBOX_POOL_TOTAL_MAX: "4", SANDBOX_ALLOW_ANONYMOUS_FILER: "1", AGENT_WORKSPACE_S3: "1",
  WORKSPACE_USER_QUOTA_BYTES: String(64 * 1024),
  ...(S3_ENDPOINT
    ? { S3_ENDPOINT, S3_BUCKET: process.env.VERSIONED_E2E_BUCKET || "versioned-e2e", S3_ACCESS_KEY: "any", S3_SECRET_KEY: "any", S3_REGION: "us-east-1", S3_FORCE_PATH_STYLE: "1" }
    : { STORAGE_LOCAL_FS: "1", STORAGE_LOCAL_FS_ROOT: STORE, STORAGE_LOCAL_FS_BUCKET: "versioned" }),
});
if (S3_ENDPOINT) await fetch(`${S3_ENDPOINT}/${process.env.S3_BUCKET}`, { method: "PUT" }).catch(() => null);

import test, { after } from "node:test";
import assert from "node:assert/strict";

const cube = await import("../cube/index.mjs");
cube.setBackend({ createSandbox: async () => { throw new Error("no sandboxes here"); }, destroySandbox: async () => undefined });
const { server } = await import("../server.mjs");
server.listen(0, "127.0.0.1");
const base = await new Promise((resolve) => {
  if (server.listening) return resolve(`http://127.0.0.1:${server.address().port}`);
  server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
});
after(() => { server.closeAllConnections?.(); server.close(); rmSync(STORE, { recursive: true, force: true }); });

// A fresh user per run: against a real S3 the bucket outlives the run.
const U = S3_ENDPOINT ? `user-versioned-${RUN}` : "user-versioned";
const auth = { authorization: "Bearer versioned-token", "x-sandbox-user-id": U };
const fileUrl = (rel, route = "file") => `${base}/v1/users/${U}/workspace/${route}?path=${encodeURIComponent(rel)}`;
async function put(rel, body, headers = {}) {
  const b = Buffer.from(body);
  const r = await fetch(fileUrl(rel), { method: "POST", headers: { ...auth, "x-upload-size": String(b.length), ...headers }, body: b });
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function del(rel, headers = {}) {
  const r = await fetch(fileUrl(rel), { method: "DELETE", headers: { ...auth, ...headers } });
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function read(rel) {
  const r = await fetch(fileUrl(rel), { headers: auth });
  return r.status === 200 ? Buffer.from(await r.arrayBuffer()).toString() : null;
}
async function listing() {
  const r = await fetch(`${base}/v1/users/${U}/workspace/manifest`, { headers: auth });
  return (await r.json()).manifest.entries;
}
async function stat(rel) {
  const r = await fetch(`${base}/v1/users/${U}/workspace/stat?path=${encodeURIComponent(rel)}`, { headers: auth });
  return r.status === 200 ? r.json() : null;
}

test("/healthz says the workspace API takes preconditions", async () => {
  const r = await fetch(`${base}/healthz`);
  assert.equal((await r.json()).workspaceConditional, true);
});

test("tokens: a write's reply, the listing and stat give the same token; a rewrite changes it", async () => {
  const w = await put("t/a.txt", "one");
  assert.equal(w.status, 200);
  assert.match(String(w.json.etag), /\S+\.\d+\.\d+$/);
  assert.equal((await listing())["t/a.txt"].etag, w.json.etag);
  assert.equal((await stat("t/a.txt")).etag, w.json.etag);
  const w2 = await put("t/a.txt", "two");
  assert.notEqual(w2.json.etag, w.json.etag);
});

test("If-None-Match: * creates only; on an existing file 412 with the current token, content untouched", async () => {
  const first = await put("c/new.txt", "first", { "if-none-match": "*" });
  assert.equal(first.status, 200);
  const again = await put("c/new.txt", "second", { "if-none-match": "*" });
  assert.equal(again.status, 412);
  assert.equal(again.json.error.code, "precondition_failed");
  assert.equal(again.json.error.details.etag, first.json.etag);
  assert.equal(await read("c/new.txt"), "first");
});

test("If-Match: the right token writes; a stale one 412s and changes nothing; a missing file 412s with etag null", async () => {
  const v1 = await put("m/x.txt", "v1");
  const v2 = await put("m/x.txt", "v2-ok", { "if-match": v1.json.etag });
  assert.equal(v2.status, 200);
  const stale = await put("m/x.txt", "v3-stale", { "if-match": `"${v1.json.etag}"` });
  assert.equal(stale.status, 412);
  assert.equal(stale.json.error.details.etag, v2.json.etag);
  assert.equal(await read("m/x.txt"), "v2-ok");
  const missing = await put("m/none.txt", "x", { "if-match": v1.json.etag });
  assert.equal(missing.status, 412);
  assert.equal(missing.json.error.details.etag, null);
  assert.equal(await read("m/none.txt"), null);
});

test("DELETE If-Match: a stale token 412s and the file stays; the right one deletes", async () => {
  const v1 = await put("d/y.txt", "v1");
  const v2 = await put("d/y.txt", "v2");
  const stale = await del("d/y.txt", { "if-match": v1.json.etag });
  assert.equal(stale.status, 412);
  assert.equal(stale.json.error.details.etag, v2.json.etag);
  assert.equal(await read("d/y.txt"), "v2");
  const ok = await del("d/y.txt", { "if-match": v2.json.etag });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.deleted, true);
  assert.equal(await read("d/y.txt"), null);
  assert.equal((await del("d/y.txt", { "if-match": v2.json.etag })).status, 412, "already gone");
});

test("malformed preconditions are 400, and the old guards still apply on the new path", async () => {
  assert.equal((await put("b/a.txt", "x", { "if-none-match": "abc" })).status, 400);
  assert.equal((await put("b/a.txt", "x", { "if-none-match": "*", "if-match": "a.1.2" })).status, 400);
  assert.equal((await put("b/a.txt", "x", { "if-match": "bad token with spaces" })).status, 400);
  assert.equal((await del("b/a.txt", { "if-none-match": "*" })).status, 400);
  assert.equal((await put("../escape.txt", "x", { "if-none-match": "*" })).status, 400, "path guard");
  const big = await put("b/big.bin", "z".repeat(70 * 1024), { "if-none-match": "*" });
  assert.equal(big.status, 413, "quota");
});

test("the old client is unchanged: no headers → last writer wins, reply has the same fields plus etag", async () => {
  const a = await put("o/z.txt", "a");
  const b = await put("o/z.txt", "b");
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(await read("o/z.txt"), "b");
  for (const k of ["path", "size", "sha256", "s3_key", "content_type", "etag"]) assert.ok(k in b.json, k);
});

test("concurrent conditional writers: exactly one If-None-Match:* and exactly one If-Match per round wins", async () => {
  for (let r = 0; r < 40; r++) {
    const res = await Promise.all(Array.from({ length: 8 }, (_, i) => put(`race/c-${r}.txt`, `w${i}`, { "if-none-match": "*" })));
    assert.equal(res.filter((x) => x.status === 200).length, 1, `create round ${r}: ${res.map((x) => x.status)}`);
    assert.ok(res.every((x) => x.status === 200 || x.status === 412));
  }
  for (let r = 0; r < 40; r++) {
    const b0 = await put(`race/m-${r}.txt`, "base");
    const res = await Promise.all(Array.from({ length: 8 }, (_, i) => put(`race/m-${r}.txt`, `m${i}-${r}`, { "if-match": b0.json.etag })));
    const wins = res.map((x, i) => (x.status === 200 ? `m${i}-${r}` : null)).filter(Boolean);
    assert.equal(wins.length, 1, `match round ${r}`);
    assert.equal(await read(`race/m-${r}.txt`), wins[0], "the winner's bytes are what is stored");
  }
});

test("NFC / NFD: If-None-Match on the NFC name refuses when only the NFD twin exists", async () => {
  // The listing shows an NFD-only key under its NFC name; the precondition must see it too.
  const nfd = "n/café.txt";
  const { putObject } = await import("../../../../packages/storage-engine/src/index.mjs");
  const { fileLocation } = await import("./userStore.mjs");
  await putObject({ at: fileLocation(U, nfd), body: Buffer.from("nfd twin") });
  const r = await put("n/café.txt", "nfc", { "if-none-match": "*" });
  // On a filesystem that does not tell NFC and NFD apart (macOS APFS) the two names are one
  // file and the answer is the same: it exists.
  assert.equal(r.status, 412);
});

/**
 * @unieai/cac-client against the REAL server (route table, door, pool), in
 * process, with a fake container backend and the local-disk workspace store.
 * As the shared token and as a namespaced caller: a cap refusal, an exec
 * stream, workspace files, terminals and processes, all through the client.
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const STUDIO_KEY = "studio-client-e2e-key";
const root = await fs.mkdtemp(path.join(os.tmpdir(), "cac-client-"));

process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "legacy-client-e2e-token";
process.env.SANDBOX_ENFORCE_OWNERSHIP = "";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";
process.env.SANDBOX_POOL_TOTAL_MAX = "100";
process.env.SANDBOX_ALLOW_ANONYMOUS_FILER = "1";
process.env.STORAGE_LOCAL_FS = "1";
process.env.STORAGE_LOCAL_FS_ROOT = root;
process.env.STORAGE_LOCAL_FS_BUCKET = "cac-client";
process.env.AGENT_WORKSPACE_S3 = "1";
process.env.CAC_CALLERS = JSON.stringify([
  { id: "studio", namespace: "studio", key_sha256: sha(STUDIO_KEY), limits: { max_sandboxes: 1 } },
]);

import test, { after } from "node:test";
import assert from "node:assert/strict";

const cube = await import("../../../apps/sandbox-runtime/src/cube/index.mjs");

/** A backend with exec (echo / a long sleep), a PTY that echoes, and a process that echoes stdin. */
const backend = {
  createSandbox: async () => {
    const sandboxId = `sbx-${Math.random().toString(36).slice(2, 10)}`;
    return { sandboxId, workspaceId: `ws-${sandboxId}`, workspaceDir: "/tmp/cac-client" };
  },
  destroySandbox: async () => undefined,
  execProcess: async (_id, { command }) => {
    const h = new EventEmitter();
    let timer = null;
    h.cancel = () => clearTimeout(timer);
    if (command === "sleep 60") return h; // runs until cancelled
    timer = setTimeout(() => {
      const m = /^echo (.*)$/.exec(command || "");
      if (m) {
        // Split a multi-byte character across two chunks on purpose.
        const bytes = Buffer.from(`${m[1]}\n`, "utf8");
        h.emit("stdout", bytes.subarray(0, 2));
        h.emit("stdout", bytes.subarray(2));
      }
      h.emit("stderr", Buffer.from("note\n"));
      h.emit("exit", { code: m ? 0 : 1 });
    }, 5);
    return h;
  },
  openTerminal: async () => {
    const h = new EventEmitter();
    h.write = async (buf) => { setTimeout(() => h.emit("data", buf), 1); return true; };
    h.resize = async () => true;
    h.signal = async () => true;
    h.close = async () => { h.emit("exit", { code: 0, closedByClient: true }); };
    return h;
  },
  spawnLongLivedProcess: async () => {
    const h = new EventEmitter();
    h.write = (data) => setTimeout(() => h.emit("stdout", Buffer.from(`got:${data}`)), 1);
    h.cancel = () => setTimeout(() => h.emit("exit", { code: null, signal: "SIGTERM" }), 1);
    return h;
  },
};
cube.setBackend(backend);

const { server, matchRoute } = await import("../../../apps/sandbox-runtime/src/server.mjs");
const { createCacClient, CacError, egressWispUrl } = await import("./index.mjs");
server.listen(0, "127.0.0.1");
const baseUrl = await new Promise((resolve) => {
  if (server.listening) return resolve(`http://127.0.0.1:${server.address().port}`);
  server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
});
after(async () => {
  server.close();
  await fs.rm(root, { recursive: true, force: true });
});

const legacy = createCacClient({ baseUrl, key: process.env.SANDBOX_INTERNAL_TOKEN });
const studio = createCacClient({ baseUrl, key: STUDIO_KEY });

test("health, capabilities and the contract check", async () => {
  const h = await legacy.health();
  assert.equal(h.contract, "1.3");
  assert.equal(h.service, "sandbox-runtime");
  const caps = await studio.capabilities();
  assert.deepEqual(caps.caller, { id: "studio", namespace: "studio" });
  assert.equal(caps.limits.max_sandboxes, 1);
  assert.equal(caps.features.workspace_files, true);
  assert.equal(caps.features.workspace_conditional, true);
  assert.equal((await studio.assertContract({ major: 1, minMinor: 1 })).contract, "1.3");
  await assert.rejects(studio.assertContract({ major: 2 }), (e) => e instanceof CacError && e.code === "contract_mismatch" && /2\.0/.test(e.message) && /1\.3/.test(e.message));
  await assert.rejects(studio.assertContract({ major: 1, minMinor: 9 }), (e) => e.code === "contract_mismatch");
});

test("the shared token: create, list, forSession, exec with a streamed result, cancel, touch, release", async () => {
  const alice = legacy.forUser("alice");
  const sbx = await alice.sandboxes.create({ sessionId: "s1" });
  assert.equal(sbx.runtime, "cube");
  assert.equal(sbx.reconnect, false);
  assert.ok((await alice.sandboxes.list()).items.some((i) => i.sandbox_id === sbx.sandbox_id));
  assert.equal((await alice.sandboxes.forSession("s1")).sandbox_id, sbx.sandbox_id);
  assert.equal(await alice.sandboxes.forSession("nope"), null);

  const run = await alice.exec(sbx.sandbox_id, { command: "echo héllo wörld" });
  const kinds = [];
  for await (const ev of run.events) kinds.push(ev.event);
  assert.ok(kinds.includes("stdout") && kinds.at(-1) === "exit", kinds.join(","));
  assert.deepEqual(await run.result(), { stdout: "héllo wörld\n", stderr: "note\n", exitCode: 0, signal: null, error: null });

  const quick = await alice.exec(sbx.sandbox_id, { command: "echo again" });
  assert.equal((await quick.result()).stdout, "again\n", "result() alone drains the stream");

  const long = await alice.exec(sbx.sandbox_id, { command: "sleep 60" });
  assert.equal(await long.cancel(), true);
  const r = await long.result();
  assert.equal(r.error, "cancelled");
  assert.equal(await long.cancel(), false, "already finished");

  assert.equal((await alice.sandboxes.touch(sbx.sandbox_id)).touched, true);
  assert.equal((await alice.sandboxes.release(sbx.sandbox_id)).released, true);
  // For a few seconds after a release the session answers its "releasing" phase, with no sandbox id.
  const after = await alice.sandboxes.forSession("s1");
  assert.ok(after === null || (after.sandbox_id === null && after.phase === "releasing"), JSON.stringify(after));
});

test("a namespaced caller: its cap refusal is a CacError with status, code, reason and request id", async () => {
  const bob = studio.forUser("bob");
  const first = await bob.sandboxes.create({ sessionId: "b1" });
  assert.equal(first.reconnect, false);
  const again = await bob.sandboxes.create({ sessionId: "b1" });
  assert.equal(again.reconnect, true, "reuse is not a new allocation");
  const err = await studio.forUser("carol").sandboxes.create({ sessionId: "c1" }).catch((e) => e);
  assert.ok(err instanceof CacError, String(err));
  assert.deepEqual({ status: err.status, code: err.code, reason: err.reason }, { status: 503, code: "pool_exhausted", reason: "caller_cap" });
  assert.ok(err.requestId, "the request id the service logged");
  assert.equal(err.retryable, true);
  assert.equal(err.details.limit, 1);
  assert.ok(err.retryAfter > 0);
  // Its list is its own, in its own terms.
  const items = (await bob.sandboxes.list()).items;
  assert.deepEqual(items.map((i) => i.user_id), ["bob"]);
  await bob.sandboxes.release(first.sandbox_id);
});

test("a namespaced caller is refused what the door refuses, as a CacError", async () => {
  const err = await studio.forUser("bob").sandboxes.create({ sessionId: "b2", runtime: "nosuch" }).catch((e) => e);
  assert.deepEqual({ status: err.status, code: err.code, reason: err.reason }, { status: 400, code: "runtime_unknown", reason: "runtime_unknown" });
  const unknownKey = createCacClient({ baseUrl, key: "not-a-key" });
  const e401 = await unknownKey.capabilities().catch((e) => e);
  assert.equal(e401.status, 401);
});

test("workspace files through the client, in the caller's own namespace", async () => {
  const w = studio.forUser("dana").workspace;
  const put = await w.write("notes/a.txt", "first ✓");
  assert.equal(put.path, "notes/a.txt");
  assert.equal(Buffer.from(await w.read("notes/a.txt")).toString("utf8"), "first ✓");
  assert.equal((await w.stat("notes/a.txt")).exists, true);
  assert.equal((await w.stat("missing.txt")).exists, false);
  assert.ok(Object.keys((await w.list()).manifest.entries).includes("notes/a.txt"));
  const ok = await w.writeIfMatch("notes/a.txt", "second", { sha256: put.sha256 });
  assert.equal(Buffer.from(await w.read("notes/a.txt")).toString(), "second");
  const conflict = await w.writeIfMatch("notes/a.txt", "third", { sha256: put.sha256 }).catch((e) => e);
  assert.deepEqual({ status: conflict.status, code: conflict.code }, { status: 409, code: "file_conflict" });
  assert.ok(ok.sha256);
  assert.equal((await w.mkdir("empty")).created, true);
  assert.equal((await w.remove("notes/a.txt")).deleted, true);
  // A 404 proves the file is gone only if the route exists (a missing route is a 404 for everything).
  assert.ok(matchRoute("GET", "/v1/users/dana/workspace/file"));
  const gone = await w.read("notes/a.txt").catch((e) => e);
  assert.equal(gone.status, 404);
  assert.equal(gone.code, "not_found");
  assert.equal(typeof (await w.quota()), "object");
  // The legacy caller's dana is someone else.
  assert.equal((await legacy.forUser("dana").workspace.stat("empty")).exists, false);
});

test("contract 1.3: conditional workspace writes and deletes through the client", async () => {
  const w = studio.forUser("erin").workspace;
  const created = await w.writeConditional("c/a.txt", "one", { ifNoneMatch: true });
  assert.ok(created.etag);
  assert.equal((await w.stat("c/a.txt")).etag, created.etag);
  const again = await w.writeConditional("c/a.txt", "dup", { ifNoneMatch: true }).catch((e) => e);
  assert.deepEqual({ status: again.status, code: again.code, etag: again.details?.etag }, { status: 412, code: "precondition_failed", etag: created.etag });
  const v2 = await w.writeConditional("c/a.txt", "two", { ifMatch: created.etag });
  const stale = await w.writeConditional("c/a.txt", "three", { ifMatch: created.etag }).catch((e) => e);
  assert.equal(stale.status, 412);
  assert.equal(stale.details.etag, v2.etag);
  assert.throws(() => w.writeConditional("c/a.txt", "x", {}), TypeError);
  assert.equal((await w.remove("c/a.txt", { ifMatch: created.etag }).catch((e) => e)).status, 412);
  assert.equal(Buffer.from(await w.read("c/a.txt")).toString(), "two");
  assert.equal((await w.remove("c/a.txt", { ifMatch: v2.etag })).deleted, true);
});

test("terminals and processes through the client", async () => {
  const erin = legacy.forUser("erin");
  const sbx = await erin.sandboxes.create({ sessionId: "e1" });
  const t = await erin.terminals.open(sbx.sandbox_id, { cols: 100, rows: 30 });
  assert.equal(t.cols, 100);
  assert.ok((await erin.terminals.list(sbx.sandbox_id)).terminals.some((x) => x.terminal_id === t.terminal_id));
  const stream = erin.terminals.stream(sbx.sandbox_id, t.terminal_id)[Symbol.asyncIterator]();
  await erin.terminals.input(sbx.sandbox_id, t.terminal_id, "ls ✓\r");
  const first = await stream.next();
  assert.equal(first.value.event, "data");
  assert.equal(Buffer.from(first.value.bytes).toString("utf8"), "ls ✓\r");
  assert.equal((await erin.terminals.resize(sbx.sandbox_id, t.terminal_id, 120, 40)).cols, 120);
  assert.equal((await erin.terminals.signal(sbx.sandbox_id, t.terminal_id)).signal, "SIGINT");
  assert.equal((await erin.terminals.close(sbx.sandbox_id, t.terminal_id)).closed, true);
  const end = await stream.next();
  assert.equal(end.value.event, "exit");
  await stream.return?.();

  const p = await erin.processes.start(sbx.sandbox_id, { command: "cat" });
  assert.ok(p.process_handle);
  assert.ok((await erin.processes.list(sbx.sandbox_id)).processes.length >= 1);
  await erin.processes.stdin(sbx.sandbox_id, p.process_handle, "ping");
  const att = erin.processes.attach(sbx.sandbox_id, p.process_handle)[Symbol.asyncIterator]();
  let out = "";
  while (!out.includes("got:ping")) {
    const { value, done } = await att.next();
    if (done) break;
    if (value.event === "stdout") out += value.data.data;
  }
  assert.match(out, /got:ping/);
  await att.return?.();
  assert.equal(await erin.processes.kill(sbx.sandbox_id, p.process_handle), true);
  assert.equal(await erin.processes.kill(sbx.sandbox_id, p.process_handle), false);
  await erin.sandboxes.release(sbx.sandbox_id);
});

test("egress tickets: a CacError 501 where the proxy is off; the browser URL carries the ticket", async () => {
  // This deployment has EGRESS_PROXY_ENABLED unset (off). egress/proxy.e2e.test.mjs mints through the client with it on.
  await assert.rejects(studio.forUser("u1").mintEgressTicket(), (e) => e instanceof CacError && e.status === 501 && e.code === "egress_proxy_disabled");
  await assert.rejects(studio.revokeEgressTicket("abcdefghijklmnopqrstuv"), (e) => e instanceof CacError && e.status === 501);
  assert.equal(egressWispUrl({ url: "wss://e.example/v1/egress/wisp/", ticket: "a.b-c_d" }), "wss://e.example/v1/egress/wisp/?ticket=a.b-c_d");
  assert.throws(() => egressWispUrl({ url: "wss://e.example/" }), TypeError);
});

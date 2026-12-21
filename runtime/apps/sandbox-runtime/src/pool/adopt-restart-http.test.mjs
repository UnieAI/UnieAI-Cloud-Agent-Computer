/**
 * pool/adopt-restart-http.test.mjs — a runtime restart, as the CALLER sees it,
 * through the real server.mjs routing.
 *
 *   · a request that lands while boot-time adoption is still running waits for
 *     it instead of getting a 404 (whose recovery is "allocate another one")
 *   · ownership enforcement still applies to that waited-for request
 *   · an exec id from the previous process, on an adopted sandbox, gets a 404
 *     that says why (runtime_restarted, retryable, sandbox kept)
 *   · on shutdown, an open exec stream ends with a real exit frame
 *     (runtime_restarting, interrupted, retryable) — not a cut connection —
 *     and the user's command is NOT cancelled
 *   · on|off switch validation at boot
 *
 * SANDBOX_MODE=cube only keeps server.mjs's docker boot block off this
 * machine; importing server.mjs never runs it anyway.
 */
process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "adopt-restart-token";
process.env.SANDBOX_ENFORCE_OWNERSHIP = "1";
process.env.SANDBOX_USER_MAX_ACTIVE = "0";

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

const SID = "docker-47180001";
const OWNER = "owner-uid-restart";

const cube = await import("../cube/index.mjs");
let gateOpen;
const gate = new Promise((r) => { gateOpen = r; });
const be = {
  backend: "fake",
  createSandbox: async () => ({ sandboxId: "fresh", workspaceId: "w", workspaceDir: "/workspace" }),
  destroySandbox: async () => undefined,
  async listProcesses() { return []; },
  async adoptRunningSandboxes() {
    await gate;
    return {
      adopted: [{
        sandboxId: SID, containerId: "c-1", userId: OWNER, sessionId: "s_restart",
        workspaceOwner: `user:${OWNER}`, workspaceMode: "user", workspaceMountPath: null,
        endUserId: null, idleTimeoutSec: null, ttlSec: null, networkPolicy: null, resourceQuota: null,
        image: "img", createdAt: Date.now() - 60_000, legacy: false,
      }],
      reaped: [],
    };
  },
};
cube.resetBackend();
cube.setBackend(be);

const { server, assertSwitchesValid } = await import("../server.mjs");
const { adoptOrphanSandboxes, releaseSandbox } = await import("./manager.mjs");
const { registerExec, interruptRunningExecs, EXEC_INTERRUPTED_ERROR } = await import("../exec/streams.mjs");

server.listen(0, "127.0.0.1");
const base = await new Promise((resolve) => {
  if (server.listening) return resolve(`http://127.0.0.1:${server.address().port}`);
  server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
});
after(async () => {
  await releaseSandbox(SID).catch(() => {});
  server.close();
});

const as = (uid) => ({
  authorization: `Bearer ${process.env.SANDBOX_INTERNAL_TOKEN}`,
  ...(uid ? { "x-sandbox-user-id": uid } : {}),
});

test("a request during the adoption window waits for it and finds the adopted sandbox (no 404)", async () => {
  const adoption = adoptOrphanSandboxes({ backend: be });
  const t0 = Date.now();
  const pending = fetch(`${base}/v1/sessions/s_restart/sandbox`, { headers: as(OWNER), signal: AbortSignal.timeout(10_000) });
  setTimeout(gateOpen, 60);
  const res = await pending;
  assert.ok(Date.now() - t0 >= 50, "it waited for adoption");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.sandbox_id ?? body.sandboxId, SID);
  await adoption;
});

test("the waited-for sandbox is still owner-only", async () => {
  const res = await fetch(`${base}/v1/sessions/s_restart/sandbox`, { headers: as("intruder"), signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 403);
  await res.text();
});

test("an exec id from the previous process, on an adopted sandbox, gets a 404 that says why", async () => {
  const res = await fetch(`${base}/v1/sandboxes/${SID}/exec/exec-from-old-process/stream`, { headers: as(OWNER), signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body?.error?.details?.reason, "runtime_restarted", JSON.stringify(body));
  assert.equal(body?.error?.details?.retryable, true);
  assert.equal(body?.error?.details?.sandbox_kept, true);
});

test("shutdown ends an open exec stream with a real exit frame and does NOT cancel the command", async () => {
  const handle = new EventEmitter();
  handle.execId = "exec-live-render";
  let cancelled = false;
  handle.cancel = () => { cancelled = true; };
  handle.kill = () => { cancelled = true; };
  registerExec({ sandboxId: SID, handle, kind: "bash", command: "render.sh", timeoutMs: 600_000, userId: OWNER });
  handle.emit("stdout", "frame 1/900\n");

  const res = await fetch(`${base}/v1/sandboxes/${SID}/exec/exec-live-render/stream`, { headers: as(OWNER), signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = "";
  // Read until the replayed stdout arrives, then "restart".
  while (!text.includes("frame 1/900")) text += dec.decode((await reader.read()).value, { stream: true });
  assert.equal(interruptRunningExecs(), 1);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
  }
  const exitFrame = text.split("\n\n").find((f) => f.includes("event: exit"));
  assert.ok(exitFrame, `an exit frame was sent before the stream closed:\n${text}`);
  const data = JSON.parse(exitFrame.split("\n").find((l) => l.startsWith("data:")).slice(5));
  assert.equal(data.interrupted, true);
  assert.equal(data.retryable, true);
  assert.equal(data.reason, EXEC_INTERRUPTED_ERROR);
  assert.equal(data.exit_code, null, "not a fake exit status");
  assert.match(data.error, /^runtime_restarting: /);
  assert.equal(cancelled, false, "the user's command keeps running in the sandbox");
  assert.equal(interruptRunningExecs(), 0, "idempotent");
  // A late real exit from the (dying) handle does not re-open or double-finalize.
  handle.emit("exit", { code: 0 });
});

test("boot refuses an on|off switch that is neither", async () => {
  assert.throws(
    () => assertSwitchesValid({ adoptOnBootError: 'SANDBOX_ADOPT_ON_BOOT="1" must be "on" or "off"' }),
    /SANDBOX_ADOPT_ON_BOOT="1" must be "on" or "off"/,
  );
  assert.doesNotThrow(() => assertSwitchesValid({ adoptOnStart: true, adoptOnBootSource: "default", adoptWaitMs: 30_000 }));
  // SANDBOX_ADOPT_POLICY_GRACE_MINUTES=abc must refuse boot too, not quietly become 30.
  const { parseMinutes } = await import("../config.mjs");
  assert.throws(
    () => assertSwitchesValid({ adoptPolicyGraceError: parseMinutes({ SANDBOX_ADOPT_POLICY_GRACE_MINUTES: "abc" }, "SANDBOX_ADOPT_POLICY_GRACE_MINUTES", 30).error }),
    (err) => err?.code === "config_error" && /SANDBOX_ADOPT_POLICY_GRACE_MINUTES/.test(err.message),
  );
});

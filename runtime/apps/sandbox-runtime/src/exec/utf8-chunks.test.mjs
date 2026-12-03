/**
 * A multi-byte character cut across two output chunks must reach the caller
 * whole. Found by the cac-client e2e: `é` split over two chunks came out as
 * two U+FFFD, because each chunk was decoded on its own.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { registerExec } from "./streams.mjs";
import { registerLongLivedProcess } from "./processManager.mjs";
import { chunkDecoder } from "./utf8-chunks.mjs";

const TEXT = "héllo 你好 🌍\n";
const BYTES = Buffer.from(TEXT, "utf8");

/** Every two-way split of the bytes, the second half sent after the first. */
function* splits() {
  for (let i = 1; i < BYTES.length; i += 1) yield [BYTES.subarray(0, i), BYTES.subarray(i)];
}

test("the decoder joins characters split across chunks, at every boundary", () => {
  for (const [a, b] of splits()) {
    const d = chunkDecoder();
    assert.equal(d.write(a) + d.write(b) + d.end(), TEXT);
  }
  const d = chunkDecoder();
  assert.equal(d.write(BYTES.subarray(0, 2)), "h", "an incomplete character is held back");
  assert.equal(d.end(), "�", "and flushed (as U+FFFD) only at the end");
});

test("exec stream: stdout and stderr split mid-character come out whole", () => {
  let n = 0;
  for (const [a, b] of splits()) {
    const handle = new EventEmitter();
    handle.execId = `exec-utf8-${n += 1}`;
    const entry = registerExec({ sandboxId: "sbx-utf8", handle, kind: "bash", command: "x", timeoutMs: 1000 });
    handle.emit("stdout", a);
    handle.emit("stdout", b);
    handle.emit("stderr", a);
    handle.emit("stderr", b);
    handle.emit("exit", { code: 0 });
    const text = (type) => entry.ring.events.filter((e) => e.type === type).map((e) => e.data).join("");
    assert.equal(text("stdout"), TEXT);
    assert.equal(text("stderr"), TEXT);
    assert.equal(entry.ring.events.at(-1).type, "exit");
  }
});

test("exec stream: an incomplete character left at exit is flushed before the exit event", () => {
  const handle = new EventEmitter();
  handle.execId = "exec-utf8-tail";
  const entry = registerExec({ sandboxId: "sbx-utf8", handle, kind: "bash", command: "x", timeoutMs: 1000 });
  handle.emit("stdout", Buffer.from([0x68, 0xe4, 0xbd])); // "h" + 2 of 3 bytes of 你
  handle.emit("exit", { code: 0 });
  assert.deepEqual(entry.ring.events.map((e) => [e.type, e.data ?? null]), [["stdout", "h"], ["stdout", "�"], ["exit", null]]);
});

test("long-lived process stream: same", async () => {
  const [a, b] = [BYTES.subarray(0, 2), BYTES.subarray(2)];
  const handle = new EventEmitter();
  handle.processHandle = "lproc-utf8";
  registerLongLivedProcess({ sandboxId: "sbx-utf8-p", handle, command: "cat", args: [] });
  handle.emit("stdout", a);
  handle.emit("stdout", b);
  const res = {
    chunks: [], writableEnded: false,
    writeHead() {}, flushHeaders() {}, on() {},
    write(s) { this.chunks.push(s); return true; }, end() { this.writableEnded = true; },
  };
  const { attachProcess } = await import("./processManager.mjs");
  attachProcess("sbx-utf8-p", "lproc-utf8", res);
  const data = res.chunks.join("").split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6))).filter((e) => e.type === "stdout").map((e) => e.data).join("");
  assert.equal(data, TEXT);
  handle.emit("exit", { code: 0 });
});

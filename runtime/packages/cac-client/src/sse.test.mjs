import test from "node:test";
import assert from "node:assert/strict";

import { parseSse } from "./sse.mjs";
import { createCacClient, CacError } from "./index.mjs";

const te = new TextEncoder();
async function* chunks(parts) {
  for (const p of parts) yield typeof p === "string" ? te.encode(p) : p;
}
const collect = async (parts) => {
  const out = [];
  for await (const ev of parseSse(chunks(parts))) out.push(ev);
  return out;
};
/** Every way to cut `text` in two, as bytes: the parser must not care where the network split it. */
function everySplit(text) {
  const bytes = te.encode(text);
  const out = [];
  for (let i = 0; i <= bytes.length; i += 1) out.push([bytes.slice(0, i), bytes.slice(i)]);
  return out;
}

test("one event, several data lines joined with a newline, event and id kept", async () => {
  assert.deepEqual(await collect(["id: 7\nevent: stdout\ndata: line one\ndata: line two\n\n"]),
    [{ event: "stdout", data: "line one\nline two", id: "7" }]);
});

test("a chunk boundary inside a UTF-8 character, anywhere", async () => {
  const text = 'data: {"data":"你好，世界 🌍"}\n\n';
  for (const parts of everySplit(text)) {
    assert.deepEqual(await collect(parts), [{ event: "message", data: '{"data":"你好，世界 🌍"}', id: null }]);
  }
});

test("a chunk boundary inside a line, and CR / LF / CRLF line ends split anywhere", async () => {
  for (const nl of ["\n", "\r\n", "\r"]) {
    const text = `event: exit${nl}data: {"exit_code":0}${nl}${nl}`;
    for (const parts of everySplit(text)) {
      assert.deepEqual(await collect(parts), [{ event: "exit", data: '{"exit_code":0}', id: null }], JSON.stringify(nl));
    }
  }
  // Byte by byte, the worst case for every boundary at once.
  const text = "data: a\r\ndata: b\r\n\r\n: ping\r\n\r\ndata: c\n\n";
  assert.deepEqual((await collect([...te.encode(text)].map((b) => new Uint8Array([b])))).map((e) => e.data), ["a\nb", "c"]);
});

test("comments and heartbeats are not events; a field without a space after the colon still counts", async () => {
  assert.deepEqual(await collect([":keepalive\n\n: ping\n\n: ready\n\ndata:x\n\n"]), [{ event: "message", data: "x", id: null }]);
});

test("a BOM is dropped; an event the stream ended in the middle of is dropped", async () => {
  assert.deepEqual(await collect(["﻿data: first\n\n", "data: half"]), [{ event: "message", data: "first", id: null }]);
});

test("the id persists across events until changed", async () => {
  const evs = await collect(["id: 1\ndata: a\n\ndata: b\n\nid: 2\ndata: c\n\n"]);
  assert.deepEqual(evs.map((e) => e.id), ["1", "1", "2"]);
});

/** A fetch that answers the exec POST and then streams `sse` for the stream GET. */
function fakeFetch(sse) {
  return async (url, init) => {
    if (init.method === "POST") return new Response(JSON.stringify({ exec_id: "e1", status: "running" }), { status: 202 });
    return new Response(new ReadableStream({
      start(controller) { for (const s of sse) controller.enqueue(te.encode(s)); controller.close(); },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

test("exec: result() collects stdout/stderr/exit", async () => {
  const cac = createCacClient({ baseUrl: "http://cac.test", key: "k", fetch: fakeFetch([
    'event: stdout\ndata: {"type":"stdout","data":"he"}\n\n', 'event: stdout\ndata: {"type":"stdout","data":"llo\\n"}\n\n',
    'event: stderr\ndata: {"type":"stderr","data":"warn"}\n\n', ":keepalive\n\n",
    'event: exit\ndata: {"type":"exit","exit_code":3,"signal":null,"error":null}\n\n',
  ]) });
  const run = await cac.forUser("u").exec("s", { command: "x" });
  assert.deepEqual(await run.result(), { stdout: "hello\n", stderr: "warn", exitCode: 3, signal: null, error: null });
});

test("exec: a stream that ends without an exit event is an error, not a success", async () => {
  const cac = createCacClient({ baseUrl: "http://cac.test", key: "k", fetch: fakeFetch(['event: stdout\ndata: {"type":"stdout","data":"partial"}\n\n']) });
  const run = await cac.forUser("u").exec("s", { command: "x" });
  await assert.rejects(run.result(), (e) => e instanceof CacError && e.code === "stream_ended_without_exit");
});

test("exec: iterating the events and then asking for the result gives both", async () => {
  const cac = createCacClient({ baseUrl: "http://cac.test", key: "k", fetch: fakeFetch([
    'event: stdout\ndata: {"type":"stdout","data":"x"}\n\n', 'event: exit\ndata: {"type":"exit","exit_code":0}\n\n',
  ]) });
  const run = await cac.forUser("u").exec("s", { command: "x" });
  const seen = [];
  for await (const ev of run.events) seen.push(ev.event);
  assert.deepEqual(seen, ["stdout", "exit"]);
  assert.equal((await run.result()).stdout, "x");
  await assert.rejects(async () => { for await (const _ of run.events) { /* again */ } }, (e) => e.code === "stream_consumed");
});

test("a non-JSON error still becomes a CacError with the status", async () => {
  const cac = createCacClient({ baseUrl: "http://cac.test", key: "k", fetch: async () => new Response("bad gateway", { status: 502, headers: { "x-request-id": "r1" } }) });
  await assert.rejects(cac.capabilities(), (e) => e instanceof CacError && e.status === 502 && e.code === "http_502" && e.requestId === "r1");
});

test("refuses to be constructed where a DOM exists (a key must never reach a browser)", () => {
  globalThis.document = {};
  try {
    assert.throws(() => createCacClient({ baseUrl: "http://cac.test", key: "k" }), /server-side only/);
  } finally {
    delete globalThis.document;
  }
});

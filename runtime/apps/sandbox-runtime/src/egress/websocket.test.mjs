/**
 * egress/websocket.mjs against raw bytes: what a hostile or broken client can
 * put on the wire. The well-behaved path is exercised by a real client (Node's
 * WebSocket) in proxy.e2e.test.mjs.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";

import { acceptWebSocket, handshakeProblem } from "./websocket.mjs";

const MAX = 1024;
const events = [];
const server = http.createServer();
server.on("upgrade", (req, socket, head) => {
  const problem = handshakeProblem(req);
  if (problem) { socket.end(`HTTP/1.1 400 Bad Request\r\n\r\n${problem}`); return; }
  const ws = acceptWebSocket(req, socket, head, { maxMessageBytes: MAX });
  ws.on("message", (m) => { events.push(["message", m]); ws.send(Buffer.concat([Buffer.from("echo:"), m])); });
  ws.on("close", (code) => events.push(["close", code]));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
after(() => server.close());

/** A client frame: masked unless told otherwise. */
function frame(op, payload, { fin = true, mask = true, rsv = 0 } = {}) {
  const p = Buffer.from(payload);
  const len = p.length;
  const head = [((fin ? 0x80 : 0) | rsv | op)];
  if (len < 126) head.push((mask ? 0x80 : 0) | len);
  else if (len < 65536) head.push((mask ? 0x80 : 0) | 126, len >> 8, len & 0xff);
  else { head.push((mask ? 0x80 : 0) | 127); const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); head.push(...b); }
  if (!mask) return Buffer.concat([Buffer.from(head), p]);
  const key = crypto.randomBytes(4);
  const body = Buffer.from(p.map((x, i) => x ^ key[i & 3]));
  return Buffer.concat([Buffer.from(head), key, body]);
}

/** Connect, handshake, and collect the server's frames (unmasked) as { op, payload }. */
async function open(headers = {}) {
  const sock = net.connect(port, "127.0.0.1");
  await new Promise((r) => sock.once("connect", r));
  const key = crypto.randomBytes(16).toString("base64");
  const hdrs = { Host: "x", Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13", ...headers };
  sock.write(`GET / HTTP/1.1\r\n${Object.entries(hdrs).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
  let buf = Buffer.alloc(0);
  const frames = [];
  let status = null;
  let accept = null;
  let ended = false;
  sock.on("data", (c) => {
    buf = Buffer.concat([buf, c]);
    if (status === null) {
      const i = buf.indexOf("\r\n\r\n");
      if (i < 0) return;
      const head = buf.subarray(0, i).toString();
      status = Number(head.split(" ")[1]);
      accept = /Sec-WebSocket-Accept: (\S+)/i.exec(head)?.[1] ?? null;
      buf = buf.subarray(i + 4);
    }
    while (buf.length >= 2) {
      let len = buf[1] & 0x7f; let pos = 2;
      if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); pos = 4; }
      if (buf.length < pos + len) break;
      frames.push({ op: buf[0] & 0x0f, payload: buf.subarray(pos, pos + len) });
      buf = buf.subarray(pos + len);
    }
  });
  sock.on("close", () => { ended = true; });
  const until = async (pred, ms = 2000) => {
    const t0 = Date.now();
    while (!pred()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 5)); }
  };
  await until(() => status !== null);
  return { sock, frames, status: () => status, accept, key, until, ended: () => ended };
}

const closeCode = (c) => c.frames.find((f) => f.op === 0x8)?.payload.readUInt16BE(0);

test("handshake: the RFC 6455 accept value; a request that is not an upgrade is refused", async () => {
  const c = await open();
  assert.equal(c.status(), 101);
  assert.equal(c.accept, crypto.createHash("sha1").update(`${c.key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64"));
  c.sock.destroy();
  const bad = await open({ "Sec-WebSocket-Version": "8" });
  assert.equal(bad.status(), 400);
  bad.sock.destroy();
});

test("a masked binary message arrives, even one byte per packet, and so does a fragmented one; ping gets pong", async () => {
  const c = await open();
  for (const b of frame(0x2, "hello")) { c.sock.write(Buffer.from([b])); await new Promise((r) => setImmediate(r)); }
  c.sock.write(Buffer.concat([frame(0x2, "ab", { fin: false }), frame(0x9, "p"), frame(0x0, "cd")]));
  await c.until(() => c.frames.filter((f) => f.op === 0x2).length === 2);
  assert.deepEqual(c.frames.filter((f) => f.op === 0x2).map((f) => f.payload.toString()), ["echo:hello", "echo:abcd"]);
  assert.deepEqual(c.frames.filter((f) => f.op === 0xa).map((f) => f.payload.toString()), ["p"]);
  c.sock.write(frame(0x8, Buffer.from([0x03, 0xe8])));
  await c.until(() => c.ended());
});

for (const [name, bytes, code] of [
  ["an unmasked frame", () => frame(0x2, "x", { mask: false }), 1002],
  ["reserved bits (no extension was negotiated)", () => frame(0x2, "x", { rsv: 0x40 }), 1002],
  ["a text message (Wisp is binary)", () => frame(0x1, "x"), 1003],
  ["a single frame over the limit", () => frame(0x2, Buffer.alloc(MAX + 1)), 1009],
  ["fragments that add up over the limit", () => Buffer.concat([frame(0x2, Buffer.alloc(MAX), { fin: false }), frame(0x0, Buffer.alloc(1))]), 1009],
  ["a control frame longer than 125 bytes", () => frame(0x9, Buffer.alloc(126)), 1002],
  ["a continuation with no message", () => frame(0x0, "x"), 1002],
  ["an unknown opcode", () => frame(0x3, "x"), 1002],
]) {
  test(`refused with close ${code}: ${name}`, async () => {
    const before = events.filter((e) => e[0] === "message").length;
    const c = await open();
    c.sock.write(bytes());
    await c.until(() => closeCode(c) !== undefined);
    assert.equal(closeCode(c), code);
    assert.equal(events.filter((e) => e[0] === "message").length, before, "nothing was delivered");
    c.sock.destroy();
  });
}

test("a declared 64-bit length over the limit is refused from the header alone", async () => {
  const c = await open();
  const head = Buffer.from([0x82, 0x80 | 127, 0, 0, 0, 1, 0, 0, 0, 0]); // 2^32 bytes announced
  c.sock.write(head);
  await c.until(() => closeCode(c) !== undefined);
  assert.equal(closeCode(c), 1009);
  c.sock.destroy();
});

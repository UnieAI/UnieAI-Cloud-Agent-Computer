/**
 * egress/websocket.mjs — the server side of RFC 6455, just enough for Wisp.
 *
 * Why not the `ws` package: this repo has no WebSocket dependency, the proxy
 * needs exactly one thing from it (binary messages with hard size limits and
 * real backpressure on the underlying socket), and owning the framing means
 * the limits are enforced BEFORE bytes are buffered, not after a library has
 * assembled a message. What is deliberately absent: extensions (no
 * permessage-deflate: compression of attacker-chosen data is a memory and CPU
 * lever, and Wisp payloads are mostly TLS anyway), text messages (refused, Wisp
 * is binary), client-side framing.
 *
 *   const ws = acceptWebSocket(req, socket, head, { maxMessageBytes, protocol });
 *   ws.on("message", (buf) => …); ws.on("close", (code, reason) => …); ws.on("drain", …)
 *   ws.send(buf) → false when the socket's buffer is full (wait for "drain")
 *   ws.pauseReading() / ws.resumeReading()   — backpressure towards the client
 *   ws.close(code, reason)
 */
import crypto from "node:crypto";
import { EventEmitter } from "node:events";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

/** How long a close handshake may take before the socket is cut. */
const CLOSE_GRACE_MS = 2_000;

export const WS_CLOSE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED: 1003,
  POLICY: 1008,
  TOO_BIG: 1009,
  INTERNAL: 1011,
});

/** Is this an RFC 6455 upgrade request we can answer? Returns a reason string when not. */
export function handshakeProblem(req) {
  if (req.method !== "GET") return "method_not_get";
  const upgrade = String(req.headers.upgrade || "").toLowerCase();
  if (upgrade !== "websocket") return "not_websocket";
  const connection = String(req.headers.connection || "").toLowerCase().split(",").map((s) => s.trim());
  if (!connection.includes("upgrade")) return "connection_not_upgrade";
  if (String(req.headers["sec-websocket-version"] || "") !== "13") return "unsupported_version";
  const key = String(req.headers["sec-websocket-key"] || "");
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key)) return "bad_key";
  return null;
}

/** Answer a refused upgrade with a plain HTTP response and close. Browsers cannot read it; logs and CLI clients can. */
export function refuseUpgrade(socket, status, code, message, extraHeaders = {}) {
  if (socket.destroyed) return;
  const body = JSON.stringify({ error: { code, message, status } });
  const reason = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 426: "Upgrade Required", 429: "Too Many Requests", 501: "Not Implemented", 503: "Service Unavailable" }[status] || "Error";
  const head = [
    `HTTP/1.1 ${status} ${reason}`,
    "content-type: application/json; charset=utf-8",
    `content-length: ${Buffer.byteLength(body)}`,
    "connection: close",
    ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
  ];
  try {
    socket.end(`${head.join("\r\n")}\r\n\r\n${body}`);
  } catch { /* gone */ }
  setTimeout(() => { try { socket.destroy(); } catch { /* gone */ } }, 1_000).unref?.();
}

class ServerWebSocket extends EventEmitter {
  constructor(socket, { maxMessageBytes }) {
    super();
    this.socket = socket;
    this.maxMessageBytes = maxMessageBytes;
    this.buffered = [];        // received, not yet parsed
    this.bufferedBytes = 0;
    this.fragments = null;     // the message being assembled: { op, parts, bytes }
    this.closed = false;       // "close" emitted
    this.closeSent = false;
    this.readPaused = false;
    this.broken = false;       // a protocol violation was seen: every later byte is dropped
    this.need = 0;             // bytes the frame at the head of `buffered` needs before it can be parsed
    socket.setNoDelay?.(true);
    socket.on("data", (chunk) => this.#onData(chunk));
    socket.on("drain", () => this.emit("drain"));
    socket.on("error", () => this.#finish(1006, "socket_error"));
    socket.on("close", () => this.#finish(1006, "socket_closed"));
  }

  /** Bytes queued in the socket that the kernel has not taken yet. */
  get bufferedAmount() {
    return this.socket.writableLength;
  }

  get needsDrain() {
    return this.socket.writableNeedDrain === true;
  }

  send(payload) {
    if (this.closeSent || this.socket.destroyed) return false;
    return this.#writeFrame(OP.BINARY, payload);
  }

  pauseReading() {
    if (!this.readPaused) {
      this.readPaused = true;
      this.socket.pause();
    }
  }

  resumeReading() {
    if (this.readPaused) {
      this.readPaused = false;
      this.socket.resume();
    }
  }

  /** Start the close handshake; the socket is cut after CLOSE_GRACE_MS if the peer does not answer. */
  close(code = WS_CLOSE.NORMAL, reason = "") {
    if (this.closeSent || this.socket.destroyed) {
      this.#finish(code, reason);
      return;
    }
    const r = Buffer.from(String(reason).slice(0, 120), "utf8");
    const body = Buffer.allocUnsafe(2 + r.length);
    body.writeUInt16BE(code, 0);
    r.copy(body, 2);
    this.#writeFrame(OP.CLOSE, body);
    this.closeSent = true;
    this.resumeReading(); // read the peer's CLOSE answer
    setTimeout(() => this.terminate(), CLOSE_GRACE_MS).unref?.();
    this.#finish(code, reason);
  }

  /** Cut the connection now. */
  terminate() {
    try { this.socket.destroy(); } catch { /* gone */ }
    this.#finish(1006, "terminated");
  }

  #finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code, reason);
  }

  #writeFrame(opcode, payload) {
    const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    let head;
    if (p.length < 126) {
      head = Buffer.from([0x80 | opcode, p.length]);
    } else if (p.length < 65_536) {
      head = Buffer.allocUnsafe(4);
      head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(p.length, 2);
    } else {
      head = Buffer.allocUnsafe(10);
      head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(p.length), 2);
    }
    try {
      this.socket.cork();
      this.socket.write(head);
      const ok = this.socket.write(p);
      process.nextTick(() => this.socket.uncork());
      return ok;
    } catch {
      return false;
    }
  }

  #protocolError(code, reason) {
    this.broken = true;
    this.close(code, reason);
    // Stop parsing anything after a violation.
    this.buffered = [];
    this.bufferedBytes = 0;
  }

  #onData(chunk) {
    if (this.broken) return;
    this.buffered.push(chunk);
    this.bufferedBytes += chunk.length;
    // A frame header is at most 14 bytes; anything above one frame plus a
    // header that is still unparsed means a frame larger than allowed is
    // being sent — refuse instead of buffering it.
    if (this.bufferedBytes > this.maxMessageBytes + 14 + 65_536) {
      this.#protocolError(WS_CLOSE.TOO_BIG, "message too big");
      return;
    }
    // Concatenate only once the frame at the head is complete: a peer sending
    // a large frame one byte per packet must not cost a copy per byte.
    if (this.bufferedBytes < this.need) return;
    this.need = 0;
    let buf = this.buffered.length === 1 ? this.buffered[0] : Buffer.concat(this.buffered);
    let off = 0;
    while (buf.length - off >= 2) {
      const b0 = buf[off];
      const b1 = buf[off + 1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let pos = off + 2;
      if (rsv) return this.#protocolError(WS_CLOSE.PROTOCOL_ERROR, "reserved bits set");
      if (!masked) return this.#protocolError(WS_CLOSE.PROTOCOL_ERROR, "client frames must be masked");
      if (len === 126) {
        if (buf.length - pos < 2) break;
        len = buf.readUInt16BE(pos);
        pos += 2;
      } else if (len === 127) {
        if (buf.length - pos < 8) break;
        const big = buf.readBigUInt64BE(pos);
        if (big > BigInt(this.maxMessageBytes)) return this.#protocolError(WS_CLOSE.TOO_BIG, "message too big");
        len = Number(big);
        pos += 8;
      }
      const control = op >= 0x8;
      if (control && (!fin || len > 125)) return this.#protocolError(WS_CLOSE.PROTOCOL_ERROR, "bad control frame");
      if (!control) {
        const sofar = this.fragments ? this.fragments.bytes : 0;
        if (sofar + len > this.maxMessageBytes) return this.#protocolError(WS_CLOSE.TOO_BIG, "message too big");
      }
      if (buf.length - pos < 4 + len) {
        this.need = (pos - off) + 4 + len;
        break;
      }
      const mask = buf.subarray(pos, pos + 4);
      pos += 4;
      const payload = Buffer.from(buf.subarray(pos, pos + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      off = pos + len;

      if (control) {
        if (op === OP.CLOSE) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          if (!this.closeSent) {
            // Echo the close, then end.
            this.#writeFrame(OP.CLOSE, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0));
            this.closeSent = true;
          }
          try { this.socket.end(); } catch { /* gone */ }
          this.#finish(code, "peer_closed");
          this.buffered = [];
          this.bufferedBytes = 0;
          return;
        }
        if (op === OP.PING) { if (!this.closeSent) this.#writeFrame(OP.PONG, payload); continue; }
        if (op === OP.PONG) continue;
        return this.#protocolError(WS_CLOSE.PROTOCOL_ERROR, "unknown control opcode");
      }

      if (op === OP.CONT) {
        if (!this.fragments) return this.#protocolError(WS_CLOSE.PROTOCOL_ERROR, "continuation without a message");
        this.fragments.parts.push(payload);
        this.fragments.bytes += payload.length;
      } else if (op === OP.TEXT || op === OP.BINARY) {
        if (this.fragments) return this.#protocolError(WS_CLOSE.PROTOCOL_ERROR, "new message inside a fragmented one");
        this.fragments = { op, parts: [payload], bytes: payload.length };
      } else {
        return this.#protocolError(WS_CLOSE.PROTOCOL_ERROR, "unknown opcode");
      }
      if (fin) {
        const { op: mop, parts } = this.fragments;
        this.fragments = null;
        if (mop === OP.TEXT) return this.#protocolError(WS_CLOSE.UNSUPPORTED, "text messages are not accepted");
        if (!this.closeSent) this.emit("message", parts.length === 1 ? parts[0] : Buffer.concat(parts));
        if (this.closed) return;
      }
    }
    const rest = buf.subarray(off);
    this.buffered = rest.length ? [Buffer.from(rest)] : [];
    this.bufferedBytes = rest.length;
  }
}

/**
 * Complete the handshake on an upgraded socket and return the connection.
 * The caller has already checked `handshakeProblem(req)` and decided to accept.
 * `protocol`, when given, is echoed in Sec-WebSocket-Protocol (it must be one
 * the client offered).
 */
export function acceptWebSocket(req, socket, head, { maxMessageBytes, protocol = null }) {
  const accept = crypto.createHash("sha1").update(`${req.headers["sec-websocket-key"]}${GUID}`).digest("base64");
  const lines = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  if (protocol) lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  // Bytes the client sent right behind its request belong to the first frame.
  if (head && head.length) socket.unshift(head);
  return new ServerWebSocket(socket, { maxMessageBytes });
}

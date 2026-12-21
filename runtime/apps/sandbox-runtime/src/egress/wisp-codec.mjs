/**
 * egress/wisp-codec.mjs — Wisp v1 packets (https://github.com/MercuryWorkshop/wisp-protocol,
 * protocol.md, document version 1.2). Pure: bytes in, objects out, and back.
 *
 * Every packet is one WebSocket binary message:
 *
 *   u8  type        0x01 CONNECT · 0x02 DATA · 0x03 CONTINUE · 0x04 CLOSE
 *   u32 stream_id   little-endian; 0 is the connection itself (the initial CONTINUE)
 *   ... payload
 *
 *   CONNECT  u8 stream_type (0x01 TCP, 0x02 UDP) · u16 port (LE) · hostname (UTF-8, the rest)
 *   DATA     the bytes, as is
 *   CONTINUE u32 buffer_remaining (LE): how many more DATA PACKETS the server will take
 *   CLOSE    u8 reason
 *
 * Wisp v2 adds an INFO packet (0x05) that a v2 server sends first; a v2 client
 * that gets a CONTINUE on stream 0 instead talks v1. This server speaks v1 only.
 */

export const PACKET = Object.freeze({ CONNECT: 0x01, DATA: 0x02, CONTINUE: 0x03, CLOSE: 0x04, INFO: 0x05 });
export const STREAM_TYPE = Object.freeze({ TCP: 0x01, UDP: 0x02 });

/** CLOSE reasons (informational for the peer; the stream closes whatever the reason). */
export const CLOSE_REASON = Object.freeze({
  UNKNOWN: 0x01,
  VOLUNTARY: 0x02,          // normal closure
  NETWORK_ERROR: 0x03,
  INVALID_INFO: 0x41,       // bad CONNECT: no host, port 0, malformed
  UNREACHABLE: 0x42,        // the name does not resolve / no route
  CONNECT_TIMEOUT: 0x43,
  CONNECTION_REFUSED: 0x44,
  TCP_TIMEOUT: 0x47,        // data transfer timed out
  BLOCKED: 0x48,            // refused by this proxy's policy
  THROTTLED: 0x49,          // a limit of this proxy
  CLIENT_ERROR: 0x81,       // client only
});

export const HEADER_BYTES = 5;
/** Longest hostname a CONNECT may carry (DNS: 253; an IPv6 literal is shorter). */
export const MAX_HOSTNAME_BYTES = 253;

export class WispProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = "WispProtocolError";
  }
}

function header(type, streamId, payloadLength) {
  if (!Number.isInteger(streamId) || streamId < 0 || streamId > 0xffffffff) throw new RangeError(`stream id ${streamId} is not a u32`);
  const b = Buffer.allocUnsafe(HEADER_BYTES + payloadLength);
  b[0] = type;
  b.writeUInt32LE(streamId, 1);
  return b;
}

export function encodeData(streamId, payload) {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const b = header(PACKET.DATA, streamId, p.length);
  p.copy(b, HEADER_BYTES);
  return b;
}

export function encodeContinue(streamId, bufferRemaining) {
  if (!Number.isInteger(bufferRemaining) || bufferRemaining < 0 || bufferRemaining > 0xffffffff) throw new RangeError("buffer_remaining is not a u32");
  const b = header(PACKET.CONTINUE, streamId, 4);
  b.writeUInt32LE(bufferRemaining, HEADER_BYTES);
  return b;
}

export function encodeClose(streamId, reason) {
  if (!Number.isInteger(reason) || reason < 0 || reason > 0xff) throw new RangeError("close reason is not a u8");
  const b = header(PACKET.CLOSE, streamId, 1);
  b[HEADER_BYTES] = reason;
  return b;
}

export function encodeConnect(streamId, { type = STREAM_TYPE.TCP, port, hostname }) {
  const host = Buffer.from(String(hostname), "utf8");
  const b = header(PACKET.CONNECT, streamId, 3 + host.length);
  b[HEADER_BYTES] = type;
  b.writeUInt16LE(port, HEADER_BYTES + 1);
  host.copy(b, HEADER_BYTES + 3);
  return b;
}

/**
 * One message → `{ type, streamId, ... }`. Throws WispProtocolError on a
 * message no conforming peer sends (too short, a CONNECT/CONTINUE/CLOSE with
 * the wrong payload size, a CONNECT hostname that is not UTF-8 or too long).
 * An unknown packet type comes back as `{ type, streamId, unknown: true }`:
 * the caller decides (the server ignores INFO and refuses the rest).
 *
 * `maxBytes` bounds the whole message; a larger one is refused before any
 * payload is looked at.
 */
export function decodePacket(buf, { maxBytes = Infinity } = {}) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length > maxBytes) throw new WispProtocolError(`packet of ${buf.length} bytes exceeds ${maxBytes}`);
  if (buf.length < HEADER_BYTES) throw new WispProtocolError(`packet of ${buf.length} bytes is shorter than the ${HEADER_BYTES}-byte header`);
  const type = buf[0];
  const streamId = buf.readUInt32LE(1);
  const body = buf.subarray(HEADER_BYTES);
  switch (type) {
    case PACKET.CONNECT: {
      if (body.length < 3) throw new WispProtocolError("CONNECT payload is shorter than 3 bytes");
      const hostBytes = body.subarray(3);
      if (hostBytes.length > MAX_HOSTNAME_BYTES) throw new WispProtocolError(`CONNECT hostname is longer than ${MAX_HOSTNAME_BYTES} bytes`);
      let hostname;
      try {
        hostname = new TextDecoder("utf-8", { fatal: true }).decode(hostBytes);
      } catch {
        throw new WispProtocolError("CONNECT hostname is not valid UTF-8");
      }
      return { type, streamId, streamType: body[0], port: body.readUInt16LE(1), hostname };
    }
    case PACKET.DATA:
      return { type, streamId, payload: body };
    case PACKET.CONTINUE:
      if (body.length !== 4) throw new WispProtocolError(`CONTINUE payload is ${body.length} bytes, not 4`);
      return { type, streamId, bufferRemaining: body.readUInt32LE(0) };
    case PACKET.CLOSE:
      if (body.length !== 1) throw new WispProtocolError(`CLOSE payload is ${body.length} bytes, not 1`);
      return { type, streamId, reason: body[0] };
    default:
      return { type, streamId, unknown: true, payload: body };
  }
}

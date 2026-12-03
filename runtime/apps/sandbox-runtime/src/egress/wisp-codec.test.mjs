import test from "node:test";
import assert from "node:assert/strict";

import {
  CLOSE_REASON, HEADER_BYTES, MAX_HOSTNAME_BYTES, PACKET, STREAM_TYPE, WispProtocolError,
  decodePacket, encodeClose, encodeConnect, encodeContinue, encodeData,
} from "./wisp-codec.mjs";

test("every packet type round-trips, little-endian on the wire", () => {
  const c = encodeConnect(0x01020304, { type: STREAM_TYPE.TCP, port: 443, hostname: "example.org" });
  assert.deepEqual([...c.subarray(0, 8)], [0x01, 0x04, 0x03, 0x02, 0x01, 0x01, 443 & 0xff, 443 >> 8]);
  assert.deepEqual(decodePacket(c), { type: PACKET.CONNECT, streamId: 0x01020304, streamType: STREAM_TYPE.TCP, port: 443, hostname: "example.org" });

  const payload = Buffer.from([0, 1, 2, 255]);
  const d = decodePacket(encodeData(7, payload));
  assert.equal(d.type, PACKET.DATA);
  assert.equal(d.streamId, 7);
  assert.deepEqual([...d.payload], [...payload]);
  assert.equal(decodePacket(encodeData(7, Buffer.alloc(0))).payload.length, 0, "an empty DATA is legal");

  const k = encodeContinue(0, 128);
  assert.deepEqual([...k], [0x03, 0, 0, 0, 0, 128, 0, 0, 0]);
  assert.deepEqual(decodePacket(k), { type: PACKET.CONTINUE, streamId: 0, bufferRemaining: 128 });

  assert.deepEqual(decodePacket(encodeClose(9, CLOSE_REASON.BLOCKED)), { type: PACKET.CLOSE, streamId: 9, reason: 0x48 });
  assert.equal(decodePacket(encodeConnect(1, { type: STREAM_TYPE.UDP, port: 53, hostname: "1.1.1.1" })).streamType, 0x02);
  assert.equal(decodePacket(encodeConnect(0xffffffff, { port: 1, hostname: "ü.example" })).hostname, "ü.example");
});

test("the close reasons are the spec's numbers", () => {
  assert.deepEqual(
    [CLOSE_REASON.UNKNOWN, CLOSE_REASON.VOLUNTARY, CLOSE_REASON.NETWORK_ERROR, CLOSE_REASON.INVALID_INFO, CLOSE_REASON.UNREACHABLE,
      CLOSE_REASON.CONNECT_TIMEOUT, CLOSE_REASON.CONNECTION_REFUSED, CLOSE_REASON.TCP_TIMEOUT, CLOSE_REASON.BLOCKED, CLOSE_REASON.THROTTLED, CLOSE_REASON.CLIENT_ERROR],
    [0x01, 0x02, 0x03, 0x41, 0x42, 0x43, 0x44, 0x47, 0x48, 0x49, 0x81],
  );
});

test("malformed packets are protocol errors, not guesses", () => {
  const bad = {
    "empty": Buffer.alloc(0),
    "shorter than the header": Buffer.from([0x02, 1, 0, 0]),
    "CONNECT without port": Buffer.from([0x01, 1, 0, 0, 0, 0x01, 0x50]),
    "CONTINUE of 3 bytes": Buffer.from([0x03, 1, 0, 0, 0, 1, 0, 0]),
    "CONTINUE of 5 bytes": Buffer.from([0x03, 1, 0, 0, 0, 1, 0, 0, 0, 0]),
    "CLOSE without reason": Buffer.from([0x04, 1, 0, 0, 0]),
    "CLOSE of 2 bytes": Buffer.from([0x04, 1, 0, 0, 0, 2, 2]),
    "CONNECT hostname not UTF-8": Buffer.concat([Buffer.from([0x01, 1, 0, 0, 0, 0x01, 80, 0]), Buffer.from([0xc3, 0x28])]),
    "CONNECT hostname too long": encodeConnect(1, { port: 80, hostname: "a".repeat(MAX_HOSTNAME_BYTES + 1) }),
  };
  for (const [name, buf] of Object.entries(bad)) {
    assert.throws(() => decodePacket(buf), WispProtocolError, name);
  }
  // The longest legal hostname still decodes.
  assert.equal(decodePacket(encodeConnect(1, { port: 80, hostname: "a".repeat(MAX_HOSTNAME_BYTES) })).hostname.length, MAX_HOSTNAME_BYTES);
});

test("an oversized packet is refused before its payload is read", () => {
  const big = encodeData(1, Buffer.alloc(70_000));
  assert.throws(() => decodePacket(big, { maxBytes: 65_536 + HEADER_BYTES }), (e) => e instanceof WispProtocolError && /exceeds/.test(e.message));
  assert.equal(decodePacket(encodeData(1, Buffer.alloc(65_536)), { maxBytes: 65_536 + HEADER_BYTES }).payload.length, 65_536);
});

test("an unknown packet type is reported as unknown, for the server to decide", () => {
  const p = decodePacket(Buffer.from([0x05, 0, 0, 0, 0, 1, 2]));
  assert.equal(p.type, PACKET.INFO);
  assert.equal(p.unknown, true);
  assert.equal(decodePacket(Buffer.from([0x7f, 1, 0, 0, 0])).unknown, true);
});

test("encoders refuse values that do not fit their field", () => {
  assert.throws(() => encodeData(-1, Buffer.alloc(0)), RangeError);
  assert.throws(() => encodeData(2 ** 32, Buffer.alloc(0)), RangeError);
  assert.throws(() => encodeContinue(1, -1), RangeError);
  assert.throws(() => encodeClose(1, 256), RangeError);
});

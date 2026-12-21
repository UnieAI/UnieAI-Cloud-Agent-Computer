/**
 * Wisp flow control, upload direction, at the level of single packets.
 *
 * An EgressSession with a fake WebSocket and a fake TCP socket whose write
 * callbacks (= "this packet reached the kernel") the test releases by hand.
 * The e2e slow-reader test shows the effect over a real socket; it cannot pin
 * the two rules separately, because a real target that stops reading stops the
 * callbacks AND keeps packets unflushed at the same time. Here each rule has
 * its own assertion:
 *
 *   SAFETY   (maybeContinue: room = credit − unflushed) — a client that
 *            honours every CONTINUE never gets more than `credit` packets
 *            unflushed at the proxy.
 *   LIVENESS (writeUp's callback calls maybeContinue) — once everything is
 *            flushed, a client with no credit left is always given more.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { EgressSession } from "./proxy.mjs";
import { PACKET, decodePacket, encodeData } from "./wisp-codec.mjs";

const CREDIT = 4;

function harness() {
  const sent = [];
  const ws = Object.assign(new EventEmitter(), {
    send: (b) => { sent.push(decodePacket(b)); return true; },
    pauseReading() {}, resumeReading() {}, close() {},
  });
  const cfg = {
    streamBufferPackets: CREDIT, maxBytesUp: 1e15, maxBytesDown: 1e15, maxStreams: 8, maxSessionSec: 60, idleTimeoutSec: 60,
    connectTimeoutSec: 10, maxMessageBytes: 131_072, denyCidrs: [], denyPorts: [], origins: { any: true, list: [] },
  };
  const claims = { sub: "u", ns: "", cid: "legacy", pol: {}, lim: { streams: 8, up: 1e15, down: 1e15, life: 60, idle: 60 } };
  const session = new EgressSession({ ws, claims, cfg, userKey: "u", callerId: "legacy", origin: null });
  const st = session.newStream(1, "example.org", 443);
  const pending = []; // write callbacks not yet released = packets not flushed
  st.socket = { write: (_buf, cb) => { pending.push(cb); return true; }, destroy() {}, pause() {}, resume() {} };
  const client = { credit: CREDIT, seen: 0 };
  const continues = () => sent.filter((p) => p.type === PACKET.CONTINUE && p.streamId === 1);
  return {
    session, st, pending, client, continues,
    /** The client sends one DATA packet if it has credit. */
    send() {
      if (client.credit <= 0) return false;
      client.credit--;
      session.onData(decodePacket(encodeData(1, Buffer.from("x"))));
      return true;
    },
    /** Deliver new CONTINUEs to the client, as the real client does: credit = the value. */
    deliver() {
      const all = continues();
      for (; client.seen < all.length; client.seen++) client.credit = all[client.seen].bufferRemaining;
    },
    flush(i = 0) { pending.splice(i, 1)[0](); },
  };
}

test("nothing is granted for packets that have not reached the kernel", () => {
  const h = harness();
  for (let i = 0; i < CREDIT; i++) assert.equal(h.send(), true);
  assert.equal(h.continues().length, 0);
  assert.equal(h.send(), false, "the client is out of credit");
});

test("SAFETY: a CONTINUE grants only the room there is (credit − unflushed)", () => {
  const h = harness();
  for (let i = 0; i < CREDIT; i++) h.send();
  h.flush(); // one of four reached the kernel; three are still unflushed
  const [c] = h.continues();
  assert.ok(c, "one packet flushed with the client at 0 credit: a CONTINUE goes out");
  assert.equal(c.bufferRemaining, 1, "room for exactly one more packet, not a fresh full credit");
});

test("SAFETY: a client that honours every CONTINUE never has more than `credit` packets unflushed (random schedule)", () => {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const h = harness();
  let maxUnflushed = 0;
  for (let step = 0; step < 5000; step++) {
    h.deliver();
    if (rnd() < 0.55) h.send();
    else if (h.pending.length) h.flush(Math.floor(rnd() * h.pending.length));
    maxUnflushed = Math.max(maxUnflushed, h.pending.length);
    assert.ok(h.pending.length <= CREDIT, `step ${step}: ${h.pending.length} packets unflushed with a credit of ${CREDIT}`);
  }
  assert.equal(maxUnflushed, CREDIT, "the schedule did reach the limit");
});

test("LIVENESS: once everything is flushed, a client with no credit is always given more", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const h = harness();
  let checks = 0;
  for (let step = 0; step < 5000; step++) {
    h.deliver();
    if (rnd() < 0.5) h.send();
    else if (h.pending.length) h.flush(Math.floor(rnd() * h.pending.length));
    if (h.pending.length === 0) {
      h.deliver();
      assert.ok(h.client.credit > 0, `step ${step}: everything flushed, yet the client may send nothing`);
      checks++;
    }
  }
  assert.ok(checks > 100, `the all-flushed state was checked ${checks} times`);
});

import test from "node:test";
import assert from "node:assert/strict";

import { log } from "./log.mjs";

function capture(fn) {
  const lines = [];
  const orig = { log: console.log, error: console.error };
  console.log = (l) => lines.push(JSON.parse(l));
  console.error = (l) => lines.push(JSON.parse(l));
  try { fn(); } finally { console.log = orig.log; console.error = orig.error; }
  return lines;
}

// Written the way the mistake was: lifecycle-telemetry logged { sandboxId, event }
// and every such line carried event "start"/"close" instead of its own name.
test("a payload key named like the line's own fields cannot replace them", () => {
  const event = "start";
  const [line] = capture(() => log("warn", "lifecycle.rejected", { sandboxId: "s", event, level: "debug", ts: "x", service: "y" }));
  assert.equal(line.event, "lifecycle.rejected");
  assert.equal(line.level, "warn");
  assert.equal(line.service, "sandbox-runtime");
  assert.notEqual(line.ts, "x");
  assert.deepEqual(
    [line.payload_event, line.payload_level, line.payload_ts, line.payload_service, line.sandboxId],
    ["start", "debug", "x", "y", "s"],
  );
});

test("a line without collisions keeps its exact shape and key order", () => {
  const [line] = capture(() => log("info", "pool.allocated", { sandboxId: "a", userId: "u" }));
  assert.deepEqual(Object.keys(line), ["ts", "service", "level", "event", "sandboxId", "userId"]);
});

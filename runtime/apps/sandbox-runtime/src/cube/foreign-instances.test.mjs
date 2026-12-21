/**
 * Boot warning for sandboxes that belong to another instance on this dockerd
 * (cube/docker.mjs warnForeignInstanceSandboxes). The case it exists for: Rabi
 * switches to this code without SANDBOX_INSTANCE=copilot-v2, and its live
 * sandboxes (labelled copilot-v2) are neither adopted nor ever reaped.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { countSandboxesByInstance, warnForeignInstanceSandboxes, UNLABELED_INSTANCE } from "./docker.mjs";

// `docker ps --format '{{.ID}}\t{{.Label "unieai.instance"}}'`, as dockerCmd returns it (trimmed).
const PS = [
  "a1\tcac",
  "b2\tcopilot-v2",
  "c3\tcopilot-v2",
  "d4\tstaging",
  "e5", // no instance label; the trailing tab is gone after trim
  "f6\t",
].join("\n");

test("counts own and foreign sandboxes per instance label; unlabeled ones are named, not dropped", () => {
  assert.deepEqual(countSandboxesByInstance(PS, "cac"), { own: 1, foreign: { "copilot-v2": 2, staging: 1, [UNLABELED_INSTANCE]: 2 } });
  assert.deepEqual(countSandboxesByInstance(PS, "copilot-v2"), { own: 2, foreign: { cac: 1, staging: 1, [UNLABELED_INSTANCE]: 2 } });
  assert.deepEqual(countSandboxesByInstance("", "cac"), { own: 0, foreign: {} });
});

test("one warn line naming the foreign instances, and the docker command only lists", async () => {
  const logs = [];
  const calls = [];
  const counts = await warnForeignInstanceSandboxes({
    instance: "cac",
    dockerRunner: async (args) => { calls.push(args); return PS; },
    logger: (level, event, payload) => logs.push({ level, event, payload }),
  });
  assert.deepEqual(counts.foreign, { "copilot-v2": 2, staging: 1, [UNLABELED_INSTANCE]: 2 });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "warn");
  assert.equal(logs[0].event, "sandbox.foreign_instance_sandboxes");
  assert.equal(logs[0].payload.instance, "cac");
  assert.deepEqual(logs[0].payload.foreign, counts.foreign);
  assert.match(logs[0].payload.message, /SANDBOX_INSTANCE=/);
  // Read-only: one `docker ps`, filtered on the sandbox label, never rm/kill/stop.
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "ps");
  assert.ok(calls[0].includes("label=unieai.sandbox=1"));
  assert.ok(!calls.flat().some((a) => /^(rm|kill|stop)$/.test(a)));
});

test("nothing foreign: no warning", async () => {
  const logs = [];
  await warnForeignInstanceSandboxes({ instance: "cac", dockerRunner: async () => "a1\tcac\nb2\tcac", logger: (...a) => logs.push(a) });
  assert.equal(logs.length, 0);
});

test("docker unavailable: no throw, no warning, an info line", async () => {
  const logs = [];
  const r = await warnForeignInstanceSandboxes({
    instance: "cac",
    dockerRunner: async () => { throw new Error("Cannot connect to the Docker daemon"); },
    logger: (level, event) => logs.push({ level, event }),
  });
  assert.equal(r, null);
  assert.deepEqual(logs, [{ level: "info", event: "sandbox.foreign_instance_scan_skipped" }]);
});

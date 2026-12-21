/**
 * An invalid CAC_CALLERS must stop the boot. Before contract 1.1 the registry
 * was parsed on the first authenticated request; a typo booted fine and every
 * authenticated request then threw outside the handler's try, which answered
 * with an empty 200 and no error at all.
 *
 * The same registry is used here to force a throw BEFORE the handler's try
 * (verifyInternalToken calls loadCallers): such a request must get a real 500
 * error payload with its request id, never a 200.
 */
process.env.SANDBOX_MODE = "cube";
process.env.SANDBOX_PORT = "0";
process.env.SANDBOX_INTERNAL_TOKEN = "legacy-boot-test-token";
process.env.CAC_CALLERS = JSON.stringify([{ id: "studio", namespace: "studio", key_sha256: "a".repeat(64), limts: { max_sandboxes: 1 } }]);

import test, { after } from "node:test";
import assert from "node:assert/strict";

const { assertCallerRegistry, server, matchRoute } = await import("../server.mjs");
server.listen(0, "127.0.0.1");
const base = await new Promise((resolve) => {
  if (server.listening) return resolve(`http://127.0.0.1:${server.address().port}`);
  server.once("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
});
after(() => server.close());

test("a misspelt field in CAC_CALLERS is a boot error", () => {
  assert.throws(() => assertCallerRegistry(), /unknown field "limts"/);
});

test("a throw before the handler's try is a 500 error payload with the request id, not an empty 200", async () => {
  assert.ok(matchRoute("GET", "/v1/capabilities"), "the route exists: the failure is the throw, not a 404");
  const r = await fetch(`${base}/v1/capabilities`, { headers: { authorization: "Bearer legacy-boot-test-token", "x-request-id": "req-forced-throw" } });
  const body = await r.json();
  assert.equal(r.status, 500);
  assert.equal(r.headers.get("x-request-id"), "req-forced-throw");
  assert.deepEqual(
    { code: body.error.code, status: body.error.status, request_id: body.error.request_id, reason: body.error.details?.reason },
    { code: "internal_error", status: 500, request_id: "req-forced-throw", reason: "unhandled" },
  );
  assert.doesNotMatch(JSON.stringify(body), /limts/, "the internal error text is logged, not returned");
});

test("a request that does not throw is unchanged", async () => {
  const r = await fetch(`${base}/healthz`);
  assert.ok([200, 503].includes(r.status));
  assert.equal(typeof (await r.json()).ok, "boolean");
});

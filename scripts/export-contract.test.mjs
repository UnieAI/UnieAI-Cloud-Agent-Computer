/**
 * contract/routes.json is the route table as a contract. It is regenerated
 * here from the REAL table and compared with the committed file: changing a
 * route (or moving it on or off the caller allowlist) without regenerating
 * fails, so the change is made on purpose and reviewed as a contract change.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { ROUTES_JSON, currentManifestText } from "./export-contract.mjs";
import { pathTemplates, buildRouteManifest } from "../runtime/apps/sandbox-runtime/src/contract/routes.mjs";

test("contract/routes.json matches the route table", async () => {
  const expected = await currentManifestText();
  const committed = fs.existsSync(ROUTES_JSON) ? fs.readFileSync(ROUTES_JSON, "utf8") : "(missing)";
  assert.ok(
    committed === expected,
    "contract/routes.json is stale. Run `node scripts/export-contract.mjs`, review the diff as a contract change, "
      + "and bump CONTRACT_VERSION in runtime/apps/sandbox-runtime/src/contract/version.mjs if callers could notice "
      + "(minor for an addition, major for a removal or a change in meaning).",
  );
  const manifest = JSON.parse(committed);
  // The spread-in route modules are part of it, and the audiences are the ones the door enforces.
  const find = (method, path) => manifest.routes.find((r) => r.method === method && r.path === path);
  assert.equal(find("GET", "/healthz")?.audience, "public");
  assert.equal(find("GET", "/metrics")?.audience, "public");
  assert.equal(find("GET", "/v1/capabilities")?.audience, "caller");
  assert.equal(find("POST", "/v1/sandboxes/:id/exec")?.audience, "caller");
  assert.equal(find("GET", "/v1/relay/connect")?.audience, "operator", "relay routes are in (spread from relay/routes.mjs)");
  assert.equal(find("GET", "/v1/users/:userId/workspace/history/snapshots")?.audience, "caller", "history routes are in (spread from snapshot/history-routes.mjs)");
  assert.equal(find("GET", "/v1/pool/policy")?.audience, "operator");
  // Contract 1.2: tickets for callers, the Wisp WebSocket authenticated by the ticket alone.
  assert.equal(find("POST", "/v1/egress/tickets")?.audience, "caller");
  assert.equal(find("GET", "/v1/egress/wisp")?.audience, "public");
  assert.equal(find("DELETE", "/v1/egress/tickets/:jti")?.audience, "caller");
  assert.equal(manifest.contract, "1.3");
});

test("path templates: named groups become :params, an optional literal group expands", () => {
  assert.deepEqual(pathTemplates(/^\/v1\/sandboxes\/(?<id>[^/]+)\/exec\/(?<execId>[^/]+)\/stream\/?$/), ["/v1/sandboxes/:id/exec/:execId/stream"]);
  assert.deepEqual(pathTemplates(/^\/v1\/users\/(?<userId>[^/]+)\/workspace\/file(?:-conditional)?\/?$/),
    ["/v1/users/:userId/workspace/file", "/v1/users/:userId/workspace/file-conditional"]);
  assert.deepEqual(pathTemplates(/^\/healthz$/), ["/healthz"]);
});

test("a pattern the template cannot describe stops the export instead of being written down wrong", () => {
  for (const re of [/^\/v1\/(?:a|b)\/?$/, /^\/v1\/x\d+$/, /^\/v1\/(?<id>.+)$/, /^\/v1\/x.*$/, /\/v1\/unanchored/]) {
    assert.throws(() => pathTemplates(re), /cannot be described|anchored/, String(re));
  }
});

test("audience: public routes first, then the caller allowlist, else operator", () => {
  const m = buildRouteManifest([
    { method: "GET", pattern: /^\/open\/?$/, requiresAuth: false },
    { method: "GET", pattern: /^\/v1\/things\/(?<id>[^/]+)\/?$/, requiresAuth: true },
    { method: "POST", pattern: /^\/v1\/admin\/?$/, requiresAuth: true },
  ], { isNamespacedRoute: (p) => p.startsWith("/v1/things/"), service: "s", contract: "9.9" });
  assert.deepEqual(m.routes.map((r) => r.audience), ["public", "caller", "operator"]);
  assert.equal(m.contract, "9.9");
});

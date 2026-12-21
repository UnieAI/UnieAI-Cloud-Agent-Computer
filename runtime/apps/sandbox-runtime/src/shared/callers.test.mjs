import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import {
  assertLegacyIdentity, callerForToken, callerIdForEntry, callerOwnsEntry, isNamespacedRoute, loadCallers, matchCallerKey,
  namespaceBody, namespaceOfId, namespaceRequest, nsOwner, parseCallers, sha256Hex, stripNsId, stripResponse,
} from "./callers.mjs";

const KEY = "studio-test-key";
const callers = parseCallers(JSON.stringify([{ id: "studio", namespace: "studio", key_sha256: sha256Hex(KEY) }]));
const studio = callers[0];

test("a malformed registry refuses to load instead of booting with no callers", () => {
  assert.throws(() => parseCallers("{"), /not valid JSON/);
  assert.throws(() => parseCallers("{}"), /JSON array/);
  assert.throws(() => parseCallers(JSON.stringify([{ id: "s", namespace: "Studio", key_sha256: sha256Hex("k") }])), /namespace/);
  assert.throws(() => parseCallers(JSON.stringify([{ id: "s", namespace: "studio", key_sha256: "plaintext-key" }])), /64 hex/);
  const h = sha256Hex("k");
  assert.throws(() => parseCallers(JSON.stringify([{ id: "a", namespace: "aa", key_sha256: h }, { id: "b", namespace: "bb", key_sha256: h }])), /share one key/);
  assert.throws(() => parseCallers(JSON.stringify([{ id: "a", namespace: "aa", key_sha256: h }, { id: "b", namespace: "aa", key_sha256: sha256Hex("x") }])), /duplicate namespace/);
  assert.deepEqual(parseCallers(""), []);
});

test("a key resolves to its caller; anything else to null", () => {
  assert.equal(callerForToken(KEY, callers)?.id, "studio");
  assert.equal(callerForToken("nope", callers), null);
  assert.equal(callerForToken("", callers), null);
  assert.equal(callerForToken(KEY, []), null);
});

test("ids and owners round-trip through the namespace", () => {
  assert.equal(nsOwner(studio, "group:g1"), "group:studio--g1");
  assert.equal(nsOwner(studio, "u1"), "studio--u1");
  assert.equal(stripNsId(studio, "studio--u1"), "u1");
  assert.equal(stripNsId(studio, "group:studio--g1"), "group:g1");
  assert.equal(stripNsId(studio, "other"), "other");
  // An id that itself contains the separator stays unambiguous: only the leading prefix is the namespace.
  assert.equal(stripNsId(studio, "studio--a--b"), "a--b");
  assert.equal(namespaceOfId("group:studio--g1", callers), "studio");
  assert.equal(namespaceOfId("u1", callers), "");
});

test("the request door rewrites identity and drops app-only headers", () => {
  const req = { headers: { "x-sandbox-user-id": "u1", "x-workspace-owner": "org:o1", "x-sandbox-user-jwt": "x.y.z", "x-sandbox-admin": "1" } };
  const params = { userId: "u1", sessionId: "s1", id: "sbx" };
  namespaceRequest(req, params, studio);
  assert.deepEqual(params, { userId: "studio--u1", sessionId: "studio--s1", id: "sbx" });
  assert.equal(req.headers["x-sandbox-user-id"], "studio--u1");
  assert.equal(req.headers["x-workspace-owner"], "org:studio--o1");
  assert.equal(req.headers["x-sandbox-user-jwt"], undefined);
  assert.equal(req.headers["x-sandbox-admin"], undefined);
});

test("a body is namespaced; operator-only fields are refused", () => {
  assert.deepEqual(namespaceBody({ user_id: "u1", session_id: "s1", workspace_owner: "group:g", image: "x" }, studio),
    { user_id: "studio--u1", session_id: "studio--s1", workspace_owner: "group:studio--g", image: "x" });
  assert.throws(() => namespaceBody({ user_id: "u1", workspace_mount_path: "/etc" }, studio), (e) => e.status === 403 && e.details.reason === "caller_field_forbidden");
  assert.throws(() => namespaceBody({ user_id: "u1", machine: { id: "m", kind: "local" } }, studio), (e) => e.status === 403);
});

test("the shared token may not name an id inside a caller namespace", () => {
  const ok = { req: { headers: { "x-sandbox-user-id": "u1" } }, params: { userId: "u1" } };
  assert.doesNotThrow(() => assertLegacyIdentity(ok, callers));
  for (const probe of [
    { req: { headers: { "x-sandbox-user-id": "studio--u1" } }, params: {} },
    { req: { headers: {} }, params: { userId: "studio--u1" } },
    { req: { headers: { "x-workspace-owner": "group:studio--g" } }, params: {} },
    { req: { headers: {} }, params: {}, body: { user_id: "studio--u1" } },
  ]) {
    assert.throws(() => assertLegacyIdentity(probe, callers), (e) => e.status === 403 && e.details.reason === "namespaced_id_from_legacy_caller");
  }
  // With no callers configured nothing is reserved: copilot-v2's ids are never refused.
  assert.doesNotThrow(() => assertLegacyIdentity({ req: { headers: { "x-sandbox-user-id": "studio--u1" } }, params: {} }, []));
});

test("an entry belongs to the namespace its user id carries", () => {
  assert.equal(callerOwnsEntry(studio, { userId: "studio--u1" }, callers), true);
  assert.equal(callerOwnsEntry(studio, { userId: "u1" }, callers), false);
  assert.equal(callerOwnsEntry(null, { userId: "u1" }, callers), true);
  assert.equal(callerOwnsEntry(null, { userId: "studio--u1" }, callers), false);
  assert.equal(callerOwnsEntry(null, { userId: null }, callers), true);
});

test("responses lose the prefix everywhere, including nested lists", () => {
  assert.deepEqual(stripResponse({ items: [{ user_id: "studio--u1", session_id: "studio--s", sandbox_id: "studio--keep" }], owner: "group:studio--g" }, studio),
    { items: [{ user_id: "u1", session_id: "s", sandbox_id: "studio--keep" }], owner: "group:g" });
});

// ── contract 1.1: keys, limits, runtimes, webhook ────────────────────────────

const H1 = sha256Hex("key-one");
const H2 = sha256Hex("key-two");
const SECRET_ENV = { CAC_WH_SECRET: "a-webhook-secret-of-some-length" };
const one = (extra, env = SECRET_ENV) => parseCallers(JSON.stringify([{ id: "studio", namespace: "studio", ...extra }]), { env });

test("the old single-key entry still parses, with no limits, default runtime only and no webhook", () => {
  const [c] = one({ key_sha256: H1.toUpperCase() });
  assert.deepEqual(c.keys.map((k) => k.sha256), [H1]);
  assert.deepEqual(c.limits, { maxSandboxes: null, perSandbox: { cpus: null, memoryMb: null } });
  assert.equal(c.runtimes, null);
  assert.equal(c.webhook, null);
});

test("the full entry parses", () => {
  const [c] = one({
    keys: [{ sha256: H1, label: "2026-11" }, { sha256: H2, label: "2026-12", expires_at: "2027-01-01T00:00:00Z" }],
    limits: { max_sandboxes: 20, per_sandbox: { cpus: 2, memory_mb: 2048 } },
    runtimes: ["docker", "fake"],
    webhook: { url: "https://studio.internal/hooks/cac", secret_env: "CAC_WH_SECRET" },
  });
  assert.deepEqual(c.keys.map((k) => k.label), ["2026-11", "2026-12"]);
  assert.equal(c.keys[1].expiresAt, Date.parse("2027-01-01T00:00:00Z"));
  assert.deepEqual(c.limits, { maxSandboxes: 20, perSandbox: { cpus: 2, memoryMb: 2048 } });
  assert.deepEqual([...c.runtimes], ["docker", "fake"]);
  // Only the variable's name is kept, never the secret.
  assert.deepEqual(c.webhook, { url: "https://studio.internal/hooks/cac", secretEnv: "CAC_WH_SECRET" });
  assert.doesNotMatch(JSON.stringify(c), /a-webhook-secret/);
});

test("every typo is a boot error, never a silent 'no limit' or 'unsigned webhook'", () => {
  const cases = [
    [{ key_sha256: H1, limts: { max_sandboxes: 1 } }, /unknown field "limts"/],
    [{ key_sha256: H1, keys: [{ sha256: H2 }] }, /OR keys, not both/],
    [{}, /a key is required/],
    [{ keys: [] }, /non-empty array/],
    [{ keys: [{ sha256: H1, lable: "x" }] }, /unknown field "lable"/],
    [{ keys: [{ sha256: H1 }, { sha256: H1 }] }, /listed twice/],
    [{ keys: [{ sha256: H1, label: "a" }, { sha256: H2, label: "a" }] }, /duplicate key label/],
    [{ keys: [{ sha256: H1, expires_at: "next tuesday" }] }, /expires_at/],
    [{ keys: [{ sha256: H1, expires_at: "2027-01-01T00:00:00" }] }, /expires_at/], // no zone
    [{ key_sha256: H1, limits: { max_sandboxes: "20" } }, /max_sandboxes/],
    [{ key_sha256: H1, limits: { max_sandboxes: 0 } }, /max_sandboxes/],
    [{ key_sha256: H1, limits: { per_sandbox: { cpu: 2 } } }, /unknown field "cpu"/],
    [{ key_sha256: H1, limits: { per_sandbox: { memory_mb: 1.5 } } }, /memory_mb/],
    [{ key_sha256: H1, limits: { per_sandbox: { cpus: -1 } } }, /cpus/],
    [{ key_sha256: H1, runtimes: [] }, /runtimes/],
    [{ key_sha256: H1, runtimes: "docker" }, /runtimes/],
    [{ key_sha256: H1, runtimes: ["Docker"] }, /runtimes\[0\]/],
    [{ key_sha256: H1, webhook: { url: "https://x/y", secret_env: "CAC_WH_SECRET", secret: "s" } }, /unknown field "secret"/],
    [{ key_sha256: H1, webhook: { url: "http://10.0.0.5/h", secret_env: "CAC_WH_SECRET" } }, /must be https/],
    [{ key_sha256: H1, webhook: { url: "ftp://x/y", secret_env: "CAC_WH_SECRET" } }, /must be https/],
    [{ key_sha256: H1, webhook: { url: "https://u:p@x/y", secret_env: "CAC_WH_SECRET" } }, /credentials/],
    [{ key_sha256: H1, webhook: { url: "https://x/y", secret_env: "UNSET_VAR" } }, /unset or empty/],
    [{ key_sha256: H1, webhook: { url: "https://x/y", secret_env: "lower" } }, /secret_env/],
    [{ key_sha256: H1, webhook: { url: "https://x/y" } }, /secret_env/],
    [{ id: "legacy", key_sha256: H1 }, /reserved/],
  ];
  for (const [entry, re] of cases) assert.throws(() => one(entry), re, JSON.stringify(entry));
  assert.throws(() => one({ key_sha256: H1, webhook: { url: "https://x/y", secret_env: "SHORT" } }, { SHORT: "abc" }), /shorter than/);
  // A key shared across callers through the keys list is still refused.
  assert.throws(() => parseCallers(JSON.stringify([
    { id: "a", namespace: "aa", keys: [{ sha256: H2 }, { sha256: H1 }] },
    { id: "b", namespace: "bb", key_sha256: H1 },
  ])), /share one key/);
});

test("http webhooks: only with CAC_WEBHOOK_ALLOW_HTTP=1, only to loopback/private addresses", () => {
  const env = { ...SECRET_ENV, CAC_WEBHOOK_ALLOW_HTTP: "1" };
  for (const url of ["http://127.0.0.1:9000/h", "http://10.1.2.3/h", "http://172.16.0.1/h", "http://192.168.1.1/h", "http://localhost:8080/h", "http://[::1]:9/h", "http://[fd00::1]/h"]) {
    assert.equal(one({ key_sha256: H1, webhook: { url, secret_env: "CAC_WH_SECRET" } }, env)[0].webhook.url, new URL(url).toString(), url);
  }
  for (const url of ["http://studio.internal/h", "http://8.8.8.8/h", "http://169.254.169.254/latest", "http://172.32.0.1/h", "http://[fe80::1]/h"]) {
    assert.throws(() => one({ key_sha256: H1, webhook: { url, secret_env: "CAC_WH_SECRET" } }, env), /http is allowed only/, url);
  }
  // Anything but exactly "1" keeps http off.
  assert.throws(() => one({ key_sha256: H1, webhook: { url: "http://127.0.0.1/h", secret_env: "CAC_WH_SECRET" } }, { ...SECRET_ENV, CAC_WEBHOOK_ALLOW_HTTP: "yes" }), /must be https/);
});

test("rotation: every listed key authenticates until it expires; an expired key does not", () => {
  const list = parseCallers(JSON.stringify([{ id: "studio", namespace: "studio", keys: [
    { sha256: sha256Hex("old"), label: "old", expires_at: "2026-01-01T00:00:00Z" },
    { sha256: sha256Hex("new"), label: "new" },
  ] }]));
  const before = Date.parse("2025-12-31T23:59:59Z");
  const after = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(callerForToken("old", list, { now: before })?.id, "studio");
  assert.equal(callerForToken("new", list, { now: before })?.id, "studio");
  assert.equal(callerForToken("old", list, { now: after }), null, "expired at exactly expires_at");
  assert.equal(callerForToken("new", list, { now: after })?.id, "studio");
  const m = matchCallerKey("old", list, { now: after });
  assert.deepEqual({ id: m.caller.id, label: m.label, expired: m.expired }, { id: "studio", label: "old", expired: true });
  assert.equal(matchCallerKey("nope", list), null);
});

test("the key comparison has no early exit: every key of every caller is compared", () => {
  const list = parseCallers(JSON.stringify([
    { id: "a", namespace: "aa", keys: [{ sha256: sha256Hex("a1") }, { sha256: sha256Hex("a2") }] },
    { id: "b", namespace: "bb", key_sha256: sha256Hex("b1") },
  ]));
  const real = crypto.timingSafeEqual;
  let calls = 0;
  crypto.timingSafeEqual = (x, y) => { calls += 1; return real(x, y); };
  try {
    for (const token of ["a1", "b1", "none"]) {
      calls = 0;
      matchCallerKey(token, list);
      assert.equal(calls, 3, `token ${token}: all three keys compared`);
    }
  } finally {
    crypto.timingSafeEqual = real;
  }
});

test("a caller key equal to the shared token is a boot error", () => {
  assert.throws(() => loadCallers({ SANDBOX_INTERNAL_TOKEN: "same", CAC_CALLERS: JSON.stringify([{ id: "s", namespace: "ss", key_sha256: sha256Hex("same") }]) }), /equals SANDBOX_INTERNAL_TOKEN/);
});

test("entries map to a caller id from a closed set", () => {
  assert.equal(callerIdForEntry({ userId: "studio--u1" }, callers), "studio");
  assert.equal(callerIdForEntry({ userId: "u1" }, callers), "legacy");
  assert.equal(callerIdForEntry({ userId: "ghost--u1" }, callers), "legacy", "an unconfigured prefix is not a caller");
});

test("operator routes stay off the namespaced allowlist", () => {
  for (const p of ["/healthz", "/v1/capabilities", "/v1/sandboxes", "/v1/sandboxes/abc", "/v1/sandboxes/abc/exec", "/v1/sessions/s/sandbox", "/v1/users/u/sandbox", "/v1/users/u/workspace/file"]) {
    assert.equal(isNamespacedRoute(p), true, p);
  }
  for (const p of ["/metrics", "/v1/sandboxes/stream", "/v1/pool/policy", "/v1/workspace-quota/limits", "/v1/ssh/check", "/v1/relay/connect"]) {
    assert.equal(isNamespacedRoute(p), false, p);
  }
});

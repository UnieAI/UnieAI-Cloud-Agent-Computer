// CNS 19086 R-14: signed identity is required by default; the plain header is
// accepted only when SANDBOX_REQUIRE_SIGNED_IDENTITY is explicitly false.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.SANDBOX_IDENTITY_SECRET = "identity-secret-for-require-default";
// "Not configured": empty, not deleted. config.mjs imports shared-types/env.mjs, which runs dotenv on import and refills a
// DELETED key from a `.env` up the tree (a deployment tree's `.env` sets it) — dotenv never overrides an existing key.
// The first test pins that "" parses exactly like undefined, so this is still the unset default.
process.env.SANDBOX_REQUIRE_SIGNED_IDENTITY = "";

const { parseRequireSignedIdentity, resolveCallerUserId } = await import("./auth.mjs");

test("explicit switch: unset and true mean required, false means not, typos fail closed", () => {
  assert.equal(parseRequireSignedIdentity(undefined), true);
  assert.equal(parseRequireSignedIdentity(""), true);
  assert.equal(parseRequireSignedIdentity("true"), true);
  assert.equal(parseRequireSignedIdentity("1"), true);
  assert.equal(parseRequireSignedIdentity("TRUE"), true);
  assert.equal(parseRequireSignedIdentity("false"), false);
  assert.equal(parseRequireSignedIdentity("0"), false);
  assert.equal(parseRequireSignedIdentity("flase"), true);
  assert.equal(parseRequireSignedIdentity("off"), true);
});

test("default (unset): a plain x-sandbox-user-id is no longer trusted", () => {
  assert.equal(resolveCallerUserId({ headers: { "x-sandbox-user-id": "u-1" } }), null);
});

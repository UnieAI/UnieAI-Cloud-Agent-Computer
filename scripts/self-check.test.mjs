/**
 * Each self-check rule must fire on the mistake it was written for. A check that
 * only ever passes is indistinguishable from no check, so every rule gets a
 * fixture that breaks it on purpose.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "self-check.mjs");

function run(tree) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cac-selfcheck-"));
  try {
    for (const [file, body] of Object.entries(tree)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), body);
    }
    try {
      execFileSync(process.execPath, [SCRIPT, dir], { stdio: "pipe" });
      return { code: 0, out: "" };
    } catch (e) {
      return { code: e.status, out: String(e.stderr) };
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const SERVER = "runtime/apps/sandbox-runtime/src/server.mjs";

test("skip-null accepts an explicit false and a boolean expression", () => {
  const ok = 'const a = why() ?? false;\nconst b = !HAVE;\nconst c = x === 1;\ntest("t", { skip: a }, () => {});\ntest("u", { skip: b }, () => {});\ntest("v", { skip: c }, () => {});\n';
  assert.equal(run({ "t/x.test.mjs": ok }).code, 0);
});

test("a clean tree passes", () => {
  assert.equal(run({ "a.mjs": 'import "./b.mjs";\n', "b.mjs": "", [SERVER]: "  {\n    pattern: /^\\/healthz\\/?$/,\n    requiresAuth: false,\n  }\n" }).code, 0);
});

const cases = {
  "import-resolves": { "a.mjs": 'import x from "./missing.mjs";\n' },
  "cross-repo-guard": { "t/x.test.mjs": 'readFileSync(path.join(HERE, "../apps/ava-local/src/redact.ts"));\n' },
  "route-exists": { "t/x.e2e.test.mjs": "assert.equal(r.status, 403);\n" },
  "filer-guard": { "t/x.test.mjs": 'await call("POST", "/v1/sandboxes", h, {});\n' },
  "base64-tamper": { "t/x.test.mjs": 'p = `${p.slice(0, -1)}${p.endsWith("A") ? "B" : "A"}`;\n' },
  "public-routes": { [SERVER]: "  {\n    pattern: /^\\/v1\\/debug\\/?$/,\n    requiresAuth: false,\n  }\n" },
  "caller-key-hash": { "callers.json": '[{"id":"s","namespace":"s","key":"plaintext"}]\n' },
  // Shorthand only: the first version of the rule matched `skip: name` and missed `{ skip }`.
  "single-bucket": { "a.mjs": "// the comment may say WEED_S3_BUCKET\nconst b = process.env?.WEED_S3_BUCKET || process.env.S3_BUCKET;\n" },
  "skip-null": { "t/x.test.mjs": 'const skip = why();\ntest("t", { skip }, () => {});\n' },
  // Both shapes the mistake was written in: the exec stream's per-chunk emit, and a collector.
  // Production code importing the seam; a test file and a comment may name it.
  "egress-test-seam": {
    "runtime/apps/sandbox-runtime/src/server.mjs": 'import { _setEgressTestHooks } from "./egress/proxy.mjs";\n',
  },
  "utf8-chunks": {
    "a.mjs": '  handle.on("stdout", (chunk) => {\n    emit("stdout", { data: Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk) });\n  });\n',
    "b.mjs": '      handle.on("stderr", (c) => { stderr += String(c); });\n',
    // A clean stdout listener right before a bad stderr one must not hide it.
    "c.mjs": 'handle.on("stdout", (c) => chunks.push(c));\nhandle.on("stderr", (c) => { err += c.toString("utf8"); });\n',
  },
};

test("egress-test-seam accepts tests, comments and the defining module", () => {
  assert.equal(run({
    "runtime/apps/sandbox-runtime/src/egress/proxy.mjs": "export function _setEgressTestHooks() {}\n",
    "runtime/apps/sandbox-runtime/src/egress/proxy.e2e.test.mjs": 'import { _setEgressTestHooks } from "./proxy.mjs";\n_setEgressTestHooks({});\n',
    "a.mjs": "// _setEgressTestHooks is test-only\n",
  }).code, 0);
});

test("utf8-chunks accepts a decoder, collected Buffers, and other events", () => {
  const ok = [
    'handle.on("stdout", (chunk) => {\n  const data = outText.write(chunk);\n  if (data) emit("stdout", { data });\n});',
    'handle.on("stdout", (c) => chunks.push(c));\nhandle.on("exit", () => resolve(Buffer.concat(chunks).toString("utf8")));',
    'handle.on("data", (chunk) => { const payload = chunk.toString("base64"); });',
    '// .on("stdout" | "stderr" | "exit", cb) in a comment',
  ].join("\n");
  assert.equal(run({ "a.mjs": ok }).code, 0);
});

test("utf8-chunks reports every offending listener", () => {
  const r = run(cases["utf8-chunks"]);
  assert.match(r.out, /\[utf8-chunks\] a\.mjs: line 1/);
  assert.match(r.out, /\[utf8-chunks\] b\.mjs: line 1/);
  assert.match(r.out, /\[utf8-chunks\] c\.mjs: line 2 decodes each stderr chunk/);
});

for (const [rule, tree] of Object.entries(cases)) {
  test(`rule ${rule} fires on its mistake`, () => {
    const r = run(tree);
    assert.equal(r.code, 1, `expected a finding for ${rule}`);
    assert.match(r.out, new RegExp(`\\[${rule}\\]`), r.out);
  });
}

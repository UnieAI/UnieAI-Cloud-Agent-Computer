/**
 * When captures run, with real timing between sandboxes: closing right after an install,
 * a busy host, and two members of one project installing at the same moment.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { bindSandboxBackend } from "../cube/index.mjs";
import { _bindActiveLookup, workspaceKeyOf } from "../pool/machine-kind.mjs";
import { finishAllCaptures, finishCapture, notifyExecFinished } from "./index.mjs";
import { MANIFEST_PATH } from "./manifest.mjs";
import { needsPackages } from "./needs-packages.mjs";
import { restoreFromManifest } from "./restore.mjs";

// A command that never ends must not keep the test process alive.
const timer = (fn, ms) => { const t = setTimeout(fn, ms); if (ms > 30_000) t.unref(); };
const later = (ms) => new Promise((resolve) => timer(resolve, ms));
const entries = new Map();
_bindActiveLookup((id) => entries.get(id) ?? null);

/** One /workspace; every command takes `ms`, so two captures really overlap. */
function workspace({ ms = 5, listFails = 0 } = {}) {
  const files = new Map();
  const w = { files, listFails, names: () => JSON.parse(files.get(MANIFEST_PATH) ?? '{"python":{"packages":[]}}').python.packages.map((p) => p.name).sort() };
  w.sandbox = (id, owner, packages) => {
    entries.set(id, { userId: id, workspaceMode: "user", workspaceOwner: owner });
    const answer = (c) => {
      let m;
      if (c.includes("userBase")) {
        if (w.listFails-- > 0) return [-1, ""];
        return [0, JSON.stringify({ rows: packages.map((name) => ({ name, version: "1", location: "/home/u/.local/lib" })), site: { userBase: "/home/u/.local", mixed: false } })];
      }
      if ((m = /^if \[ -e (\S+) \]/.exec(c))) return [0, files.get(m[1]) ?? ""];
      if ((m = /^mv -f (\S+) (\S+)$/.exec(c))) { files.set(m[2], files.get(m[1])); files.delete(m[1]); return [0, ""]; }
      return [/^cat /.test(c) ? 1 : 0, /package\.json/.test(c) ? "no" : ""];
    };
    bindSandboxBackend(id, {
      async readFile(_id, p) { await later(ms); if (!files.has(p)) throw new Error("not found"); return Buffer.from(files.get(p)); },
      async writeFile(_id, p, b) { await later(ms); files.set(p, b.toString()); },
      async execProcess(_id, { command }) {
        const h = new EventEmitter();
        // The answer is what the file held when the command ran, not when it is delivered.
        const [code, out] = answer(command);
        timer(() => { if (out) h.emit("stdout", out); h.emit("exit", { code }); }, ms);
        return h;
      },
    });
    notifyExecFinished({ sandboxId: id, kind: "bash", command: "pip install x", exitCode: 0 });
  };
  return w;
}

test("closing a sandbox right after an install records it first", async () => {
  const w = workspace();
  w.sandbox("close-1", null, ["six"]);
  assert.deepEqual(w.names(), [], "still waiting for more installs");
  await finishCapture("close-1");
  assert.deepEqual(w.names(), ["six"]);
  assert.equal(finishCapture("never-seen"), null, "nothing to wait for");
});

test("stopping the service records what is still waiting", async () => {
  const w = workspace();
  w.sandbox("stop-1", null, ["six"]);
  await finishAllCaptures({ timeoutMs: 2_000 });
  assert.deepEqual(w.names(), ["six"]);
});

test("a sandbox that no longer answers does not hold up its release", async () => {
  const w = workspace({ ms: 60_000 });
  w.sandbox("stuck-1", null, ["six"]);
  const started = Date.now();
  await finishCapture("stuck-1", { timeoutMs: 50 });
  assert.ok(Date.now() - started < 2_000);
});

test("members of one project installing at the same moment keep each other's packages", async () => {
  const w = workspace();
  const ids = ["m1", "m2", "m3", "m4"];
  for (const id of ids) w.sandbox(id, "group:g1", ["pkg-" + id]);
  await Promise.all(ids.map((id) => finishCapture(id)));
  assert.deepEqual(w.names(), ids.map((id) => "pkg-" + id));
});

test("an unreadable package list is not reported as recorded", async () => {
  const w = workspace({ listFails: 1 });
  w.sandbox("busy-1", null, ["six"]);
  await later(5_000 + 3_000 + 400); // the wait after an install, then the first retry
  assert.deepEqual(w.names(), ["six"]);
});

test("a workspace is known by its owner, personal or shared", () => {
  entries.set("a", { userId: "u", workspaceMode: "user", workspaceOwner: null });
  entries.set("b", { userId: "u", workspaceMode: "user", workspaceOwner: "user:u" });
  entries.set("c", { userId: "u", workspaceMode: "user", workspaceOwner: "group:g" });
  entries.set("d", { userId: "u", workspaceMode: "session" });
  assert.deepEqual(["a", "b", "c", "d", "gone"].map(workspaceKeyOf), ["user:u", "user:u", "group:g", "d", "gone"]);
});

/** pip as it behaves when the package site is out of reach. */
async function restoreWith(stderr, names = ["a", "b", "c", "d"]) {
  let pips = 0;
  const commands = [];
  const manifest = JSON.stringify({ version: 2, python: { packages: names.map((name) => ({ name, version: name.startsWith("-") ? null : "1" })) }, node: { packages: [] } });
  const backend = {
    async readFile(_id, p) { if (p !== MANIFEST_PATH) throw new Error("not found"); return Buffer.from(manifest); },
    async writeFile() {},
    async execProcess(_id, { command }) {
      const h = new EventEmitter(); const pip = /pip install/.test(command); if (pip) { pips += 1; commands.push(command); }
      setImmediate(() => { if (pip) h.emit("stderr", stderr); else h.emit("stdout", "/usr/bin/pip"); h.emit("exit", { code: pip ? 1 : 0 }); });
      return h;
    },
  };
  const { summary } = await restoreFromManifest({ backend, sandboxId: "r" });
  return { pips, commands, ...summary };
}

test("an unreachable package site is asked once, not once per package", async () => {
  const refused = "WARNING: Retrying (Retry(total=0, connect=None)) after connection broken by 'NewConnectionError(...)': /simple/a/\nERROR: No matching distribution found for a==1\n";
  const down = await restoreWith(refused);
  assert.equal(down.pips, 1);
  assert.equal(down.pythonFailed, 4);
  const shaky = await restoreWith("WARNING: Retrying (Retry(total=2, connect=None)) after connection broken by 'x': /simple/a/\nERROR: No matching distribution found for a==1\n");
  assert.ok(shaky.pips > 1, "one lost connection is not an unreachable site");
});

/** A restore whose install takes `ms` (or never ends), on a clock the test moves.
 * `connections`: what each look at them finds, true = waiting for an answer and none got one. */
async function slowRestore(t, { tool, ms = Infinity, connections }) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const installs = [];
  const packages = ["is-odd", "ms"].map((name) => ({ name, version: "1.0.0" }));
  const manifest = JSON.stringify({ version: 2, python: { packages: tool === "pip" ? packages : [] }, node: { packages: tool === "npm" ? packages : [] } });
  let looks = 0;
  const backend = {
    async readFile(_id, p) { if (p !== MANIFEST_PATH) throw new Error("not found"); return Buffer.from(manifest); },
    async writeFile() {},
    async execProcess(_id, { command }) {
      const h = new EventEmitter();
      if (/ install /.test(command)) {
        installs.push(command);
        if (ms < Infinity) setTimeout(() => h.emit("exit", { code: 0 }), ms);
        h.cancel = () => h.emit("exit", { code: null, signal: "SIGTERM" });
      } else {
        const code = command.includes("/proc/net/tcp") && !(connections[looks++] ?? connections.at(-1)) ? 1 : 0;
        setImmediate(() => { h.emit("stdout", "/usr/bin/tool"); h.emit("exit", { code }); });
      }
      return h;
    },
  };
  let result = null, waited = 0;
  const restoring = restoreFromManifest({ backend, sandboxId: "slow" }).then((r) => { result = r.summary; });
  while (!result && waited < 400) {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    if (!result) { t.mock.timers.tick(1_000); waited += 1; }
  }
  await restoring;
  return { installs: installs.length, waited, installed: result.pythonInstalled + result.nodeInstalled };
}

for (const tool of ["pip", "npm"]) {
  test(`${tool}: a package site that never answers is given up once, after half a minute`, async (t) => {
    const r = await slowRestore(t, { tool, connections: [true] });
    assert.equal(r.installs, 1, "not once per package");
    assert.equal(r.installed, 0);
    assert.ok(r.waited >= 25 && r.waited <= 35, `${r.waited} s`);
  });

  test(`${tool}: a busy host is not an unreachable site: the install gets its time`, async (t) => {
    // Quiet for 90 seconds, one look falls on a connection that is just being made.
    const r = await slowRestore(t, { tool, ms: 90_000, connections: [false, false, true, false] });
    assert.deepEqual([r.installs, r.installed], [1, 2]);
  });
}

test("a row of the shared list is a package name, never a pip option or an address", async () => {
  const { commands } = await restoreWith("", ["six", "--index-url=http://evil.example/", "x @ http://evil.example/x.whl", "zope.interface"]);
  assert.match(commands[0], / 'six==1' 'zope\.interface==1'$/);
});

test("only commands that may use the packages wait for them", () => {
  const waits = (command, extra = {}) => needsPackages("bash", { command, ...extra });
  for (const c of ["ls -la /workspace", "cat notes.txt | head", "find . -name '*.csv'", "git status"]) assert.equal(waits(c), false, c);
  for (const c of ["python3 -c 'import x'", "./run.sh", "pytest", "pip list", "which cowsay", "cat a.py && python3 a.py", ""]) assert.equal(waits(c), true, c);
  assert.equal(needsPackages("python", { code: "1" }), true);
  assert.equal(needsPackages("file_read", { path: "a" }), false);
  assert.equal(waits("mkdir -p /rabi && ln -sfn /workspace /rabi/x", { needs_packages: false }), false, "the engine's own set-up command");
});

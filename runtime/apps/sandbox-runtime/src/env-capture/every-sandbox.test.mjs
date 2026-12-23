/**
 * Personal packages across a SERIES of sandboxes: /workspace is shared and lasting,
 * everything else is new in each container. The simulator answers the commands
 * env-capture really sends; the real pip and shell are covered by a container run.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { MANIFEST_PATH, MANIFEST_V1_COPY_PATH } from "./manifest.mjs";
import { restoreFromManifest } from "./restore.mjs";
import { syncManifest } from "./sync.mjs";
import { applyChanges, withoutImagePackages } from "./user-packages.mjs";

const rows = (o) => Object.entries(o).map(([name, version]) => ({ name, version }));
const save = (python, version) => JSON.stringify({ version, python: { packages: rows(python) }, node: { packages: [] } });

/** A user's world: one workspace, and as many containers as you open. */
function world({ image = {}, gone = [], writableSite = false } = {}) {
  const files = new Map();
  const w = { files, image, gone, shared: {}, pipLists: 0, down: false, unreadable: false };
  w.saved = () => Object.fromEntries(JSON.parse(files.get(MANIFEST_PATH)).python.packages.map((p) => [p.name, p.version]));
  w.open = async () => {
    const user = {}, home = new Map(), installs = [];
    const all = () => ({ ...w.image, ...user });
    const pip = (specs) => {
      const missing = specs.find((s) => w.gone.includes(s));
      if (w.down) return [1, "", "ERROR: network is unreachable"];
      if (missing) return [1, "", `ERROR: Could not find a version\nERROR: No matching distribution found for ${missing}\n`];
      for (const s of specs) { const [n, v] = s.split("=="); user[n] = v; }
      return [0, ""];
    };
    const answer = (c) => {
      let m;
      if (/pip install/.test(c)) { const specs = [...c.matchAll(/'([^']+)'/g)].map((x) => x[1]); installs.push(specs); return pip(specs); }
      if (c.includes("userBase")) {
        w.pipLists += 1;
        const at = (o, location) => rows(o).map((p) => ({ ...p, location, installer: "pip" }));
        const own = at(user, writableSite ? "/usr/lib/site-packages" : "/home/u/.local/lib/python3.12/site-packages");
        const shipped = at(w.image, "/usr/lib/site-packages").filter((p) => !(p.name in user));
        return [0, JSON.stringify({ rows: [...own, ...shipped, ...at(w.shared, "/opt/cac-library/python")], site: { userBase: "/home/u/.local", mixed: writableSite } })];
      }
      if (/pip list/.test(c)) return [0, JSON.stringify(rows(all()))];
      if (/^command -v/.test(c)) return [0, "/usr/bin/pip"];
      if ((m = /printf %s '([^']+)' \| base64 -d > (.+)$/.exec(c))) { home.set(m[2], Buffer.from(m[1], "base64").toString()); return [0, ""]; }
      if ((m = /^cat ("\$HOME[^ ]+)/.exec(c))) return home.has(m[1]) ? [0, home.get(m[1])] : [1, ""];
      if ((m = /^if \[ -e (\S+) \]/.exec(c))) return w.unreadable ? [1, ""] : [0, files.get(m[1]) ?? ""];
      if ((m = /^mv -f (\S+) (\S+)$/.exec(c))) { files.set(m[2], files.get(m[1])); files.delete(m[1]); return [0, ""]; }
      if ((m = /^test -e (\S+) \|\| cp (\S+)/.exec(c))) { if (!files.has(m[1])) files.set(m[1], files.get(m[2])); return [0, ""]; }
      if (/--version/.test(c)) return [0, "3.11.1"];
      if (/package\.json/.test(c)) return [0, "no"];
      throw new Error("unexpected command: " + c);
    };
    const backend = {
      async readFile(_id, p) { if (!files.has(p)) throw new Error("docker exec exited 1"); return Buffer.from(files.get(p)); },
      // Like the docker backend: every path lands under /workspace.
      async writeFile(_id, p, b) { files.set(p.startsWith("/workspace/") ? p : `/workspace${p}`, b.toString()); },
      async execProcess(_id, { command }) {
        const h = new EventEmitter(); const [code, out, err = ""] = answer(command);
        setImmediate(() => { if (out) h.emit("stdout", out); if (err) h.emit("stderr", err); h.emit("exit", { code }); });
        return h;
      },
    };
    const box = {
      user, installs,
      restore: () => restoreFromManifest({ backend, sandboxId: "s" }),
      install: async (pkgs) => { Object.assign(user, pkgs); await syncManifest({ backend, sandboxId: "s", trigger: {} }); },
      uninstall: async (name) => { delete user[name]; await syncManifest({ backend, sandboxId: "s", trigger: {} }); },
    };
    box.result = await box.restore();
    return box;
  };
  return w;
}

test("a personal package is there in every later sandbox, not only the next one", async () => {
  const w = world({ image: { pip: "24.0", numpy: "2.4.6" } });
  await (await w.open()).install({ six: "1.16.0" });
  assert.deepEqual(w.saved(), { six: "1.16.0" }, "the image's own packages are not recorded");
  for (let i = 2; i <= 5; i += 1) assert.deepEqual((await w.open()).user, { six: "1.16.0" }, `sandbox ${i}`);
});

test("a removed package stays removed", async () => {
  const w = world();
  await (await w.open()).install({ six: "1.16.0", idna: "3.10" });
  const two = await w.open();
  await two.uninstall("six");
  for (let i = 0; i < 2; i += 1) assert.deepEqual((await w.open()).user, { idna: "3.10" });
});

test("two sandboxes open at once keep each other's installs and removals", async () => {
  const w = world();
  await (await w.open()).install({ six: "1.16.0" });
  const [a, b] = [await w.open(), await w.open()];
  await a.install({ idna: "3.10" });
  await b.install({ toml: "0.10.2" });
  assert.deepEqual(w.saved(), { six: "1.16.0", idna: "3.10", toml: "0.10.2" });
  await a.uninstall("six");
  await b.install({ attrs: "24.1.0" });
  assert.deepEqual(w.saved(), { idna: "3.10", toml: "0.10.2", attrs: "24.1.0" });
});

test("a restore that failed does not cost the saved list, and works again later", async () => {
  const w = world();
  await (await w.open()).install({ six: "1.16.0", idna: "3.10" });
  w.down = true;
  const offline = await w.open();
  assert.deepEqual(offline.user, {});
  await offline.install({ local: "1" });
  assert.deepEqual(w.saved(), { six: "1.16.0", idna: "3.10", local: "1" });
  w.down = false;
  assert.deepEqual((await w.open()).user, { six: "1.16.0", idna: "3.10", local: "1" });
});

test("a withdrawn release costs one retry; the others are restored and the row is kept", async () => {
  const w = world();
  await (await w.open()).install({ six: "1.16.0", idna: "3.10", toml: "0.10.2" });
  w.gone = ["idna==3.10"];
  const box = await w.open();
  assert.deepEqual(box.user, { six: "1.16.0", toml: "0.10.2" });
  assert.equal(box.installs.length, 2);
  assert.equal(box.result.summary.pythonFailed, 1);
  await box.install({ attrs: "24.1.0" });
  assert.equal(w.saved().idna, "3.10");
});

test("a version-1 list keeps only what this image does not ship, once, with a copy", async () => {
  const w = world({ image: { pip: "26.0", numpy: "2.4.6", PyYAML: "6.0.3" } });
  const v1 = save({ pip: "24.0", numpy: "1.26.0", pyyaml: "6.0.1", six: "1.16.0" }, 1);
  w.files.set(MANIFEST_PATH, v1);
  for (let i = 0; i < 3; i += 1) {
    const box = await w.open();
    assert.deepEqual(box.user, { six: "1.16.0" });
    assert.deepEqual(box.installs, [["six==1.16.0"]], "no old image release is downloaded");
  }
  assert.deepEqual(w.saved(), { six: "1.16.0" });
  assert.equal(w.files.get(MANIFEST_V1_COPY_PATH), v1);
  // An older service writing the full list again is converted again.
  w.files.set(MANIFEST_PATH, save({ numpy: "2.4.6", six: "1.16.0", idna: "3.10" }, 1));
  assert.deepEqual((await w.open()).user, { six: "1.16.0", idna: "3.10" });
  assert.equal(w.files.get(MANIFEST_V1_COPY_PATH), v1, "the first copy is not overwritten");
});

test("a capture in a sandbox opened before the upgrade converts the list too", async () => {
  const w = world({ image: { numpy: "2.4.6" } });
  const box = await w.open();
  w.files.set(MANIFEST_PATH, save({ numpy: "2.4.6", toml: "0.10.2" }, 1));
  await box.install({ six: "1.16.0" });
  assert.deepEqual(w.saved(), { toml: "0.10.2", six: "1.16.0" });
});

test("an image whose site-packages the user can write still restores in every sandbox", async () => {
  const w = world({ image: { numpy: "2.4.6" }, writableSite: true });
  await (await w.open()).install({ six: "1.16.0" });
  for (let i = 0; i < 3; i += 1) assert.deepEqual((await w.open()).installs, [["six==1.16.0"]]);
  const box = await w.open();
  await box.uninstall("six");
  assert.deepEqual((await w.open()).user, {});
});

test("an unreadable manifest is not overwritten", async () => {
  const w = world();
  await (await w.open()).install({ six: "1.16.0" });
  const box = await w.open();
  w.unreadable = true;
  await box.install({ idna: "3.10" });
  assert.deepEqual(w.saved(), { six: "1.16.0" });
});

test("nothing the user installed: no pip call at all", async () => {
  const w = world({ image: { numpy: "2.4.6" } });
  assert.deepEqual((await w.open()).installs, []);
  w.files.set(MANIFEST_PATH, save({ numpy: "1.26.0" }, 1));
  const box = await w.open();
  assert.deepEqual([box.installs, box.result.reason], [[], "no_user_packages"]);
});

test("names compare the way pip does; no baseline means nothing is removed", () => {
  assert.deepEqual(withoutImagePackages(rows({ "typing-extensions": "4.1" }), new Set(["typing-extensions"])), []);
  assert.deepEqual(applyChanges(rows({ Zope_Interface: "1" }), null, rows({ "zope.interface": "2" })), rows({ "zope.interface": "2" }));
  assert.deepEqual(applyChanges(rows({ six: "1" }), null, []), rows({ six: "1" }));
});

test("one capture asks pip once, and the operator's shared packages are nobody's own", async () => {
  for (const writableSite of [false, true]) {
    const w = world({ image: { pip: "24.0" }, writableSite });
    w.shared = { polars: "1.16.0" };
    const box = await w.open();
    await box.install({ six: "1.16.0" });
    assert.equal(w.pipLists, 1);
    assert.deepEqual(w.saved(), writableSite ? { six: "1.16.0", pip: "24.0" } : { six: "1.16.0" });
  }
});

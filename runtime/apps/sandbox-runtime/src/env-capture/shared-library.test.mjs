import assert from "node:assert/strict";
import { test } from "node:test";
import { detectInstall } from "./detect.mjs";
import { privatePythonPackages, syncManifest, withPinnedVersions } from "./sync.mjs";

test("environment capture excludes platform library packages but preserves private installs", () => {
  assert.deepEqual(privatePythonPackages([
    { name: "idna", version: "3.10", location: "/opt/cac-library/python" },
    { name: "idna", version: "3.11", location: "/home/user/.local/lib/python3.11/site-packages" },
    { name: "numpy", version: "2.4.6", location: "/usr/local/lib/python3.11/site-packages" },
    { name: "other", version: "1.0", location: "/opt/cac-library-other" },
    { name: "fallback", version: "1.0" },
  ]), [
    { name: "idna", version: "3.11" }, { name: "numpy", version: "2.4.6" },
    { name: "other", version: "1.0" }, { name: "fallback", version: "1.0" },
  ]);
});

test("exact versions asked of pip are recognised; ranges, files and other tools are not", () => {
  const pins = (command) => detectInstall(command)?.pins;
  assert.deepEqual(pins("pip install Pandas==2.2.3 'uvicorn[standard]==0.30.0' numpy 'six>=1'"), { pandas: "2.2.3", uvicorn: "0.30.0" });
  assert.deepEqual(pins("python3 -m pip install -r reqs==1.txt idna==3.10"), { idna: "3.10" });
  assert.deepEqual(pins("uv pip install typing_extensions==4.12.2"), { "typing-extensions": "4.12.2" });
  assert.deepEqual(pins("pip uninstall -y pandas"), { pandas: null });
  assert.equal(pins("pip install pandas"), undefined);
  assert.equal(pins("npm install lodash@4.17.21"), undefined);
});

test("a version the user asked for survives a shared-library upgrade until they replace or remove it", async () => {
  const files = new Map();
  let listed = [{ name: "idna", version: "3.10", location: "/opt/cac-library/python" }];
  const { EventEmitter } = await import("node:events");
  const backend = {
    async readFile(_id, path) { if (!files.has(path)) throw new Error("ENOENT"); return files.get(path); },
    async writeFile(_id, path, data) { files.set(path, data); },
    async execProcess(_id, { command }) {
      const handle = new EventEmitter();
      setImmediate(() => {
        if (command.startsWith("pip list")) handle.emit("stdout", Buffer.from(JSON.stringify(listed)));
        handle.emit("exit", { code: command.startsWith("pip list") ? 0 : 1 });
      });
      return handle;
    },
  };
  const python = () => JSON.parse(files.get("/workspace/.unieai/env.json").toString()).python;
  const sync = (pins) => syncManifest({ backend, sandboxId: "s", trigger: {}, pins });
  await sync({ idna: "3.10" });
  assert.deepEqual(python().packages, [{ name: "idna", version: "3.10" }]);
  listed = [{ name: "idna", version: "3.11", location: "/opt/cac-library/python" }];
  await sync({}); // an unrelated install after the operator upgraded the library
  assert.deepEqual(python().packages, [{ name: "idna", version: "3.10" }]);
  await sync({ idna: null });
  assert.deepEqual(python(), { packages: [] });
  assert.deepEqual(withPinnedVersions([{ name: "idna", version: "3.9" }], { idna: "3.10" }), { packages: [{ name: "idna", version: "3.9" }] });
});

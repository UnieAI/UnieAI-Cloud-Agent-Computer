import assert from "node:assert/strict";
import { test } from "node:test";
import { privatePythonPackages } from "./sync.mjs";

test("environment capture excludes platform library packages but preserves private installs", () => {
  assert.deepEqual(privatePythonPackages([
    { name: "idna", version: "3.10", location: "/opt/cac-library/python" },
    { name: "idna", version: "3.11", location: "/home/user/.local/lib/python3.11/site-packages" },
    { name: "numpy", version: "2.4.6", location: "/usr/local/lib/python3.11/site-packages" },
    { name: "other", version: "1.0", location: "/opt/cac-library-other" },
    { name: "fallback", version: "1.0" },
    null,
  ]), [
    { name: "idna", version: "3.11" }, { name: "numpy", version: "2.4.6" },
    { name: "other", version: "1.0" }, { name: "fallback", version: "1.0" },
  ]);
});

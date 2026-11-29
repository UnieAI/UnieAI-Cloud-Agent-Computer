// deploy/systemd/ava-workspace-mount.sh follows the filer while mounted.
//
// 2026-11-12: uac2-seaweedfs was recreated at a new IP while the host mount
// kept dialing the old one. weed stayed "mounted", answered EIO for every
// uncached lookup, and sandbox-runtime refused every new cloud sandbox (and
// so the cloud browser) as workspace_tree_mount_dead for 3.7 h. These tests
// run the real script against a fake `docker` and a fake `weed`.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../deploy/systemd/ava-workspace-mount.sh",
);

function world() {
  const dir = mkdtempSync(path.join(tmpdir(), "ava-mount-watch-"));
  writeFileSync(path.join(dir, "ip"), "net_a=10.0.0.4\n");
  // `docker inspect` answers whatever the ip file says (`network=ip` per line, the
  // script's --format), and counts the calls.
  const docker = path.join(dir, "docker");
  writeFileSync(docker, `#!/bin/sh\necho call >> "${dir}/docker-calls"\ncat "${dir}/ip"\n`);
  chmodSync(docker, 0o755);
  // weed records its argv, then runs until TERM, recording that it was stopped.
  const weed = path.join(dir, "weed");
  writeFileSync(weed, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${dir}/argv"\n` +
    `trap 'echo stopped > "${dir}/stopped"; exit 0' TERM\nwhile :; do sleep 0.1; done\n`);
  chmodSync(weed, 0o755);
  return {
    dir,
    setIp: (ip) => writeFileSync(path.join(dir, "ip"), `net_a=${ip}\n`),
    setNetworks: (lines) => writeFileSync(path.join(dir, "ip"), `${lines.join("\n")}\n`),
    calls: () => (existsSync(path.join(dir, "docker-calls")) ? readFileSync(path.join(dir, "docker-calls"), "utf8").trim().split("\n").length : 0),
    argv: () => (existsSync(path.join(dir, "argv")) ? readFileSync(path.join(dir, "argv"), "utf8") : ""),
    stopped: () => existsSync(path.join(dir, "stopped")),
    run(extraEnv = {}) {
      const env = {
        PATH: `${dir}:${process.env.PATH}`,
        AVA_WEED: weed,
        MOUNT_ROOT: path.join(dir, "mnt"),
        AVA_FILER_WATCH_INTERVAL_SEC: "1",
        ...extraEnv,
      };
      for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
      const child = spawn("sh", [SCRIPT], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (c) => { stderr += c; });
      const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal, stderr })));
      return { child, exited };
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const until = async (cond, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};
const raceTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r("timeout"), ms))]);

test("when the filer container moves, the mount stops weed and exits 75 so systemd remounts it", { timeout: 20_000 }, async () => {
  const w = world();
  try {
    const { child, exited } = w.run();
    assert.ok(await until(() => w.argv().includes("-filer=10.0.0.4:8888")), "weed is started against the resolved address");
    w.setIp("10.0.0.3");
    const r = await raceTimeout(exited, 8000);
    if (r === "timeout") child.kill("SIGKILL");
    assert.notEqual(r, "timeout", "the script noticed the move");
    assert.equal(r.code, 75);
    assert.match(r.stderr, /the filer moved: mounted from 10\.0\.0\.4:8888, .* now at 10\.0\.0\.3:8888/);
    assert.ok(w.stopped(), "weed was stopped, not orphaned");
  } finally { w.cleanup(); }
});

test("an unchanged address, or a filer that is merely down, keeps the mount running", { timeout: 20_000 }, async () => {
  const w = world();
  try {
    const { child, exited } = w.run();
    assert.ok(await until(() => w.argv().length > 0));
    w.setIp(""); // container down: docker inspect prints nothing
    assert.ok(await until(() => w.calls() >= 3), "it keeps looking");
    assert.equal(await raceTimeout(exited, 300), "timeout", "still running");
    // systemd stop: TERM reaches the script, which stops weed and exits.
    child.kill("SIGTERM");
    const r = await raceTimeout(exited, 5000);
    assert.notEqual(r, "timeout");
    assert.equal(r.code, 0, "a stop is clean");
    assert.ok(w.stopped(), "weed is stopped with the unit");
  } finally { w.cleanup(); }
});

test("a fixed AVA_FILER has nothing to follow — the address is never looked up", { timeout: 20_000 }, async () => {
  const w = world();
  try {
    const { child, exited } = w.run({ AVA_FILER: "127.0.0.1:8888" });
    assert.ok(await until(() => w.argv().includes("-filer=127.0.0.1:8888")));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(w.calls(), 0);
    child.kill("SIGTERM");
    assert.notEqual(await raceTimeout(exited, 5000), "timeout");
  } finally { w.cleanup(); }
});

test("AVA_FILER_WATCH=off looks the address up once, at start, and never again", { timeout: 20_000 }, async () => {
  const w = world();
  try {
    const { child, exited } = w.run({ AVA_FILER_WATCH: "off" });
    assert.ok(await until(() => w.argv().length > 0));
    w.setIp("10.0.0.3");
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(w.calls(), 1);
    assert.equal(await raceTimeout(exited, 100), "timeout", "a move is not acted on with the watch off");
    child.kill("SIGTERM");
    assert.notEqual(await raceTimeout(exited, 5000), "timeout");
  } finally { w.cleanup(); }
});

test("the switch and the interval are validated, not guessed", { timeout: 20_000 }, async () => {
  for (const env of [{ AVA_FILER_WATCH: "yes" }, { AVA_FILER_WATCH_INTERVAL_SEC: "0" }, { AVA_FILER_WATCH_INTERVAL_SEC: "30s" }]) {
    const w = world();
    try {
      const r = await raceTimeout(w.run(env).exited, 5000);
      assert.notEqual(r, "timeout");
      assert.equal(r.code, 2, JSON.stringify(env));
      assert.equal(w.argv(), "", "nothing is mounted with a bad setting");
    } finally { w.cleanup(); }
  }
});

// 2026-11-12 reviewer: uac2-seaweedfs is on TWO networks, and the old lookup
// glued their IPs together (`192.168.32.310.251.2.2:8888`).
const PROD_SHAPE = ["copilot-v2_default=192.168.32.3", "copilot-v2_sites-storage=10.251.2.2"];

test("a filer on several networks is refused without AVA_FILER_NETWORK — never two IPs glued together", { timeout: 20_000 }, async () => {
  const w = world();
  try {
    w.setNetworks(PROD_SHAPE);
    const r = await raceTimeout(w.run().exited, 5000);
    assert.notEqual(r, "timeout");
    assert.equal(r.code, 2);
    assert.match(r.stderr, /several networks/);
    assert.match(r.stderr, /copilot-v2_default=192\.168\.32\.3/);
    assert.match(r.stderr, /AVA_FILER_NETWORK/);
    assert.equal(w.argv(), "", "nothing is mounted");
  } finally { w.cleanup(); }
});

test("AVA_FILER_NETWORK picks that network's address and follows only that network", { timeout: 20_000 }, async () => {
  const w = world();
  try {
    w.setNetworks(PROD_SHAPE);
    const { child, exited } = w.run({ AVA_FILER_NETWORK: "copilot-v2_default" });
    assert.ok(await until(() => w.argv().includes("-filer=192.168.32.3:8888")), w.argv());
    assert.ok(!w.argv().includes("10.251.2.2"));
    // The OTHER network changing is not a move.
    w.setNetworks(["copilot-v2_default=192.168.32.3", "copilot-v2_sites-storage=10.251.2.9"]);
    assert.ok(await until(() => w.calls() >= 3));
    assert.equal(await raceTimeout(exited, 200), "timeout", "still mounted");
    // The routed network moving is (the 2026-11-12 recreate: .4 → .3, here .3 → .4).
    w.setNetworks(["copilot-v2_default=192.168.32.4", "copilot-v2_sites-storage=10.251.2.9"]);
    const r = await raceTimeout(exited, 8000);
    if (r === "timeout") child.kill("SIGKILL");
    assert.notEqual(r, "timeout");
    assert.equal(r.code, 75);
    assert.match(r.stderr, /now at 192\.168\.32\.4:8888/);
  } finally { w.cleanup(); }
});

test("AVA_FILER_NETWORK naming a network the container is not on mounts nothing and says which", { timeout: 20_000 }, async () => {
  const w = world();
  try {
    w.setNetworks(PROD_SHAPE);
    const r = await raceTimeout(w.run({ AVA_FILER_NETWORK: "nope" }).exited, 5000);
    assert.notEqual(r, "timeout");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /on network 'nope'/);
    assert.equal(w.argv(), "");
  } finally { w.cleanup(); }
});

test("a stopped container (networks listed, no IP) is down, not a move", { timeout: 20_000 }, async () => {
  const w = world();
  try {
    const { child, exited } = w.run();
    assert.ok(await until(() => w.argv().length > 0));
    w.setNetworks(["net_a="]);
    assert.ok(await until(() => w.calls() >= 3));
    assert.equal(await raceTimeout(exited, 200), "timeout");
    child.kill("SIGTERM");
    assert.notEqual(await raceTimeout(exited, 5000), "timeout");
  } finally { w.cleanup(); }
});

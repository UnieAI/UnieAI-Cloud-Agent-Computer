/**
 * env-capture/restore.mjs — Phase 2: replay a workspace manifest onto a
 * freshly-allocated sandbox so the user sees "my environment is still
 * there" even though the underlying container is brand new.
 *
 * Flow:
 *   1. Read `/workspace/.unieai/env.json` (the Phase 1 manifest).
 *   2. Python lives in the container, so it is installed in EVERY new one.
 *      Node lives in /workspace/node_modules, which outlives the container:
 *      it is skipped when the hash stored at
 *      `/workspace/.unieai/.restored-hash` still matches.
 *      A version-1 manifest is first reduced to the user's own packages.
 *   3. Batch install: `pip install pkg1==v1 pkg2==v2 ...` (one call,
 *      not per-package — pip handles deps internally and a single call
 *      is dramatically faster than N). Same for npm.
 *   4. Record what this container now holds (user-packages.mjs) and, for
 *      Node, the hash; append an entry to `.unieai/restore.log`.
 *
 * Non-blocking by design: callers (pool/manager.allocateSandbox) start
 * the promise and stash it on the entry. The first downstream exec
 * (runner/dispatchExec) awaits it before dispatching. Background-warm
 * is Phase 3 — for now, the first tool call may wait up to a minute
 * if the manifest is large. Subsequent calls are free.
 *
 * Failure mode: per-package install errors are tolerated (logged but
 * don't fail the whole restore). Catastrophic failures (manifest read
 * threw, pip not present at all) get logged and the restore quietly
 * gives up — user falls back to "install packages as the agent needs
 * them" which is exactly the pre-Phase-2 behavior.
 */

import crypto from "node:crypto";

import { log } from "../shared/log.mjs";
import { chunkDecoder } from "../exec/utf8-chunks.mjs";
import { parseWebAccess, webAccessEnabled } from "../shared/web-access.mjs";

import { MANIFEST_PATH, MANIFEST_V1_COPY_PATH, readManifest, writeManifest } from "./manifest.mjs";
import { readPythonPackages } from "./sync.mjs";
import { readPythonState, withoutImagePackages, writeBaseline } from "./user-packages.mjs";

const RESTORE_HASH_PATH = "/workspace/.unieai/.restored-hash";
const RESTORE_LOG_PATH = "/workspace/.unieai/restore.log";
// 5 min — big envs like ML stacks. For the whole Python restore, retries included:
// the user's first command waits for it, now in every new sandbox.
const PIP_TIMEOUT_MS = 5 * 60_000;
const NPM_TIMEOUT_MS = 5 * 60_000;
// A package site that drops our packets: left alone, pip and npm try each address again
// and again for minutes. How long it has been quiet says nothing (on a busy host they
// need that long just to start), so from here on look at the connections themselves.
const UNREACHABLE_MS = 25_000;
// Succeeds when connections are waiting for an answer (02) and none has got one (01).
const UNANSWERED = `awk 'FNR>1{n[$4]++} END{exit !(n["02"] && !n["01"])}' /proc/net/tcp /proc/net/tcp6`;
const PROBE_TIMEOUT_MS = 10_000;
// Members of a project share the manifest, and each of them can edit it. A row is a
// package, never an option (`--index-url=...`) or an address for everybody else's pip.
const PACKAGE_NAME = /^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9][A-Za-z0-9._~-]*$/;
// 內網保證：沒有外網時（AGENT_CODE_WEB_ACCESS=false，AI 的上網工具被關閉），連網安裝會一路等到 5 分鐘逾時、批次失敗後還逐一套件重試。
// 這時改成只用本機快取（pip --no-index、npm --offline）、最多等 30 秒、失敗也不逐一重試；映像裡本來就有的釘版套件照樣算已安裝。
// ENV_CAPTURE_OFFLINE（true／false）是內部覆寫（測試、除錯用），不放進客戶版 env.example。
const OFFLINE_TIMEOUT_MS = 30_000;
const isOffline = () => {
  const forced = parseWebAccess(process.env.ENV_CAPTURE_OFFLINE); // true／false／1／0；其他值不算答案
  return forced.warning ? !webAccessEnabled() : (forced.value ?? !webAccessEnabled());
};

/**
 * Public entry. Called by pool/manager when a brand-new sandbox is
 * allocated. Returns a promise that resolves when restore is done (or
 * skipped, or failed) — never rejects. Callers can `await` it from
 * the first exec, or fire-and-forget if they don't care.
 *
 * The opts.force flag bypasses Node's hash short-circuit — useful for
 * "Restore environment" buttons in the UI (Phase 4), or for tests.
 */
export async function restoreFromManifest({ backend, sandboxId, force = false }) {
  const startedAt = Date.now();
  let manifest;
  try {
    manifest = await readManifest({ backend, sandboxId });
  } catch (err) {
    log("info", "env_restore.no_manifest", {
      sandboxId,
      message: err?.message || String(err)
    });
    return { status: "skipped", reason: "no_manifest" };
  }

  let pyPkgs = Array.isArray(manifest.python?.packages) ? manifest.python.packages : [];
  const nodePkgs = Array.isArray(manifest.node?.packages) ? manifest.node.packages : [];
  if (pyPkgs.length === 0 && nodePkgs.length === 0) {
    return { status: "skipped", reason: "empty_manifest" };
  }

  const run = (command) => quickExec({ backend, sandboxId, command, timeoutMs: PROBE_TIMEOUT_MS });
  let imagePkgs = [];
  if (manifest.version === 1 && pyPkgs.length > 0) {
    const own = await ownPackagesOfV1({ backend, sandboxId, manifest, run });
    pyPkgs = own.packages;
    imagePkgs = own.image;
  }

  const hash = manifestHash({ node: manifest.node });
  const nodeDone = nodePkgs.length === 0
    || (!force && (await readPriorHash({ backend, sandboxId })) === hash);
  if (nodeDone && pyPkgs.length === 0) {
    return { status: "skipped", reason: nodePkgs.length ? "hash_match" : "no_user_packages" };
  }

  const summary = {
    sandboxId,
    pythonCount: pyPkgs.length,
    nodeCount: nodePkgs.length,
    pythonInstalled: 0,
    nodeInstalled: 0,
    pythonFailed: 0,
    nodeFailed: 0,
    durationMs: 0
  };

  if (pyPkgs.length > 0) {
    const result = await restorePython({ backend, sandboxId, packages: pyPkgs });
    summary.pythonInstalled = result.installed;
    summary.pythonFailed = result.failed;
    // Only what really went in: a package that failed is then neither "removed by
    // the user" nor "new" at the next capture, so its row stays for the next sandbox.
    await writeBaseline(run, [...imagePkgs, ...result.restored]);
  }
  if (!nodeDone) {
    const result = await restoreNode({ backend, sandboxId, packages: nodePkgs });
    summary.nodeInstalled = result.installed;
    summary.nodeFailed = result.failed;
  }
  summary.durationMs = Date.now() - startedAt;

  // Only stamp Node's hash when nothing failed — partial restore should
  // re-attempt next time. Users who re-run with the same broken package
  // pay the cost again, which is correct: skipping silently would hide
  // the failure forever.
  if (!nodeDone && summary.nodeFailed === 0) {
    await writeHash({ backend, sandboxId, hash });
  }
  await appendRestoreLog({ backend, sandboxId, summary });

  log("info", "env_restore.completed", summary);
  return { status: "ok", summary };
}

/**
 * The user's own part of a version-1 list, seen from a container nobody has used yet:
 * whatever is installed now came with the image. Converts the file, so later image
 * upgrades are no longer ambiguous.
 */
async function ownPackagesOfV1({ backend, sandboxId, manifest, run }) {
  const saved = manifest.python.packages;
  const state = await readPythonState({
    run, listAll: () => readPythonPackages({ backend, sandboxId })
  }).catch(() => null);
  if (!state) {
    log("warn", "env_restore.v1_unreadable_image", { sandboxId });
    return { packages: [], image: [] }; // guessing would download the image's packages again
  }
  const packages = withoutImagePackages(saved, state.image);
  if (!state.scoped) return { packages, image: state.packages };
  const copied = await run(`test -e ${MANIFEST_V1_COPY_PATH} || cp ${MANIFEST_PATH} ${MANIFEST_V1_COPY_PATH}`);
  if (copied.ok) {
    await writeManifest({ backend, sandboxId, run, manifest: { ...manifest, version: 2, python: { packages } } })
      .catch(() => {}); // logged there; the next sandbox converts it instead
  }
  log("info", "env_restore.v1_converted", { sandboxId, before: saved.length, after: packages.length });
  return { packages, image: [] };
}

async function restorePython({ backend, sandboxId, packages }) {
  // Probe for any pip binary first — sandbox image without Python at
  // all (rare but possible) should leave restore as a no-op, not error.
  const probe = await quickExec({
    backend,
    sandboxId,
    command: "command -v pip3 || command -v pip || command -v uv",
    timeoutMs: PROBE_TIMEOUT_MS
  });
  if (!probe.ok || !probe.stdout.trim()) {
    log("info", "env_restore.no_python_toolchain", { sandboxId });
    return { installed: 0, failed: packages.length, restored: [] };
  }

  // Packages with a known version pin → `name==version`, unpinned → bare
  // `name` (pip picks latest matching). Skip empty names defensively.
  let wanted = packages
    .filter((p) => p && PACKAGE_NAME.test(p.name))
    .map((p) => ({
      pkg: p,
      spec: typeof p.version === "string" && p.version.trim() ? `${p.name}==${p.version}` : p.name
    }));
  const total = wanted.length;
  const done = (restored) => ({ installed: restored.length, failed: total - restored.length, restored });
  if (total === 0) return done([]);

  const offline = isOffline();
  const startedAt = Date.now();
  // Shell-quote each spec — versions can include `+`, `!`, etc. (PEP 440).
  // PIP_BREAK_SYSTEM_PACKAGES: Debian's pip refuses even a per-user install
  // without it (PEP 668); a pip that does not know it ignores it.
  const install = (items, timeoutMs) => quickExec({
    backend,
    sandboxId,
    network: !offline,
    command: `PIP_BREAK_SYSTEM_PACKAGES=1 pip install --disable-pip-version-check --no-input --retries 3${offline ? " --no-index" : ""} ${items.map((w) => shellQuote(w.spec)).join(" ")}`,
    timeoutMs
  });
  const remaining = () => PIP_TIMEOUT_MS - (Date.now() - startedAt);

  // One pip call for everything. pip names the release it cannot find: drop
  // that one and go again, so a single withdrawn package costs one retry, not
  // one pip call per package in every new sandbox.
  let result = await install(wanted, offline ? OFFLINE_TIMEOUT_MS : PIP_TIMEOUT_MS);
  while (!result.ok && !offline && !unreachable(result) && remaining() > 0) {
    const missing = /No matching distribution found for (\S+)/.exec(result.stderr)?.[1];
    const rest = wanted.filter((w) => w.spec !== missing);
    if (rest.length === wanted.length) break;
    log("warn", "env_restore.python_pkg_failed", { sandboxId, spec: missing, code: result.code });
    wanted = rest;
    if (wanted.length === 0) return done([]);
    result = await install(wanted, remaining());
  }
  if (result.ok) return done(wanted.map((w) => w.pkg));
  if (offline || unreachable(result)) {
    // One package at a time would only wait as many times. The rows stay for the next sandbox.
    log("warn", offline ? "env_restore.python_offline_failed" : "env_restore.python_unreachable", { sandboxId, code: result.code, stderrTail: result.stderr.slice(-300) });
    return done([]);
  }
  // Fall back to per-package so one bad spec doesn't kill the whole restore.
  log("warn", "env_restore.python_batch_failed_falling_back", {
    sandboxId,
    code: result.code,
    stderrTail: result.stderr.slice(-500)
  });
  const restored = [];
  for (const w of wanted) {
    if (remaining() <= 0) {
      log("warn", "env_restore.python_out_of_time", { sandboxId, restored: restored.length, total });
      break;
    }
    const one = await install([w], remaining());
    if (one.ok) restored.push(w.pkg);
    else {
      log("warn", "env_restore.python_pkg_failed", {
        sandboxId, spec: w.spec, code: one.code, stderrTail: one.stderr.slice(-200)
      });
    }
  }
  return done(restored);
}

/** The package site could not be reached at all (pip says "no matching distribution" then, too). */
function unreachable(result) {
  return result.unanswered || /Retry\(total=0\b[^\n]*connection broken|\b(?:ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH)\b|network timeout at/.test(result.stderr);
}

async function restoreNode({ backend, sandboxId, packages }) {
  // Probe for npm. We deliberately install via npm (not pnpm/yarn) for
  // the restore path — the manifest stores plain `{ name, version }`
  // pairs, no lockfile assumptions. If the workspace happens to have
  // a `package-lock.json` or `pnpm-lock.yaml`, the user's own install
  // will eventually rewrite node_modules anyway; for first-time
  // restore the goal is just "these libs are importable".
  const probe = await quickExec({
    backend,
    sandboxId,
    command: "command -v npm",
    timeoutMs: PROBE_TIMEOUT_MS
  });
  if (!probe.ok || !probe.stdout.trim()) {
    log("info", "env_restore.no_node_toolchain", { sandboxId });
    return { installed: 0, failed: packages.length };
  }
  // Need a package.json to install local deps into. If the workspace
  // doesn't have one, initialise a minimal placeholder so npm-install
  // doesn't refuse. The placeholder is harmless — the user's own
  // package.json (if any) survives, we only touch what's missing.
  await quickExec({
    backend,
    sandboxId,
    command: 'test -f /workspace/package.json || echo \'{"name":"unieai-workspace","private":true,"version":"0.0.0"}\' > /workspace/package.json',
    timeoutMs: PROBE_TIMEOUT_MS
  });

  const specs = packages
    .filter((p) => p && PACKAGE_NAME.test(p.name))
    .map((p) =>
      typeof p.version === "string" && p.version.trim()
        ? `${p.name}@${p.version}`
        : p.name
    );
  if (specs.length === 0) return { installed: 0, failed: 0 };

  const quoted = specs.map(shellQuote).join(" ");
  const offline = isOffline();
  const startedAt = Date.now();
  const remaining = () => NPM_TIMEOUT_MS - (Date.now() - startedAt);
  const cmd = `cd /workspace && npm install --no-fund --no-audit --fetch-retry-maxtimeout=10000${offline ? " --offline" : ""} ${quoted}`;
  const result = await quickExec({
    backend,
    sandboxId,
    network: !offline,
    command: cmd,
    timeoutMs: offline ? OFFLINE_TIMEOUT_MS : NPM_TIMEOUT_MS
  });
  if (result.ok) {
    return { installed: specs.length, failed: 0 };
  }
  if (offline || unreachable(result)) {
    log("warn", offline ? "env_restore.node_offline_failed" : "env_restore.node_unreachable", { sandboxId, code: result.code, stderrTail: result.stderr.slice(-300) });
    return { installed: 0, failed: specs.length };
  }
  // Same fallback pattern as python: per-package retry on batch fail.
  log("warn", "env_restore.node_batch_failed_falling_back", {
    sandboxId,
    code: result.code,
    stderrTail: result.stderr.slice(-500)
  });
  let installed = 0;
  let failed = 0;
  for (const spec of specs) {
    if (remaining() <= 0) return { installed, failed: specs.length - installed };
    const one = await quickExec({
      backend,
      sandboxId,
      network: true,
      command: `cd /workspace && npm install --no-fund --no-audit --fetch-retry-maxtimeout=10000 ${shellQuote(spec)}`,
      timeoutMs: remaining()
    });
    if (one.ok) installed += 1;
    else {
      failed += 1;
      log("warn", "env_restore.node_pkg_failed", {
        sandboxId, spec, code: one.code, stderrTail: one.stderr.slice(-200)
      });
    }
  }
  return { installed, failed };
}

function manifestHash(manifest) {
  // Hash only the bits restore actually replays — version pins and
  // package names, in deterministic order. Timestamp / metadata
  // changes mustn't bust the cache.
  const py = (manifest.python?.packages || [])
    .map((p) => `${p.name}==${p.version || "*"}`)
    .sort();
  const node = (manifest.node?.packages || [])
    .map((p) => `${p.name}@${p.version || "*"}`)
    .sort();
  const payload = JSON.stringify({ python: py, node });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

async function readPriorHash({ backend, sandboxId }) {
  try {
    const buf = await backend.readFile(sandboxId, RESTORE_HASH_PATH);
    return (Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf || "")).trim();
  } catch {
    return null;
  }
}

async function writeHash({ backend, sandboxId, hash }) {
  try {
    await backend.writeFile(sandboxId, RESTORE_HASH_PATH, Buffer.from(hash + "\n", "utf8"));
  } catch (err) {
    log("warn", "env_restore.hash_write_failed", {
      sandboxId,
      message: err?.message || String(err)
    });
  }
}

async function appendRestoreLog({ backend, sandboxId, summary }) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...summary }) + "\n";
  try {
    let existing = "";
    try {
      const buf = await backend.readFile(sandboxId, RESTORE_LOG_PATH);
      existing = Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf || "");
    } catch {
      /* first write */
    }
    const next = existing + line;
    const capped = next.length > 128 * 1024 ? next.slice(next.length - 128 * 1024) : next;
    await backend.writeFile(sandboxId, RESTORE_LOG_PATH, Buffer.from(capped, "utf8"));
  } catch (err) {
    log("warn", "env_restore.log_write_failed", {
      sandboxId, message: err?.message || String(err)
    });
  }
}

async function quickExec({ backend, sandboxId, command, timeoutMs, network = false }) {
  let handle;
  try {
    handle = await backend.execProcess(sandboxId, { kind: "bash", command, timeoutMs });
  } catch (err) {
    return { ok: false, stdout: "", stderr: err?.message || String(err), code: -1 };
  }
  let stdout = "";
  let stderr = "";
  // One stream each, not one decode per chunk (exec/utf8-chunks.mjs).
  const outText = chunkDecoder();
  const errText = chunkDecoder();
  let unanswered = false;
  let seen = 0;
  const look = async () => {
    // Twice in a row: a connection that is just being made looks the same for a moment.
    seen = (await quickExec({ backend, sandboxId, command: UNANSWERED, timeoutMs: PROBE_TIMEOUT_MS })).ok ? seen + 1 : 0;
    if (!watch) return;
    if (seen < 2) { watch = setTimeout(look, 3_000); return; }
    unanswered = true;
    handle.cancel?.();
  };
  let watch = network && setTimeout(look, UNREACHABLE_MS);
  return await new Promise((settle) => {
    const resolve = (result) => {
      clearTimeout(watch);
      watch = null;
      settle({ ...result, ok: result.ok && !unanswered, unanswered });
    };
    handle.on("stdout", (chunk) => {
      stdout += outText.write(chunk);
    });
    handle.on("stderr", (chunk) => {
      stderr += errText.write(chunk);
    });
    handle.on("exit", (info = {}) => {
      const code = typeof info.code === "number" ? info.code : -1;
      stdout += outText.end();
      stderr += errText.end();
      resolve({ ok: code === 0, stdout, stderr, code });
    });
    handle.on("error", (err) => {
      resolve({ ok: false, stdout, stderr: err?.message || String(err), code: -1 });
    });
  });
}

function shellQuote(s) {
  // Single-quote and escape internal single quotes by closing/reopening.
  // Good enough for package specs which never contain control chars.
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

export { manifestHash as _manifestHashForTest };

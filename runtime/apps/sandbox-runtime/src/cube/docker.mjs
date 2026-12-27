/**
 * cube/docker.mjs — Docker backend orchestrator.
 *
 * Spawns the cm-agent-sandbox image (docker/cm-agent-sandbox/) inside a
 * local Docker daemon. The image's entrypoint reads workspace coordinates
 * from envVars (WORKSPACE_BUCKET, WORKSPACE_PATH, S3_ENDPOINT, ...) and
 * weed-mounts SeaweedFS over /workspace at boot — the host is *not*
 * expected to bind-mount anything (per audit #60 workaround #4).
 *
 * Selection:
 *   SANDBOX_MODE=docker → this backend (default)
 *   SANDBOX_MODE=cube   → cube/client.mjs (production CubeMaster cluster)
 *
 * Self-host / dev / staging use case (10-20 users, single Linux box). Mac
 * dev typically uses stub because Docker-on-Mac doesn't expose /dev/fuse
 * in a useful way, but smoke-tests in Phase F can still drive it.
 *
 * Contract: see cube/CONTRACT.md. Mirrors the shape of stub.mjs and
 * client.mjs so pool/manager.mjs and exec/runner.mjs stay backend-agnostic.
 *
 * Implementation note: we shell out to `docker` CLI rather than depend on
 * `dockerode` because the dependency tree of the broader runtime is
 * deliberately minimal and Docker CLI subprocess is well-understood across
 * Mac / Linux dev setups. If/when the runtime acquires `dockerode` for
 * another reason, this file is a single-source swap.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

import { SandboxError } from "../shared/error.mjs";
import { createLibraryPreparer, libraryMountArgs, validLibraryMount } from "./shared-library.mjs";
import { resolveDiskLimits, fsizeLimitBytes as fsizeBytes } from "../pool/disk-guard.mjs";
import { log } from "../shared/log.mjs";
import { webAccessEnabled } from "../shared/web-access.mjs";
import { config, sanitizeDockerRuntime } from "../config.mjs";
import { resourceDefaults, storageSizeGbFor } from "../pool/policy.mjs";
import { applyS3CredentialPolicy, isS3CredentialOmitMode } from "./s3-credentials.mjs";
import { authorizeImageOverride, currentImageAllowlist, matchImageAllowlist, OVERRIDE_DEFAULT_USER } from "./image-allowlist.mjs";
import { legacyPrefix, resolveTenantStore } from "../workspace/tenant-store.mjs";
import {
  WORKSPACE_MOUNT_HOST,
  WORKSPACE_MOUNT_HOST_PREMOUNTED,
  HOST_MOUNT_DRIVER_S3,
  resolveWorkspaceMountMode,
} from "./host-mount.mjs";
import { resolveWorkspaceGid } from "./workspace-group.mjs";
import { officialHomeMount } from "./official-home.mjs";
import { openDockerTerminal } from "./docker-pty.mjs";
import { classifyExecFailure, shouldProbeForExhaustion } from "./exec-failure.mjs";
import { officialAuthIntent } from "../../../../packages/ava-local-protocol/src/official-auth.mjs";

// Default image tag — overridable for testing alternate builds. Image is
// expected to follow the contract baked in docker/cm-agent-sandbox/Dockerfile
// (entrypoint.sh weed-mounts /workspace before exec'ing the agent process).
const DEFAULT_DOCKER_IMAGE = "cm-agent-sandbox:weed-mount";

// Small env parser (config.mjs has its own; docker.mjs reads a couple of knobs
// directly to stay self-contained like the image/network defaults below).
function parseIntEnv(raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
// Same, but keeps the fraction: `--cpus` is a fractional core count (0.5, 1.5).
function parseFloatEnv(raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Resolve ONE resource-quota field: what the caller asked for, else the
 * deployment default, else uncapped.
 *
 * Exists because `requested ?? deploymentDefault` was wrong in a way that
 * removed the cap rather than tightening it. `??` only catches null/undefined,
 * so `{ cpus: 0, memMb: 0, pids: 0 }` in an allocate body passed straight
 * through and then evaporated at the `if (memoryMb)` guard downstream — a
 * request could switch its own container's ceiling off, which is the exact
 * outcome the ceiling exists to prevent. Non-numbers were worse: `--cpus lots`
 * is not a cap, it is a container that never starts.
 *
 * So a REQUEST only ever supplies a usable positive number; anything else means
 * "didn't say" and falls back. Zero keeps its meaning for the OPERATOR only
 * (SANDBOX_DEFAULT_*=0 → deliberately unlimited), because that is a deployment
 * decision made once, not a per-call one.
 *
 * Raising IS allowed: a legitimate heavy job must be able to ask for more, or
 * whoever is on call at 3am deletes the whole mechanism instead of tuning it.
 * A raise is logged so it stays visible rather than silent.
 */
export function resolveQuotaField(name, requested, deploymentDefault) {
  const asked = Number(requested);
  if (Number.isFinite(asked) && asked > 0) {
    if (deploymentDefault > 0 && asked > deploymentDefault) {
      log("info", "docker.quota_raised", {
        field: name, requested: asked, deploymentDefault,
        note: "caller asked for more than the deployment default — honoured, and logged so a heavy job is visible rather than silent",
      });
    }
    return asked;
  }
  if (requested !== undefined && requested !== null) {
    log("warn", "docker.quota_field_ignored", {
      field: name, requested, deploymentDefault,
      note: "a resource_quota field must be a positive number; falling back to the deployment default rather than running uncapped",
    });
  }
  return deploymentDefault > 0 ? deploymentDefault : undefined;
}
// Max wait for the in-guest weed-mount of /workspace before an exec is allowed.
// Slightly above the entrypoint's own 30s weed-mount readiness deadline.
const WORKSPACE_READY_TIMEOUT_MS = 40_000;
// Head-room kept between a young container's last adoption probe and the end
// of the adoption window (registration + the limit pass run after it).
const ADOPT_DEADLINE_MARGIN_MS = 2_000;

// `docker run` flags that every cm-agent-sandbox container requires:
//   --cap-add SYS_ADMIN   FUSE mount needs CAP_SYS_ADMIN
//   --device /dev/fuse    expose fuse device to the container
//   --security-opt apparmor:unconfined  some hosts ship apparmor that
//                                       blocks FUSE in containers
//   --shm-size 512m       Phase 5v — chromium (browser-harness) needs
//                                       a sizeable /dev/shm; Docker's
//                                       default 64m causes "Target
//                                       page, context or browser has
//                                       been closed" errors on
//                                       moderately heavy pages. 512m
//                                       matches the Playwright recipe.
// These are NOT controllable per-caller — they're a property of "this
// image needs to weed-mount + run chromium". Caller-controllable knobs
// (cpus / memory / network) flow through opts.
const FUSE_DOCKER_FLAGS = [
  "--cap-add", "SYS_ADMIN",
  "--device", "/dev/fuse",
  "--security-opt", "apparmor:unconfined",
  "--shm-size", "512m",
];

// Everything in FUSE_DOCKER_FLAGS except the three grants that exist only so
// the guest can mount its own workspace. Used when the host mounts instead.
const NON_FUSE_DOCKER_FLAGS = ["--shm-size", "512m"];

// ---- container hardening ----
//
// All four knobs below were sized against MEASUREMENTS taken on the live host
// on 2026-09-05 (docker 29.1.3, containerd `overlayfs` snapshotter, data root
// on ext4) using the real cm-agent-sandbox:weed-mount image. Two of those
// measurements overturned the obvious choice, so they are recorded here:
//
//   (1) The image is `USER user` (uid 1000) and `capsh --print` inside it
//       reports `Current: =` — the agent process holds NO effective
//       capabilities at all. The FUSE mount does NOT come from --cap-add
//       reaching the process; it comes from setuid-root /usr/bin/fusermount
//       raising to euid 0 and then drawing CAP_SYS_ADMIN from the BOUNDING
//       set. So the only thing a capability change can affect in this image is
//       its setuid binaries (fusermount, mount, umount, su, passwd, chsh,
//       newgrp, gpasswd, ssh-keysign — there is no sudo).
//
//   (2) Consequently `--security-opt no-new-privileges` BREAKS EVERY SANDBOX.
//       no_new_privs disables setuid escalation, fusermount stays uid 1000 and
//       dies with "mount failed: Operation not permitted", /workspace never
//       mounts and createSandbox times out. Verified directly against the real
//       image and the live filer. It is therefore available but DEFAULT-OFF —
//       the one knob here that is opt-in, because switching it on is an
//       outage, not a hardening. Revisit only if the image stops needing an
//       in-guest FUSE mount (e.g. the workspace is bind-mounted or proxied).
//
// `--cap-drop ALL` combined with the existing `--cap-add SYS_ADMIN` WAS
// verified working: the real image mounted /workspace in 200ms. Dropping ALL
// *without* re-adding SYS_ADMIN fails the same way as (2). That pairing is the
// empirically-established minimum, not a guess.

// Docker storage drivers on which `--storage-opt size=` is actually ENFORCED.
//
// MEASURED: this host reports driver `overlayfs` (the containerd snapshotter)
// with the data root on ext4. `docker run --storage-opt size=16M` exits 0 and
// the value is faithfully recorded in HostConfig.StorageOpt — but a container
// then wrote a 64MB file into its rootfs without error and `df /` reported the
// full 990G host filesystem. The flag is ACCEPTED AND SILENTLY IGNORED here.
// That is the dangerous case: it does not break `docker run` (so nothing
// alerts) while producing a disk cap that caps nothing. We therefore probe the
// driver and only emit the flag where it bites.
//
// `overlay2` is deliberately NOT in this list: it enforces a quota only when
// the backing filesystem is xfs mounted with `pquota`, which cannot be
// established from the driver name alone. Listing it would reintroduce exactly
// the silent-no-op above. An operator on xfs+pquota can still force the flag on
// via SANDBOX_STORAGE_QUOTA_FORCE=1.
const STORAGE_QUOTA_DRIVERS = new Set(["btrfs", "zfs", "devicemapper", "windowsfilter"]);

/** True when `--storage-opt size=` is enforced (not merely accepted) by `driver`. */
export function storageQuotaSupported(driver) {
  return STORAGE_QUOTA_DRIVERS.has(String(driver || "").trim().toLowerCase());
}

// ---- network policy ----
//
// `networkPolicy` was DECLARED AND NEVER READ on this backend. VERIFIED before
// this change: createSandbox destructured it and copied it into `meta`, and
// `args.push` never saw it — the only network flag in the argv builder was
// `if (network) args.push("--network", network)` fed from
// SANDBOX_DOCKER_NETWORK. So a caller asking for `egress_deny` got a container
// with full access to the shared bridge (postgres, valkey, the engine, the
// seaweedfs master/filer/volume) plus a metadata field claiming otherwise,
// while the cube backend honoured the very same field (client.mjs:151).
//
// lib/agent-code/permission-gate.ts carries the rule, written after the 唯讀
// incident where a permission mode the adapter dropped let `rm` run anyway:
// "A control that cannot be enforced should not be offered", and "a mode we
// cannot enforce must not be silently downgraded to one that runs."
//
// Which is why enforcement here has two halves. `egress_deny` maps to
// `--network none`, and in the in-guest mount mode — where the sandbox MUST
// reach the filer to mount /workspace at all, so `--network none` would mean
// no sandbox ever boots — the request is REFUSED rather than ignored.

export const NETWORK_POLICY_DENY = "egress_deny";

/** `egress_deny` | `egress_allow` | null (caller said nothing). */
export function normalizeNetworkPolicy(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw) return null;
  if (raw === "egress_deny") return "egress_deny";
  if (raw === "egress_allow") return "egress_allow";
  // An unrecognised policy is not "allow". Same direction as the gate above:
  // refuse rather than quietly pick the permissive reading.
  throw new SandboxError(
    "bad_request",
    `network_policy ${JSON.stringify(value)} is not recognised (egress_deny | egress_allow)`,
    400,
  );
}

// ---- host-mount boot command ----

/**
 * In host-mount mode the image's own entrypoint must NOT run: its first act is
 * `weed mount`, which is exactly the filer dependency we are removing. This
 * replaces it with the one non-mounting thing that entrypoint also did and that
 * the agent depends on — the `__personal__` anchor symlink, which makes the
 * engine's host-anchored paths and the sandbox's /workspace resolve to the same
 * tree (without it, agent-generated `cp /tmp/agent-fs/<uid>/__personal__/...`
 * commands fail with "No such file or directory").
 *
 * NOT replicated, and this is a real gap of host-mount mode rather than an
 * oversight: the `.opencode` read-only sub-mount and the durable `/snapshots`
 * mount are themselves weed mounts. `/snapshots` is covered by a second host
 * mount (see createSandbox); the `.opencode` bash-level write protection is
 * not, so in host mode the file-API delete guard (isSystemDeleteProtected) is
 * the only layer protecting the skill library. Recorded in
 * docs/ops/host-workspace-mount.md.
 */
export const HOST_MOUNT_ENTRYPOINT = "/bin/sh";
export const HOST_MOUNT_BOOT_COMMAND = [
  "-c",
  [
    "set -u",
    'case "${WORKSPACE_PATH:-}" in',
    "  users/*/workspace)",
    '    _u="${WORKSPACE_PATH#users/}"; _u="${_u%/workspace}";',
    '    _a="${AGENT_FS_MOUNT_ROOT:-/tmp/agent-fs}/${_u}";',
    '    mkdir -p "$_a" 2>/dev/null && ln -sfn /workspace "$_a/__personal__" 2>/dev/null || true;',
    "    ;;",
    "esac",
    // A non-reaping PID-1 `sleep` is only safe because buildDockerRunArgs adds
    // `--init`: tini is PID 1 and reaps the orphans; this sleep is its child.
    "exec sleep infinity",
  ].join("\n"),
];

// ---- workspaceMountPath parsing ----

/**
 * Split a SeaweedFS-backed mount path into (bucket, subpath) for the image
 * entrypoint to consume as WORKSPACE_BUCKET / WORKSPACE_PATH.
 *
 * Expected shape: `/mnt/<bucket>/<rest...>` (the host mount convention of
 * the former runtime/packages/agent-fs). Anything else fails clear
 * — we don't synthesize a fake bucket from a tmpdir.
 */
export function parseWorkspaceMountPath(mountPath) {
  if (typeof mountPath !== "string" || mountPath.length === 0) {
    throw new SandboxError(
      "bad_request",
      "workspaceMountPath is required for SANDBOX_MODE=docker",
      400,
    );
  }
  // /mnt/agent-fs/u-alice/p-myproject → bucket="agent-fs", subpath="u-alice/p-myproject"
  const match = mountPath.match(/^\/mnt\/([^/]+)\/(.+?)\/?$/);
  if (!match) {
    throw new SandboxError(
      "bad_request",
      `workspaceMountPath unrecognized (expected /mnt/<bucket>/<path>): ${mountPath}`,
      400,
    );
  }
  return { bucket: match[1], subpath: match[2] };
}

// Owner → the LEGACY S3 key prefix, delegated to the one resolver that owns
// this rule (workspace/tenant-store.mjs).
//
// This used to be a hand-copy of `userStore.mjs::userPrefix`, kept in step by
// the comment above it saying they must agree. They did agree on the legacy
// layout and diverged the moment per-tenant buckets arrived: this copy never
// consulted `isolatedOwners`, so the FIRST tenant migrated to its own bucket
// would have had its sandbox mounted from the bucket the migration had just
// moved it off — an empty workspace, with the real one intact and unreachable.
// Nothing would have failed; the tenant would simply have lost their files.
//
// Kept as a named export because callers and tests use it, and kept LEGACY-only
// because that is what its name promises. Isolation-aware resolution is
// `resolveWorkspaceLocation` below, which asks `resolveTenantStore` for both
// halves at once — a prefix without its bucket is half an answer, and this
// function has no way to return the other half.
export function ownerToPrefix(owner) {
  const s = String(owner || "");
  return s ? legacyPrefix(s) : "";
}

// Resolve WHERE a sandbox's /workspace lives in S3. Prefer an explicit
// /mnt/<bucket>/<path> mount path (legacy / cube wiring); otherwise derive it
// from the per-user workspace OWNER. The agent-next engine's allocate sends
// `workspace_owner` (user:<id>) + `workspace_mode: "user"` and NO mount path, so
// owner-derivation is the normal path here. Bucket and prefix BOTH come from
// `resolveTenantStore`, the same resolver the runtime's workspace store uses, so
// the weed-mounted /workspace and the S3 layout agree — instant mount, no
// hydrate — and an isolated tenant lands in its own bucket rather than being
// mounted from the one it was migrated off.
export function resolveWorkspaceLocation({ workspaceMountPath, workspaceMode, workspaceOwner } = {}) {
  if (typeof workspaceMountPath === "string" && workspaceMountPath) {
    return parseWorkspaceMountPath(workspaceMountPath);
  }
  if (workspaceMode === "user" && workspaceOwner) {
    // ONE RESOLVER FOR BOTH HALVES. This block used to compute the bucket as
    // `WEED_S3_BUCKET || S3_BUCKET` and the prefix from a local copy of the
    // legacy rule, while the app's file panel asked `storage-engine` (S3_BUCKET
    // only). With both variables set to different values — which is exactly how
    // this deployment was configured — the sandbox mounted one bucket and the
    // panel read another, so anything written through the mount was invisible
    // forever and, worse, an empty `.snapshots` git skeleton created under the
    // mount SHADOWED a tenant's real history at the identical prefix in the
    // other bucket. Measured 2026-09-07: one tenant's 692 objects (166 files +
    // 526 snapshots) were hidden behind 22 empty ones.
    //
    // The comment this block used to carry — "the same bucket the runtime's
    // workspace store uses" — was the correct intent all along; the code simply
    // did not do it. `WEED_S3_BUCKET` belongs to the `agent-fs` package (whose
    // own manager defaults to it independently) and was picked up here by
    // accident. It is deliberately NOT read any more.
    const { bucket, prefix } = resolveTenantStore(workspaceOwner, {});
    if (!bucket || !prefix) {
      throw new SandboxError(
        "bad_request",
        `cannot derive workspace location (S3_BUCKET unset or bad owner "${workspaceOwner}")`,
        400,
      );
    }
    return { bucket, subpath: prefix };
  }
  // No mount path and not user-mode → let parseWorkspaceMountPath throw a clear
  // "required" error so a misconfigured ephemeral docker alloc fails loudly.
  return parseWorkspaceMountPath(workspaceMountPath);
}

// ---- docker CLI helpers ----

/**
 * Run an arbitrary `docker` CLI invocation and capture stdout. Throws
 * SandboxError on non-zero exit with stderr in details. Used for short,
 * synchronous control-plane ops (run -d, kill, rm, exec for one-shot).
 */
function dockerCmd(args, { stdin = null, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timer = null;
    let settled = false;

    const settle = (fn) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };

    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => settle(() => reject(
      new SandboxError("docker_cli_error", `docker CLI not invokable: ${err?.message}`, 500),
    )));
    child.on("close", (code) => settle(() => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new SandboxError(
          "docker_cli_failed",
          `docker ${args.join(" ")} exited ${code}: ${stderr.trim() || stdout.trim()}`,
          500,
          { code, stderr: stderr.trim(), stdout: stdout.trim() },
        ));
      }
    }));

    if (stdin != null) {
      try { child.stdin.end(stdin); } catch { /* ignore */ }
    } else {
      try { child.stdin.end(); } catch { /* ignore */ }
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        settle(() => reject(new SandboxError(
          "docker_cli_timeout",
          `docker ${args[0]} timed out after ${timeoutMs}ms`,
          500,
        )));
      }, timeoutMs).unref();
    }
  });
}

/**
 * `docker run --pull` 要用哪個值；null＝不帶（讓 docker 自己決定）。
 * 內部覆寫 SANDBOX_DOCKER_PULL（never|missing|always）優先；否則「上網工具關閉」（AGENT_CODE_WEB_ACCESS=false）＝never。
 */
export function resolvePullPolicy(env = process.env) {
  const forced = String(env.SANDBOX_DOCKER_PULL ?? "").trim().toLowerCase();
  if (["never", "missing", "always"].includes(forced)) return forced;
  return webAccessEnabled(env) ? null : "never";
}

/**
 * `docker run` 因為映像不在本機而失敗，而且我們不准去拉（pull policy=never）時：換成講得清楚的錯誤，並記 sandbox.image_missing。
 * 其他失敗原樣丟出。
 */
export function explainImageMissing(err, { image, env = process.env } = {}) {
  if (resolvePullPolicy(env) !== "never") return null;
  const text = `${err?.message ?? ""} ${err?.details?.stderr ?? ""}`;
  if (!/Unable to find image|No such image|pull access denied|manifest unknown|image .* not found/i.test(text)) return null;
  const forcedNever = String(env.SANDBOX_DOCKER_PULL ?? "").trim().toLowerCase() === "never";
  const why = forcedNever ? "SANDBOX_DOCKER_PULL=never" : "web access is turned off (AGENT_CODE_WEB_ACCESS=false)";
  const message = `The sandbox image "${image}" is not on this machine, and it is not pulled from a registry because ${why}. `
    + "Load the image on this host (sh ./load.sh in the release folder, or docker load), or set AGENT_CODE_WEB_ACCESS=true in .env if this site can reach a registry.";
  log("error", "sandbox.image_missing", { image, reason: forcedNever ? "pull_never" : "web_access_disabled" });
  return new SandboxError("image_missing", message, 503, { image, reason: forcedNever ? "pull_never" : "web_access_disabled" });
}

/**
 * Build the `docker run` argv for a fresh cm-agent-sandbox container.
 * Exposed (not just an inline helper) so tests can assert on the exact
 * shape without needing a live Docker daemon.
 */
export function buildDockerRunArgs({
  image,
  env,
  network,
  networkPolicy,
  cpus,
  memoryMb,
  memorySwapMb,
  name,
  labels = {},
  extraArgs = [],
  pidsLimit,
  fsizeLimitBytes = 0,
  capDropAll = false,
  noNewPrivileges = false,
  storageSizeGb,
  // Host-mount mode: bind mounts to attach, and the entrypoint/command that
  // replace the image's mounting entrypoint. Absent → unchanged behaviour.
  binds = [],
  library = null,
  entrypoint = null,
  command = [],
  // The guest only needs FUSE when it mounts its own workspace.
  fuseFlags = true,
  // 空字串（預設）＝ 不下 --runtime。見 config.mjs 的 dockerRuntime。
  runtime = "",
  // 額外加入的群組（數字 gid）。host 掛載模式下是工作區群組，見 workspace-group.mjs。
  groupAdd = [],
  // Which deployment this sandbox belongs to (resolveSandboxInstance).
  instance = resolveSandboxInstance(),
  // `--user` for the container: numeric `uid[:gid]`, or null (the default) for
  // the image's own USER (for the deployment image, uid 1000). Set for the s3
  // mount driver, where the sandbox must own its files (DEFAULT_S3_MOUNT_UID),
  // and for per-request images (image-allowlist.mjs). Anything else is refused.
  user = null,
}) {
  const args = [
    "run", "-d", "--rm",
    // 內網保證：沒有外網時（AGENT_CODE_WEB_ACCESS=false）映像是事先載入、用 digest 釘住的；它若被刪掉，dockerd 預設會去 registry 找，
    // 沒有外網就卡在連線逾時。--pull never ＝ 立刻回「找不到映像」，createSandbox 把它翻成講得清楚的 sandbox.image_missing。
    // 有外網（沒設或 true）＝不帶 --pull，跟以前一樣讓 docker 自己決定。SANDBOX_DOCKER_PULL 是內部覆寫。
    ...(resolvePullPolicy() ? ["--pull", resolvePullPolicy()] : []),
    // PID 1 must be a real init that reaps. Without it PID 1 is `sleep infinity`
    // (the host-mount boot command, and entrypoint.sh's no-CMD branch), which
    // never calls wait(): every orphan reparented to it — Chromium's
    // crashpad_handler after each Playwright run, anything a finished
    // `docker exec` left behind — stays a zombie forever and still counts
    // against --pids-limit. 2026-10-30 prod: 409→512/512, mostly zombies, and
    // then every exec failed (exit 2 with no output, `procReady not received`).
    // Measured on cm-agent-sandbox with --cap-drop ALL + no-new-privileges and
    // ten orphaned children: without --init 10 zombies remain (pids.current 12);
    // with --init 0 (pids.current 3). `--init` is docker's bundled tini
    // (/sbin/docker-init): it forwards SIGTERM to the entrypoint/command, so a
    // `docker stop` now ends the container promptly instead of waiting out the
    // grace period on a PID-1 `sleep` that ignores SIGTERM. Needs no capability.
    "--init",
    // Ownership labels: sandboxes are --rm and the pool's session→sandbox map
    // is in-process memory, so after a sandbox-runtime restart running
    // containers become invisible orphans. Labels make them findable — the
    // boot-time reaper (reapOrphanContainers) and any external tooling filter
    // on unieai.sandbox=1 instead of guessing by name.
    "--label", "unieai.sandbox=1",
    // Whose sandbox: the reaper removes only its own instance's. See
    // resolveSandboxInstance.
    "--label", `${SANDBOX_INSTANCE_LABEL}=${instance}`,
    // Cap this container's own log growth, independent of the daemon-wide
    // default (which only applies to containers created after a daemon
    // restart). Sandboxes are --rm so logs die on exit, but a long agent
    // session must not be able to fill the host disk via stdout/stderr spam.
    "--log-opt", "max-size=10m",
    "--log-opt", "max-file=3",
  ];
  // 為什麼在這裡再驗一次，而不是信任 config 已經驗過：這個函式是 argv 唯一的
  // 出口，也是測試唯一盯得到的地方。把守門放在出口上，任何新的呼叫路徑（測試
  // 注入、未來的 per-sandbox 覆寫）都自動受同一條規則保護，不會因為繞過 config
  // 就把原始字串接進命令列。
  const dockerRuntime = sanitizeDockerRuntime(runtime);
  if (dockerRuntime) args.push(`--runtime=${dockerRuntime}`);
  if (name) args.push("--name", name);
  if (user != null) {
    if (!/^\d{1,10}(?::\d{1,10})?$/.test(String(user))) {
      throw new SandboxError("bad_request", "sandbox user must be a numeric uid[:gid]", 400);
    }
    args.push("--user", String(user));
  }
  for (const [k, v] of Object.entries(labels)) {
    if (v != null && v !== "") args.push("--label", `unieai.${k}=${String(v)}`);
  }
  // --cap-drop must precede the FUSE --cap-add so the argv reads drop-then-add
  // (docker applies drops before adds regardless of order, but a reader should
  // not have to know that). SYS_ADMIN is re-added by FUSE_DOCKER_FLAGS below and
  // is load-bearing — see the hardening notes above.
  if (capDropAll) args.push("--cap-drop", "ALL");
  // In host-mount mode the workspace arrives as a bind mount, so SYS_ADMIN,
  // /dev/fuse and the apparmor escape have no remaining purpose. /dev/shm still
  // does — chromium needs it whoever mounted the workspace.
  args.push(...(fuseFlags ? FUSE_DOCKER_FLAGS : NON_FUSE_DOCKER_FLAGS));
  // DEFAULT-OFF: proven to break the in-guest FUSE mount on this image. See (2).
  if (noNewPrivileges) args.push("--security-opt", "no-new-privileges");
  // Fork-bomb ceiling. The image ships no ulimit for this, so before now a
  // single `:(){ :|:& };:` in an agent bash call could exhaust host PIDs for
  // every co-located stack on the box, not just its own sandbox.
  if (pidsLimit) args.push("--pids-limit", String(pidsLimit));
  // 單一檔案的上限，核心強制。這是磁碟這一面**唯一**真的生效的硬上限 ——
  // `--storage-opt size=` 在這台主機的 driver 上量過是無效的（見
  // storageQuotaSupported），所以在此之前一個 `dd if=/dev/zero of=big` 就能把
  // 共用主機填滿，而這台上面還跑著別的產品。見 pool/disk-guard.mjs 的檔頭。
  //
  // 0 代表不設限，所以**不送那面旗標**：`--ulimit fsize=0` 是「一個位元組都
  // 不能寫」，跟「不限制」剛好相反。
  if (fsizeLimitBytes > 0) args.push("--ulimit", `fsize=${fsizeLimitBytes}`);
  // Only reached when the caller has confirmed the daemon's driver enforces it.
  if (storageSizeGb) args.push("--storage-opt", `size=${storageSizeGb}G`);
  // `egress_deny` wins over the deployment network — the whole point of the
  // policy is that this container reaches nothing. Callers who say nothing keep
  // the configured network exactly as before.
  if (normalizeNetworkPolicy(networkPolicy) === NETWORK_POLICY_DENY) {
    args.push("--network", "none");
  } else if (network) {
    args.push("--network", network);
  }
  // 2026-09-26 UAT B1-D1：S3 寫的檔在 filer 上是 gid 0、0660，主機掛載把它顯示成
  // 工作區群組。沙盒要**以群組**讀寫它們，所以容器加入那個 gid —— 用數字，映像裡
  // 不需要有這個群組。docker exec（bash 工具、終端機、快照）沿用容器的附加群組。
  for (const gid of groupAdd) args.push("--group-add", String(gid));
  for (const bind of binds) args.push("-v", bind);
  if (library) args.push(...libraryMountArgs(library));
  if (entrypoint) args.push("--entrypoint", entrypoint);
  if (cpus) args.push("--cpus", String(cpus));
  if (memoryMb) {
    args.push("--memory", `${memoryMb}m`);
    // --memory-swap caps total (RAM + swap) the container may use. Pin it to the
    // RAM limit by default so a runaway sandbox OOM-kills ITSELF instead of
    // spilling into HOST swap — docker's default of 2×memory lets one heavy
    // session thrash a swap-pressured, prod-shared box. Operators can allow some
    // swap headroom via SANDBOX_DEFAULT_MEMORY_SWAP_MB (must be ≥ memory).
    const swap = Number.isFinite(memorySwapMb) && memorySwapMb >= memoryMb
      ? memorySwapMb
      : memoryMb;
    args.push("--memory-swap", `${swap}m`);
  }
  for (const [key, value] of Object.entries(env || {})) {
    args.push("-e", `${key}=${value}`);
  }
  args.push(...extraArgs);
  args.push(image);
  args.push(...command);
  return args;
}

// The object-store credential policy — which env vars carry the credential,
// what "omit" means, and why it is the fix — now lives in ./s3-credentials.mjs
// so the CubeMaster backend (client.mjs) enforces the SAME rule from the SAME
// code rather than a second copy that can drift. Read that file for the
// measurements behind it.


/**
 * Compose the env block passed to `docker run -e ...`.
 * Exported so tests can assert the credential policy without spawning Docker.
 */
export function buildContainerEnv({
  callerEnv,
  bucket,
  subpath,
  s3CredentialMode = process.env.SANDBOX_S3_CREDENTIALS ?? "inject",
  s3Endpoint = process.env.WEED_S3_ENDPOINT ?? "http://host.docker.internal:8333",
  s3AccessKey = process.env.WEED_S3_ACCESS_KEY ?? "",
  s3SecretKey = process.env.WEED_S3_SECRET_KEY ?? "",
}) {
  const env = {
    ...(callerEnv || {}),
    WORKSPACE_BUCKET: bucket,
    WORKSPACE_PATH: subpath,
    S3_ENDPOINT: s3Endpoint,
    // NOTE: S3_ACCESS_KEY / S3_SECRET_KEY are deliberately NOT set here. They
    // are applied at the bottom of this function by `applyS3CredentialPolicy`,
    // which is the one place that can also OMIT them — setting them in this
    // literal would put the shared Admin credential back into every sandbox in
    // omit mode, which is the exposure ./s3-credentials.mjs exists to close.
    // 代理人的技能／記憶庫已經搬離工作區（見 userStore.mjs 的 .platform 前綴），
    // /workspace/.opencode 底下已經沒有東西需要「唯讀保護」。留著保護反而更糟：
    // entrypoint 的 `mkdir -p /workspace/.opencode` 會把這次搬移要消滅的目錄
    // 再造一次，模型就會繼續把一個空的 .opencode/ 當成使用者的檔案回報。
    // 刻意在這裡設值而不是只改 entrypoint.sh：這個值送得進「已經建好的」
    // sandbox image，所以不必等 image 重建，工作區就會立刻乾淨。
    SANDBOX_PROTECT_SYSTEM_DIRS: process.env.SANDBOX_PROTECT_SYSTEM_DIRS ?? "0",
  };
  // callerEnv is spread above, so the policy is applied to the MERGED block —
  // in omit mode it strips rather than merely skips, otherwise a caller could
  // reintroduce the credential we just decided to withhold.
  return applyS3CredentialPolicy(env, {
    mode: s3CredentialMode,
    accessKey: s3AccessKey,
    secretKey: s3SecretKey,
  });
}

/**
 * Add `safe.directory=*` to a container env through git's environment config
 * (GIT_CONFIG_COUNT/KEY_n/VALUE_n), after whatever entries the caller set.
 *
 * Needed for an S3-driver mount (rclone): every file shows as uid 0 there, the
 * agent runs as uid 1000, and git refuses every repository with "detected
 * dubious ownership" — measured, `git commit` exits 128. Mapping the uid
 * instead would make a host account the owner of tenant files (see
 * buildHostWeedMountArgs). Environment config counts as command-line scope,
 * which git honours for safe.directory; measured on the sandbox image's git
 * 2.39.5 with `*` (the `/path/*` form needs a newer git, so it is not used).
 * `*` gives nothing away inside a sandbox: every repository in it is the
 * tenant's own, which is the only thing safe.directory protects against.
 */
export function withGitSafeDirectory(env) {
  const raw = env?.GIT_CONFIG_COUNT;
  const n = /^[0-9]+$/.test(String(raw ?? "")) ? Number(raw) : 0;
  return { ...env, GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: "safe.directory", [`GIT_CONFIG_VALUE_${n}`]: "*" };
}

/**
 * Boot-time orphan reap: kill any sandbox container left over from a previous
 * sandbox-runtime process. The pool's session→sandbox map is in-process only,
 * so containers surviving a runtime restart are unreachable (no route can ever
 * address them again) yet keep consuming RAM on the shared host. State loss is
 * safe: the workspace is durable in S3 (live weed-mount) and the next allocate
 * simply opens a fresh container. Best-effort — a reap failure must never block
 * boot; unlabeled pre-upgrade containers are skipped (they drain via their own
 * TTL/exit).
 *
 * Since 2026-10-29 this is only the SANDBOX_ADOPT_ON_START=0 path: by default
 * the boot ADOPTS these containers (adoptRunningSandboxes below) and reaps only
 * the ones it cannot vouch for — "state loss is safe" was false for anything
 * running in the background (a render, a build, a dev server).
 */
/**
 * The label that says which deployment a sandbox belongs to, and this
 * process's value for it.
 *
 * The reaper used to remove EVERY `unieai.sandbox=1` container on the daemon.
 * Every deployment that shares this dockerd labels its sandboxes the same way
 * (the Cloud Agent Computer bundle is extracted from this code), so restarting
 * any one of them killed the others' live sandboxes mid-task. Each deployment
 * now names itself and reaps only its own.
 *
 * Containers started before this label existed carry none. They can only be
 * this deployment's (anything newer is labelled), so they are reaped too —
 * otherwise the first boot after the upgrade would leave every running
 * sandbox (`sleep infinity`) holding RAM forever. A labelled container of
 * another instance is never touched.
 */
/**
 * The label that says which deployment a sandbox belongs to, and its value for
 * this process.
 *
 * The reaper used to remove EVERY `unieai.sandbox=1` container on the daemon.
 * On a host that runs more than one deployment against one dockerd — this one
 * runs copilot-v2's production sandbox-runtime, which labels its sandboxes the
 * same way, next to every CAC bundle — starting or stopping any of them killed
 * the others' live sandboxes. Found when the bundle smoke left a sandbox behind
 * and the next boot would have swept it, along with anybody else's. Each
 * deployment now names itself (the compose bundle uses its project name) and
 * removes only what carries its name.
 */
export const SANDBOX_INSTANCE_LABEL = "unieai.instance";
const INSTANCE_OK = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

export function resolveSandboxInstance(env = process.env) {
  const raw = String(env?.SANDBOX_INSTANCE ?? "").trim() || "cac";
  if (!INSTANCE_OK.test(raw)) {
    throw new SandboxError(
      "config_error",
      `SANDBOX_INSTANCE=${JSON.stringify(raw)} must be 1-63 characters of letters, digits, '.', '_' or '-' (it is a docker label value)`,
      500,
    );
  }
  return raw;
}

/**
 * Remove this deployment's sandbox containers. At boot they are orphans (the
 * pool map died with the previous process); at shutdown they are about to be
 * (and they hold this process's mounts open). Never anyone else's: the filter
 * is this instance's label AND the sandbox label.
 */
/**
 * Which `docker ps` rows (`<id>\t<instance label>`) are this deployment's.
 * Strict: the label must equal `instance`. copilot-v2 also takes an EMPTY
 * label (containers from before the label existed); CAC never does, because
 * on a dockerd shared with copilot-v2 production an unlabeled sandbox is
 * copilot-v2's. Belt and braces with the ANDed `--filter`s.
 */
export function selectOwnSandboxes(psOutput, instance) {
  if (!instance) return [];
  return String(psOutput || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [id, label = ""] = line.split("\t");
      return { id: id.trim(), label: label.trim() };
    })
    .filter(({ id, label }) => id && label === instance)
    .map(({ id }) => id);
}

/** The key a sandbox with NO instance label is counted under (not a valid instance name, so it cannot collide). */
export const UNLABELED_INSTANCE = "(unlabeled)";

/**
 * Count sandbox containers per `unieai.instance` value, from `docker ps` rows
 * `<id>\t<instance label>` (the shape selectOwnSandboxes reads; the id keeps an
 * empty label from vanishing when dockerCmd trims the output). Pure.
 * Returns `{ own, foreign: { "<instance>": n } }`.
 */
export function countSandboxesByInstance(psOutput, instance) {
  let own = 0;
  const foreign = {};
  for (const line of String(psOutput || "").split("\n")) {
    const [id = "", label = ""] = line.split("\t");
    if (!id.trim()) continue;
    const name = label.trim() || UNLABELED_INSTANCE;
    if (name === instance) own += 1;
    else foreign[name] = (foreign[name] || 0) + 1;
  }
  return { own, foreign };
}

/**
 * Boot, docker mode: log ONE warn line when this dockerd runs sandboxes that
 * belong to another instance. Adoption and reaping select by instance label
 * EQUALITY (selectOwnSandboxes), so such sandboxes are invisible to this
 * process: never adopted, never reaped, never counted. That is right for a
 * neighbour (copilot-v2 production on the same dockerd), and silently wrong
 * when they are this deployment's own sandboxes under its previous name:
 * Rabi's in-tree copy defaults SANDBOX_INSTANCE to `copilot-v2`, this one to
 * `cac`, so switching code without setting the variable strands every live
 * sandbox. Read-only: lists, never touches. Docker unavailable → null, quietly.
 */
export async function warnForeignInstanceSandboxes({ instance = resolveSandboxInstance(), dockerRunner = dockerCmd, logger = log } = {}) {
  let out;
  try {
    out = await dockerRunner([
      "ps", "-a",
      "--filter", "label=unieai.sandbox=1",
      "--format", `{{.ID}}\t{{.Label "${SANDBOX_INSTANCE_LABEL}"}}`,
    ], { timeoutMs: 10_000 });
  } catch (err) {
    logger("info", "sandbox.foreign_instance_scan_skipped", { error: String(err?.message || err).slice(0, 200) });
    return null;
  }
  const counts = countSandboxesByInstance(out, instance);
  const names = Object.keys(counts.foreign);
  if (names.length) {
    const total = names.reduce((n, k) => n + counts.foreign[k], 0);
    logger("warn", "sandbox.foreign_instance_sandboxes", {
      instance,
      foreign: counts.foreign,
      message: `${total} sandbox container(s) on this dockerd carry another ${SANDBOX_INSTANCE_LABEL} than "${instance}" (${names.join(", ")}). `
        + "This process will not adopt, reap or count them. If they are THIS deployment's sandboxes under its previous name "
        + "(Rabi's in-tree runtime labels them \"copilot-v2\"), stop this process and restart it with SANDBOX_INSTANCE=<that name> so they are adopted; "
        + `otherwise they belong to another deployment and must be left alone. Containers with no instance label are counted as ${UNLABELED_INSTANCE}; `
        + "no SANDBOX_INSTANCE value makes this process adopt those.",
    });
  }
  return counts;
}

export async function reapOrphanContainers({ dockerRunner = dockerCmd, instance = resolveSandboxInstance(), reason = "boot" } = {}) {
  let ids = [];
  try {
    const out = await dockerRunner([
      "ps", "-q",
      "--filter", "label=unieai.sandbox=1",
      "--filter", `label=${SANDBOX_INSTANCE_LABEL}=${instance}`,
    ]);
    ids = String(out || "").split("\n").map((x) => x.trim()).filter(Boolean);
  } catch (err) {
    log("warn", "docker.orphan_scan_failed", { error: err?.message });
    return { reaped: 0 };
  }
  if (ids.length === 0) return { reaped: 0 };
  // In parallel: at shutdown the whole stop has about 10 s.
  const results = await Promise.all(ids.map(async (id) => {
    try {
      await dockerRunner(["rm", "-f", id], { timeoutMs: 20_000 });
      return true;
    } catch (err) {
      log("warn", "docker.orphan_reap_failed", { containerId: id, error: err?.message });
      return false;
    }
  }));
  const reaped = results.filter(Boolean).length;
  log("info", "docker.orphans_reaped", { found: ids.length, reaped, instance, reason });
  return { reaped };
}

// ---- boot-time ADOPTION (instead of reaping) ----
//
// 2026-10-29: a sandbox-runtime redeploy reaped every user sandbox, and one of
// them was a long video render half way through. The reaper's premise — "the
// pool map died with the old process, so these containers are unreachable" —
// is only true because nothing tried to rebuild the map. The containers carry
// enough labels (and `docker inspect` carries the rest: env, limits, mounts)
// to rebuild a faithful pool entry, so a restart now ADOPTS what it can and
// reaps only what it cannot vouch for.
//
// What survives adoption: the container, every process inside it (background
// jobs, `nohup … &`, a dev server), /tmp, installed packages, the workspace
// mount. What does not: anything the OLD sandbox-runtime process held in its
// own memory — in-flight exec streams (their output pipes were children of
// the old process), long-lived process handles (`/processes`, stdio MCP
// servers it spawned), interactive terminals, the group-git base commit. The
// processes behind those handles may still be running in the container; the
// new process simply has no handle to them.
//
// Gated by SANDBOX_ADOPT_ON_START (default on, see config.pool.adoptOnStart);
// off means server.mjs calls reapOrphanContainers exactly as before.

/**
 * Version of the label schema below. A container WITHOUT it predates adoption
 * and only carries sandbox-id / user-id / session-id / owner; it is adopted
 * with config defaults where it can be verified, reaped where it cannot.
 */
export const ADOPT_LABEL_VERSION = "1";

/**
 * The extra labels a later process needs to rebuild a pool entry. Values that
 * are absent are omitted (buildDockerRunArgs drops empty labels), so "label
 * missing" always means "use the default", never "the caller said empty".
 */
export function adoptionLabels({
  workspaceMode, workspaceMountPath, networkPolicy, ttlSec, idleTimeoutSec, endUserId, resourceQuota,
  imageOverride = null,
  createdAt = Date.now(),
} = {}) {
  const pos = (v) => (Number(v) > 0 ? String(Number(v)) : "");
  return {
    "adopt-v": ADOPT_LABEL_VERSION,
    "workspace-mode": workspaceMode === "user" ? "user" : "ephemeral",
    "workspace-mount-path": typeof workspaceMountPath === "string" ? workspaceMountPath : "",
    "network-policy": networkPolicy || "",
    "ttl-sec": pos(ttlSec),
    // Only what the CALLER asked for. Empty = follow the admin policy, which
    // is exactly what the manager does for an entry with no caller window.
    "idle-timeout-sec": pos(idleTimeoutSec),
    // Caller-supplied (OpenAI's `body.user`): no control characters, bounded.
    "end-user-id": endUserId ? String(endUserId).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 256) : "",
    // The quota as REQUESTED (entry.resourceQuota); the effective limits are
    // read back from HostConfig, which is authoritative.
    "quota-cpus": pos(resourceQuota?.cpus),
    "quota-mem-mb": pos(resourceQuota?.memMb),
    "quota-pids": pos(resourceQuota?.pids),
    "created-at": String(createdAt),
    // The per-request image, if the caller asked for one (empty = the
    // deployment's SANDBOX_DOCKER_IMAGE). planAdoption accepts a container on
    // exactly this image even though it is not the deployment's.
    // createSandbox validates the override first (validateImageOverride), so
    // this is the exact ref docker ran — never a cleaned-up or shortened copy
    // that planAdoption would then fail to match against Config.Image.
    "image-override": imageOverride ? String(imageOverride) : "",
  };
}

/** Longest image ref accepted as a per-request override (docker's own refs are far shorter). */
export const IMAGE_OVERRIDE_MAX_LEN = 512;

/**
 * A per-request image (POST /v1/sandboxes body.image). Absent → null (the
 * deployment image). Present → returned unchanged if it is a plain ref: no
 * leading '-', no whitespace or control characters, at most
 * IMAGE_OVERRIDE_MAX_LEN chars.
 * Anything else is refused with a 400 rather than silently cleaned up: the
 * ref is recorded verbatim in the container's labels, and a label that is not
 * exactly the image docker ran makes the container unadoptable on restart.
 */
export function validateImageOverride(value) {
  if (value == null || value === "") return null;
  const ref = typeof value === "string" ? value : "";
  // A leading '-' would be read by `docker run` as a flag, not as the image.
  if (!ref || ref.length > IMAGE_OVERRIDE_MAX_LEN || ref.startsWith("-") || /[\s\u0000-\u001f\u007f]/.test(ref)) {
    throw new SandboxError("bad_request", `invalid image: a plain image reference of at most ${IMAGE_OVERRIDE_MAX_LEN} characters is required`, 400);
  }
  return ref;
}

const ADOPT_SANDBOX_ID = /^docker-[0-9a-f]{8}$/;
// Same shape the allocate route accepts for a shared owner (server.mjs).
const ADOPT_SHARED_OWNER = /^(?:group|org|project):[A-Za-z0-9_-]+$/;
/** Reasons that mean "not ours to touch" — never reaped. */
const ADOPT_KEEP_REASONS = new Set(["not_a_sandbox", "other_instance"]);

function envListToMap(list) {
  const out = {};
  for (const item of Array.isArray(list) ? list : []) {
    const s = String(item);
    const eq = s.indexOf("=");
    if (eq > 0) out[s.slice(0, eq)] = s.slice(eq + 1);
  }
  return out;
}

function positiveNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Decide, from one `docker inspect` object, whether a container can be adopted.
 * Pure: `{ ok: true, record }` or `{ ok: false, reason, keep? }`. `keep` means
 * "not ours, leave it"; any other refusal means "reap it, as before".
 *
 * The checks are about OWNERSHIP first: an adopted entry's userId is what
 * SANDBOX_ENFORCE_OWNERSHIP compares the caller against, and its owner slot
 * decides whose next request reuses it. So the identity labels must be
 * internally consistent (owner = user:<user-id> or a well-formed shared
 * owner) AND the container must actually be mounting the S3 location that
 * owner resolves to TODAY — a tenant migrated to its own bucket since the
 * container started would otherwise be handed a container on the old bucket.
 * Docker labels are set at `docker run` and immutable, and the guest cannot
 * change its own env as seen by inspect, so neither is forgeable from inside.
 */
export function planAdoption(inspect, {
  instance = resolveSandboxInstance(),
  now = Date.now(),
  resolveLocation = resolveWorkspaceLocation,
  // What THIS process would create today. Each is optional (null/undefined =
  // "don't check"), so the pure function stays usable on a bare inspect; the
  // docker backend always passes all of them (adoptRunningSandboxes).
  //   · hostMountMode   — true: /workspace must be a bind (host / host-premounted);
  //                       false: it must NOT be (in-guest weed mount).
  //   · expectedNetwork — the SANDBOX_DOCKER_NETWORK a non-deny sandbox joins.
  //   · allowedImages   — image NAMES (Config.Image) this deployment runs.
  //   · currentImageId  — with requireCurrentImage, the image ID the container
  //                       must run (SANDBOX_ADOPT_REQUIRE_CURRENT_IMAGE=on).
  hostMountMode = null,
  expectedNetwork = null,
  allowedImages = null,
  currentImageId = null,
  requireCurrentImage = false,
  //   · overrideImageIds — with requireCurrentImage, { ref: image ID now } for
  //                       the per-request override refs (unieai.image-override).
  //                       A ref missing here is unverifiable, like currentImageId.
  overrideImageIds = null,
  //   · overrideAllowed — (ref) → allowlist entry | null (image-allowlist.mjs).
  //                       null = don't check (the pure function on a bare
  //                       inspect). The docker backend always passes it, so an
  //                       override that is no longer allowlisted — or whose
  //                       entry no longer lets it keep the image's own user —
  //                       is reaped on restart rather than handed back.
  overrideAllowed = null,
} = {}) {
  const no = (reason, extra = {}) => ({ ok: false, reason, ...extra });
  const labels = inspect?.Config?.Labels || {};
  if (labels["unieai.sandbox"] !== "1") return no("not_a_sandbox", { keep: true });
  // CAC: an unlabeled sandbox is never ours. copilot-v2 adopts unlabeled
  // pre-upgrade containers; on a dockerd shared with copilot-v2 production
  // those are ITS sandboxes, so they are left alone (kept, not reaped).
  const inst = labels[SANDBOX_INSTANCE_LABEL] ?? "";
  if (inst !== instance) return no("other_instance", { keep: true });

  const state = inspect?.State || {};
  if (!state.Running || state.Paused || state.Restarting || state.Dead) {
    return no(`not_running:${state.Status || "unknown"}`);
  }
  // A container whose own healthcheck says it is broken is not adopted (the
  // image ships none today; this is for the day it does).
  if (state.Health?.Status === "unhealthy") return no("unhealthy");
  const hc0 = inspect?.HostConfig || {};
  // createSandbox never passes --privileged; a privileged container with our
  // labels was not made by this code path and is not handed to a user.
  if (hc0.Privileged === true) return no("privileged");
  const imageName = String(inspect?.Config?.Image || "");
  // A sandbox created with a per-request image (POST /v1/sandboxes body.image,
  // createSandbox's imageOverride) records that image in its labels; the same
  // create path accepts it today, so adoption accepts it too — as long as the
  // container really runs the image it was labelled with.
  const overrideImage = String(labels["unieai.image-override"] || "");
  const isRecordedOverride = overrideImage !== "" && overrideImage === imageName;
  if (Array.isArray(allowedImages) && allowedImages.length && !allowedImages.includes(imageName) && !isRecordedOverride) {
    return no("image_not_allowed");
  }
  if (isRecordedOverride && typeof overrideAllowed === "function") {
    const entry = overrideAllowed(overrideImage);
    if (!entry) return no("image_override_not_allowed");
    if (!entry.imageUser && String(inspect?.Config?.User || "") !== OVERRIDE_DEFAULT_USER) {
      return no("image_override_user_mismatch");
    }
  }
  if (requireCurrentImage) {
    // An override sandbox is judged against what ITS ref points at now, not
    // the deployment image's ID (which it never ran).
    const wantId = isRecordedOverride ? (overrideImageIds?.[overrideImage] || null) : currentImageId;
    if (!wantId) return no("image_unverifiable");
    if (String(inspect?.Image || "") !== wantId) return no("image_outdated");
  }
  const containerId = String(inspect?.Id || "");
  if (!containerId) return no("no_container_id");
  const sandboxId = String(labels["unieai.sandbox-id"] || "");
  if (!ADOPT_SANDBOX_ID.test(sandboxId)) return no("no_sandbox_id");
  const name = String(inspect?.Name || "").replace(/^\//, "");
  if (name && name !== sandboxId) return no("name_mismatch");

  const userId = String(labels["unieai.user-id"] || "");
  // An owner-less sandbox can never pass ownership enforcement and nothing can
  // find it by session/owner after a restart; adopting it only holds RAM.
  if (!userId) return no("no_user_id");
  const owner = String(labels["unieai.owner"] || "");
  if (!(owner === `user:${userId}` || ADOPT_SHARED_OWNER.test(owner))) return no("owner_unverifiable");

  const env = envListToMap(inspect?.Config?.Env);
  const bucket = env.WORKSPACE_BUCKET || "";
  const subpath = env.WORKSPACE_PATH || "";
  if (!bucket || !subpath) return no("no_workspace_env");

  const labelled = labels["unieai.adopt-v"] === ADOPT_LABEL_VERSION;
  const mountPathLabel = labelled ? String(labels["unieai.workspace-mount-path"] || "") : "";
  let workspaceMode;
  let expected;
  try {
    if (mountPathLabel) {
      expected = resolveLocation({ workspaceMountPath: mountPathLabel });
      workspaceMode = labels["unieai.workspace-mode"] === "user" ? "user" : "ephemeral";
    } else {
      if (labelled && labels["unieai.workspace-mode"] !== "user") return no("ephemeral_without_mount_path");
      // Legacy containers: every one that could be created without a mount
      // path was user mode (ephemeral + no mount path refuses to start), so
      // user mode is the only reading — and it is VERIFIED below, not assumed.
      expected = resolveLocation({ workspaceMode: "user", workspaceOwner: owner });
      workspaceMode = "user";
    }
  } catch {
    return no("workspace_location_unresolvable");
  }
  if (expected?.bucket !== bucket || expected?.subpath !== subpath) {
    return no(labelled ? "workspace_location_changed" : "legacy_location_unverifiable");
  }

  let networkPolicy = null;
  try {
    networkPolicy = normalizeNetworkPolicy(labels["unieai.network-policy"]);
  } catch {
    networkPolicy = null;
  }
  const hc = inspect?.HostConfig || {};
  if (!networkPolicy && hc.NetworkMode === "none") networkPolicy = NETWORK_POLICY_DENY;
  // Network: an egress_deny sandbox must actually be on `--network none` (the
  // promise the label records); any other must be on the network this
  // deployment uses now — a sandbox network that was moved (e.g. to take the
  // filer off it) must not keep serving containers on the old one.
  if (networkPolicy === NETWORK_POLICY_DENY) {
    if (hc.NetworkMode !== "none") return no("network_policy_violated");
  } else if (expectedNetwork && hc.NetworkMode !== expectedNetwork) {
    return no("network_changed");
  }

  if (!validLibraryMount(inspect)) return no("library_mount_invalid");
  const mounts = Array.isArray(inspect?.Mounts) ? inspect.Mounts : [];
  const bindAt = (dest) => mounts.find((m) => m?.Destination === dest && m?.Type === "bind")?.Source || null;
  // Mount mode: an in-guest container holds CAP_SYS_ADMIN, /dev/fuse and a
  // filer route — exactly what a switch to a host mode was made to remove — so
  // it is not carried across that switch; and a bind-mounted container cannot
  // be served by an in-guest process that has no host-mount manager to hold
  // its mount.
  if (hostMountMode === true && !bindAt("/workspace")) return no("mount_mode_changed");
  if (hostMountMode === false && bindAt("/workspace")) return no("mount_mode_changed");
  const quota = labelled
    ? {
        cpus: positiveNumber(labels["unieai.quota-cpus"]),
        memMb: positiveNumber(labels["unieai.quota-mem-mb"]),
        pids: positiveNumber(labels["unieai.quota-pids"]),
      }
    : null;
  const resourceQuota = quota && Object.values(quota).some((v) => v != null)
    ? Object.fromEntries(Object.entries(quota).filter(([, v]) => v != null))
    : null;

  return {
    ok: true,
    record: {
      sandboxId,
      containerId,
      userId,
      sessionId: String(labels["unieai.session-id"] || "") || null,
      workspaceOwner: owner,
      workspaceMode,
      workspaceMountPath: mountPathLabel || null,
      endUserId: (labelled && labels["unieai.end-user-id"]) || null,
      idleTimeoutSec: labelled ? positiveNumber(labels["unieai.idle-timeout-sec"]) : null,
      ttlSec: labelled ? positiveNumber(labels["unieai.ttl-sec"]) : null,
      networkPolicy,
      resourceQuota,
      image: inspect?.Config?.Image || null,
      // The per-request image this container was created with (null = the
      // deployment image). The pool keys the owner's singleton slot on it.
      imageOverride: isRecordedOverride ? overrideImage : null,
      bucket,
      subpath,
      limits: {
        cpus: Number(hc.NanoCpus) > 0 ? Number(hc.NanoCpus) / 1e9 : 0,
        memoryMb: Number(hc.Memory) > 0 ? Math.round(Number(hc.Memory) / (1024 * 1024)) : 0,
      },
      createdAt: positiveNumber(labels["unieai.created-at"]) ?? (Date.parse(inspect?.Created || "") || now),
      workspaceBind: bindAt("/workspace"),
      snapshotBind: bindAt("/snapshots"),
      legacy: !labelled,
    },
  };
}

/** The durable snapshot store's filer path, a sibling of `workspace` (see createSandbox). */
export function snapshotSubpathFor(subpath) {
  return String(subpath).replace(/(^|\/)workspace$/, "$1.snapshots");
}

/** The probe that says the container still has a usable /workspace. */
export const ADOPT_WORKSPACE_PROBE = "mountpoint -q /workspace && ls /workspace >/dev/null";

// ---- backend implementation ----

export function createDockerClient({
  image = process.env.SANDBOX_DOCKER_IMAGE ?? DEFAULT_DOCKER_IMAGE,
  network = process.env.SANDBOX_DOCKER_NETWORK ?? undefined,
  // 用哪一個 docker runtime（runsc / kata-runtime / …）。空字串＝維持現狀，
  // 不在指令上多加任何東西。沒有「失敗就退回預設 runtime」的補救路徑：runtime
  // 不存在時 docker run 直接失敗、沙盒開不起來，而那正是該發生的事。
  dockerRuntime = config.dockerRuntime,
  // Default per-sandbox resource caps applied when the caller's allocate
  // request omits resource_quota (the common case — the engine usually does).
  // SAFE-BY-DEFAULT: 2048MB RAM with swap pinned to RAM (zero swap) — the cap
  // previously existed only as a compose env, so any deploy that forgot to set
  // SANDBOX_DEFAULT_MEMORY_MB ran every sandbox UNCAPPED and a single runaway
  // could OOM the whole host (incl. co-located stacks on a shared box). Set the
  // env to 0 explicitly to opt back into unlimited.
  defaultMemoryMb = parseIntEnv(process.env.SANDBOX_DEFAULT_MEMORY_MB, 2048),
  defaultMemorySwapMb = parseIntEnv(
    process.env.SANDBOX_DEFAULT_MEMORY_SWAP_MB,
    parseIntEnv(process.env.SANDBOX_DEFAULT_MEMORY_MB, 2048),
  ),
  // SAFE-BY-DEFAULT, and it was the ONE knob here that wasn't: this read
  // `process.env.SANDBOX_DEFAULT_CPUS ?? ""`, so an unset env meant no --cpus
  // at all and one tenant's build could take every core on a box that is also
  // running production. (It also emitted a literal `--cpus 0` when the env was
  // "0", because "0" is a truthy string — an accidental flag, not an intent.)
  // 2 cores matches the deployed compose default and .env.example, is a quarter
  // of this 8-core host, and still lets a `npm ci` or a test run finish at a
  // sane speed. Set SANDBOX_DEFAULT_CPUS=0 to opt back into unlimited.
  defaultCpus = parseFloatEnv(process.env.SANDBOX_DEFAULT_CPUS, 2),
  // SAFE-BY-DEFAULT, same reasoning as defaultMemoryMb above: an unset env must
  // not mean "unlimited". A sandbox has no legitimate need for hundreds of
  // processes, and PidsLimit was measured as unset (<nil>) on this host, so a
  // fork bomb in one agent's bash tool could take down every co-located stack.
  // 512 is ~50x a busy agent session (node + weed + a build) and still a hard
  // ceiling. Set SANDBOX_DEFAULT_PIDS_LIMIT=0 to opt back into unlimited.
  defaultPidsLimit = parseIntEnv(process.env.SANDBOX_DEFAULT_PIDS_LIMIT, 512),
  // SAFE-BY-DEFAULT: verified against the real image (mounts in 200ms with
  // --cap-drop ALL --cap-add SYS_ADMIN). Set SANDBOX_CAP_DROP_ALL=0 to disable.
  capDropAll = process.env.SANDBOX_CAP_DROP_ALL !== "0",
  // OPT-IN ONLY — the sole exception to safe-by-default in this constructor,
  // because enabling it is an outage: it disables setuid escalation and the
  // uid-1000 sandbox reaches CAP_SYS_ADMIN for its FUSE mount ONLY through
  // setuid-root fusermount. Measured: /workspace never mounts. See note (2).
  noNewPrivileges = process.env.SANDBOX_NO_NEW_PRIVILEGES === "1",
  // Rootfs (scratch) ceiling in GB. NOTE this bounds only the container's own
  // writable layer — /workspace is a FUSE mount and is NOT covered. Emitted
  // only when the daemon's storage driver actually enforces it (see
  // storageQuotaSupported); on this host it is probed and skipped.
  // SANDBOX_DEFAULT_STORAGE_SIZE_GB=0 disables it entirely.
  defaultStorageSizeGb = parseIntEnv(process.env.SANDBOX_DEFAULT_STORAGE_SIZE_GB, 20),
  // Escape hatch for operators who KNOW their overlay2 is on xfs+pquota, which
  // the driver name alone cannot tell us.
  storageQuotaForce = process.env.SANDBOX_STORAGE_QUOTA_FORCE === "1",
  // 單檔上限（bytes）。磁碟這一面唯一真的生效的硬上限 —— `--storage-opt size=`
  // 在這台主機的 driver 上量過是無效的，所以它是 fail-open 的那一半，而這一個
  // 不依賴任何探測。見 pool/disk-guard.mjs 的檔頭。
  defaultFsizeBytes = fsizeBytes(resolveDiskLimits(process.env).fsizeGb),
  // WHERE /workspace is mounted. The DEFAULT is "host-premounted" (since
  // 26.11.3.2): a root unit mounts the tree and the container gets a bind
  // mount, which is what lets the container lose CAP_SYS_ADMIN, /dev/fuse and
  // — the point — its route to the filer. "host" = sandbox-runtime mounts it
  // per sandbox. "in-guest" = the image entrypoint weed-mounts it, which forces
  // every sandbox to hold a route to an anonymous filer; ask for it with
  // SANDBOX_WORKSPACE_MOUNT=in-guest.
  workspaceMountMode = resolveWorkspaceMountMode(process.env),
  // The host-side mount manager (cube/host-mount.mjs). Injected rather than
  // constructed here so the argv tests need no weed binary and no filer.
  hostMount = null,
  // The group the host mount shows S3-written files to (filer gid 0 → this gid).
  // Joined by every host-mounted sandbox; see cube/workspace-group.mjs for why a
  // GROUP and never a uid (2026-09-26, UAT B1-D1 and the reverted uid map).
  workspaceGid = resolveWorkspaceGid(process.env),
  // Test seam — override the CLI runner to avoid spawning real Docker.
  dockerRunner = dockerCmd,
} = {}) {
  // BOTH host modes mean "the mount is not in the guest": `host` has this
  // process mount per sandbox, `host-premounted` binds subpaths of a tree a
  // root-owned unit already mounted. Everything downstream — no filer route
  // needed, no S3 credential in the guest, no-new-privileges safe, egress_deny
  // enforceable — follows from the mount being outside the guest, not from
  // which of the two put it there.
  const hostMountMode =
    workspaceMountMode === WORKSPACE_MOUNT_HOST || workspaceMountMode === WORKSPACE_MOUNT_HOST_PREMOUNTED;
  if (hostMountMode && !hostMount) {
    // Fail at construction, not at the first allocate: a deployment that asked
    // for host mounts and did not get a manager would otherwise fall back to
    // the in-guest path and quietly keep the filer route it thought it removed.
    throw new SandboxError(
      "config_error",
      `SANDBOX_WORKSPACE_MOUNT=${workspaceMountMode} requires a host mount manager `
        + `(createHostMountManager, or createPreMountedHostMountManager for host-premounted)`,
      500,
    );
  }
  // With the mount out of the guest there is no setuid fusermount left to
  // preserve, so the flag that BREAKS every in-guest sandbox becomes the safe
  // default here. SANDBOX_NO_NEW_PRIVILEGES=0 still forces it off.
  const effectiveNoNewPrivileges = hostMountMode
    ? process.env.SANDBOX_NO_NEW_PRIVILEGES !== "0"
    : noNewPrivileges;
  // Only the host modes: the in-guest entrypoint mounts inside the container and
  // maps its own ids there, so a host gid means nothing to it.
  const groupAdd = hostMountMode && workspaceGid ? [workspaceGid] : [];
  if (hostMountMode && !workspaceGid) {
    log("warn", "docker.workspace_group_disabled", {
      note: "no workspace gid — sandboxes join no group, so files written through S3 (uploads, the agent's write/edit) stay root 0660 and unreadable to the sandbox's shell. See cube/workspace-group.mjs",
    });
  }

  // sandboxId -> { containerId, meta, createdAt }
  const sandboxes = new Map();
  const prepareLibrary = createLibraryPreparer(dockerRunner, resolvePullPolicy);

  // Memoized one-shot probe of the daemon's storage driver. Cached because it
  // cannot change under a running daemon and createSandbox is on the hot path.
  // Fails CLOSED on the flag (skip the quota) and OPEN on the sandbox (still
  // create it) — a hardening flag must never be the reason a sandbox won't boot.
  if (isS3CredentialOmitMode(process.env.SANDBOX_S3_CREDENTIALS)) {
    log("info", "docker.s3_credentials_omitted", {
      note: "SANDBOX_S3_CREDENTIALS=omit — sandboxes will NOT receive S3_ACCESS_KEY/S3_SECRET_KEY. /workspace still mounts (weed mount uses the filer over gRPC). Unset the env to restore the previous behaviour.",
    });
  }

  let storageQuotaProbe = null;
  function probeStorageQuota() {
    if (storageQuotaProbe) return storageQuotaProbe;
    storageQuotaProbe = (async () => {
      if (storageQuotaForce) return true;
      try {
        const driver = String(
          await dockerRunner(["info", "--format", "{{.Driver}}"], { timeoutMs: 10_000 }),
        ).trim();
        const supported = storageQuotaSupported(driver);
        if (!supported) {
          log("info", "docker.storage_quota_skipped", {
            driver,
            note: "--storage-opt size= is not enforced by this storage driver (it may be silently accepted); skipping rather than shipping a cap that caps nothing. Set SANDBOX_STORAGE_QUOTA_FORCE=1 if this is overlay2 on xfs+pquota.",
          });
        }
        return supported;
      } catch (err) {
        log("warn", "docker.storage_quota_probe_failed", {
          error: err?.message,
          note: "could not read the daemon storage driver; skipping --storage-opt",
        });
        return false;
      }
    })();
    return storageQuotaProbe;
  }

  /**
   * `{ current, max }` from the daemon: `docker stats` reads the container's
   * pids cgroup from the host, so it works when nothing can start inside.
   * The limit is what this process gave `--pids-limit` at boot; an adopted
   * container (created before a restart of this process) is asked instead.
   */
  async function pidsUsageOf(entry) {
    const raw = String(await dockerRunner(
      ["stats", "--no-stream", "--format", "{{.PIDs}}", entry.containerId],
      { timeoutMs: 8_000 },
    )).trim();
    const current = Number.parseInt(raw, 10);
    if (!Number.isFinite(current)) return null;
    let max = Number(entry.limits?.pidsLimit) || 0;
    if (!max) {
      const lim = String(await dockerRunner(
        ["inspect", "-f", "{{.HostConfig.PidsLimit}}", entry.containerId],
        { timeoutMs: 5_000 },
      ).catch(() => "")).trim();
      max = Number.parseInt(lim, 10) > 0 ? Number.parseInt(lim, 10) : 0;
    }
    return { current, max: max || null };
  }

  function getSandbox(sandboxId) {
    const entry = sandboxes.get(sandboxId);
    if (!entry) {
      throw new SandboxError("sandbox_not_found", `sandbox ${sandboxId} not found`, 404);
    }
    return entry;
  }

  return {
    backend: "docker",

    async createSandbox({
      userId, sessionId, image: requestedImage, resourceQuota, ttlSec, networkPolicy,
      workspaceMountPath, workspaceMode, workspaceOwner, env: callerEnv = {},
      // Only recorded as labels (see adoptionLabels): the manager owns both, but
      // a restarted manager can only rebuild its entry from what the container
      // carries. Other backends ignore them.
      idleTimeoutSec, metadata,
    } = {}) {
      // Refused before anything is started: a malformed ref is a 400
      // (validateImageOverride), one the operator has not allowlisted a 403
      // (image-allowlist.mjs). The route checks the same thing first; this is
      // the argv's own exit, so no other path can skip it.
      const authorized = authorizeImageOverride(requestedImage, { context: { userId: userId || null, sessionId: sessionId || null } });
      const imageOverride = authorized?.ref ?? null;
      // Arbitrary caller-selected images may have a different ABI. Only the
      // deployment's standard image consumes its operator-managed library.
      // No isolation requirement: docker gives every container its own writable
      // layer over an image mount, so even an in-guest sandbox (SYS_ADMIN) that
      // remounts it read-write changes only its own view (scripts/library-smoke.mjs in CAC).
      const library = imageOverride ? null : await prepareLibrary(image);
      const { bucket, subpath } = resolveWorkspaceLocation({
        workspaceMountPath, workspaceMode, workspaceOwner,
      });

      // Refuse an isolation request we cannot honour, rather than accepting it
      // and starting a fully-connected container (which is what happened
      // before). In-guest mode NEEDS the filer route; `--network none` there
      // means /workspace never mounts and no sandbox ever boots.
      const policy = normalizeNetworkPolicy(networkPolicy);
      if (policy === NETWORK_POLICY_DENY && !hostMountMode) {
        throw new SandboxError(
          "network_policy_unenforceable",
          "network_policy=egress_deny cannot be enforced while the sandbox mounts its own " +
            "/workspace (SANDBOX_WORKSPACE_MOUNT=in-guest): the guest must reach the SeaweedFS " +
            "filer to mount at all. Use SANDBOX_WORKSPACE_MOUNT=host-premounted (the default) to make it enforceable.",
          409,
        );
      }

      // In host-mount mode the object-store credential is pointless in the
      // guest (it has nothing to talk to) — never ship a credential a process
      // has no use for.
      const baseEnv = buildContainerEnv({
        callerEnv,
        bucket,
        subpath,
        ...(hostMountMode ? { s3CredentialMode: "omit" } : {}),
      });
      const containerEnv = hostMount?.driver === HOST_MOUNT_DRIVER_S3 ? withGitSafeDirectory(baseEnv) : baseEnv;
      const sandboxId = `docker-${randomUUID().slice(0, 8)}`;

      // Take the host-side mount BEFORE starting the container: a container
      // with no workspace is worse than no container.
      let workspaceHold = null;
      let snapshotHold = null;
      if (hostMountMode) {
        workspaceHold = await hostMount.acquire({ bucket, subpath });
        // The durable snapshot store the in-guest entrypoint mounts at
        // /snapshots is a SIBLING filer path, and losing it silently would turn
        // "版本歷史" into ephemeral state. Best-effort, exactly as the
        // entrypoint treats it: a failure degrades snapshots, it does not fail
        // the sandbox. Toggle with SANDBOX_DURABLE_SNAPSHOTS=0.
        if (process.env.SANDBOX_DURABLE_SNAPSHOTS !== "0") {
          // `.snapshots` is a SIBLING of `workspace`, and the anchor has to
          // cope with `workspace` being the whole subpath — which it is for a
          // tenant on its own bucket, where the bucket root plays the part
          // `users/<id>/` plays in the shared layout. The old form required a
          // preceding `/`, so an isolated tenant got `workspace/.snapshots`:
          // snapshots written INSIDE the workspace, visible to the agent, and
          // nowhere near what a migration copied. Found by running the
          // migration tool against a real tenant, not by reading this line.
          const snapSubpath = snapshotSubpathFor(subpath);
          try {
            snapshotHold = await hostMount.acquire({ bucket, subpath: snapSubpath });
          } catch (err) {
            log("warn", "docker.host_snapshot_mount_failed", {
              sandboxId, snapSubpath, error: err?.message,
              note: "snapshots fall back to ephemeral for this sandbox",
            });
          }
        }
      }
      const releaseHolds = () => {
        try { workspaceHold?.release(); } catch { /* best-effort */ }
        try { snapshotHold?.release(); } catch { /* best-effort */ }
      };

      // Resource quota → docker run flags. resourceQuota is the shared shape
      // used by stub (memMb / cpus / pids). `pids` USED to be dropped here with
      // the note "isn't translatable to docker run" — that was wrong: it maps
      // directly onto --pids-limit, and the measured consequence of dropping it
      // was containers running with PidsLimit=<nil> (unbounded). It is now
      // honored. Every field goes through resolveQuotaField, so a caller that
      // omits one — OR sends a 0 / a negative / a non-number, which used to
      // remove the cap entirely — falls back to the deployment-wide default and
      // no sandbox runs uncapped by accident (see createDockerClient defaults).
      // 部署預設，或管理後台「自訂每台資源」開著時的數字（pool/policy.mjs）。只在開機這一刻讀。
      const base = resourceDefaults({ cpus: defaultCpus, memoryMb: defaultMemoryMb, pidsLimit: defaultPidsLimit });
      const cpus = resolveQuotaField("cpus", resourceQuota?.cpus, base.cpus);
      const memoryMb = resolveQuotaField("memMb", resourceQuota?.memMb, base.memoryMb);
      const memorySwapMb = defaultMemorySwapMb || undefined;
      const pidsLimit = resolveQuotaField("pids", resourceQuota?.pids, base.pidsLimit);
      // 後台「每台磁碟上限」或部署預設；driver 不執行配額就不帶。
      const wantStorageGb = storageSizeGbFor(defaultStorageSizeGb);
      const storageSizeGb = wantStorageGb && (await probeStorageQuota())
        ? wantStorageGb
        : undefined;

      const runArgs = (library) => buildDockerRunArgs({
        image: imageOverride || image,
        library,
        env: containerEnv,
        network,
        networkPolicy,
        cpus,
        memoryMb,
        memorySwapMb,
        pidsLimit,
        fsizeLimitBytes: defaultFsizeBytes,
        capDropAll,
        noNewPrivileges: effectiveNoNewPrivileges,
        storageSizeGb,
        runtime: dockerRuntime,
        groupAdd,
        // The s3 mount shows every file as one uid; the sandbox has to be it or
        // it cannot chmod (and git cannot work). Primary group = the workspace
        // group, never the image's default: a uid with no passwd entry would
        // otherwise run with gid 0. This wins over an image override's user: a
        // sandbox that does not own its files cannot write them.
        // Otherwise the deployment image runs as its own USER (uid 1000), exactly
        // as before, and an override as 1000:1000 unless its allowlist entry says
        // user=image.
        user: hostMountMode && hostMount?.sandboxUid
          ? `${hostMount.sandboxUid}:${workspaceGid || hostMount.sandboxUid}`
          : (authorized ? authorized.runAsUser : null),
        fuseFlags: !hostMountMode,
        binds: [...officialHomeMount(userId, workspaceOwner), ...(hostMountMode
          ? [
              `${workspaceHold.mountPath}:/workspace`,
              ...(snapshotHold ? [`${snapshotHold.mountPath}:/snapshots`] : []),
            ]
          : [])],
        entrypoint: hostMountMode ? HOST_MOUNT_ENTRYPOINT : null,
        command: hostMountMode ? HOST_MOUNT_BOOT_COMMAND : [],
        name: sandboxId,
        labels: {
          "sandbox-id": sandboxId,
          "user-id": userId || "",
          "session-id": sessionId || "",
          owner: workspaceOwner || "",
          ...adoptionLabels({
            workspaceMode, workspaceMountPath, networkPolicy: policy, ttlSec, idleTimeoutSec,
            endUserId: metadata?.end_user_id, resourceQuota,
            imageOverride: imageOverride && imageOverride !== image ? imageOverride : null,
          }),
        },
      });

      let containerId;
      try {
        containerId = (await dockerRunner(runArgs(library)).catch(async (err) => {
          if (!library) throw err;
          // The library only saves downloads: whatever is wrong with it, open without it.
          await dockerRunner(["rm", "-f", sandboxId], { timeoutMs: 10_000 }).catch(() => {});
          const id = await dockerRunner(runArgs(null));
          prepareLibrary.failed(library, err);
          return id;
        })).trim();
      } catch (err) {
        releaseHolds();
        log("error", "docker.sandbox_create_failed", {
          sandboxId, error: err?.message, code: err?.code,
        });
        throw explainImageMissing(err, { image: imageOverride || image }) ?? err;
      }

      // `docker run -d` returns once the entrypoint STARTS — not when the in-guest
      // weed-mount of /workspace is ready. Execing before then races the mount (or
      // silently hangs if the mount never completes). Poll until /workspace is a
      // real mountpoint; on timeout, tear down + surface the container logs as the
      // FAILURE STATUS so the caller reports "sandbox didn't start" instead of hanging.
      const readyStart = Date.now();
      let mounted = false;
      let lastErr = "";
      while (Date.now() - readyStart < WORKSPACE_READY_TIMEOUT_MS) {
        try {
          await dockerRunner(["exec", containerId, "sh", "-c", "mountpoint -q /workspace"], { timeoutMs: 5_000 });
          mounted = true;
          break;
        } catch (err) {
          lastErr = err?.message || String(err);
          // Bail early if the container already died (mount crash) — no point polling.
          try {
            const st = await dockerRunner(["inspect", "-f", "{{.State.Running}}", containerId], { timeoutMs: 5_000 });
            if (st.trim() !== "true") break;
          } catch { break; }
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      if (!mounted) {
        const logs = await dockerRunner(["logs", "--tail", "40", containerId], { timeoutMs: 5_000 }).catch(() => "");
        try { await dockerRunner(["rm", "-f", containerId], { timeoutMs: 10_000 }); } catch { /* best-effort */ }
        releaseHolds();
        log("error", "docker.sandbox_mount_timeout", { sandboxId, lastErr, logsTail: logs.slice(-800) });
        throw new SandboxError(
          "sandbox_not_ready",
          `sandbox /workspace did not mount within ${WORKSPACE_READY_TIMEOUT_MS}ms (${lastErr || "no error"}). Container logs:\n${logs.slice(-800)}`,
          503,
        );
      }
      // 這裡以前會再等一個 `/workspace/.opencode` 唯讀 sub-mount 上線（最多 8 秒）。
      // 技能／記憶庫搬到 owner 底下沒掛載的 `.platform` 之後，那個 sub-mount 已經
      // 沒有意義：沙盒裡根本沒有 `.opencode` 可以保護，等待只會替每次開機加上
      // 8 秒的空轉。刪掉等待，同時用上面 buildContainerEnv 的
      // SANDBOX_PROTECT_SYSTEM_DIRS=0 讓 entrypoint 不要再把那個目錄造出來。

      log("info", "docker.sandbox_ready", { sandboxId, mountMs: Date.now() - readyStart });

      sandboxes.set(sandboxId, {
        sandboxId,
        containerId,
        workspaceId: sandboxId, // Docker has no separate workspace id concept
        workspaceMountPath,
        meta: {
          userId, sessionId, image: imageOverride || image,
          resourceQuota, ttlSec, networkPolicy, workspaceMountPath,
          bucket, subpath,
          workspaceMountMode,
        },
        releaseHolds,
        // 開機時給的上限（--cpus / --memory）。cgroup 讀不到上限（memory.max 是 "max"）時，
        // 用量端點就拿這個當分母。0 ＝ 沒設上限。
        limits: { cpus: Number(cpus) || 0, memoryMb: Number(memoryMb) || 0, pidsLimit: Number(pidsLimit) || 0 },
        // 「依主機負載動態調整 CPU」（pool/cpu-tuner.mjs）調的是 limits.cpus；這一格是開機時的固定值，
        // 開關關掉時要回到它。
        baseCpus: Number(cpus) || 0,
        createdAt: Date.now(),
      });

      log("info", "docker.sandbox_created", {
        sandboxId,
        containerId: containerId.slice(0, 12),
        bucket,
        subpath,
        workspaceMountPath,
        // Was hard-coded `false` with "image self-mounts via weed". It is now
        // whatever actually happened, because that line was the record a later
        // audit read to decide whether the guest still needs the filer.
        bindMountHonored: hostMountMode,
        weedMount: !hostMountMode,
        workspaceMountMode,
        networkPolicy: policy || "unset",
      });

      return {
        sandboxId,
        workspaceId: sandboxId,
        workspaceDir: "/workspace",
      };
    },

    async destroySandbox(sandboxId, { keepWorkspace = false } = {}) {
      const entry = sandboxes.get(sandboxId);
      if (!entry) return; // idempotent
      sandboxes.delete(sandboxId);
      // Drop the host mount hold FIRST: the container is going away either way,
      // and a hold leaked by a failing `docker kill` would pin a FUSE mount for
      // the life of the process.
      try { entry.releaseHolds?.(); } catch { /* best-effort */ }
      try {
        // --rm on run means kill is usually enough — fall back to rm -f for
        // belt-and-suspenders in case --rm racing.
        await dockerRunner(["kill", entry.containerId], { timeoutMs: 10_000 });
      } catch (err) {
        // Container may already be gone; try rm -f and log if both fail.
        log("warn", "docker.destroy_kill_failed", {
          sandboxId, message: err?.message,
        });
      }
      try {
        await dockerRunner(["rm", "-f", entry.containerId], { timeoutMs: 10_000 });
      } catch (err) {
        log("warn", "docker.destroy_rm_failed", {
          sandboxId, message: err?.message,
        });
      }
    },

    /**
     * 行程數（含執行緒）：`{ current, max }`，從主機那一側讀（`docker stats`），
     * 所以容器裡一個新行程都起不來的時候也讀得到。讀不到回 null。
     */
    async pidsUsage(sandboxId) {
      const entry = sandboxes.get(sandboxId);
      if (!entry) return null;
      return pidsUsageOf(entry).catch(() => null);
    },

    /**
     * 原地重開這台沙盒：`docker restart`。同一個容器、同一個 id、同一組 bind mount 與
     * 資源上限，容器的檔案系統（含 /tmp、~/.local）也留著 —— 只有**行程**全部重來。
     * 這是行程數被殭屍／漏掉的瀏覽器塞滿時唯一的解法：殭屍殺不掉，只有它的父行程
     * （PID 1）消失時才會一起消失。
     *
     * 跑著的指令、背景 server、終端機都會結束，所以這只由明確的請求觸發
     * （agent 的 sandbox_restart 工具，或使用者），從不自動。
     *
     * 重開之後等 /workspace 再次就緒，跟 createSandbox 同一個判準：FUSE 模式下
     * entrypoint 會重新 weed mount，太早 exec 會撞上還沒掛好的工作區。
     */
    async restartSandbox(sandboxId) {
      const entry = sandboxes.get(sandboxId);
      if (!entry) {
        throw new SandboxError("sandbox_not_found", `sandbox ${sandboxId} not found`, 404);
      }
      const before = await pidsUsageOf(entry).catch(() => null);
      // -t 5：有 --init 的容器 tini 會把 SIGTERM 轉給 entrypoint，幾乎立刻結束；
      // 舊容器的 PID 1 是不理 SIGTERM 的 sleep，等滿 5 秒後 SIGKILL。
      await dockerRunner(["restart", "-t", "5", entry.containerId], { timeoutMs: 60_000 });
      const readyStart = Date.now();
      let ready = false;
      let lastErr = "";
      while (Date.now() - readyStart < WORKSPACE_READY_TIMEOUT_MS) {
        try {
          await dockerRunner(["exec", entry.containerId, "sh", "-c", "mountpoint -q /workspace"], { timeoutMs: 5_000 });
          ready = true;
          break;
        } catch (err) {
          lastErr = err?.message || String(err);
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      const after = await pidsUsageOf(entry).catch(() => null);
      log(ready ? "info" : "warn", "docker.sandbox_restarted", {
        sandboxId, ready, ms: Date.now() - readyStart, before, after, ...(ready ? {} : { lastErr }),
      });
      if (!ready) {
        throw new SandboxError(
          "sandbox_not_ready",
          `sandbox restarted but /workspace did not come back within ${WORKSPACE_READY_TIMEOUT_MS}ms (${lastErr || "no error"})`,
          503,
        );
      }
      return { restarted: true, pidsBefore: before, pidsAfter: after };
    },

    /**
     * 這個容器到現在總共用了多少 CPU（微秒）。閒置回收前量兩次，中間有在用 CPU 就不算閒置 ——
     * `nohup python render.py &` 這種背景工作讓指令立刻結束，之後沒有任何 exec 在跑，
     * 只看 exec 的話它會在閒置窗到期時被砍。讀的是容器自己的 cgroup（v2 的 cpu.stat，
     * 退回 v1 的 cpuacct.usage）；讀不到回 null，呼叫端就照原本的規則回收。
     */
    async cpuUsageUsec(sandboxId) {
      const entry = sandboxes.get(sandboxId);
      if (!entry) return null;
      try {
        const out = await dockerRunner([
          "exec", entry.containerId, "sh", "-c",
          "cat /sys/fs/cgroup/cpu.stat 2>/dev/null || echo cpuacct_ns $(cat /sys/fs/cgroup/cpuacct/cpuacct.usage 2>/dev/null)",
        ], { timeoutMs: 5_000 });
        const v2 = /^usage_usec\s+(\d+)/m.exec(out);
        if (v2) return Number(v2[1]);
        const v1 = /^cpuacct_ns\s+(\d+)/m.exec(out);
        return v1 ? Math.floor(Number(v1[1]) / 1000) : null;
      } catch {
        return null;
      }
    },

    /**
     * 概覽「環境」卡的 CPU／記憶體：一次 `docker exec` 讀容器自己的 cgroup v2 檔案。
     * 走 dockerRunner，不走 /exec —— 那一條會 touchActivity，輪詢就讓沙盒永遠不被回收。
     * 讀不到（cgroup v1、容器剛好沒了）回 null；上限讀不到就用開機時給的 --cpus／--memory。
     */
    async resourceUsage(sandboxId) {
      const entry = sandboxes.get(sandboxId);
      if (!entry) return null;
      try {
        const out = await dockerRunner([
          "exec", entry.containerId, "sh", "-c", CGROUP_USAGE_SCRIPT,
        ], { timeoutMs: 5_000 });
        const parsed = parseCgroupUsage(out);
        return {
          cpuUsageUsec: parsed.cpuUsageUsec,
          cpuLimitCores: parsed.cpuLimitCores ?? (entry.limits?.cpus > 0 ? entry.limits.cpus : null),
          memoryCurrentBytes: parsed.memoryCurrentBytes,
          memoryMaxBytes: parsed.memoryMaxBytes ?? (entry.limits?.memoryMb > 0 ? entry.limits.memoryMb * 1024 * 1024 : null),
        };
      } catch {
        return null;
      }
    },

    /**
     * 這台的 CPU：固定值（開機時的 --cpus；被接回來的容器讀它的 quota 標籤，沒有就是部署預設）與
     * 現在的值。0 ＝ 沒有上限（SANDBOX_DEFAULT_CPUS=0），動態調整就不碰它。
     */
    cpuLimits(sandboxId) {
      const entry = sandboxes.get(sandboxId);
      if (!entry) return null;
      const quota = Number(entry.meta?.resourceQuota?.cpus);
      const base = entry.baseCpus ?? (quota > 0 ? quota : resourceDefaults({ cpus: defaultCpus, memoryMb: defaultMemoryMb, pidsLimit: defaultPidsLimit }).cpus);
      return { base: Number(base) || 0, current: Number(entry.limits?.cpus) || 0 };
    },

    /** 就地改一台在跑的容器的 CPU 上限（docker update --cpus，不重開、行程照跑）。 */
    async setCpus(sandboxId, cpus) {
      const entry = getSandbox(sandboxId);
      await dockerRunner(["update", "--cpus", String(cpus), entry.containerId], { timeoutMs: 10_000 });
      entry.limits = { ...(entry.limits || {}), cpus: Number(cpus) };
    },

    async pauseSandbox(sandboxId) {
      const entry = getSandbox(sandboxId);
      await dockerRunner(["pause", entry.containerId], { timeoutMs: 10_000 });
    },

    async resumeSandbox(sandboxId) {
      const entry = getSandbox(sandboxId);
      await dockerRunner(["unpause", entry.containerId], { timeoutMs: 10_000 });
    },

    async listSandboxes() {
      return Array.from(sandboxes.values()).map((entry) => ({
        sandboxId: entry.sandboxId,
        workspaceId: entry.workspaceId,
        createdAt: entry.createdAt,
      }));
    },

    /**
     * Boot-time adoption: register this instance's running sandbox containers
     * (left by a previous process) instead of reaping them. Containers that
     * cannot be vouched for (planAdoption refuses, the workspace probe fails,
     * the host mount cannot be re-held) are reaped exactly as before, each with
     * its reason logged. Returns the adopted records so the pool manager can
     * rebuild its entries; this backend has already registered them.
     */
    async adoptRunningSandboxes({
      instance = resolveSandboxInstance(),
      concurrency = 4,
      now = Date.now(),
      requireCurrentImage = config.pool?.adoptRequireCurrentImage === true,
      // A container this young may still be mounting /workspace (the old
      // process died between `docker run` and the ready probe). Its probe is
      // retried until it is this old, then judged like any other.
      startGraceMs = WORKSPACE_READY_TIMEOUT_MS,
      probeRetryMs = 1_000,
      probeTimeoutMs = 8_000,
      // Absolute time by which adoption must be DONE: requests that arrive in
      // the adoption window wait at most SANDBOX_ADOPT_WAIT_MS
      // (manager.mjs _awaitAdoption) and then go ahead and may allocate a
      // second container for the same session. A young container's retries
      // stop early enough that its last probe still ends before this. The
      // manager passes (its adoption start + adoptWaitMs).
      deadline = Date.now() + Math.max(0, Number(config.pool?.adoptWaitMs ?? 30_000) || 0),
      // Not unref'd: it is short and bounded by startGraceMs, and the adoption
      // waiting on it must not be dropped by an otherwise-idle event loop.
      sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }),
    } = {}) {
      const adopted = [];
      const reaped = [];
      let ids = [];
      // The image ID the configured tag points at NOW — only needed when the
      // operator asked for "current image only". Unresolvable → every
      // container is image_unverifiable (reaped), which is what that switch
      // asks for: no container whose image cannot be vouched for.
      let currentImageId = null;
      if (requireCurrentImage) {
        try {
          currentImageId = String(await dockerRunner(["image", "inspect", "-f", "{{.Id}}", image], { timeoutMs: 10_000 })).trim() || null;
        } catch (err) {
          log("warn", "docker.adopt_image_lookup_failed", { image, error: err?.message });
        }
      }
      // Same lookup for each per-request override ref a container carries,
      // once per ref (concurrent adoptOne calls share the promise).
      const overrideIdCache = new Map();
      const overrideImageId = (ref) => {
        if (!overrideIdCache.has(ref)) {
          overrideIdCache.set(ref, (async () => {
            try {
              return String(await dockerRunner(["image", "inspect", "-f", "{{.Id}}", ref], { timeoutMs: 10_000 })).trim() || null;
            } catch (err) {
              log("warn", "docker.adopt_image_lookup_failed", { image: ref, error: err?.message });
              return null;
            }
          })());
        }
        return overrideIdCache.get(ref);
      };
      const planOpts = {
        instance, now,
        hostMountMode,
        expectedNetwork: network || null,
        allowedImages: [image],
        currentImageId,
        requireCurrentImage,
        overrideAllowed: (ref) => matchImageAllowlist(ref, currentImageAllowlist().entries),
      };
      try {
        // -a: also list exited/dead remnants (a --rm that lost a race), which
        // are reaped like before — only RUNNING containers are adoptable.
        // CAC: both labels, ANDed by dockerd — never the sandbox label alone,
        // and never an unlabeled container (copilot-v2 adopts unlabeled
        // pre-upgrade containers; on a shared dockerd those are ITS sandboxes).
        const out = await dockerRunner([
          "ps", "-a",
          "--filter", "label=unieai.sandbox=1",
          "--filter", `label=${SANDBOX_INSTANCE_LABEL}=${instance}`,
          "--format", `{{.ID}}\t{{.Label "${SANDBOX_INSTANCE_LABEL}"}}`,
        ]);
        ids = selectOwnSandboxes(out, instance);
      } catch (err) {
        log("warn", "docker.adopt_scan_failed", { error: err?.message });
        return { adopted, reaped, scanFailed: true };
      }

      const reap = async (id, reason, extra = {}) => {
        try {
          await dockerRunner(["rm", "-f", id], { timeoutMs: 20_000 });
          reaped.push({ containerId: id, reason });
          log("info", "docker.adopt_reaped", { containerId: String(id).slice(0, 12), reason, ...extra });
        } catch (err) {
          log("warn", "docker.orphan_reap_failed", { containerId: id, reason, error: err?.message });
        }
      };

      const adoptOne = async (id) => {
        let inspect;
        try {
          const raw = await dockerRunner(["inspect", id], { timeoutMs: 10_000 });
          inspect = JSON.parse(raw)?.[0];
        } catch (err) {
          return reap(id, "inspect_failed", { error: err?.message });
        }
        let opts = planOpts;
        if (requireCurrentImage) {
          const ovr = String(inspect?.Config?.Labels?.["unieai.image-override"] || "");
          if (ovr && ovr === String(inspect?.Config?.Image || "")) {
            opts = { ...planOpts, overrideImageIds: { [ovr]: await overrideImageId(ovr) } };
          }
        }
        const plan = planAdoption(inspect, opts);
        if (!plan.ok) {
          if (plan.keep) return undefined;
          return reap(id, plan.reason, { sandboxId: inspect?.Config?.Labels?.["unieai.sandbox-id"] || null });
        }
        const r = plan.record;
        if (sandboxes.has(r.sandboxId)) return undefined; // already ours (adoption ran twice)
        // Mid-start: the previous process may have died between `docker run`
        // and its own ready probe. Give a young container the rest of the
        // window createSandbox would have given it; an old one gets one try.
        const startedAt = Date.parse(inspect?.State?.StartedAt || "") || 0;
        const graceUntil = startedAt > 0 ? startedAt + Math.max(0, startGraceMs) : 0;
        // A retry is only started when it (sleep + a full probe + a small
        // margin for registration) still ends inside the adoption window.
        const windowLimit = Number(deadline) - Math.max(0, probeTimeoutMs) - ADOPT_DEADLINE_MARGIN_MS;
        const retryUntil = Math.min(graceUntil, windowLimit);
        let probeErr = null;
        let cutByWindow = false;
        for (let attempt = 0; ; attempt += 1) {
          try {
            await dockerRunner(["exec", r.containerId, "sh", "-c", ADOPT_WORKSPACE_PROBE], { timeoutMs: probeTimeoutMs });
            probeErr = null;
            if (attempt > 0) log("info", "docker.adopt_probe_recovered", { sandboxId: r.sandboxId, attempts: attempt + 1 });
            break;
          } catch (err) {
            probeErr = err;
            const next = Date.now() + probeRetryMs;
            if (next > retryUntil) { cutByWindow = next <= graceUntil; break; }
            await sleep(probeRetryMs);
          }
        }
        if (probeErr) {
          // Still inside its start window but out of adoption time: it is
          // released rather than left half-adopted — waiting longer would let
          // the waiting requests time out and open a duplicate next to it.
          return reap(id, cutByWindow ? "workspace_not_ready_in_adopt_window" : "workspace_not_live",
            { sandboxId: r.sandboxId, error: probeErr?.message });
        }
        // Host-mount modes: the container's /workspace is a bind of a host
        // mount. Re-take the hold so this process neither idle-unmounts it
        // under the container nor hands it out as unused. server.mjs runs the
        // host-mount reconcile BEFORE adoption, so a still-serving mount is
        // already in the manager and acquire() coalesces onto it.
        let workspaceHold = null;
        let snapshotHold = null;
        const releaseHolds = () => {
          try { workspaceHold?.release(); } catch { /* best-effort */ }
          try { snapshotHold?.release(); } catch { /* best-effort */ }
        };
        if (r.workspaceBind && hostMount) {
          try {
            workspaceHold = await hostMount.acquire({ bucket: r.bucket, subpath: r.subpath });
          } catch (err) {
            return reap(id, "host_mount_unavailable", { sandboxId: r.sandboxId, error: err?.message });
          }
          if (workspaceHold.mountPath !== r.workspaceBind) {
            releaseHolds();
            return reap(id, "host_mount_path_mismatch", { sandboxId: r.sandboxId });
          }
          if (r.snapshotBind) {
            try {
              snapshotHold = await hostMount.acquire({ bucket: r.bucket, subpath: snapshotSubpathFor(r.subpath) });
            } catch (err) {
              log("warn", "docker.adopt_snapshot_hold_failed", { sandboxId: r.sandboxId, error: err?.message });
            }
            // /snapshots must be THIS owner's snapshot store, by the same rule
            // as /workspace above: a bind that resolves elsewhere today (tenant
            // moved) would keep writing version history into the old place.
            if (snapshotHold && snapshotHold.mountPath !== r.snapshotBind) {
              releaseHolds();
              return reap(id, "snapshot_mount_path_mismatch", { sandboxId: r.sandboxId });
            }
          }
        }
        sandboxes.set(r.sandboxId, {
          sandboxId: r.sandboxId,
          containerId: r.containerId,
          workspaceId: r.sandboxId,
          workspaceMountPath: r.workspaceMountPath,
          meta: {
            userId: r.userId, sessionId: r.sessionId, image: r.image,
            resourceQuota: r.resourceQuota, ttlSec: r.ttlSec, networkPolicy: r.networkPolicy,
            workspaceMountPath: r.workspaceMountPath, bucket: r.bucket, subpath: r.subpath,
            workspaceMountMode: r.workspaceBind ? "host" : "in-guest",
          },
          releaseHolds,
          limits: r.limits,
          createdAt: r.createdAt,
          adopted: true,
        });
        adopted.push(r);
        return undefined;
      };

      // Bounded parallelism: each container costs an inspect + an exec probe,
      // and a shared host should not see 15 of those at once on every boot.
      const queue = [...ids];
      const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, async () => {
        while (queue.length) {
          const id = queue.shift();
          try { await adoptOne(id); } catch (err) {
            // Unexpected: fall back to the old behaviour rather than leave a
            // container no process manages.
            log("warn", "docker.adopt_failed", { containerId: id, error: err?.message || String(err) });
            await reap(id, "adopt_error");
          }
        }
      });
      await Promise.all(workers);
      log("info", "docker.orphans_adopted", {
        found: ids.length, adopted: adopted.length, reaped: reaped.length, instance,
        legacy: adopted.filter((r) => r.legacy).length,
      });
      return { adopted, reaped };
    },

    /**
     * One-shot exec inside the container. Returns an EventEmitter handle
     * with the shape stub.mjs / envd.mjs emit (stdout/stderr/exit/error
     * events + .write/.cancel/.kill).
     */
    async execProcess(sandboxId, {
      kind = "bash", command, args = [], env = {}, cwd, timeoutMs, stdin,
    } = {}) {
      const entry = getSandbox(sandboxId);

      let cmd;
      let cmdArgs;
      if (kind === "bash") {
        cmd = "/bin/bash";
        const rawCommand = typeof command === "string"
          ? command
          : (Array.isArray(args) && args.length ? args.join(" ") : "true");
        cmdArgs = ["-lc", rawCommand];
      } else if (kind === "python") {
        cmd = "/usr/bin/env";
        cmdArgs = ["python3", "-c", typeof command === "string" ? command : ""];
      } else {
        cmd = String(command || "true");
        cmdArgs = Array.isArray(args) ? args.map(String) : [];
      }

      // The sandbox user is uid 1000 with home /home/user (Dockerfile useradd).
      // A caller-supplied HOME (the engine runs as root, so its inherited
      // HOME=/root can leak into the exec env) is meaningless inside the sandbox
      // AND breaks `bash -lc`: a login shell sources $HOME/.bash_profile, and
      // uid 1000 cannot read root's /root/.bash_profile → "/bin/bash:
      // /root/.bash_profile: Permission denied" printed before every command.
      // Force the sandbox user's own HOME/USER (runtime values WIN over caller
      // env). Inline per-command overrides like `HOME=/tmp python3 ...` still
      // apply — they're in the command string, not here.
      if (env?.HOME && env.HOME !== "/home/user") {
        log("warn", "docker.exec_home_override", { sandboxId, callerHome: env.HOME });
      }
      const execEnv = { ...(env || {}), HOME: "/home/user", USER: "user" };

      // execId 要先算出來 —— 包在外面那一層 shell 會把它當成 pid 檔的名字
      // （containerExecWrapper），而取消時要靠同一個名字找回容器裡的 pid。
      const execId = `exec-${randomUUID().slice(0, 8)}`;

      const execArgs = ["exec", "-i"];
      if (cwd) execArgs.push("-w", cwd);
      for (const [k, v] of Object.entries(execEnv)) {
        execArgs.push("-e", `${k}=${v}`);
      }
      execArgs.push(entry.containerId, ...containerExecWrapper(execId), cmd, ...cmdArgs);

      return spawnDockerExec({
        args: execArgs,
        stdin,
        timeoutMs,
        execId,
        containerId: entry.containerId,
        // A failed command that looks like "no process could start" gets one
        // host-side pids reading and, if that is what happened, a stderr line
        // that says so (exec-failure.mjs). Read from the daemon, not by exec —
        // an exec is exactly what cannot start.
        diagnoseFailure: async (facts) => {
          if (!shouldProbeForExhaustion(facts)) return null;
          const pids = await pidsUsageOf(entry).catch(() => null);
          const verdict = classifyExecFailure({ ...facts, pids });
          if (verdict) {
            log("warn", "docker.exec_pids_exhausted", {
              sandboxId, execId, code: facts.code, current: verdict.current, max: verdict.max,
            });
          }
          return verdict;
        },
      });
    },

    /**
     * Long-lived process — same as execProcess but with no timeout and
     * stdin held open for later writeStdin via the returned handle.
     */
    async spawnLongLivedProcess(sandboxId, { command, args = [], env = {}, cwd } = {}) {
      const entry = getSandbox(sandboxId);
      const cmd = String(command || "");
      const cmdArgs = Array.isArray(args) ? args.map(String) : [];

      // Force the sandbox user's HOME/USER (see execProcess) so long-lived
      // procs (stdio MCP servers, hook daemons) don't inherit a meaningless
      // HOME=/root from the caller.
      const execEnv = { ...(env || {}), HOME: "/home/user", USER: "user" };

      // 長駐行程更需要這一層：它活得比任何一輪都久（stdio MCP server、
      // hook daemon、`npm run dev`），而殺不掉它的後果就是佔著 port 與記憶體
      // 直到整個沙盒被回收。
      const execId = `lproc-${randomUUID().slice(0, 8)}`;

      const execArgs = ["exec", "-i"];
      if (cwd) execArgs.push("-w", cwd);
      for (const [k, v] of Object.entries(execEnv)) {
        execArgs.push("-e", `${k}=${v}`);
      }
      execArgs.push(entry.containerId, ...containerExecWrapper(execId), cmd, ...cmdArgs);

      return spawnDockerExec({
        args: execArgs,
        stdin: null,        // long-lived: stdin stays open for writeStdin
        keepStdinOpen: true,
        timeoutMs: 0,
        execId,
        containerId: entry.containerId,
      });
    },

    /**
     * 互動式終端機 —— 人在打字的那一個，不是模型的工具。
     *
     * 為什麼不是 `docker exec -it`（CLI 會回 "the input device is not a TTY"）、
     * 為什麼不是容器裡的 `script`（改不了視窗大小），以及 resize／SIGINT 的
     * 實測輸出，全部寫在 docker-pty.mjs 的檔頭。
     */
    async openTerminal(sandboxId, { cwd, cols, rows, env } = {}) {
      const entry = getSandbox(sandboxId);
      const auth = officialAuthIntent(env);
      return openDockerTerminal({
        containerId: entry.containerId,
        // 沒指定就落在工作區根目錄 —— 跟 exec 一樣，人跟模型不該站在不同地方。
        cwd: cwd || "/workspace",
        cols, rows, env,
        ...(auth ? {argv: ['/usr/local/bin/ava-agent', auth.provider, auth.action]} : {}),
      });
    },

    async readFile(sandboxId, filePath) {
      const entry = getSandbox(sandboxId);
      // docker cp <id>:/workspace/<path> - → stdout (tar stream). Easier:
      // docker exec to cat the file. For now use exec — the cm-agent-sandbox
      // image bakes in cat, so this is a one-process cost.
      const handle = await spawnDockerExec({
        args: ["exec", entry.containerId, "cat", joinWorkspace(filePath)],
        timeoutMs: 30_000,
        execId: `read-${randomUUID().slice(0, 8)}`,
      });
      return await collectStdout(handle);
    },

    async writeFile(sandboxId, filePath, content) {
      const entry = getSandbox(sandboxId);
      const buf = Buffer.isBuffer(content)
        ? content
        : Buffer.from(typeof content === "string" ? content : JSON.stringify(content));
      // exec sh -c 'cat > /workspace/<path>' with content via stdin.
      const safe = joinWorkspace(filePath).replace(/'/g, `'\\''`);
      const handle = await spawnDockerExec({
        args: ["exec", "-i", entry.containerId, "sh", "-c", `mkdir -p "$(dirname '${safe}')" && cat > '${safe}'`],
        stdin: buf,
        timeoutMs: 60_000,
        execId: `write-${randomUUID().slice(0, 8)}`,
      });
      await collectExit(handle);
    },

    async statFile(sandboxId, filePath) {
      const entry = getSandbox(sandboxId);
      const safe = joinWorkspace(filePath);
      const handle = await spawnDockerExec({
        args: [
          "exec", entry.containerId, "sh", "-c",
          // size:mtimeMs:isFile:isDir
          `stat -c '%s:%Y:%F' "${safe.replace(/"/g, '\\"')}" 2>/dev/null || echo ::missing`,
        ],
        timeoutMs: 10_000,
        execId: `stat-${randomUUID().slice(0, 8)}`,
      });
      const out = (await collectStdout(handle)).toString("utf8").trim();
      if (!out || out.endsWith("missing")) return null;
      const [sizeStr, mtimeStr, typeStr] = out.split(":");
      if (typeStr === "missing") return null;
      return {
        path: filePath,
        size: Number(sizeStr) || 0,
        mtimeMs: (Number(mtimeStr) || 0) * 1000,
        isFile: /regular file/.test(typeStr || ""),
        isDirectory: /directory/.test(typeStr || ""),
      };
    },

    async listFiles(sandboxId, dirPath = "/") {
      const entry = getSandbox(sandboxId);
      const safe = joinWorkspace(dirPath);
      const handle = await spawnDockerExec({
        args: [
          "exec", entry.containerId, "sh", "-c",
          // name\ttype\tsize\tmtime per line
          `cd "${safe.replace(/"/g, '\\"')}" 2>/dev/null && ls -1A | while read n; do stat -c "%n	%F	%s	%Y" "$n"; done`,
        ],
        timeoutMs: 15_000,
        execId: `ls-${randomUUID().slice(0, 8)}`,
      });
      const out = (await collectStdout(handle)).toString("utf8").trim();
      if (!out) return [];
      return out.split("\n").map((line) => {
        const [name, type, sizeStr, mtimeStr] = line.split("\t");
        return {
          name,
          path: `${dirPath.replace(/\/+$/, "")}/${name}`.replace(/\/+/g, "/"),
          isFile: /regular file/.test(type || ""),
          isDirectory: /directory/.test(type || ""),
          size: Number(sizeStr) || 0,
          mtimeMs: (Number(mtimeStr) || 0) * 1000,
        };
      });
    },

    async deleteFile(sandboxId, filePath) {
      const entry = getSandbox(sandboxId);
      const safe = joinWorkspace(filePath);
      const handle = await spawnDockerExec({
        args: ["exec", entry.containerId, "rm", "-rf", safe],
        timeoutMs: 30_000,
        execId: `rm-${randomUUID().slice(0, 8)}`,
      });
      await collectExit(handle);
    },

    async ensureDir(sandboxId, dirPath) {
      const entry = getSandbox(sandboxId);
      const safe = joinWorkspace(dirPath);
      const handle = await spawnDockerExec({
        args: ["exec", entry.containerId, "mkdir", "-p", safe],
        timeoutMs: 15_000,
        execId: `mkdir-${randomUUID().slice(0, 8)}`,
      });
      await collectExit(handle);
    },

    async snapshotSandbox() {
      throw new SandboxError(
        "not_supported",
        "snapshot is not supported in docker mode (use CubeMaster for snapshot/restore)",
        501,
      );
    },

    async restoreSnapshot() {
      throw new SandboxError(
        "not_supported",
        "restore is not supported in docker mode",
        501,
      );
    },

    // Test seam — exposed under _internal so production code can't depend
    // on it (mirrors client.mjs pattern).
    _internal: {
      sandboxes,
      dockerRunner,
      buildDockerRunArgs,
      parseWorkspaceMountPath,
    },
  };
}

// ---- docker exec subprocess wrapper ----

/**
 * 容器裡放 pid 檔的地方。
 *
 * `/tmp` 而不是工作區：工作區是 FUSE 掛上來的 S3，寫一個每個指令都會產生的
 * 小檔案進去等於把它同步到物件儲存，而且使用者會在自己的檔案面板裡看到它。
 * 這些 pid 檔的壽命就是一個指令，容器死了它們也不該留下來。
 */
/** 一次 exec 讀完五個 cgroup v2 檔案；每一行帶標籤，缺的檔案就少那一行。 */
export const CGROUP_USAGE_SCRIPT = [
  "cd /sys/fs/cgroup 2>/dev/null || exit 0",
  "grep '^usage_usec ' cpu.stat 2>/dev/null",
  "[ -r memory.current ] && echo \"memory_current $(cat memory.current)\"",
  "grep '^inactive_file ' memory.stat 2>/dev/null",
  "[ -r memory.max ] && echo \"memory_max $(cat memory.max)\"",
  "[ -r cpu.max ] && echo \"cpu_max $(cat cpu.max)\"",
  "true",
].join("; ");

/**
 * 解析 CGROUP_USAGE_SCRIPT 的輸出。"max" ＝ 沒有上限 → null（呼叫端改用開機時的設定）。
 * cpu.max 是 `<quota> <period>`，quota/period 就是核數（200000 100000 → 2）。
 */
export function parseCgroupUsage(out) {
  const text = String(out || "");
  const num = (re) => {
    const m = re.exec(text);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : null;
  };
  let cpuLimitCores = null;
  const cpuMax = /^cpu_max\s+(\S+)\s+(\d+)/m.exec(text);
  if (cpuMax && cpuMax[1] !== "max") {
    const quota = Number(cpuMax[1]);
    const period = Number(cpuMax[2]);
    if (quota > 0 && period > 0) cpuLimitCores = Math.round((quota / period) * 100) / 100;
  }
  return {
    cpuUsageUsec: num(/^usage_usec\s+(\d+)/m),
    // 跟 `docker stats` 一樣扣掉可回收的檔案快取（cgroup v2：memory.current − inactive_file）。memory.current
    // 把讀過的檔案（weed-mount 的頁快取）都算進去，閒著的沙箱卡片上寫 1.2 GB、docker stats 只有 124 MiB（2026-10-29）。
    memoryCurrentBytes: (() => {
      const current = num(/^memory_current\s+(\d+)/m);
      if (current === null) return null;
      const inactive = num(/^inactive_file\s+(\d+)/m);
      return inactive === null ? current : Math.max(0, current - inactive);
    })(),
    memoryMaxBytes: num(/^memory_max\s+(\d+)/m),
    cpuLimitCores,
  };
}

export const CONTAINER_RUN_DIR = "/tmp/.unieai-run";

/**
 * 包在使用者指令外面的那一層 —— 它唯一的工作是把**容器裡**的 pid 記下來。
 *
 * 為什麼需要它：`docker exec` 起的行程是 containerd-shim 的小孩，不是
 * `docker` CLI 的小孩。殺掉 CLI 完全不影響它（量過，見
 * docker-cancel-kills-container-process.test.mjs 的檔頭）。所以要在容器裡殺，
 * 而要在容器裡殺就得先知道容器裡的 pid —— 跟 `cube/ssh.mjs` 的
 * `REMOTE_RUN_DIR` 是同一個手法，這是第二次做同一件事。
 *
 * `exec "$0" "$@"` 同時做到三件事，所以不要改成 `sh -c "$*"` 之類的寫法：
 *   · 不經過第二層引號 —— 使用者指令裡的空白與引號不會被重新剖析；
 *   · PID 不變 —— `$$` 記下來的就是真正那支指令的 pid（shell 被 exec 取代）；
 *   · 離開碼就是指令的離開碼，沒有多一層 shell 把它吃掉。
 */
export function containerExecWrapper(execId) {
  return [
    "sh",
    "-c",
    // `[ -d ]` is a dash builtin, so once the directory exists (after the first
    // command in this container) the wrapper forks NOTHING before `exec`. It
    // used to run `mkdir -p` every time: when the sandbox's process limit was
    // full that fork failed, dash printed "Cannot fork" to the stderr this very
    // command had redirected to /dev/null, and exited 2 — the agent saw
    // "exit 2, no output" and nothing else (reproduced: pids 39/40 → exit=2,
    // zero bytes). Without the fork, bash itself starts and reports
    // `fork: retry: Resource temporarily unavailable`, which exec-failure.mjs
    // turns into a sentence with the numbers.
    `[ -d ${CONTAINER_RUN_DIR} ] || mkdir -p ${CONTAINER_RUN_DIR} 2>/dev/null; `
    + `echo $$ > ${CONTAINER_RUN_DIR}/${execId}.pid 2>/dev/null; `
    + 'exec "$0" "$@"',
  ];
}

/**
 * 在容器裡殺掉一個 exec 的整棵行程樹。回的是 `docker` 的 argv。
 *
 * 先 `kill -SIG -"$P"`（整個 process group）才是重點 —— 使用者按停止的時候
 * 想停的是 `npm run dev`**和它起的那個 server**，不是只有最上面那一支。
 * 量過：`docker exec` 的行程自己就是 process group 與 session 的 leader
 * （`pid=7 pgid=7 sid=7`），所以負號打得到整棵樹。
 *
 * 退回單一 pid 那一半照 `ssh.mjs` 留著：哪天 runtime 換了行為（不再給新的
 * process group），至少直接那一支還是會死，而不是整個取消功能無聲地失效。
 *
 * 腳本自己永遠 `exit 0`：非 0 的離開碼就一定來自客戶端（容器不在了、daemon
 * 不理我們），而不是「pid 已經不在了」這種完全正常的情況。
 */
export function containerKillArgs(containerId, execId, sig = "TERM") {
  return [
    "exec",
    containerId,
    "sh",
    "-c",
    `P=$(cat ${CONTAINER_RUN_DIR}/${execId}.pid 2>/dev/null); `
    + `[ -n "$P" ] && { kill -${sig} -"$P" 2>/dev/null || kill -${sig} "$P" 2>/dev/null; }; `
    + `exit 0`,
  ];
}

/**
 * Spawn `docker <args...>` and return an EventEmitter handle matching the
 * shape stub/envd emit (stdout/stderr/exit/error + .write/.cancel/.kill).
 * Used both for one-shot exec and long-lived process spawning.
 */
/**
 * 在容器裡送一個訊號給這個 exec 的整棵行程樹。射後不理。
 *
 * 失敗只記一行：這條路是「盡力把它停下來」，而呼叫端已經在關客戶端了 ——
 * 這裡丟例外會把取消變成一個會炸的操作，而取消本來就常常在「它剛好自己
 * 結束了」的瞬間被呼叫。`containerId` 沒帶（舊的呼叫端、或測試裡直接用
 * spawnDockerExec）就安靜跳過，不要在這裡假裝做了。
 */
function killInContainer(containerId, execId, sig) {
  if (!containerId || !execId) return;
  try {
    const p = spawn("docker", containerKillArgs(containerId, execId, sig), {
      stdio: ["ignore", "ignore", "ignore"],
    });
    p.on("error", (err) => {
      log("warn", "docker.container_kill_failed", { containerId, execId, sig, error: err?.message || String(err) });
    });
    p.unref?.();
  } catch (err) {
    log("warn", "docker.container_kill_failed", { containerId, execId, sig, error: err?.message || String(err) });
  }
}

/** How much of the tail of stdout+stderr the failure diagnosis looks at. */
const DIAGNOSE_TAIL_BYTES = 8 * 1024;
/** Upper bound on the diagnosis delaying the exit event (one `docker stats`). */
const DIAGNOSE_TIMEOUT_MS = 10_000;

function spawnDockerExec({
  args, stdin = null, keepStdinOpen = false, timeoutMs = 0, execId, containerId = "",
  // async ({ code, outputText, sawOutput }) => null | { message } — see
  // exec-failure.mjs. When it returns a verdict its message is appended to
  // stderr before the exit event, so every layer above (stream, app, agent,
  // UI card) shows it without a new field.
  diagnoseFailure = null,
}) {
  const handle = new EventEmitter();
  const pendingEvents = [];
  let exitEmitted = false;
  let timer = null;
  let stopRequested = false;
  let sawOutput = false;
  let tail = "";
  const remember = (chunk) => {
    sawOutput = true;
    if (!diagnoseFailure) return;
    tail = (tail + chunk.toString("utf8")).slice(-DIAGNOSE_TAIL_BYTES);
  };

  // Very short commands can finish before dispatchExec registers stream
  // listeners. Buffer those early events so the registry can replay them;
  // otherwise the exec remains "running" forever after losing its exit event.
  const emitOrBuffer = (type, ...values) => {
    if (handle.listenerCount(type) > 0) handle.emit(type, ...values);
    else pendingEvents.push([type, values]);
  };

  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });

  if (stdin != null) {
    try { child.stdin.write(stdin); } catch { /* ignore */ }
  }
  if (!keepStdinOpen) {
    try { child.stdin.end(); } catch { /* ignore */ }
  }

  child.stdout.on("data", (chunk) => { remember(chunk); emitOrBuffer("stdout", chunk); });
  child.stderr.on("data", (chunk) => { remember(chunk); emitOrBuffer("stderr", chunk); });

  const emitExit = (code, signal, errorMessage) => {
    if (exitEmitted) return;
    exitEmitted = true;
    if (timer) clearTimeout(timer);
    emitOrBuffer("exit", {
      execId,
      code: code === null ? null : Number(code),
      signal: signal || null,
      error: errorMessage || null,
    });
  };

  child.on("error", (err) => {
    emitOrBuffer("error", err);
    emitExit(null, null, err?.message || String(err));
  });
  child.on("close", (code, signal) => {
    // Docker CLI 29 ends with exit code 0 when it is told to stop: a command that was
    // cut off must not look like one that succeeded.
    if (stopRequested && code === 0) { emitExit(null, "SIGTERM", null); return; }
    // A cancel / timeout is not a mystery to explain, and nothing to diagnose.
    if (!diagnoseFailure || stopRequested || exitEmitted || code === 0 || code === null) {
      emitExit(code, signal, null);
      return;
    }
    // The command is over; its timeout must not fire while we diagnose.
    if (timer) { clearTimeout(timer); timer = null; }
    let settled = false;
    const finish = (verdict) => {
      if (settled) return;
      settled = true;
      if (verdict?.message) {
        const sep = tail && !tail.endsWith("\n") ? "\n" : "";
        emitOrBuffer("stderr", Buffer.from(`${sep}${verdict.message}\n`, "utf8"));
      }
      emitExit(code, signal, null);
    };
    setTimeout(() => finish(null), DIAGNOSE_TIMEOUT_MS).unref();
    Promise.resolve()
      .then(() => diagnoseFailure({ code: Number(code), outputText: tail, sawOutput }))
      .then(finish, () => finish(null));
  });

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      stopRequested = true;
      // 兩件事都要做，而且缺一不可（跟 ssh.mjs 同一條規則）：關掉客戶端才會
      // 釋放呼叫端的串流並結算，但真正讓工作停下來的是**容器裡**那個訊號。
      // 只做前者就是回報 `signal: "SIGTERM"` 而指令還在跑 —— 逾時說了謊。
      killInContainer(containerId, execId, "TERM");
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      setTimeout(() => {
        if (!exitEmitted) {
          killInContainer(containerId, execId, "KILL");
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }
      }, 2000).unref();
    }, timeoutMs).unref();
  }

  handle.execId = execId;
  handle.pid = child.pid;
  handle.drainBufferedEvents = () => {
    for (const [type, values] of pendingEvents.splice(0)) handle.emit(type, ...values);
  };
  handle.write = (data) => {
    try { child.stdin.write(data); } catch (err) { handle.emit("error", err); }
  };
  handle.cancel = () => {
    stopRequested = true;
    // 容器裡先 —— 那才是真的在跑的東西。順序反過來也能work，但先殺客戶端
    // 會讓「已經結束」的視窗提早打開，日後讀這段的人會以為容器那一步可省。
    killInContainer(containerId, execId, "TERM");
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
    setTimeout(() => {
      if (!exitEmitted) {
        killInContainer(containerId, execId, "KILL");
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }, 2000).unref();
  };
  handle.kill = handle.cancel;

  return handle;
}

// ---- helpers ----

function joinWorkspace(filePath) {
  const p = String(filePath || "").replace(/^\/workspace(\/|$)/, "/").replace(/^\/+/, "");
  return `/workspace/${p}`.replace(/\/+/g, "/");
}

function collectStdout(handle) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    handle.on("stdout", (c) => chunks.push(c));
    handle.on("exit", (evt) => {
      if (evt?.code === 0 || evt?.code == null) resolve(Buffer.concat(chunks));
      else reject(new SandboxError("docker_exec_failed", `docker exec exited ${evt?.code}`, 500, evt));
    });
    handle.on("error", reject);
    // Fast one-shot commands (readFile/statFile/listFiles) can finish before
    // these listeners attach; replay any buffered stdout/exit so the promise
    // resolves instead of hanging forever.
    handle.drainBufferedEvents?.();
  });
}

function collectExit(handle) {
  return new Promise((resolve, reject) => {
    handle.on("exit", (evt) => {
      if (evt?.code === 0 || evt?.code == null) resolve(evt);
      else reject(new SandboxError("docker_exec_failed", `docker exec exited ${evt?.code}`, 500, evt));
    });
    handle.on("error", reject);
    // Same race as collectStdout — a fast writeFile/deleteFile/ensureDir may
    // have already exited before this listener attached.
    handle.drainBufferedEvents?.();
  });
}

/**
 * cube/index.mjs — Backend selector.
 *
 * Picks the right backend based on SANDBOX_MODE. The interface shape is
 * documented in cube/CONTRACT.md and mirrored by cube/docker.mjs (local docker
 * daemon, the default) and cube/client.mjs (production CubeMaster cluster).
 *
 * The old `stub` host-exec backend was removed with the stub subsystem (see
 * docs/plan-remove-stub-subsystem.md): the platform runs exclusively on the
 * weed-mount FUSE workspace where `/workspace` IS the S3 store. Unit tests that
 * need a no-op backend inject one via setBackend() instead.
 */

import { config } from "../config.mjs";
import { createCubeClient } from "./client.mjs";
import { createDockerClient } from "./docker.mjs";
import {
  WORKSPACE_MOUNT_HOST,
  WORKSPACE_MOUNT_HOST_PREMOUNTED,
  createHostMountManager,
  createPreMountedHostMountManager,
  resolveWorkspaceMountMode,
} from "./host-mount.mjs";
import { createSshClient } from "./ssh.mjs";
import { onWorkspaceObjectChange } from "../workspace/userStore.mjs";
import { createRelayClient } from "./relay.mjs";
import { SandboxError } from "../shared/error.mjs";
import { RUNTIME_NAME_RE } from "../shared/callers.mjs";

let _backend = null;
let _sshBackend = null;
let _relayBackend = null;
let _hostMount = null;
let _unsubscribeObjectChanges = null;

/**
 * The host-side workspace mount manager, or null when this deployment leaves
 * the mount inside the guest (the default). Exposed so the boot path can run
 * its reconcile before the first allocate.
 */
export function getHostMountManager() {
  const mode = resolveWorkspaceMountMode(process.env);
  // Two managers, one seam. `host` mounts per sandbox from this unprivileged
  // process; `host-premounted` binds subpaths of a tree a ROOT unit mounted, so
  // it mounts nothing and needs no privilege — see WORKSPACE_MOUNT_HOST_PREMOUNTED
  // for why that difference is a security property and not a preference.
  if (mode === WORKSPACE_MOUNT_HOST_PREMOUNTED) {
    if (!_hostMount) _hostMount = createPreMountedHostMountManager();
    return _hostMount;
  }
  if (mode !== WORKSPACE_MOUNT_HOST) return null;
  if (!_hostMount) {
    _hostMount = createHostMountManager();
    // An S3-driver mount caches listings; every write and delete this process
    // makes through S3 drops the cached directory before its reply goes out.
    // Unsubscribed on reset so a re-created manager is the only one told.
    const manager = _hostMount;
    _unsubscribeObjectChanges?.();
    _unsubscribeObjectChanges = onWorkspaceObjectChange((change) => manager.invalidateObject(change));
  }
  return _hostMount;
}

/**
 * sandboxId -> backend。**這是「兩線並行」的整個機制。**
 *
 * 後端不是全域一種：一個帶著機器來的 allocate 走 SSH（指令跑在使用者自己的
 * 電腦上），沒帶機器的照舊走 docker 沙箱。所以不需要、也不應該把
 * `SANDBOX_MODE` 全域切成 ssh —— 那會讓每一個還沒綁機器的使用者在下一次
 * 分派時直接失敗，而那是目前的絕大多數人。
 *
 * 一個 sandbox 的後端在分派時決定、在銷毀時解除；中間所有的
 * exec / 檔案 / 快照都必須問同一個。
 */
const _bySandbox = new Map();

/** 分派時登記這個 sandbox 屬於哪個後端。 */
export function bindSandboxBackend(sandboxId, backend) {
  if (sandboxId && backend) _bySandbox.set(sandboxId, backend);
}

/** 銷毀時解除。不解除的話這張表會跟著行程一直長大。 */
export function releaseSandboxBackend(sandboxId) {
  _bySandbox.delete(sandboxId);
}

/** SSH 後端（單例）。目標機器由每次 createSandbox 的 `machine` 參數決定，
 *  所以一個 client 服務得了所有已綁定的機器。 */
export function getSshBackend() {
  if (!_sshBackend) _sshBackend = createSshClient();
  return _sshBackend;
}

/** Rabi Local 後端（單例）。目標機器由 createSandbox 的 `machine` 決定；連線登記在 relay/registry.mjs。 */
export function getRelayBackend() {
  if (!_relayBackend) _relayBackend = createRelayClient();
  return _relayBackend;
}

/**
 * 一台機器被撤銷了：把後端層還握著的憑證快取忘掉。
 *
 * 刻意**不**用 `getSshBackend()` —— 那會為了清一個根本不存在的快取而把 SSH
 * client 建出來（連帶產生金鑰目錄）。從來沒簽過，就沒有東西要忘。
 *
 * @returns {{principals: string[], sandboxes: string[]}}
 */
export function forgetMachineCredentials(machineId, { principal = null } = {}) {
  if (!_sshBackend || typeof _sshBackend.forgetMachine !== "function") {
    return { principals: [], sandboxes: [] };
  }
  return _sshBackend.forgetMachine(machineId, { principal });
}

/**
 * The runtime name a machine-bound sandbox reports (`runtime` in replies and
 * metrics): the machine, not the request, decides it, so these two names can
 * never be requested through `runtime` and are not registrable.
 */
export const MACHINE_RUNTIMES = Object.freeze(["ssh", "relay"]);
export function runtimeNameForMachine(machine) {
  return machine?.kind === "local" ? "relay" : "ssh";
}

/** 依機器種類挑後端：`local` → relay（daemon 主動連進來）、其餘有 machine 的 → ssh、沒 machine → 部署預設。 */
export function backendForMachine(machine) {
  if (!machine) return getBackend();
  if (machine.kind === "local") return getRelayBackend();
  return getSshBackend();
}

/**
 * 取得後端。**帶了 sandboxId 就一定要帶** —— 不帶會拿到部署的預設後端，
 * 而對一個 SSH sandbox 來說那個後端根本不認得它的 id，會回 sandbox_not_found。
 */
export function getBackend(sandboxId) {
  if (sandboxId) {
    const bound = _bySandbox.get(sandboxId);
    if (bound) return bound;
  }
  if (_backend) return _backend;
  switch (config.mode) {
    case "cube":
      _backend = createCubeClient({
        cubeApiUrl: config.cubeApiUrl,
        cubeApiKey: config.cubeApiKey
      });
      break;
    case "ssh":
      // 指令跑在使用者自己的機器上（企業機房 on-prem）。見 plans/ssh-machine-backend.md。
      // 目標機器由 resolveTarget 從機器名冊解析；沒有名冊時退回 SSH_TARGET_* 環境變數。
      _backend = createSshClient({ resolveTarget: config.resolveSshTarget });
      break;
    case "docker":
    default: {
      const workspaceMountMode = resolveWorkspaceMountMode(process.env);
      _backend = createDockerClient({
        workspaceMountMode,
        // `getHostMountManager` already answers null for in-guest, so asking it
        // unconditionally is both shorter and impossible to get out of step
        // with the mode list — which is how `host-premounted` would otherwise
        // have reached createDockerClient with a null manager and been told it
        // was misconfigured.
        hostMount: getHostMountManager(),
      });
      break;
    }
  }
  return _backend;
}

// ── Named runtimes (contract 1.1) ─────────────────────────────────────────────
//
// A sandbox's backend used to be the deployment default (SANDBOX_MODE), or
// ssh/relay when the allocate carried a `machine`. A named runtime is a third
// way: another backend, chosen per sandbox by `runtime` in POST /v1/sandboxes
// (a backend registers here; none ships besides the built-in ones today).
//
//   registerRuntime(name, { create, status })
//     create()  → a backend object with the cube/CONTRACT.md shape, returned
//                 synchronously (not a Promise). Called lazily, once, on the first
//                 allocation that asks for `name`; a create() that throws is not
//                 cached (the next one retries).
//     status()  → { available: boolean, reason: string|null }. Must have no side
//                 effects: /v1/capabilities calls it on every request.
//
// The deployment default is always runtime #1, named after `config.mode`
// ("docker" in production), and is not registered here: getBackend() serves it.
//
// resetBackend() drops the lazily CREATED runtime backends, but keeps the
// REGISTRATIONS: registering is a module's import-time decision (or a test's
// explicit setup), and a reset that silently unregistered would let a later
// allocate answer runtime_unknown for a runtime the code still declares. A test
// that registers a runtime removes it with unregisterRuntime().
//
// Capacity: a backend that is full throws SandboxError with a code in
// RUNTIME_CAPACITY_CODES (runtime_capacity, or the pool's own pool_exhausted /
// host_busy); a runtime whose status() says unavailable, or whose create()
// fails, is runtime_unavailable. Only those make an allocate move on to
// `runtime_fallback`; any other error is the answer.

const _runtimes = new Map(); // name -> { create, status, traits, backend }

/**
 * What a runtime can and cannot do, for the code that has to treat runtimes
 * differently (the pool's accounting, the cloud-only rituals, the snapshot
 * routes). A registration states it once (`registerRuntime(name, { traits })`)
 * and every consumer asks here, instead of comparing runtime names.
 *
 *   hostCapacity  counts against SANDBOX_POOL_TOTAL_MAX (the docker host's own cap)
 *   filerRoute    needs the filer-exposure guard (it mounts the workspace from the filer)
 *   snapshots     version history works (git against /snapshots inside the sandbox)
 *   envRestore    the captured environment can be replayed into it at allocation
 *
 * Anything a registration does not state keeps the default (what docker does).
 */
export const DEFAULT_RUNTIME_TRAITS = Object.freeze({ hostCapacity: true, filerRoute: true, snapshots: true, envRestore: true });

/** The traits of a runtime by name (the default and unknown names: the defaults). Creates nothing. */
export function runtimeTraits(name) {
  const rt = name ? _runtimes.get(name) : null;
  return rt ? rt.traits : DEFAULT_RUNTIME_TRAITS;
}

/** The traits of the backend a live sandbox is bound to (unbound: the defaults). Creates nothing. */
export function sandboxTraits(sandboxId) {
  const t = _bySandbox.get(sandboxId)?.traits;
  return t ? { ...DEFAULT_RUNTIME_TRAITS, ...t } : DEFAULT_RUNTIME_TRAITS;
}

/** Codes that mean "this runtime is full or down right now", the only ones runtime_fallback reacts to. */
export const RUNTIME_CAPACITY_CODES = Object.freeze(["pool_exhausted", "host_busy", "runtime_capacity", "runtime_unavailable"]);

/** The deployment default runtime's name: the backend SANDBOX_MODE selects. */
export function defaultRuntimeName() {
  return String(config.mode || "docker");
}

export function registerRuntime(name, { create, status, traits = {} } = {}) {
  if (typeof name !== "string" || !RUNTIME_NAME_RE.test(name)) {
    throw new Error(`registerRuntime: name ${JSON.stringify(name)} must match ${RUNTIME_NAME_RE}`);
  }
  if (name === defaultRuntimeName()) throw new Error(`registerRuntime: "${name}" is the deployment default runtime (SANDBOX_MODE)`);
  if (MACHINE_RUNTIMES.includes(name)) throw new Error(`registerRuntime: "${name}" is reserved for machine-bound sandboxes`);
  if (_runtimes.has(name)) throw new Error(`registerRuntime: "${name}" is already registered`);
  if (typeof create !== "function" || typeof status !== "function") {
    throw new Error(`registerRuntime("${name}"): create and status must be functions`);
  }
  const unknownTraits = Object.keys(traits || {}).filter((k) => !(k in DEFAULT_RUNTIME_TRAITS) || typeof traits[k] !== "boolean");
  if (unknownTraits.length) {
    throw new Error(`registerRuntime("${name}"): traits must be booleans among ${Object.keys(DEFAULT_RUNTIME_TRAITS).join(", ")} (got ${unknownTraits.join(", ")})`);
  }
  _runtimes.set(name, { create, status, traits: Object.freeze({ ...DEFAULT_RUNTIME_TRAITS, ...traits }), backend: null });
}

/** Remove a registration (tests). Live sandboxes keep the backend they were bound to. */
export function unregisterRuntime(name) {
  return _runtimes.delete(name);
}

function runtimeStatus(name, rt) {
  try {
    const s = rt.status() || {};
    return { available: s.available === true, reason: s.available === true ? null : String(s.reason || "unavailable") };
  } catch (err) {
    return { available: false, reason: `status failed: ${String(err?.message || err).slice(0, 200)}` };
  }
}

/** Every runtime this process can allocate on, the deployment default first. */
export function listRuntimes() {
  const out = [{ name: defaultRuntimeName(), default: true, available: true, reason: null }];
  for (const [name, rt] of _runtimes) out.push({ name, default: false, ...runtimeStatus(name, rt) });
  return out;
}

/** True when `name` is the default or a registered runtime. */
export function isKnownRuntime(name) {
  return name === defaultRuntimeName() || _runtimes.has(name);
}

/**
 * The backend for a runtime name (null/"" = the default). Throws
 * 400 runtime_unknown for a name nobody registered, 503 runtime_unavailable
 * when its status() says so (or its create() fails).
 */
export function backendForRuntime(name) {
  if (name == null || name === "" || name === defaultRuntimeName()) return getBackend();
  const rt = _runtimes.get(name);
  if (!rt) {
    throw new SandboxError("runtime_unknown", `runtime "${name}" is not available on this deployment`, 400, { reason: "runtime_unknown", runtime: name });
  }
  const s = runtimeStatus(name, rt);
  if (!s.available) {
    throw new SandboxError("runtime_unavailable", `runtime "${name}" is unavailable: ${s.reason}`, 503, {
      reason: "runtime_unavailable", runtime: name, runtime_reason: s.reason, retry_after: 15,
    });
  }
  if (!rt.backend) {
    try {
      rt.backend = rt.create();
    } catch (err) {
      throw new SandboxError("runtime_unavailable", `runtime "${name}" could not start: ${err?.message || err}`, 503, {
        reason: "runtime_unavailable", runtime: name, runtime_reason: "create_failed", retry_after: 15,
      });
    }
    if (typeof rt.backend?.then === "function") {
      rt.backend = null;
      throw new SandboxError("runtime_unavailable", `runtime "${name}": create() returned a Promise; it must return the backend itself`, 503, {
        reason: "runtime_unavailable", runtime: name, runtime_reason: "create_failed", retry_after: 15,
      });
    }
    if (!rt.backend || typeof rt.backend.createSandbox !== "function") {
      rt.backend = null;
      throw new SandboxError("runtime_unavailable", `runtime "${name}" returned no usable backend`, 503, {
        reason: "runtime_unavailable", runtime: name, runtime_reason: "create_failed", retry_after: 15,
      });
    }
  }
  return rt.backend;
}

/**
 * Does this allocation error mean "that runtime is full/down, try the next
 * one"? Only the capacity codes; a caller's own cap (`reason: caller_cap`) is
 * not about the runtime, so moving to another one would only dodge it.
 */
export function isRuntimeCapacityRefusal(err) {
  return err instanceof SandboxError
    && RUNTIME_CAPACITY_CODES.includes(err.code)
    && err.details?.reason !== "caller_cap";
}

export function resetBackend() {
  _backend = null;
  _hostMount = null;
  _unsubscribeObjectChanges?.();
  _unsubscribeObjectChanges = null;
  _sshBackend = null;
  _relayBackend = null;
  _bySandbox.clear();
  // Lazily created runtime backends go; registrations stay (see above).
  for (const rt of _runtimes.values()) rt.backend = null;
}

/** Inject a backend directly (test seam). Bypasses SANDBOX_MODE selection so a
 *  pure in-memory fake can stand in without a docker daemon / FUSE. */
export function setBackend(backend) {
  _backend = backend;
}

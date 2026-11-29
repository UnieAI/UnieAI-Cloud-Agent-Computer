/**
 * 沙盒的 PID 1 要會收屍；行程數滿了要說得出來、也要有出路。
 *
 * 2026-10-30 線上：PID 1 是 `sleep infinity`，從不 wait()，Chromium 留下的孤兒
 * 全變成殭屍，pids 409→512/512，之後每個指令都失敗（exit 2 沒輸出、
 * `procReady not received`），agent 卡到對話結束。修法三件，這裡各自釘住：
 *
 *   1. 每一條建沙盒容器的路都帶 `--init`（docker 內建的 tini）。
 *   2. 包在指令外面的 wrapper 不再 fork（那個 fork 就是「exit 2 沒輸出」的來源），
 *      而失敗長得像「起不了行程」時，從主機那一側量 pids，附一句說得出原因與解法的話。
 *   3. `POST /v1/sandboxes/:id/restart` 原地重開（行程重來、容器與檔案留著）。
 *
 * A 腿不需要 docker；B 腿要一個能跑 alpine:latest 的 daemon，沒有就 skip
 * （CI 或 DOCKER_REQUIRED=1 時是 FAIL，跟 docker-cancel-kills-container-process 同一條規則）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCb, execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  buildDockerRunArgs,
  containerExecWrapper,
  createDockerClient,
  HOST_MOUNT_BOOT_COMMAND,
  HOST_MOUNT_ENTRYPOINT,
} from "./docker.mjs";
import {
  classifyExecFailure,
  pidsNearLimit,
  shouldProbeForExhaustion,
} from "./exec-failure.mjs";
import { restartSandbox } from "../pool/restart.mjs";

// 這支測的是 in-guest 掛載路徑（entrypoint 自己 weed-mount、容器要帶 FUSE 旗標）。程式碼預設已改成
// host-premounted（ISS-0432 B2-7），所以這裡明講 in-guest，不靠預設值。
process.env.SANDBOX_WORKSPACE_MOUNT = "in-guest";

const execFile = promisify(execFileCb);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "..");

/* ── 1. --init on every creation path ─────────────────────────────────── */

test("A：buildDockerRunArgs 一律帶 --init（預設、host-mount、指定 runtime、全部加固旗標）", () => {
  const shapes = {
    default: buildDockerRunArgs({ image: "img" }),
    hostMount: buildDockerRunArgs({
      image: "img", entrypoint: HOST_MOUNT_ENTRYPOINT, command: HOST_MOUNT_BOOT_COMMAND,
      fuseFlags: false, binds: ["/h:/workspace"],
    }),
    runtime: buildDockerRunArgs({ image: "img", runtime: "runsc" }),
    hardened: buildDockerRunArgs({ image: "img", capDropAll: true, noNewPrivileges: true, pidsLimit: 512 }),
  };
  for (const [name, args] of Object.entries(shapes)) {
    const at = args.indexOf("--init");
    assert.ok(at > 0, `${name}: 沒有 --init → PID 1 不收屍，殭屍會佔滿 --pids-limit：${args.join(" ")}`);
    assert.ok(at < args.indexOf("img"), `${name}: --init 必須在 image 之前（之後就變成容器指令的參數了）`);
    assert.equal(args[0], "run");
  }
});

test("A：createSandbox 真的把 --init 送給 docker（不是只有建 argv 的函式有）", { timeout: 10_000 }, async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push([...args]);
    if (args[0] === "run") return "cid-init-1\n";
    return "";
  };
  const client = createDockerClient({ dockerRunner: runner, defaultPidsLimit: 512 });
  await client.createSandbox({ userId: "u-i", sessionId: "s-i", workspaceMountPath: "/mnt/agent-fs/u-i/s-i" });
  const run = calls.find((c) => c[0] === "run");
  assert.ok(run, "createSandbox 沒有呼叫 docker run");
  assert.ok(run.includes("--init"), `docker run 少了 --init：${run.join(" ")}`);
});

/**
 * 結構性：src/ 裡會建出**長駐**容器（`run -d`／`create` 之後會 start）的，只能是
 * buildDockerRunArgs。哪天有人另寫一條 `docker run -d`，這裡會紅，提醒他 --init。
 * 其他的 `run --rm`（filer 探測、工作區目錄的 root 一次性腳本）跑一個 sh 就結束，
 * 不會累積孤兒；image-pin 的 `create` 從不 start。
 */
test("A：src/ 裡只有 buildDockerRunArgs 會建長駐的沙盒容器", () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== "node_modules") walk(p); continue; }
      if (p.endsWith(".mjs") && !p.endsWith(".test.mjs") && !p.includes(".manual.")) files.push(p);
    }
  };
  walk(SRC);
  const detached = [];
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/["']run["']\s*,\s*["']-d["']/g)) detached.push(`${path.relative(SRC, f)}@${m.index}`);
  }
  assert.equal(detached.length, 1, `應該只有 buildDockerRunArgs 一處 \`"run", "-d"\`，實際：${detached.join(", ")}`);
  assert.match(detached[0], /^cube\/docker\.mjs@/);
  const docker = readFileSync(path.join(SRC, "cube/docker.mjs"), "utf8");
  const fn = docker.slice(docker.indexOf("export function buildDockerRunArgs"));
  assert.ok(fn.indexOf('"--init"') > 0 && fn.indexOf('"--init"') < fn.indexOf("return args;"),
    "buildDockerRunArgs 裡要有 --init");
});

/* ── 2. truthful errors ───────────────────────────────────────────────── */

test("A：wrapper 在穩定狀態下不 fork（mkdir 只在目錄不存在時才跑）", () => {
  const script = containerExecWrapper("exec-1")[2];
  assert.match(script, /^\[ -d \/tmp\/\.unieai-run \] \|\| mkdir -p /,
    "每次都 `mkdir -p` 就是每次都 fork；行程數滿的時候 dash 會安靜地 exit 2");
});

const OCI = "OCI runtime exec failed: exec failed: unable to start container process: procReady not received: unknown\r\n";

test("A：線上那句 OCI 訊息（exit 128/126）判成行程數滿，帶數字", () => {
  for (const code of [126, 128]) {
    assert.equal(shouldProbeForExhaustion({ code, outputText: OCI, sawOutput: true }), true);
    const v = classifyExecFailure({ code, outputText: OCI, sawOutput: true, pids: { current: 512, max: 512 } });
    assert.equal(v?.reason, "pids_exhausted");
    assert.match(v.message, /沙盒的行程數已滿（512\/512）/);
    assert.match(v.message, /sandbox_restart/);
  }
});

test("A：exit 2、沒有任何輸出 —— 量到接近上限才判定；空閒時是使用者自己的 exit 2", () => {
  const facts = { code: 2, outputText: "", sawOutput: false };
  assert.equal(shouldProbeForExhaustion(facts), true);
  const full = classifyExecFailure({ ...facts, pids: { current: 509, max: 512 } });
  assert.equal(full?.reason, "pids_exhausted");
  assert.match(full.message, /（509\/512）/);
  assert.equal(classifyExecFailure({ ...facts, pids: { current: 40, max: 512 } }), null, "不能把普通的 exit 2 講成沙盒滿了");
  assert.equal(classifyExecFailure({ ...facts, pids: null }), null, "量不到就不猜");
  assert.equal(shouldProbeForExhaustion({ code: 2, outputText: "grep: x: No such file", sawOutput: true }), false,
    "有輸出的 exit 2 不值得去量");
});

test("A：bash 的 fork retry、Chromium 的 pthread_create —— 強字串，量不到也判定（不帶數字）", () => {
  const bash = "/etc/profile: fork: retry: Resource temporarily unavailable\n/etc/profile: fork: Resource temporarily unavailable\n";
  const v = classifyExecFailure({ code: 254, outputText: bash, sawOutput: true, pids: null });
  assert.equal(v?.reason, "pids_exhausted");
  assert.match(v.message, /沙盒的行程數已滿，/);
  const chrome = "[53134:53159:1030/173858.575451:ERROR:base/threading/platform_thread_posix.cc:162] pthread_create: Resource temporarily unavailable (11)\n";
  assert.equal(classifyExecFailure({ code: 1, outputText: chrome, sawOutput: true, pids: { current: 505, max: 512 } })?.reason, "pids_exhausted");
});

test("A：Python 的 BlockingIOError（也是 EAGAIN）在 pids 很空時不是這件事", () => {
  const py = "BlockingIOError: [Errno 11] Resource temporarily unavailable\n";
  assert.equal(classifyExecFailure({ code: 1, outputText: py, sawOutput: true, pids: { current: 30, max: 512 } }), null);
  assert.equal(classifyExecFailure({ code: 1, outputText: py, sawOutput: true, pids: { current: 511, max: 512 } })?.reason, "pids_exhausted");
  assert.equal(classifyExecFailure({ code: 0, outputText: OCI, sawOutput: true }), null, "成功的指令不判");
});

test("A：pidsNearLimit 的邊界", () => {
  assert.equal(pidsNearLimit({ current: 504, max: 512 }), true);
  assert.equal(pidsNearLimit({ current: 490, max: 512 }), false);
  assert.equal(pidsNearLimit({ current: 33, max: 40 }), true);
  assert.equal(pidsNearLimit(null), false);
  assert.equal(pidsNearLimit({ current: 3, max: 0 }), false);
});

/* ── 3. restart ───────────────────────────────────────────────────────── */

test("A：restartSandbox —— docker 後端原地重開；使用者電腦 400；不支援的後端 501", async () => {
  const backend = {
    backend: "docker",
    restartSandbox: async (id) => ({ pidsBefore: { current: 512, max: 512 }, pidsAfter: { current: 3, max: 512 }, id }),
  };
  const out = await restartSandbox("docker-1", { backendOf: () => backend, activeOf: () => ({ sandboxId: "docker-1" }) });
  assert.deepEqual(out, { sandbox_id: "docker-1", restarted: true, pids_before: { current: 512, max: 512 }, pids_after: { current: 3, max: 512 } });
  await assert.rejects(
    restartSandbox("ssh-1", { backendOf: () => backend, activeOf: () => ({ machineKind: "ssh" }) }),
    (e) => e.code === "not_applicable" && e.status === 400,
  );
  await assert.rejects(
    restartSandbox("x-1", { backendOf: () => ({ backend: "relay" }), activeOf: () => ({}) }),
    (e) => e.code === "not_supported" && e.status === 501,
  );
});

test("A：docker 後端 restartSandbox 是 `docker restart` 同一個容器，等 /workspace 回來", { timeout: 10_000 }, async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push([...args]);
    if (args[0] === "run") return "cid-r-1\n";
    if (args[0] === "stats") return calls.some((c) => c[0] === "restart") ? "3\n" : "512\n";
    return "";
  };
  const client = createDockerClient({ dockerRunner: runner, defaultPidsLimit: 512 });
  const { sandboxId } = await client.createSandbox({ userId: "u-r", sessionId: "s-r", workspaceMountPath: "/mnt/agent-fs/u-r/s-r" });
  const out = await client.restartSandbox(sandboxId);
  const restart = calls.find((c) => c[0] === "restart");
  assert.deepEqual(restart, ["restart", "-t", "5", "cid-r-1"]);
  const after = calls.slice(calls.indexOf(restart));
  assert.ok(after.some((c) => c[0] === "exec" && String(c.at(-1)).includes("mountpoint -q /workspace")), "重開後要等工作區就緒");
  assert.deepEqual(out, { restarted: true, pidsBefore: { current: 512, max: 512 }, pidsAfter: { current: 3, max: 512 } });
  await assert.rejects(client.restartSandbox("docker-nope"), (e) => e.code === "sandbox_not_found");
});

/* ── B 腿：真的 docker ─────────────────────────────────────────────────── */

const IMAGE = process.env.DOCKER_CANCEL_TEST_IMAGE || "alpine:latest";

function dockerAvailable() {
  try {
    execFileSync("docker", ["image", "inspect", IMAGE], { stdio: ["ignore", "ignore", "ignore"], timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}
function dockerRequired(env = process.env) {
  if (String(env.DOCKER_REQUIRED ?? "").trim() === "1") return true;
  if (String(env.DOCKER_REQUIRED ?? "").trim() === "0") return false;
  return String(env.CI ?? "").trim() !== "";
}
const HAVE_DOCKER = dockerAvailable();
if (!HAVE_DOCKER) {
  console.error(`\n  ⚠ sandbox-init-reaper.test.mjs：沒有可用的 docker 或本機沒有 ${IMAGE}（不會去 pull）—— --init 收屍與行程數滿的真實行為這一輪沒驗證。\n`);
}
test("B 前置：這一輪真的有 docker 可以用", { skip: HAVE_DOCKER ? false : !dockerRequired() }, () => {
  assert.ok(HAVE_DOCKER, `找不到可用的 docker daemon 或 ${IMAGE}`);
});

async function sh(args, timeout = 30_000) {
  const { stdout } = await execFile("docker", args, { timeout });
  return stdout.trim();
}

/** 用正式的 buildDockerRunArgs 起一台小沙盒（alpine、host-mount 形狀，/workspace 是 bind mount）。 */
async function startProbeSandbox(t, { pidsLimit }) {
  const ws = mkdtempSync(path.join(tmpdir(), "sbx-init-"));
  // --cap-drop ALL takes DAC_OVERRIDE away from the container's root too.
  chmodSync(ws, 0o777);
  const name = `sbx-init-test-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  const args = buildDockerRunArgs({
    instance: "unit-test-init-reaper",
    image: IMAGE, name, pidsLimit, fuseFlags: false,
    capDropAll: true, noNewPrivileges: true,
    binds: [`${ws}:/workspace`],
    entrypoint: "/bin/sh", command: ["-c", "exec sleep infinity"],
  });
  const containerId = await sh(args, 120_000);
  t.after(async () => {
    try { await execFile("docker", ["rm", "-f", containerId], { timeout: 30_000 }); } catch { /* gone */ }
    try { rmSync(ws, { recursive: true, force: true }); } catch { /* best-effort */ }
  });
  const client = createDockerClient({ image: IMAGE });
  client._internal.sandboxes.set(name, {
    sandboxId: name, containerId, workspaceId: name, createdAt: Date.now(), limits: { pidsLimit },
  });
  return { client, containerId, name };
}

function collect(handle) {
  return new Promise((resolve) => {
    let out = "";
    handle.on("stdout", (c) => { out += c; });
    handle.on("stderr", (c) => { out += c; });
    handle.on("exit", (evt) => resolve({ ...evt, out }));
    handle.drainBufferedEvents?.();
  });
}

const zombies = (cid) => sh(["exec", cid, "sh", "-c", "grep -l '^State:.*Z' /proc/[0-9]*/status 2>/dev/null | wc -l"]);

test("B：--init 收掉孤兒 —— docker exec 留下的背景小孩結束後不會變成殭屍", { skip: HAVE_DOCKER ? false : "沒有 docker", timeout: 120_000 }, async (t) => {
  const { containerId } = await startProbeSandbox(t, { pidsLimit: 64 });
  assert.equal(await sh(["exec", containerId, "cat", "/proc/1/comm"]), "docker-init", "PID 1 要是 tini（docker-init）");
  await sh(["exec", containerId, "sh", "-c", "for i in 1 2 3 4 5 6 7 8 9 10; do (sleep 1 &); done; exit 0"]);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(await zombies(containerId), "0", "孤兒結束後應該被 PID 1 收掉");
});

test("B：逾時殺掉整個 process group（連背景小孩）", { skip: HAVE_DOCKER ? false : "沒有 docker", timeout: 120_000 }, async (t) => {
  const { client, containerId, name } = await startProbeSandbox(t, { pidsLimit: 64 });
  const handle = await client.execProcess(name, {
    kind: "raw", command: "sh", args: ["-c", "sleep 7731 & sleep 7732 & wait"], timeoutMs: 1500,
  });
  await collect(handle);
  await new Promise((r) => setTimeout(r, 2500));
  const ps = await sh(["exec", containerId, "ps", "-o", "args="]);
  assert.doesNotMatch(ps, /sleep 773[12]/, `逾時之後背景小孩還活著：\n${ps}`);
});

test("B：行程數塞滿 → 指令的 stderr 說出原因與數字；restartSandbox 之後恢復，/workspace 的檔案還在",
  { skip: HAVE_DOCKER ? false : "沒有 docker", timeout: 180_000 }, async (t) => {
    const { client, containerId, name } = await startProbeSandbox(t, { pidsLimit: 40 });
    await sh(["exec", containerId, "sh", "-c", "echo keep > /workspace/keep.txt"]);
    // 先經 execProcess 跑一次，讓 wrapper 的 run dir 存在 —— 線上的沙盒早就跑過很多指令，
    // 那時 wrapper 不 fork，失敗的是指令自己的 fork。
    const warm = await collect(await client.execProcess(name, { kind: "raw", command: "true" }));
    assert.equal(warm.code, 0, warm.out);
    // 塞到只剩一格：exec 自己會佔掉最後那一格，它裡面的第一個 fork 就失敗 ——
    // 跟線上 511/512 一樣。（「一直開到 fork 失敗」的迴圈不行：busybox sh 在
    // fork 失敗時自己會結束，把名額還回來，結果變成隨機的。）
    const base = Number(await sh(["stats", "--no-stream", "--format", "{{.PIDs}}", containerId]));
    const fill = 40 - 1 - base;
    await sh(["exec", containerId, "sh", "-c", `i=0; while [ $i -lt ${fill} ]; do sleep 1000 & i=$((i+1)); done; exit 0`]);
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(Number(await sh(["stats", "--no-stream", "--format", "{{.PIDs}}", containerId])), 39, "前置：應該剛好剩一格");
    const res = await collect(await client.execProcess(name, { kind: "raw", command: "sh", args: ["-c", "ls / >/dev/null; echo done"] }));
    assert.notEqual(res.code, 0);
    assert.match(res.out, /沙盒的行程數已滿（\d+\/40）/, `沒有說出原因：code=${res.code}\n${res.out}`);
    assert.match(res.out, /sandbox_restart/);

    const out = await client.restartSandbox(name);
    assert.equal(out.restarted, true);
    assert.ok(out.pidsAfter.current < 10, `重開之後 pids 應該清空：${JSON.stringify(out)}`);
    const ok = await collect(await client.execProcess(name, { kind: "raw", command: "cat", args: ["/workspace/keep.txt"] }));
    assert.equal(ok.code, 0, ok.out);
    assert.equal(ok.out.trim(), "keep");
  });

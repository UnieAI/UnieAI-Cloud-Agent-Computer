/**
 * cube/tree-health.mjs — is the workspace tree usable RIGHT NOW, as /healthz says it.
 *
 * WHY (2026-11-12). The filer container was recreated with a new address while
 * the host FUSE mount kept dialing the old one. Every new cloud sandbox was
 * refused as `workspace_tree_mount_dead` for 3.7 hours, and the whole time
 * /healthz answered `{ ok: true }` and docker said `healthy`. Nothing went red,
 * so nobody looked until a user did. Health that cannot see the one thing every
 * allocation depends on is not health.
 *
 * Two sources feed the same state, newest wins:
 *   · every allocation's own tree check (`record`), so a refusal shows up the
 *     moment a tenant gets it;
 *   · a probe /healthz starts when the last answer is older than `maxAgeMs`, so
 *     a dead tree shows up even when nobody is allocating.
 *
 * /healthz must answer inside docker's 3 s healthcheck timeout, and a FUSE
 * `stat` against a dead server can hang. So `snapshot` waits at most `waitMs`
 * for a probe and otherwise reports the last answer it has; a probe still
 * running after `hungMs` is itself reported as a dead tree (`probe_hung`) —
 * a stat that does not return is the outage, not a slow check.
 */

/** @typedef {{ ok: true } | { ok: false, code: string, message: string }} TreeCheck */

export function createTreeHealth({
  probe,
  treePath = null,
  now = Date.now,
  maxAgeMs = 10_000,
  waitMs = 400,
  hungMs = 5_000,
} = {}) {
  /** @type {null | { ok: boolean, code: string|null, message: string|null, at: number, source: string }} */
  let last = null;
  let deadSince = null;
  let consecutiveFailures = 0;
  let lastOkAt = null;
  /** @type {null | { promise: Promise<void>, startedAt: number }} */
  let inFlight = null;

  function record(result, source = "allocation") {
    const at = now();
    if (result?.ok) {
      last = { ok: true, code: null, message: null, at, source };
      deadSince = null;
      consecutiveFailures = 0;
      lastOkAt = at;
      return;
    }
    last = {
      ok: false,
      code: String(result?.code || "workspace_tree_unavailable"),
      message: String(result?.message || "").slice(0, 400),
      at,
      source,
    };
    if (deadSince == null) deadSince = at;
    consecutiveFailures += 1;
  }

  function startProbe() {
    if (inFlight || typeof probe !== "function" || !treePath) return;
    const startedAt = now();
    const promise = Promise.resolve()
      .then(() => probe(treePath))
      .then(
        () => record({ ok: true }, "probe"),
        (err) => record({ ok: false, code: err?.code || "workspace_tree_unavailable", message: err?.message || String(err) }, "probe"),
      )
      .finally(() => { inFlight = null; });
    inFlight = { promise, startedAt };
  }

  /**
   * The state /healthz reports. `live` and `dead` are answers; `unknown` means
   * no check has finished yet (fresh boot, or no tree path to probe and no
   * allocation so far).
   */
  async function snapshot() {
    const t = now();
    if (!last || t - last.at > maxAgeMs) startProbe();
    if (inFlight) {
      const waited = inFlight.promise;
      let timer;
      await Promise.race([
        waited,
        new Promise((r) => { timer = setTimeout(r, waitMs); }),
      ]);
      clearTimeout(timer);
    }
    const t2 = now();
    if (inFlight && t2 - inFlight.startedAt >= hungMs) {
      return {
        state: "dead",
        code: "probe_hung",
        reason: `a stat of ${treePath} has not returned for ${Math.round((t2 - inFlight.startedAt) / 1000)} s — the FUSE server is not answering`,
        treePath,
        checkedAt: new Date(inFlight.startedAt).toISOString(),
        deadSince: new Date(deadSince ?? inFlight.startedAt).toISOString(),
        consecutiveFailures,
        lastOkAt: lastOkAt == null ? null : new Date(lastOkAt).toISOString(),
      };
    }
    if (!last) {
      return { state: "unknown", code: null, reason: treePath ? "first check still running" : "no allocation yet and no tree to probe", treePath, checkedAt: null, deadSince: null, consecutiveFailures: 0, lastOkAt: null };
    }
    return {
      state: last.ok ? "live" : "dead",
      code: last.code,
      reason: last.ok ? null : last.message,
      treePath,
      source: last.source,
      checkedAt: new Date(last.at).toISOString(),
      deadSince: deadSince == null ? null : new Date(deadSince).toISOString(),
      consecutiveFailures,
      lastOkAt: lastOkAt == null ? null : new Date(lastOkAt).toISOString(),
    };
  }

  return { record, snapshot };
}

/**
 * The /healthz verdict from a tree snapshot and the operator's switch.
 *   SANDBOX_HEALTHZ_FAIL_ON_DEAD_TREE=on  → a dead tree answers 503 `ok:false`
 *     (docker marks the container unhealthy; anything gating on it stops).
 *   =off (default) → 200 `ok:true` but `status:"degraded"` with the reason, so
 *     existing deploy gates keep their meaning and monitoring can still see it.
 */
export function healthzVerdict(workspace, { failOnDeadTree }) {
  const dead = workspace?.state === "dead";
  return {
    httpStatus: dead && failOnDeadTree ? 503 : 200,
    ok: !(dead && failOnDeadTree),
    status: dead ? "degraded" : "ok",
  };
}

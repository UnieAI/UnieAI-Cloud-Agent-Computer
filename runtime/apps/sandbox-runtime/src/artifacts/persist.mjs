/**
 * artifacts/persist.mjs — Workspace → S3 sweep.
 *
 * Diff workspace against the baseline manifest taken before its first mutation,
 * upload changed/new files to S3 via packages/storage-engine, return signed
 * URLs that the client can use even after the sandbox is destroyed.
 */

import { randomUUID } from "node:crypto";
import path from "node:path";

import { putObject, getSignedUrl } from "../../../../packages/storage-engine/src/index.mjs";

import { tenantObjectLocation, tenantWorkspaceLocation } from "../workspace/tenant-store.mjs";
import { invalidateWorkspaceScan, workspaceScan } from "../workspace/userStore.mjs";

import { config, liveWorkspaceMode } from "../config.mjs";
import { getBackend } from "../cube/index.mjs";
import { getActive } from "../pool/manager.mjs";
import { walkWorkspace, diffAgainstBaseline, safeArtifactKey } from "../files/walk.mjs";
import { SandboxError } from "../shared/error.mjs";
import { log } from "../shared/log.mjs";

const baselines = new WeakMap(); // Releasing a sandbox also releases its baseline.

function liveOwner(entry) {
  return !entry.machineKind && entry.workspaceMode === "user" && liveWorkspaceMode()
    ? entry.workspaceOwner : null;
}

async function scanArtifacts(entry, owner, { fresh = false } = {}) {
  if (!owner) return walkWorkspace(entry.sandboxId, "/", { strict: true });
  const prefix = tenantWorkspaceLocation(owner).key;
  const scan = await workspaceScan(owner, { fresh });
  if (scan.truncated) throw new Error("workspace scan exceeded its listing budget");
  return scan.objs.flatMap(({ key, sizeBytes, lastModifiedMs, etag }) =>
    key.startsWith(prefix) && key !== prefix && !key.endsWith("/")
      ? [{ path: `/${key.slice(prefix.length)}`, size: sizeBytes, mtimeMs: lastModifiedMs, etag }]
      : []);
}

export async function prepareArtifactBaseline(sandboxId) {
  const entry = getActive(sandboxId);
  if (entry.machineKind === "local") return;
  const owner = liveOwner(entry);
  let baseline = baselines.get(entry);
  if (!baseline) {
    // Use the connected workspace's existing scan, including a scan still in flight.
    // A slow or failed inventory must never take the execution endpoint offline.
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), 5_000);
      timer.unref?.();
    });
    baseline = Promise.race([scanArtifacts(entry, owner), deadline]).catch(() => null).finally(() => clearTimeout(timer))
      .then((result) => {
        if (!result) log("warn", "baseline.capture_failed", { sandboxId });
        return result;
      });
    baselines.set(entry, baseline);
  }
  await baseline;
  if (owner) invalidateWorkspaceScan(owner);
}
function inferContentType(filename) {
  const lower = String(filename || "").toLowerCase();
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".csv") || lower.endsWith(".log")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".html")) return "text/html; charset=utf-8";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  return "application/octet-stream";
}

export async function persistArtifacts({ sandboxId, userId, sessionId } = {}) {
  const entry = getActive(sandboxId);
  const effectiveUserId = userId || entry.userId;
  const effectiveSessionId = sessionId || entry.sessionId;
  const pending = baselines.get(entry);
  if (!pending) return { artifacts: [], skipped: [] };
  const baseline = await pending;
  // Treat an incomplete baseline as unavailable, never as an empty workspace.
  if (!baseline) throw new SandboxError("baseline_unavailable", "Pre-write workspace scan did not complete", 503);
  const current = await scanArtifacts(entry, liveOwner(entry), { fresh: true });
  const changed = diffAgainstBaseline(current, baseline);

  const backend = getBackend(sandboxId);
  const maxBytes = config.artifact.maxBytes;
  const ttlSec = config.artifact.urlTtlSec;
  const expiresAt = new Date(Date.now() + ttlSec * 1000).toISOString();
  const ulid = randomUUID().replace(/-/g, "").slice(0, 16);

  const artifacts = [];
  const skipped = [];

  for (const change of changed) {
    if (Number(change.size) > maxBytes) {
      skipped.push({ ...change, reason: "exceeds_max_bytes" });
      continue;
    }
    let body;
    try {
      body = await backend.readFile(sandboxId, change.path);
    } catch (err) {
      skipped.push({ ...change, reason: `read_failed:${err?.message || err}` });
      continue;
    }
    const filename = path.posix.basename(change.path);
    const key = safeArtifactKey(effectiveUserId, effectiveSessionId, ulid, filename);
    // Artifacts are TENANT bytes, so they follow the tenant's bucket. They are
    // not under `workspace/` (the key is
    // `cm-agent-artifacts/<uid>/<sid>/<ulid>/<name>`), hence the object
    // constructor rather than the workspace one. For a tenant that has not
    // been isolated the location's bucket is null → the configured shared
    // bucket → byte-identical to what shipped before.
    const at = tenantObjectLocation(effectiveUserId, key);
    const contentType = inferContentType(filename);
    try {
      await putObject({ at, body, contentType });
    } catch (err) {
      skipped.push({ ...change, reason: `s3_upload_failed:${err?.message || err}` });
      continue;
    }
    let signedUrl;
    try {
      // Signed from the SAME location the bytes went to, so an isolated
      // tenant's URL cannot point at the shared bucket the write never touched.
      signedUrl = await getSignedUrl({ at, expiresIn: ttlSec });
    } catch (err) {
      skipped.push({ ...change, reason: `signed_url_failed:${err?.message || err}` });
      continue;
    }
    artifacts.push({
      name: filename,
      path: change.path,
      size: change.size,
      content_type: contentType,
      s3_key: key,
      signed_url: signedUrl,
      expires_at: expiresAt
    });
  }

  log("info", "artifacts.persisted", {
    sandboxId,
    sessionId: effectiveSessionId,
    count: artifacts.length,
    skipped: skipped.length
  });

  return { artifacts, skipped };
}

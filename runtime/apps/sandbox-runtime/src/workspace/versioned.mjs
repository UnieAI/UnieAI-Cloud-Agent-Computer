/**
 * workspace/versioned.mjs — preconditions on the per-owner workspace file API:
 * `If-None-Match: *` (create only) and `If-Match: <version token>` on a write,
 * `If-Match` on a delete. A failed precondition is 412 `precondition_failed`
 * with the object's CURRENT token in `error.details.etag` (null when absent).
 *
 * ## How it is atomic, and against whom
 *
 * The token is ETag + size + LastModified (workspace/version-token.mjs), because a
 * write through the weed mount does not change the S3 ETag. So the check is two
 * layers:
 *
 *   1. Under a per-key lock IN THIS PROCESS, HEAD the object and compare the
 *      whole token. This is what notices a FUSE write (size / mtime changed).
 *   2. Hand the store the S3 ETag of what step 1 saw as its own precondition
 *      (`If-Match: <etag>`, or `If-None-Match: *` for a create). That makes the
 *      write atomic against every OTHER writer that goes through the S3 API —
 *      other runtime processes and shards included (a shared workspace's members
 *      route to different shards: lib/agent/sandbox-shards.ts keys by user id),
 *      the app's direct writers, collab. Measured on SeaweedFS 4.41 and 4.53:
 *      3,000 and 1,000 rounds of 8 concurrent conditional writers, exactly one
 *      winner every round (copilot-v2 scripts/browser-vm/s3-conditional-probe.mjs).
 *
 * What it cannot stop (a FUSE writer sends no precondition and leaves the ETag
 * alone): a FUSE write landing between step 1's HEAD and the store's write, and a
 * FUSE rewrite with the same size in the same second as the version the client
 * holds. Both are blind writes by a writer that never asks.
 *
 * Measured 2026-12-03 (weed 4.41, production mount flags, two runtime processes on
 * one bucket): cross-process If-None-Match / If-Match / delete-vs-put, 40 rounds
 * each, exactly one winner, never both. FUSE rewrite of an S3-written file: a
 * different size, or the same size in a later second, is caught 10/10 each; the
 * same size in the same second is NOT caught, 30/30 (the If-Match with the old token
 * overwrote it). A FUSE write reaches S3/HEAD 73 ms (p50) / 303 ms (max) after the
 * writer's close(), which widens the first window to that. S3 itself only has
 * second precision (HEAD Last-Modified, ListObjectsV2 LastModified); the filer's
 * Mtime and the mount's stat are nanosecond, so a token from those would close the
 * second window — the browser-computer sync instead re-checks content for versions
 * it saw inside their own second while a cloud sandbox is live (copilot-v2
 * lib/browser-vm/sync/engine.ts SETTLE_AFTER_SECOND_MS).
 *
 * The store's own condition is only passed when the object step 1 found sits at
 * the very key being written (an NFD twin or a pre-move legacy key is a different
 * object; then the lock is the only guard).
 */
import { headObject, isPreconditionFailed } from "../../../../packages/storage-engine/src/index.mjs";
import { fileLocation, legacyFileLocation, isNotFound } from "./userStore.mjs";
import { tokenFromHeader, versionToken } from "./version-token.mjs";
import { SandboxError } from "../shared/error.mjs";

const keyLocks = new Map();

/** Serialise everything this process does to one workspace path (owner + rel). */
export async function withWorkspaceKeyLock(owner, rel, fn) {
  const key = `${owner}\u0000${rel}`;
  const prev = keyLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((r) => { release = r; });
  const queued = prev.then(() => next, () => next);
  keyLocks.set(key, queued);
  try { await prev; } catch { /* the predecessor's failure is not ours */ }
  try {
    return await fn();
  } finally {
    release();
    if (keyLocks.get(key) === queued) keyLocks.delete(key);
  }
}

/**
 * What is at `rel` now: the token, the store's own ETag, and whether it sits at the
 * exact key a write to `rel` goes to. Looks where the listing looks: the NFC key,
 * its NFD twin, and the pre-move legacy key. Null when nothing is there.
 */
export async function currentVersion(owner, rel) {
  const target = fileLocation(owner, rel);
  for (const cand of [...new Set([rel, rel.normalize("NFD")])]) {
    const primary = fileLocation(owner, cand);
    const legacy = legacyFileLocation(owner, cand);
    for (const at of legacy.key === primary.key ? [primary] : [primary, legacy]) {
      const hit = await headObject({ at });
      if (hit) return { token: versionToken(hit), storeEtag: hit.etag || null, sizeBytes: hit.sizeBytes, sameKey: at.key === target.key && at.bucket === target.bucket };
    }
  }
  return null;
}

/**
 * The preconditions a request carries, or null when it carries none.
 * `If-None-Match` must be `*`; `If-Match` is `*` (exists) or a version token. Both at
 * once is refused: there is no object for which both can hold.
 */
export function readConditions(headers) {
  const inm = headers?.["if-none-match"];
  const im = headers?.["if-match"];
  if (inm === undefined && im === undefined) return null;
  if (inm !== undefined && im !== undefined) throw new SandboxError("bad_request", "send If-None-Match or If-Match, not both", 400);
  if (inm !== undefined) {
    if (String(inm).trim() !== "*") throw new SandboxError("bad_request", "If-None-Match supports only *", 400);
    return { ifNoneMatch: true, ifMatch: null };
  }
  const raw = String(im).trim();
  if (raw === "*") return { ifNoneMatch: false, ifMatch: "*" };
  const token = tokenFromHeader(raw);
  if (!token) throw new SandboxError("bad_request", "If-Match must be * or a version token from this API", 400);
  return { ifNoneMatch: false, ifMatch: token };
}

export function preconditionFailed(current) {
  return new SandboxError("precondition_failed", "the file is not at the version this request expected", 412, { etag: current ?? null });
}

function check(cond, cur) {
  if (cond.ifNoneMatch && cur) throw preconditionFailed(cur.token);
  if (cond.ifMatch) {
    if (!cur) throw preconditionFailed(null);
    if (cond.ifMatch !== "*" && cond.ifMatch !== cur.token) throw preconditionFailed(cur.token);
  }
}

/**
 * A store answer that means "the precondition did not hold": 412; 409 (AWS, a
 * concurrent conditional request); and — only for an If-Match — 404 NoSuchKey on
 * a key deleted meanwhile (SeaweedFS 4.53 and AWS say 404 there, 4.41 says 412).
 * A missing BUCKET is a real error, never a lost race.
 */
function lostRace(err, ifMatch) {
  if (isPreconditionFailed(err) || err?.$metadata?.httpStatusCode === 409) return true;
  if (!ifMatch || /bucket/i.test(String(err?.message || ""))) return false;
  return err?.name === "NoSuchKey" || err?.Code === "NoSuchKey" || (err?.$metadata?.httpStatusCode === 404 && isNotFound(err));
}

/**
 * Check `cond` and write. `write(storageCondition)` performs the store write
 * (userStore.writeFile with that `storageCondition`). Returns the object's token
 * after the write (null when it cannot be read back).
 */
export async function checkAndWrite({ owner, rel, cond, write }) {
  return withWorkspaceKeyLock(owner, rel, async () => {
    const cur = await currentVersion(owner, rel);
    check(cond, cur);
    const storageCondition = cond.ifNoneMatch
      ? { ifNoneMatch: "*" }
      : cur?.sameKey && cur.storeEtag ? { ifMatch: cur.storeEtag } : undefined;
    try {
      await write(storageCondition);
    } catch (err) {
      if (!lostRace(err, !!storageCondition?.ifMatch)) throw err;
      throw preconditionFailed((await currentVersion(owner, rel).catch(() => null))?.token ?? null);
    }
    return (await currentVersion(owner, rel).catch(() => null))?.token ?? null;
  });
}

/** Check `ifMatch` and delete. `del(storeEtag | undefined)` performs the store delete. */
export async function checkAndDelete({ owner, rel, ifMatch, del }) {
  return withWorkspaceKeyLock(owner, rel, async () => {
    const cur = await currentVersion(owner, rel);
    check({ ifNoneMatch: false, ifMatch }, cur);
    const storeEtag = cur?.sameKey ? cur.storeEtag || undefined : undefined;
    try {
      await del(storeEtag);
    } catch (err) {
      if (!lostRace(err, !!storeEtag)) throw err;
      throw preconditionFailed((await currentVersion(owner, rel).catch(() => null))?.token ?? null);
    }
  });
}

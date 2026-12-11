/**
 * workspace/version-token.mjs — one object's version, as the workspace file API
 * hands it out (`etag` on the listing, on stat, on a write's reply) and takes it
 * back (`If-Match`).
 *
 * ## Why not the store's ETag alone
 *
 * Measured 2026-12-03 on SeaweedFS 4.41 and 4.53 (copilot-v2
 * scripts/browser-vm/s3-fuse-etag-probe.mjs): a write through the weed mount —
 * the cloud sandbox's /workspace, i.e. every `echo > file` the agent runs —
 * leaves the S3 ETag of an existing object UNCHANGED (it stays the MD5 of the
 * last S3 PUT) while its size and LastModified change. An If-Match on the ETag
 * alone would call a file the sandbox just rewrote "unchanged". So the token is
 * ETag + size + LastModified: an S3 write changes the first (content MD5), a
 * FUSE write changes the last (second resolution on SeaweedFS, ms on local-fs).
 *
 * Known blind spot: a FUSE rewrite with the same size in the same second as the
 * previous write keeps all three. A FUSE writer cannot send a precondition at
 * all; see workspace/versioned.mjs.
 *
 * Must give the SAME string for the same object whether it came from a HEAD
 * (`{ sizeBytes, etag, lastModified: Date }`) or a listing (`{ sizeBytes, etag,
 * lastModifiedMs }`): the listing's token is what a client sends back.
 */

/** @param {{ sizeBytes?: number, etag?: string|null, lastModified?: Date|string|null, lastModifiedMs?: number }|null} obj */
export function versionToken(obj) {
  if (!obj) return null;
  const raw = String(obj.etag || "").replace(/^W\//, "").replace(/"/g, "").trim() || "-";
  let ms = Number(obj.lastModifiedMs);
  if (!Number.isFinite(ms)) {
    const d = obj.lastModified instanceof Date ? obj.lastModified : obj.lastModified ? new Date(obj.lastModified) : null;
    ms = d ? d.getTime() : 0;
  }
  return `${raw}.${Number(obj.sizeBytes || 0)}.${Math.floor(Number.isFinite(ms) ? ms : 0)}`;
}

/** An `If-Match` value as a client sends it (quoted or not) → the token, or null when malformed. */
export function tokenFromHeader(value) {
  if (typeof value !== "string") return null;
  const v = value.trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1").trim();
  if (!v || v.length > 300 || !/^[A-Za-z0-9._:-]+$/.test(v)) return null;
  return v;
}

/**
 * cube/image-allowlist.mjs — which per-request images (POST /v1/sandboxes
 * body.image) a sandbox may run, and as which user.
 *
 * Why it exists: the allocate route always accepted `image`, checked only its
 * shape (validateImageOverride) and ran it. Nothing in the app sent one, so
 * nothing was exposed — but the first caller that did would have been able to
 * run ANY image on this host. Benchmarks need exactly that capability (each
 * task ships its own image), so it is now opt-in and bounded by the operator:
 *
 *   SANDBOX_IMAGE_ALLOWLIST=<entry>[,<entry>...]
 *
 * Unset or empty → every override is refused (403 image_not_allowed), which is
 * the behaviour every deployment that never sent an image already had.
 *
 * An entry is one of two forms, nothing else:
 *
 *   1. `<name>@sha256:<64 hex>` — exactly that image. A digest is immutable:
 *      allowlisting it says "this image", not "whatever this name points at
 *      next week". Use this for one-off images.
 *   2. `<registry>/<namespace>[/...]/*` — any image under that namespace, by
 *      tag or digest. A benchmark has hundreds of task images; listing each
 *      digest is not workable. The prefix MUST start with an explicit registry
 *      host (it contains `.` or `:`, or is `localhost`) and name at least one
 *      namespace below it: without a host, `team/*` silently means Docker Hub's
 *      `team` namespace, which this operator does not control, and a bare host
 *      (`ghcr.io/*`) would trust every publisher on that registry. Locally
 *      built task images are tagged `localhost/<ns>/<task>:<tag>` — docker
 *      resolves them from the local store, and a missing one fails to pull
 *      from localhost instead of reaching a public registry.
 *
 * A bare tag (`ubuntu:22.04`) is refused as an entry: it is neither immutable
 * nor scoped to a namespace the operator owns.
 *
 * User: an override sandbox runs as uid/gid 1000 — the same identity the
 * standard sandbox image declares (`USER user`) — by passing `--user 1000:1000`.
 * Task images usually default to root; that default is honoured only when the
 * entry says so explicitly:
 *
 *   localhost/tbench/*;user=image
 *
 * The container still runs with --cap-drop ALL (when configured), no
 * --privileged and the same pids/memory/cpu caps either way.
 */

import { SandboxError } from "../shared/error.mjs";
import { log } from "../shared/log.mjs";
import { validateImageOverride } from "./docker.mjs";

export const IMAGE_ALLOWLIST_ENV = "SANDBOX_IMAGE_ALLOWLIST";
/** The identity an override sandbox runs as unless its entry says `user=image`. */
export const OVERRIDE_DEFAULT_USER = "1000:1000";

const DIGEST_ENTRY = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/;
const PREFIX_COMPONENT = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const HOST_COMPONENT = /^(?:localhost(?::\d+)?|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?|[a-z0-9-]+:\d+)$/;

/**
 * Parse one entry. Returns `{ kind, pattern, imageUser }` or `{ error }`.
 * Pure — the caller decides what to do with an invalid one (it is ignored and
 * logged: a typo must not widen the list, and must not take the service down).
 */
export function parseAllowlistEntry(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { error: "empty" };
  const [pattern, ...opts] = text.split(";").map((s) => s.trim());
  let imageUser = false;
  for (const opt of opts) {
    if (opt === "user=image") imageUser = true;
    else return { error: `unknown option '${opt}'` };
  }
  if (DIGEST_ENTRY.test(pattern)) return { kind: "digest", pattern, imageUser };
  if (pattern.endsWith("/*")) {
    const parts = pattern.slice(0, -2).split("/");
    if (parts.length < 2) return { error: "a prefix needs a registry host and a namespace (host/namespace/*)" };
    const [host, ...rest] = parts;
    if (!HOST_COMPONENT.test(host)) return { error: "a prefix must start with an explicit registry host (contains '.' or ':', or is localhost)" };
    if (!rest.every((p) => PREFIX_COMPONENT.test(p))) return { error: "invalid namespace in prefix" };
    return { kind: "prefix", pattern: pattern.slice(0, -1), imageUser };
  }
  return { error: "not a digest-pinned ref (name@sha256:<hex>) or a registry namespace prefix (host/ns/*)" };
}

/** Parse the whole env value. `{ entries, invalid }`; order is preserved. */
export function parseImageAllowlist(raw) {
  const entries = [];
  const invalid = [];
  for (const piece of String(raw ?? "").split(",")) {
    if (!piece.trim()) continue;
    const parsed = parseAllowlistEntry(piece);
    if (parsed.error) invalid.push({ entry: piece.trim(), reason: parsed.error });
    else entries.push(parsed);
  }
  return { entries, invalid };
}

/** The first entry that permits `ref`, or null. A digest entry matches only itself. */
export function matchImageAllowlist(ref, entries) {
  if (typeof ref !== "string" || !ref) return null;
  for (const e of entries || []) {
    if (e.kind === "digest" && ref === e.pattern) return e;
    if (e.kind === "prefix" && ref.startsWith(e.pattern) && ref.length > e.pattern.length) return e;
  }
  return null;
}

let _memo = { raw: null, parsed: { entries: [], invalid: [] } };
/** The allowlist as configured now. Re-parsed only when the env value changes; invalid entries are logged once. */
export function currentImageAllowlist(env = process.env) {
  const raw = String(env[IMAGE_ALLOWLIST_ENV] ?? "");
  if (_memo.raw !== raw) {
    const parsed = parseImageAllowlist(raw);
    for (const bad of parsed.invalid) {
      log("warn", "sandbox.image_allowlist_entry_ignored", { entry: bad.entry.slice(0, 200), reason: bad.reason });
    }
    _memo = { raw, parsed };
  }
  return _memo.parsed;
}

/**
 * Decide a requested override. Absent/empty → null (the deployment image).
 * Otherwise `{ ref, runAsUser }` where runAsUser is OVERRIDE_DEFAULT_USER or
 * null (= the image's own default user, only for `user=image` entries).
 * Bad shape → 400 (validateImageOverride); not allowlisted → 403, logged.
 */
export function authorizeImageOverride(requested, { env = process.env, context = {} } = {}) {
  const ref = validateImageOverride(requested);
  if (ref == null) return null;
  const entry = matchImageAllowlist(ref, currentImageAllowlist(env).entries);
  if (!entry) {
    log("warn", "sandbox.image_override_refused", { image: ref.slice(0, 200), ...context });
    throw new SandboxError(
      "image_not_allowed",
      `image '${ref.slice(0, 200)}' is not in ${IMAGE_ALLOWLIST_ENV}; per-sandbox images must be allowlisted by the operator`,
      403,
    );
  }
  return { ref, runAsUser: entry.imageUser ? null : OVERRIDE_DEFAULT_USER };
}

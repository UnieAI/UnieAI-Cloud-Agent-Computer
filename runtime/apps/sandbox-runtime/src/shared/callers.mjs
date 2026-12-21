/**
 * shared/callers.mjs — one key per caller, one namespace per key (CAC P1).
 *
 * Before this, every caller presented the same SANDBOX_INTERNAL_TOKEN, so the
 * runtime could not tell copilot-v2 from Studio: two products that both have a
 * user called `u1` would share that user's sandbox, workspace and quota.
 *
 * A namespaced caller is configured in `CAC_CALLERS` (JSON) or `CAC_CALLERS_FILE`:
 *
 *   [{ "id": "studio", "namespace": "studio", "key_sha256": "<hex sha256 of the key>" }]
 *
 * Only the hash is configured, so the file can sit beside other config without
 * holding a usable secret. The full entry (contract 1.1) also takes, all optional:
 *
 *   "keys":     [{ "sha256": "<hex>", "label": "2026-12", "expires_at": "2027-01-01T00:00:00Z" }]
 *               (instead of key_sha256: several keys for rotation, each may expire)
 *   "limits":   { "max_sandboxes": 20, "per_sandbox": { "cpus": 2, "memory_mb": 2048 } }
 *   "runtimes": ["docker", "cube"]   (absent = the deployment default runtime only)
 *   "webhook":  { "url": "https://…", "secret_env": "CAC_WEBHOOK_SECRET_STUDIO" }
 *
 * Parsing is strict: an unknown field, a wrong type, a non-https webhook or a
 * `secret_env` naming an unset variable is a BOOT error. A typo must never boot
 * as "no limit", "any runtime" or "unsigned webhook". Only the NAME of the
 * secret's variable is configured, never the secret.
 *
 * ## How the namespace is applied: at the door, on identity
 *
 * Every identity a namespaced caller presents (path `:userId` / `:sessionId`,
 * `x-sandbox-user-id`, `x-workspace-owner`, and the identity fields of a JSON
 * body) is rewritten to `<namespace>--<id>` BEFORE any route runs. Everything
 * downstream (pool slots, S3 prefixes `users/<id>/…`, quotas, ownership checks)
 * then sees distinct ids and needs no change. Responses are rewritten back, so
 * a caller never sees its own prefix.
 *
 * The legacy shared token keeps the empty namespace: copilot-v2's existing ids
 * and S3 prefixes are untouched. Because those ids are raw, a legacy caller is
 * refused any id that starts with a configured `<namespace>--`: otherwise it
 * could name `studio--u1` and walk into Studio's tenant.
 *
 * A sandbox belongs to the caller whose namespace its userId carries.
 * Namespaced callers must therefore allocate with a `user_id`: an anonymous
 * sandbox could not be traced back to a caller.
 */
import crypto from "node:crypto";
import fs from "node:fs";

import { SandboxError } from "./error.mjs";
import { log } from "./log.mjs";

export const NS_SEP = "--";
const NAMESPACE_RE = /^[a-z][a-z0-9]{1,31}$/;
const CALLER_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
/** A runtime name (cube/index.mjs registerRuntime uses the same rule). */
export const RUNTIME_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const KEY_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;
// ISO 8601 with an explicit zone, or a bare date (UTC). Date.parse on anything
// looser is implementation-defined, and an expiry must not depend on that.
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
/** A webhook secret shorter than this is refused at boot: HMAC with a guessable key signs nothing. */
export const WEBHOOK_SECRET_MIN_LENGTH = 16;

/** The id the shared token goes by in logs, metrics and /v1/capabilities. */
export const LEGACY_CALLER_ID = "legacy";

/** Fields a CAC_CALLERS entry may carry. Anything else is a boot error (and `features.caller_webhooks` reads `webhook` here). */
export const CALLER_FIELDS = Object.freeze(["id", "namespace", "key_sha256", "keys", "limits", "runtimes", "webhook"]);
const KEY_FIELDS = ["sha256", "label", "expires_at"];
const LIMIT_FIELDS = ["max_sandboxes", "per_sandbox"];
const PER_SANDBOX_FIELDS = ["cpus", "memory_mb"];
const WEBHOOK_FIELDS = ["url", "secret_env"];

/**
 * Routes a namespaced caller may use. Everything else (metrics, pool policy,
 * global quota limits, the all-tenant event stream, SSH probes, the Rabi Local
 * relay) is operator-only, so it stays behind the legacy token.
 *
 * `/v1/capabilities` is on it deliberately (contract 1.1): it names no tenant,
 * only the service, this caller's own id/namespace/limits and the runtimes.
 */
const NAMESPACED_ROUTES = [
  /^\/healthz\/?$/,
  /^\/v1\/capabilities\/?$/,
  /^\/v1\/sandboxes\/?$/,
  /^\/v1\/sandboxes\/(?!stream(?:\/|$))[^/]+(?:\/.*)?$/,
  /^\/v1\/sessions\/[^/]+\/sandbox\/?$/,
  /^\/v1\/users\/[^/]+\/(?:sandbox|workspace)(?:\/.*)?$/,
  // Contract 1.2: egress proxy tickets. `user_id` is namespaced at the door and
  // the namespace is bound into the ticket (egress/proxy.mjs mintEgressTicket);
  // revoking (DELETE …/:jti) reaches only the caller's own namespace.
  /^\/v1\/egress\/tickets(?:\/[^/]+)?\/?$/,
];

/** JSON body fields that carry identity and get namespaced. */
const BODY_ID_FIELDS = ["user_id", "session_id", "end_user_id"];
/** JSON body fields a namespaced caller may not set: host paths and machine routing are operator decisions. */
const BODY_PRIVILEGED_FIELDS = ["workspace_mount_path", "machine"];
/** Response fields that carry identity and get the prefix stripped. */
const RESPONSE_ID_FIELDS = new Set(["user_id", "session_id", "end_user_id", "userId", "sessionId", "endUserId", "workspace_owner", "workspaceOwner", "owner"]);

let cached = null;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Refuse any field not in `allowed`: a misspelt `limts` must not boot as "no limits". */
function onlyFields(obj, allowed, where) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new Error(`${where}: unknown field "${k}" (allowed: ${allowed.join(", ")})`);
  }
}

/**
 * Hosts a plain-http webhook may target when CAC_WEBHOOK_ALLOW_HTTP=1: loopback
 * and private IP literals, and `localhost`. A NAME (`studio.internal`) is not
 * accepted over http: whether it resolves privately is decided by DNS at send
 * time, not by this config. Link-local (169.254/16, fe80::/10) is excluded: it
 * is where cloud metadata services live.
 */
export function isPrivateWebhookHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([v4[1], v4[2], v4[3], v4[4]].some((o) => Number(o) > 255)) return false;
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (h.includes(":")) return h === "::1" || /^f[cd][0-9a-f]{0,2}:/.test(h);
  return false;
}

function parseKeys(c, where) {
  const hasSingle = c.key_sha256 !== undefined;
  const hasList = c.keys !== undefined;
  if (hasSingle && hasList) throw new Error(`${where}: set key_sha256 OR keys, not both`);
  if (!hasSingle && !hasList) throw new Error(`${where}: a key is required (key_sha256, or keys: [{ sha256 }])`);
  if (hasSingle) {
    if (typeof c.key_sha256 !== "string") throw new Error(`${where}.key_sha256 must be a string`);
    const sha256 = c.key_sha256.toLowerCase();
    if (!SHA256_HEX_RE.test(sha256)) throw new Error(`${where}.key_sha256 must be 64 hex characters (sha256 of the key)`);
    return [Object.freeze({ sha256, label: "key_sha256", expiresAt: null })];
  }
  if (!Array.isArray(c.keys) || c.keys.length === 0) throw new Error(`${where}.keys must be a non-empty array`);
  const labels = new Set();
  const seen = new Set();
  return c.keys.map((k, j) => {
    const at = `${where}.keys[${j}]`;
    if (!isPlainObject(k)) throw new Error(`${at} must be an object`);
    onlyFields(k, KEY_FIELDS, at);
    if (typeof k.sha256 !== "string" || !SHA256_HEX_RE.test(k.sha256.toLowerCase())) {
      throw new Error(`${at}.sha256 must be 64 hex characters (sha256 of the key)`);
    }
    const sha256 = k.sha256.toLowerCase();
    if (seen.has(sha256)) throw new Error(`${where}: the same key is listed twice`);
    seen.add(sha256);
    let label = `#${j}`;
    if (k.label !== undefined) {
      if (typeof k.label !== "string" || !KEY_LABEL_RE.test(k.label)) throw new Error(`${at}.label must match ${KEY_LABEL_RE}`);
      label = k.label;
    }
    if (labels.has(label)) throw new Error(`${where}: duplicate key label "${label}"`);
    labels.add(label);
    let expiresAt = null;
    if (k.expires_at !== undefined) {
      if (typeof k.expires_at !== "string" || !ISO_INSTANT_RE.test(k.expires_at) || !Number.isFinite(Date.parse(k.expires_at))) {
        throw new Error(`${at}.expires_at must be an ISO 8601 instant with a zone, e.g. "2027-01-01T00:00:00Z"`);
      }
      expiresAt = Date.parse(k.expires_at);
    }
    return Object.freeze({ sha256, label, expiresAt });
  });
}

function parseLimits(raw, where) {
  const none = Object.freeze({ maxSandboxes: null, perSandbox: Object.freeze({ cpus: null, memoryMb: null }) });
  if (raw === undefined) return none;
  if (!isPlainObject(raw)) throw new Error(`${where}.limits must be an object`);
  onlyFields(raw, LIMIT_FIELDS, `${where}.limits`);
  let maxSandboxes = null;
  if (raw.max_sandboxes !== undefined) {
    // ≥ 1: "0" reads like "unlimited" to some and "none" to others. Unlimited is
    // spelled by leaving the field out.
    if (!Number.isSafeInteger(raw.max_sandboxes) || raw.max_sandboxes < 1) {
      throw new Error(`${where}.limits.max_sandboxes must be an integer >= 1 (leave it out for no limit)`);
    }
    maxSandboxes = raw.max_sandboxes;
  }
  let cpus = null;
  let memoryMb = null;
  if (raw.per_sandbox !== undefined) {
    const at = `${where}.limits.per_sandbox`;
    if (!isPlainObject(raw.per_sandbox)) throw new Error(`${at} must be an object`);
    onlyFields(raw.per_sandbox, PER_SANDBOX_FIELDS, at);
    if (raw.per_sandbox.cpus !== undefined) {
      if (typeof raw.per_sandbox.cpus !== "number" || !Number.isFinite(raw.per_sandbox.cpus) || raw.per_sandbox.cpus <= 0) {
        throw new Error(`${at}.cpus must be a positive number`);
      }
      cpus = raw.per_sandbox.cpus;
    }
    if (raw.per_sandbox.memory_mb !== undefined) {
      if (!Number.isSafeInteger(raw.per_sandbox.memory_mb) || raw.per_sandbox.memory_mb < 1) {
        throw new Error(`${at}.memory_mb must be a positive integer`);
      }
      memoryMb = raw.per_sandbox.memory_mb;
    }
  }
  return Object.freeze({ maxSandboxes, perSandbox: Object.freeze({ cpus, memoryMb }) });
}

function parseRuntimes(raw, where) {
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${where}.runtimes must be a non-empty array of runtime names (leave it out for the deployment default only)`);
  const out = [];
  for (const [j, name] of raw.entries()) {
    if (typeof name !== "string" || !RUNTIME_NAME_RE.test(name)) throw new Error(`${where}.runtimes[${j}] must match ${RUNTIME_NAME_RE}`);
    if (out.includes(name)) throw new Error(`${where}.runtimes lists "${name}" twice`);
    out.push(name);
  }
  return Object.freeze(out);
}

function parseWebhook(raw, where, env) {
  if (raw === undefined) return null;
  if (!isPlainObject(raw)) throw new Error(`${where}.webhook must be an object`);
  onlyFields(raw, WEBHOOK_FIELDS, `${where}.webhook`);
  if (typeof raw.url !== "string" || !raw.url) throw new Error(`${where}.webhook.url is required`);
  let u;
  try { u = new URL(raw.url); } catch { throw new Error(`${where}.webhook.url is not a URL`); }
  if (u.username || u.password) throw new Error(`${where}.webhook.url must not carry credentials; it is signed with secret_env instead`);
  if (u.protocol === "http:") {
    if (String(env.CAC_WEBHOOK_ALLOW_HTTP ?? "").trim() !== "1") {
      throw new Error(`${where}.webhook.url must be https (http is allowed only for loopback/private addresses, and only with CAC_WEBHOOK_ALLOW_HTTP=1)`);
    }
    if (!isPrivateWebhookHost(u.hostname)) {
      throw new Error(`${where}.webhook.url: http is allowed only for loopback/private IP addresses or localhost, not "${u.hostname}"`);
    }
  } else if (u.protocol !== "https:") {
    throw new Error(`${where}.webhook.url must be https`);
  }
  if (typeof raw.secret_env !== "string" || !ENV_NAME_RE.test(raw.secret_env)) {
    throw new Error(`${where}.webhook.secret_env must name an environment variable (${ENV_NAME_RE}); configure the variable's NAME, never the secret`);
  }
  const secret = env[raw.secret_env];
  if (typeof secret !== "string" || secret.trim() === "") {
    throw new Error(`${where}.webhook.secret_env names ${raw.secret_env}, which is unset or empty: the webhook would go out unsigned`);
  }
  if (secret.length < WEBHOOK_SECRET_MIN_LENGTH) {
    throw new Error(`${where}.webhook.secret_env: ${raw.secret_env} is shorter than ${WEBHOOK_SECRET_MIN_LENGTH} characters`);
  }
  return Object.freeze({ url: u.toString(), secretEnv: raw.secret_env });
}

/**
 * Parse and validate the caller registry. Throws on a malformed entry: a typo
 * must not boot as "no callers", "no limit" or "unsigned webhook". `env`
 * supplies CAC_WEBHOOK_ALLOW_HTTP and the variables `secret_env` names.
 */
export function parseCallers(raw, { env = process.env } = {}) {
  if (raw == null || String(raw).trim() === "") return [];
  let list;
  try {
    list = JSON.parse(String(raw));
  } catch (err) {
    throw new Error(`CAC_CALLERS is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(list)) throw new Error("CAC_CALLERS must be a JSON array");
  const ids = new Set();
  const namespaces = new Set();
  const hashes = new Set();
  return list.map((c, i) => {
    const where = `CAC_CALLERS[${i}]`;
    if (!isPlainObject(c)) throw new Error(`${where} must be an object`);
    onlyFields(c, CALLER_FIELDS, where);
    if (typeof c.id !== "string" || !CALLER_ID_RE.test(c.id)) throw new Error(`${where}.id "${c.id}" must match ${CALLER_ID_RE}`);
    if (c.id === LEGACY_CALLER_ID) throw new Error(`${where}.id "${LEGACY_CALLER_ID}" is reserved for the shared token`);
    if (typeof c.namespace !== "string" || !NAMESPACE_RE.test(c.namespace)) throw new Error(`${where}.namespace "${c.namespace}" must match ${NAMESPACE_RE}`);
    const { id, namespace } = c;
    const keys = parseKeys(c, where);
    if (ids.has(id)) throw new Error(`CAC_CALLERS: duplicate id "${id}"`);
    if (namespaces.has(namespace)) throw new Error(`CAC_CALLERS: duplicate namespace "${namespace}"`);
    for (const k of keys) {
      if (hashes.has(k.sha256)) throw new Error(`CAC_CALLERS: two callers share one key`);
    }
    ids.add(id); namespaces.add(namespace);
    for (const k of keys) hashes.add(k.sha256);
    return Object.freeze({
      id,
      namespace,
      keys: Object.freeze(keys),
      limits: parseLimits(c.limits, where),
      runtimes: parseRuntimes(c.runtimes, where),
      webhook: parseWebhook(c.webhook, where, env),
    });
  });
}

/** The configured callers (cached; `env` is for tests). */
export function loadCallers(env = process.env) {
  if (env === process.env && cached) return cached;
  let raw = env.CAC_CALLERS;
  if ((raw == null || raw === "") && env.CAC_CALLERS_FILE) raw = fs.readFileSync(env.CAC_CALLERS_FILE, "utf8");
  const callers = parseCallers(raw, { env });
  // A caller key equal to the shared token would authenticate as the LEGACY
  // caller (the shared token is checked first): no namespace, no limits.
  const shared = String(env.SANDBOX_INTERNAL_TOKEN ?? "");
  if (shared && callers.some((c) => c.keys.some((k) => k.sha256 === sha256Hex(shared)))) {
    throw new Error("CAC_CALLERS: a caller key equals SANDBOX_INTERNAL_TOKEN; it would authenticate as the shared token, outside any namespace");
  }
  if (env === process.env) cached = callers;
  return callers;
}

export function _resetCallersForTests() { cached = null; expiredLogged.clear(); }

export function sha256Hex(s) {
  return crypto.createHash("sha256").update(String(s), "utf8").digest("hex");
}

/** `{caller:label}` pairs whose expiry was already logged: once per key, not once per request. */
const expiredLogged = new Set();

/**
 * Which configured key this bearer is: `{ caller, label, expired }`, or null.
 *
 * Constant time over the whole registry: every key of every caller is
 * compared, with no early exit on a match, so response timing says nothing
 * about which caller or how many keys exist. An expired key is reported as
 * such (and logged once per key label, never its hash) but must not be
 * treated as authenticated: use {@link callerForToken} for that.
 */
export function matchCallerKey(token, callers = loadCallers(), { now = Date.now() } = {}) {
  if (!token || !callers.length) return null;
  const supplied = Buffer.from(sha256Hex(token), "hex");
  let found = null;
  for (const c of callers) {
    for (const k of c.keys) {
      if (crypto.timingSafeEqual(supplied, Buffer.from(k.sha256, "hex"))) found = { caller: c, key: k };
    }
  }
  if (!found) return null;
  const expired = found.key.expiresAt !== null && now >= found.key.expiresAt;
  if (expired) {
    const tag = `${found.caller.id}:${found.key.label}`;
    if (!expiredLogged.has(tag)) {
      expiredLogged.add(tag);
      log("warn", "callers.key_expired", {
        caller: found.caller.id, key: found.key.label, expired_at: new Date(found.key.expiresAt).toISOString(),
      });
    }
  }
  return { caller: found.caller, label: found.key.label, expired };
}

/** The namespaced caller this bearer belongs to, or null (also for an expired key). */
export function callerForToken(token, callers = loadCallers(), opts = {}) {
  const m = matchCallerKey(token, callers, opts);
  return m && !m.expired ? m.caller : null;
}

/** `legacy` for the shared token, the configured id otherwise. */
export function callerIdOf(caller) {
  return caller ? caller.id : LEGACY_CALLER_ID;
}

/** The configured caller that owns a namespace, or null ("" = the legacy caller). */
export function callerForNamespace(namespace, callers = loadCallers()) {
  if (!namespace) return null;
  return callers.find((c) => c.namespace === namespace) || null;
}

/**
 * The caller id a sandbox entry belongs to, for metrics and logs: `legacy`, or
 * the configured id of the namespace its user id carries. A closed set.
 */
export function callerIdForEntry(entry, callers = loadCallers()) {
  return callerIdOf(callerForNamespace(namespaceOfId(entry?.userId || entry?.sessionId || "", callers), callers));
}

/** `studio` + `u1` → `studio--u1`. */
export function nsId(caller, id) {
  if (id == null || id === "") return id;
  return `${caller.namespace}${NS_SEP}${String(id)}`;
}

/** The inverse of nsId for this caller; anything not carrying its prefix comes back unchanged. */
export function stripNsId(caller, id) {
  if (typeof id !== "string") return id;
  const p = `${caller.namespace}${NS_SEP}`;
  if (id.startsWith(p)) return id.slice(p.length);
  const colon = id.indexOf(":");
  if (colon !== -1 && id.slice(colon + 1).startsWith(p)) return `${id.slice(0, colon + 1)}${id.slice(colon + 1 + p.length)}`;
  return id;
}

/** `group:g1` → `group:studio--g1`; a bare (personal) owner is a user id. */
export function nsOwner(caller, owner) {
  if (typeof owner !== "string" || !owner) return owner;
  const colon = owner.indexOf(":");
  if (colon === -1) return nsId(caller, owner);
  return `${owner.slice(0, colon + 1)}${nsId(caller, owner.slice(colon + 1))}`;
}

/** Which configured namespace an id lives in ("" = the legacy, un-namespaced tenant space). */
export function namespaceOfId(id, callers = loadCallers()) {
  if (typeof id !== "string" || !id) return "";
  const colon = id.indexOf(":");
  const bare = colon === -1 ? id : id.slice(colon + 1);
  for (const c of callers) if (bare.startsWith(`${c.namespace}${NS_SEP}`)) return c.namespace;
  return "";
}

export function isNamespacedRoute(pathname) {
  return NAMESPACED_ROUTES.some((re) => re.test(pathname));
}

function forbidden(reason, message) {
  return new SandboxError("forbidden", message, 403, { reason });
}

function header1(req, name) {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Rewrite one request's identity for a namespaced caller, in place.
 * Also drops headers only the trusted app may send (signed identity, admin):
 * an app-signed identity carries a raw user id, so honouring it here would let
 * a namespaced caller step outside its namespace.
 */
export function namespaceRequest(req, params, caller) {
  for (const k of ["userId", "sessionId"]) if (params[k]) params[k] = nsId(caller, params[k]);
  const uid = header1(req, "x-sandbox-user-id");
  if (typeof uid === "string" && uid.trim()) req.headers["x-sandbox-user-id"] = nsId(caller, uid.trim());
  const owner = header1(req, "x-workspace-owner");
  if (typeof owner === "string" && owner) req.headers["x-workspace-owner"] = nsOwner(caller, owner);
  delete req.headers["x-sandbox-user-jwt"];
  delete req.headers["x-sandbox-admin"];
}

/** Rewrite a parsed JSON body for a namespaced caller; refuses privileged fields. */
export function namespaceBody(body, caller) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  for (const f of BODY_PRIVILEGED_FIELDS) {
    if (body[f] != null) throw forbidden("caller_field_forbidden", `${f} is operator-only and cannot be set by caller ${caller.id}`);
  }
  const out = { ...body };
  for (const f of BODY_ID_FIELDS) if (typeof out[f] === "string" && out[f]) out[f] = nsId(caller, out[f]);
  if (typeof out.workspace_owner === "string" && out.workspace_owner) out.workspace_owner = nsOwner(caller, out.workspace_owner);
  return out;
}

/**
 * Legacy (shared-token) requests may not name an id inside a configured
 * namespace. Checks path params, identity headers and, when given, a body.
 */
export function assertLegacyIdentity({ req, params, body }, callers = loadCallers()) {
  if (!callers.length) return;
  const values = [params?.userId, params?.sessionId, header1(req, "x-sandbox-user-id"), header1(req, "x-workspace-owner")];
  if (body && typeof body === "object") values.push(...BODY_ID_FIELDS.map((f) => body[f]), body.workspace_owner);
  for (const v of values) {
    if (namespaceOfId(typeof v === "string" ? v : "", callers)) {
      throw forbidden("namespaced_id_from_legacy_caller", `id "${v}" belongs to a caller namespace and cannot be used with the shared token`);
    }
  }
}

/** May this caller see this sandbox entry? Legacy sees only un-namespaced ones. */
export function callerOwnsEntry(caller, entry, callers = loadCallers()) {
  const ns = namespaceOfId(entry?.userId || entry?.sessionId || "", callers);
  return ns === (caller ? caller.namespace : "");
}

/** Strip the caller's prefix from identity fields anywhere in a response body. */
export function stripResponse(body, caller) {
  if (Array.isArray(body)) return body.map((v) => stripResponse(v, caller));
  if (!body || typeof body !== "object") return body;
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    out[k] = RESPONSE_ID_FIELDS.has(k) && typeof v === "string" ? stripNsId(caller, v) : stripResponse(v, caller);
  }
  return out;
}

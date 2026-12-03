/**
 * pool/lifecycle-telemetry.mjs — best-effort sandbox lifecycle reporting.
 *
 * Fires a fire-and-forget callback on each sandbox lifecycle transition
 * (start / active / idle / close) so the caller can persist usage TIMES —
 * including sandboxes that start but are never used. Mirrors the memory/skill
 * reverse-sync pattern. A failure NEVER affects the sandbox it describes.
 *
 * Who receives an event is decided by the namespace the sandbox's user id
 * carries (shared/callers.mjs), and nothing else:
 *
 *   · un-namespaced (the shared token's, i.e. copilot-v2's) → the global
 *     SANDBOX_LIFECYCLE_CALLBACK_URL with a bearer token
 *     (SANDBOX_LIFECYCLE_CALLBACK_TOKEN, defaulting to SANDBOX_INTERNAL_TOKEN),
 *     exactly as before contract 1.1: same payload, same header. No-op when the
 *     URL is unset.
 *   · namespace X → caller X's own `webhook.url` ONLY, with every identity field
 *     stripped of the `X--` prefix, signed (see deliverCallerWebhook). A caller
 *     without a webhook gets nothing — its events never fall back to the
 *     global URL, which belongs to another product.
 */

import crypto from "node:crypto";

import { log } from "../shared/log.mjs";
import { callerForNamespace, loadCallers, namespaceOfId, stripResponse } from "../shared/callers.mjs";

const CALLBACK_URL = (process.env.SANDBOX_LIFECYCLE_CALLBACK_URL || "").replace(/\/+$/, "");
const CALLBACK_TOKEN =
  process.env.SANDBOX_LIFECYCLE_CALLBACK_TOKEN || process.env.SANDBOX_INTERNAL_TOKEN || "";

/** Delivery policy for caller webhooks: per attempt timeout, attempts, waits between them. */
export const WEBHOOK_TIMEOUT_MS = 5_000;
export const WEBHOOK_MAX_ATTEMPTS = 3;
export const WEBHOOK_BACKOFF_MS = Object.freeze([500, 2_000]);

/** The event body, the same shape for every receiver. */
function eventPayload(sandboxId, event, details) {
  return {
    sandboxId,
    event,
    userId: details.userId ?? null,
    sessionId: details.sessionId ?? null,
    workspaceMode: details.workspaceMode ?? null,
    workspaceOwner: details.workspaceOwner ?? null,
    durationMs: typeof details.durationMs === "number" ? details.durationMs : null,
    reason: details.reason ?? null,
    // Distinct exec kinds that kept the sandbox alive (active events only).
    tools: Array.isArray(details.tools) && details.tools.length ? details.tools : null,
  };
}

/**
 * Report a lifecycle event. `event` is "start" | "active" | "idle" | "close".
 * `details` may carry userId, sessionId, workspaceMode, workspaceOwner,
 * durationMs, reason, tools.
 */
export function emitLifecycleEvent(sandboxId, event, details = {}) {
  if (!sandboxId || !event) return;
  let callers;
  let ns;
  try {
    callers = loadCallers();
    ns = namespaceOfId(details.userId || details.sessionId || "", callers);
  } catch (err) {
    // Cannot tell whose sandbox this is: send it nowhere rather than to the wrong receiver.
    log("warn", "lifecycle.failed", { message: err?.message || String(err) });
    return;
  }
  if (ns) {
    const caller = callerForNamespace(ns, callers);
    if (!caller?.webhook) return;
    const payload = stripResponse(eventPayload(sandboxId, event, details), caller);
    void deliverCallerWebhook(caller, event, payload).catch((err) =>
      log("warn", "lifecycle.webhook_failed", { caller: caller.id, lifecycle_event: event, sandboxId, message: err?.message || String(err) }));
    return;
  }
  if (!CALLBACK_URL || !CALLBACK_TOKEN) return;
  try {
    void fetch(CALLBACK_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${CALLBACK_TOKEN}` },
      body: JSON.stringify(eventPayload(sandboxId, event, details)),
    })
      .then((res) => {
        if (!res.ok) log("warn", "lifecycle.rejected", { sandboxId, lifecycle_event: event, status: res.status });
      })
      .catch((err) => log("warn", "lifecycle.post_failed", { sandboxId, lifecycle_event: event, message: err?.message || String(err) }));
  } catch (err) {
    log("warn", "lifecycle.failed", { message: err?.message || String(err) });
  }
}

/** A URL as it may appear in a log: no query string, no fragment (they can carry tokens). */
export function urlForLog(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "(invalid url)";
  }
}

/**
 * The signature a receiver recomputes: hex HMAC-SHA256, keyed with the
 * caller's secret, over `<timestamp>.<raw body>`. Sent as
 * `x-cac-signature: sha256=<hex>` next to `x-cac-timestamp: <timestamp>`.
 */
export function signWebhook(secret, timestamp, rawBody) {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

const sleepUnref = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

/**
 * POST one event to a caller's webhook, signed. Best effort: a timeout per
 * attempt, a small bounded retry on network errors, timeouts, 5xx, 408 and
 * 429 (another 4xx is the receiver's answer and is not retried), redirects
 * not followed. Every attempt carries the same `x-cac-delivery` id (for the
 * receiver's de-duplication) and a fresh timestamp + signature. Resolves
 * `{ delivered, attempts, delivery, status? }`; never rejects on delivery
 * failure. Logs failures with the URL minus its query string, never the secret.
 */
export async function deliverCallerWebhook(caller, event, payload, {
  fetchImpl = globalThis.fetch,
  env = process.env,
  timeoutMs = WEBHOOK_TIMEOUT_MS,
  maxAttempts = WEBHOOK_MAX_ATTEMPTS,
  backoffMs = WEBHOOK_BACKOFF_MS,
  sleep = sleepUnref,
  now = () => Date.now(),
} = {}) {
  const url = caller.webhook.url;
  const safeUrl = urlForLog(url);
  const delivery = crypto.randomUUID();
  const where = { caller: caller.id, lifecycle_event: event, sandboxId: payload?.sandboxId ?? null, url: safeUrl, delivery };
  const secret = env[caller.webhook.secretEnv];
  if (typeof secret !== "string" || !secret) {
    // Boot refused an unset secret; one removed since must not turn into unsigned deliveries.
    log("warn", "lifecycle.webhook_unsigned_skipped", { ...where, secret_env: caller.webhook.secretEnv });
    return { delivered: false, attempts: 0, delivery };
  }
  const body = JSON.stringify(payload);
  let status;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const timestamp = String(Math.floor(now() / 1000));
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "content-type": "application/json",
          "x-cac-event": String(event),
          "x-cac-delivery": delivery,
          "x-cac-timestamp": timestamp,
          "x-cac-signature": `sha256=${signWebhook(secret, timestamp, body)}`,
        },
        body,
      });
      status = res.status;
      try { await res.body?.cancel?.(); } catch { /* the body is not ours to read */ }
      if (res.ok) return { delivered: true, attempts: attempt, delivery, status };
      const retryable = status >= 500 || status === 408 || status === 429;
      log("warn", "lifecycle.webhook_rejected", { ...where, status, attempt, retryable });
      if (!retryable) return { delivered: false, attempts: attempt, delivery, status };
    } catch (err) {
      const message = err?.name === "TimeoutError" ? `timeout after ${timeoutMs} ms` : String(err?.cause?.code || err?.message || err).split(url).join(safeUrl);
      log("warn", "lifecycle.webhook_failed", { ...where, attempt, message });
    }
    if (attempt < maxAttempts) await sleep(backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 0);
  }
  log("warn", "lifecycle.webhook_gave_up", { ...where, attempts: maxAttempts, status: status ?? null });
  return { delivered: false, attempts: maxAttempts, delivery, status };
}

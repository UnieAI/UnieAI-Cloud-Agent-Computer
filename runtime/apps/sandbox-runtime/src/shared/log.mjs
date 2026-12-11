const SANDBOX_LOG_LEVEL = String(process.env.SANDBOX_LOG_LEVEL || process.env.RUNTIME_LOG_LEVEL || "info").toLowerCase();

function shouldLog(level) {
  const order = { debug: 10, info: 20, warn: 30, error: 40 };
  return (order[level] || 20) >= (order[SANDBOX_LOG_LEVEL] || 20);
}

/**
 * The line's own fields. A payload key with one of these names used to
 * REPLACE it: `{ sandboxId, event }` logged a lifecycle failure under the
 * event name "start" instead of "lifecycle.rejected", so it could never be
 * found by name. The line's fields now always win, and a colliding payload
 * key is kept as `payload_<key>`.
 */
const RESERVED = new Set(["ts", "service", "level", "event"]);

function log(level, event, payload = {}) {
  if (!shouldLog(level)) {
    return;
  }
  const record = { ts: new Date().toISOString(), service: "sandbox-runtime", level, event };
  for (const [k, v] of Object.entries(payload || {})) record[RESERVED.has(k) ? `payload_${k}` : k] = v;
  const line = JSON.stringify(record);
  if (level === "error") {
    console.error(line);
    return;
  }
  console.log(line);
}

export { shouldLog, log };

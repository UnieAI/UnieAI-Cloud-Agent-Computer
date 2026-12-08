// A recent scan and a running scan are shared by the file panel and artifact baselines.
export function createWorkspaceScanCache(load, { ttlMs = 8_000, maxEntries = 32, now = Date.now } = {}) {
  const running = new Map();
  const completed = new Map();

  return {
    get(location, { fresh = false } = {}) {
      const key = JSON.stringify([location.bucket, location.key]);
      const pending = running.get(key);
      if (pending) return pending;
      const hit = completed.get(key);
      if (!fresh && hit && now() - hit.at < ttlMs) return Promise.resolve(hit.result);
      completed.delete(key);

      const scan = Promise.resolve().then(() => load(location)).then((result) => {
        if (running.get(key) === scan && !result.truncated) {
          completed.delete(key);
          completed.set(key, { at: now(), result });
          if (completed.size > maxEntries) completed.delete(completed.keys().next().value);
        }
        return result;
      }).finally(() => {
        if (running.get(key) === scan) running.delete(key);
      });
      running.set(key, scan);
      return scan;
    },
    invalidate(location) {
      const key = JSON.stringify([location.bucket, location.key]);
      completed.delete(key);
      running.delete(key);
    },
  };
}

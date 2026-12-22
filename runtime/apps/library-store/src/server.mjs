import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { readCatalog } from "./store.mjs";

/** Read-only catalog microservice. Operators publish via CLI, never through guests. */
export function createLibraryServer(directory) {
  return createServer(async (req, res) => {
    const send = (status, value) => {
      // One tiny read per allocation: a reused connection that has just idled out fails the caller with ECONNRESET.
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      res.end(JSON.stringify(value));
    };
    if (req.method !== "GET") return send(405, { error: "read_only" });
    if (req.url !== "/v1/current" && req.url !== "/healthz") return send(404, { error: "not_found" });
    try {
      const catalog = await readCatalog(directory);
      const active = catalog.releases.find((r) => r.id === catalog.current);
      if (!active) return send(503, { error: "no_release" });
      return req.url === "/healthz" ? send(200, { service: "library-store", release: active.id }) : send(200, { image: active.image, id: active.id });
    } catch {
      return send(503, { error: "catalog_unavailable" });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = process.env.CAC_LIBRARY_STATE;
  if (!directory) throw new Error("Set CAC_LIBRARY_STATE");
  createLibraryServer(directory).listen(Number(process.env.CAC_LIBRARY_PORT || 4040), "0.0.0.0");
}

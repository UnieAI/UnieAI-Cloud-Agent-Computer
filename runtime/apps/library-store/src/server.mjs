import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { activeRelease, readCatalog } from "./store.mjs";

/** Read-only catalog microservice. Operators publish via CLI, never through guests. */
export function createLibraryServer(directory) {
  return createServer(async (req, res) => {
    const send = (status, value) => {
      // One tiny read per allocation: a reused connection that has just idled out fails the caller with ECONNRESET.
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      res.end(JSON.stringify(value));
    };
    if (req.method !== "GET") return send(405, { error: "read_only" });
    const url = new URL(req.url, "http://catalog");
    if (url.pathname !== "/v1/current" && url.pathname !== "/healthz") return send(404, { error: "not_found" });
    try {
      const catalog = await readCatalog(directory);
      if (url.pathname === "/healthz") {
        const newest = activeRelease(catalog);
        return newest ? send(200, { service: "library-store", release: newest.id }) : send(503, { error: "no_release" });
      }
      // ?base=<digest> (repeatable: one image has several digests) selects the release built on that sandbox base.
      const digests = url.searchParams.getAll("base");
      const active = activeRelease(catalog, digests.length ? digests : null);
      // 404 = the catalog answered and there is none; 503 = it could not answer.
      if (!active) return send(404, { error: "no_release" });
      return send(200, { image: active.image, id: active.id });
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

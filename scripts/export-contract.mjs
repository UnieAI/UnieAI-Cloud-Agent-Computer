#!/usr/bin/env node
/**
 * export-contract.mjs — write contract/routes.json from the real route table.
 *
 *   node scripts/export-contract.mjs           # (re)write contract/routes.json
 *   node scripts/export-contract.mjs --check   # exit 1 if the file is stale
 *
 * Run it whenever a route is added, removed or moved on/off the caller
 * allowlist, and decide in the same change whether CONTRACT_VERSION
 * (runtime/apps/sandbox-runtime/src/contract/version.mjs) needs a bump:
 * additive → minor, anything a caller could break on → major.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ROUTES_JSON = path.join(ROOT, "contract", "routes.json");

/** The manifest text for the code as it is now. Imports the server (it does not listen). */
export async function currentManifestText() {
  const { routeTable } = await import("../runtime/apps/sandbox-runtime/src/server.mjs");
  const { isNamespacedRoute } = await import("../runtime/apps/sandbox-runtime/src/shared/callers.mjs");
  const { SERVICE_NAME, CONTRACT_VERSION } = await import("../runtime/apps/sandbox-runtime/src/contract/version.mjs");
  const { buildRouteManifest, renderRouteManifest } = await import("../runtime/apps/sandbox-runtime/src/contract/routes.mjs");
  return renderRouteManifest(buildRouteManifest(routeTable(), { isNamespacedRoute, service: SERVICE_NAME, contract: CONTRACT_VERSION }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = await currentManifestText();
  const existing = fs.existsSync(ROUTES_JSON) ? fs.readFileSync(ROUTES_JSON, "utf8") : null;
  if (process.argv.includes("--check")) {
    if (existing !== text) {
      console.error("contract/routes.json is stale: run `node scripts/export-contract.mjs` and review the diff.");
      process.exit(1);
    }
    console.log("contract/routes.json is current");
    process.exit(0);
  }
  fs.mkdirSync(path.dirname(ROUTES_JSON), { recursive: true });
  fs.writeFileSync(ROUTES_JSON, text);
  console.log(`wrote ${path.relative(ROOT, ROUTES_JSON)} (${JSON.parse(text).routes.length} routes)`);
  // The server module keeps timers (reaper imports, history) that would hold the process.
  process.exit(0);
}

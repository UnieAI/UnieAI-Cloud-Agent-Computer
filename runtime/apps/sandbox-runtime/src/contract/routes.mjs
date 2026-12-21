/**
 * contract/routes.mjs — the route table as a machine-readable manifest.
 *
 * scripts/export-contract.mjs writes it to contract/routes.json from the REAL
 * route table (server.mjs routeTable(), which includes the relay and history
 * routes spread into it), and scripts/export-contract.test.mjs fails when the
 * committed file differs. Adding, removing or re-gating a route is therefore a
 * visible contract change, not a side effect.
 *
 * Each route: { method, path, audience }
 *   path     — a readable template derived from the pattern: `(?<id>[^/]+)`
 *              becomes `:id`; an optional literal group `(?:-conditional)?`
 *              expands into two entries. Any other regex construct is refused,
 *              so a pattern this cannot describe faithfully stops the export
 *              instead of being written down wrong.
 *   audience — public (no token) | caller (namespaced callers allowed, via
 *              shared/callers.mjs isNamespacedRoute) | operator (shared token only)
 */

const PARAM_RE = /^\(\?<([A-Za-z_][A-Za-z0-9_]*)>\[\^\/\]\+\)/;

function expand(src, whole) {
  let outs = [""];
  let i = 0;
  const bad = (what) => new Error(`route pattern /${whole}/: ${what} at ${i} cannot be described as a path template; extend contract/routes.mjs deliberately`);
  while (i < src.length) {
    const rest = src.slice(i);
    const param = PARAM_RE.exec(rest);
    if (param) {
      outs = outs.map((o) => `${o}:${param[1]}`);
      i += param[0].length;
      continue;
    }
    if (rest.startsWith("(?:")) {
      const close = src.indexOf(")", i);
      if (close < 0 || src[close + 1] !== "?" || src.slice(i + 3, close).includes("(")) throw bad("a group other than an optional literal");
      const inner = expand(src.slice(i + 3, close), whole);
      outs = outs.flatMap((o) => [o, ...inner.map((x) => o + x)]);
      i = close + 2;
      continue;
    }
    const ch = src[i];
    if (ch === "\\") {
      const next = src[i + 1];
      if (!next || /[A-Za-z0-9]/.test(next)) throw bad(`escape \\${next ?? ""}`);
      outs = outs.map((o) => o + next);
      i += 2;
      continue;
    }
    if ("()[]{}*+?|.^$".includes(ch)) throw bad(`"${ch}"`);
    outs = outs.map((o) => o + ch);
    i += 1;
  }
  return outs;
}

/** `/^\/v1\/sandboxes\/(?<id>[^/]+)\/exec\/?$/` → ["/v1/sandboxes/:id/exec"]. */
export function pathTemplates(pattern) {
  const src = pattern.source;
  if (!src.startsWith("^") || !src.endsWith("$")) throw new Error(`route pattern /${src}/ must be anchored with ^ and $`);
  let body = src.slice(1, -1);
  if (body.endsWith("\\/?")) body = body.slice(0, -3);
  return expand(body, src);
}

/** A concrete path for a template, to ask the caller allowlist about it. */
export function samplePath(template) {
  return template.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, "sample");
}

export function buildRouteManifest(routes, { isNamespacedRoute, service, contract }) {
  const out = [];
  for (const r of routes) {
    for (const path of pathTemplates(r.pattern)) {
      const audience = r.requiresAuth === false ? "public" : isNamespacedRoute(samplePath(path)) ? "caller" : "operator";
      out.push({ method: r.method, path, audience });
    }
  }
  return { service, contract, generated_by: "scripts/export-contract.mjs", routes: out };
}

/** The file's exact text: what the export writes and the test compares. One route per line, so a diff is one line per route. */
export function renderRouteManifest(manifest) {
  const { routes, ...head } = manifest;
  const top = JSON.stringify(head, null, 2).slice(0, -2); // without the closing "\n}"
  const lines = routes.map((r) => `    ${JSON.stringify(r)}`);
  return `${top},\n  "routes": [\n${lines.join(",\n")}\n  ]\n}\n`;
}

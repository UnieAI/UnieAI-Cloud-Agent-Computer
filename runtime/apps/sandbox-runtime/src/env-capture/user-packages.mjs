/**
 * env-capture/user-packages.mjs — which Python packages are the USER'S, and what
 * changed in this one container.
 *
 * Two facts decide everything here:
 *   · /workspace outlives the container; `~/.local`, where a non-root `pip install`
 *     puts packages, does not. So "already restored" can never be recorded in
 *     /workspace: the next container would read it and skip its own restore.
 *   · `pip list` alone also reports what the image ships. Replaying those versions
 *     would download an old release over a newer image, in every sandbox.
 *
 * The baseline is what this container held after its restore or its last capture. It
 * lives next to the packages, so both disappear together. A capture applies only the
 * difference from it, so another open sandbox's installs, and packages that failed to
 * restore here, stay in the manifest, while a real uninstall removes its row.
 *
 * NOTE: backend.readFile / writeFile map EVERY path under /workspace, so the baseline
 * has to go through a shell command.
 */

const BASELINE = '"$HOME/.local/.unieai-env-baseline.json"';

/** Where the operator's shared library is mounted; its packages are nobody's own. */
const SHARED_LIBRARY = "/opt/cac-library/";

// ONE pip call: it takes seconds on one CPU, and a sandbox closed before the capture
// ends loses the install. `--verbose` adds each package's location.
// Exit 3 = no pip here. `mixed` = this user can write the image's own site-packages
// (an image that runs as root): pip installs there, next to the image's packages, so
// location does not tell the two apart.
const LIST = `
if command -v pip >/dev/null 2>&1; then P=pip; elif command -v pip3 >/dev/null 2>&1; then P=pip3; elif python3 -m pip --version >/dev/null 2>&1; then P="python3 -m pip"; else exit 3; fi
rows=$($P list --verbose --format=json --disable-pip-version-check 2>/dev/null) || exit 4
site=$(python3 -c 'import json,os,site,sysconfig; print(json.dumps({"userBase": site.getuserbase(), "mixed": os.access(sysconfig.get_path("purelib"), os.W_OK)}))') || exit 4
printf '{"rows":%s,"site":%s}' "$rows" "$site"`;

/** pip treats PyYAML, pyyaml and py_yaml style spellings as one name (PEP 503). */
const key = (p) => p.name.toLowerCase().replace(/[-_.]+/g, "-");

/**
 * Current Python packages: `{ packages, scoped, image }`, or null when they could not
 * be read (the caller then leaves the manifest alone).
 *   scoped = `packages` holds only the user's own; `image` names everything else.
 *   not scoped = `packages` is the whole list, the best this image allows, and
 *   `image` names all of it (which is right only in a container nobody has used yet).
 *
 * `run(command)` → `{ ok, stdout, code }`; `listAll()` → the full list or null.
 */
export async function readPythonState({ run, listAll }) {
  const whole = (packages) => ({ packages, scoped: false, image: new Set(packages.map(key)) });
  const res = await run(LIST);
  if (res.code === 3) { // no pip: the list may still come from another tool (uv)
    const all = await listAll();
    return Array.isArray(all) ? whole(all) : null;
  }
  if (!res.ok) return null;
  let parsed;
  try { parsed = JSON.parse(res.stdout); } catch { return null; }
  if (!Array.isArray(parsed?.rows) || !parsed.site?.userBase) return null;
  const rows = parsed.rows.filter((p) => typeof p?.name === "string" && !`${p.location ?? ""}/`.startsWith(SHARED_LIBRARY));
  const plain = (list) => list.map((p) => ({ name: p.name, version: typeof p.version === "string" ? p.version : null }));
  if (parsed.site.mixed) return whole(plain(rows));
  // An editable install points at source code, not at a release pip could download:
  // it is the user's, but there is nothing to record.
  const mine = (p) => p.editable_project_location || `${p.location ?? ""}/`.startsWith(`${parsed.site.userBase}/`);
  return {
    packages: plain(rows.filter((p) => mine(p) && !p.editable_project_location)),
    scoped: true,
    image: new Set(rows.filter((p) => !mine(p)).map(key))
  };
}

/**
 * Version-1 manifests list the image's packages together with the user's. Anything
 * this image ships itself is taken to be the image's, whatever version was recorded:
 * an old image and a personal upgrade look the same there, and choosing wrong would
 * pin every sandbox to an old release.
 */
export function withoutImagePackages(saved, image) {
  return saved.filter((p) => !image.has(key(p)));
}

/** `saved` plus what this container added or changed since `baseline`, minus what it removed. */
export function applyChanges(saved, baseline, live) {
  const next = new Map(saved.map((p) => [key(p), p]));
  const before = new Map((baseline || []).map((p) => [key(p), p]));
  const now = new Map(live.map((p) => [key(p), p]));
  for (const [k, p] of now) {
    if (!before.has(k) || before.get(k).version !== p.version) next.set(k, p);
  }
  for (const k of before.keys()) {
    if (!now.has(k)) next.delete(k);
  }
  return [...next.values()];
}

/** null = this container has none; a capture then only adds, it never removes. */
export async function readBaseline(run) {
  const res = await run(`cat ${BASELINE} 2>/dev/null`);
  if (!res.ok) return null;
  try {
    const list = JSON.parse(res.stdout);
    return Array.isArray(list) ? list.filter((p) => p && typeof p.name === "string") : null;
  } catch {
    return null;
  }
}

export async function writeBaseline(run, packages) {
  const data = Buffer.from(JSON.stringify(packages.map(({ name, version }) => ({ name, version })))).toString("base64");
  return (await run(`mkdir -p "$HOME/.local" && printf %s '${data}' | base64 -d > ${BASELINE}`)).ok;
}

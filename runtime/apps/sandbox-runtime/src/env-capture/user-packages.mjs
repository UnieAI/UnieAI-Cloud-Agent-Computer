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

// Exit 3 = no pip here. `mixed` = this user can write the image's own site-packages
// (an image that runs as root): pip installs there, next to the image's packages, so
// location does not tell the two apart.
const LIST_OWN = `
if command -v pip >/dev/null 2>&1; then P=pip; elif command -v pip3 >/dev/null 2>&1; then P=pip3; elif python3 -m pip --version >/dev/null 2>&1; then P="python3 -m pip"; else exit 3; fi
own=$($P list --user --format=json --disable-pip-version-check 2>/dev/null) || exit 4
mixed=$(python3 -c 'import os,sysconfig; print("true" if os.access(sysconfig.get_path("purelib"), os.W_OK) else "false")') || exit 4
printf '{"own":%s,"mixed":%s}' "$own" "$mixed"`;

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
  const [all, res] = await Promise.all([listAll(), run(LIST_OWN)]);
  if (!Array.isArray(all)) return null;
  const whole = { packages: all, scoped: false, image: new Set(all.map(key)) };
  if (res.code === 3) return whole;
  if (!res.ok) return null;
  let parsed;
  try { parsed = JSON.parse(res.stdout); } catch { return null; }
  if (!Array.isArray(parsed?.own)) return null;
  if (parsed.mixed) return whole;
  const packages = parsed.own
    // An editable install points at source code, not at a release pip could download.
    .filter((p) => p && typeof p.name === "string" && !p.editable_project_location)
    .map((p) => ({ name: p.name, version: typeof p.version === "string" ? p.version : null }));
  const own = new Set(parsed.own.filter((p) => typeof p?.name === "string").map(key));
  return { packages, scoped: true, image: new Set(all.map(key).filter((k) => !own.has(k))) };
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

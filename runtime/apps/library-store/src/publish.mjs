import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A package always lands in the same layer (by name) and every file is
// normalised, so publishing one more package leaves the other layers
// byte-identical and hosts pull only what changed. The last layer holds the
// entries every publication touches.
const LAYERS = 32;
const SPLIT = `split() { cd "$1" 2>/dev/null || return 0; for e in * .[!.]*; do [ -e "$e" ] || continue; \\
    case "$e" in bin|.bin|.package-lock.json) b=${LAYERS};; *) n="\${e%%-[0-9]*}"; n="\${n%.libs}"; b=$(( $(printf %s "$n" | cksum | cut -d' ' -f1) % ${LAYERS} ));; esac; \\
    mkdir -p "/layers/$b/$2"; mv "$e" "/layers/$b/$2/"; done; }`;

const HOOK_HELP = "The sandbox image has no shared-library hook: rebuild it with docker/sandbox-template/library-hook.sh";

export function buildInputs({ base, baseIds = [], packages }) {
  const python = packages.filter((p) => p.ecosystem === "python").map((p) => `${p.name}==${p.version}`).join("\n");
  const node = Object.fromEntries(packages.filter((p) => p.ecosystem === "npm").map((p) => [p.name, p.version]));
  // Same base/ABI as the deployment. Only the resulting library tree goes into
  // the published image. No builder credentials, workspace or root filesystem.
  return {
    "requirements.txt": python + "\n",
    // The library is found before the image's own packages, so a dependency must
    // not bring in another version of one of those unless the operator names it.
    "constraints.py": `import importlib.metadata, re
name = lambda n: re.sub(r"[-_.]+", "-", n).lower()
asked = {name(line.split("==")[0]) for line in open("/tmp/requirements.txt") if line.strip()}
for d in importlib.metadata.distributions():
    if d.metadata["Name"] and name(d.metadata["Name"]) not in asked:
        print(d.metadata["Name"] + "==" + d.version)
`,
    "package.json": JSON.stringify({ private: true, dependencies: node }),
    Dockerfile: `FROM ${base} AS builder
USER root
COPY requirements.txt constraints.py /tmp/
COPY package.json /out/node/package.json
RUN mkdir -p /out/python /out/node/node_modules
${python ? `RUN test -e "$(python3 -c 'import sysconfig; print(sysconfig.get_path("purelib"))')/cac-library.pth" || { echo "${HOOK_HELP}"; exit 1; }
RUN python3 /tmp/constraints.py > /tmp/constraints.txt \\
    && python3 -m pip install --no-cache-dir --no-compile --target /out/python -r /tmp/requirements.txt -c /tmp/constraints.txt \\
    && { python3 -m compileall -q --invalidation-mode unchecked-hash -s /out -p /opt/cac-library /out/python || true; }
RUN python3 -m pip check > /tmp/before || true; PYTHONPATH=/out/python python3 -m pip check > /tmp/after || true; \\
    if grep -vxFf /tmp/before /tmp/after | grep -v '^No broken'; then echo "These versions break packages of the sandbox image: add compatible versions of them too"; exit 1; fi
` : ""}${Object.keys(node).length ? `RUN case ":$NODE_PATH:" in *:/opt/cac-library/node/node_modules:*) ;; *) echo "${HOOK_HELP}"; exit 1;; esac
RUN npm install --prefix /out/node --omit=dev --ignore-scripts --no-audit --no-fund
` : ""}RUN ${SPLIT}; \\
    i=0; while [ $i -le ${LAYERS} ]; do mkdir -p /layers/$i; i=$((i+1)); done; \\
    split /out/python python; split /out/node/node_modules node/node_modules; \\
    cp -a /out/. /layers/${LAYERS}/ && chmod -R a+rX,ug-s /layers && find /layers -exec touch -h -d @0 {} +
FROM scratch
LABEL unieai.library.base="${base}" unieai.library.base-ids="${baseIds.join(",")}"
${Array.from({ length: LAYERS + 1 }, (_, i) => `COPY --link --from=builder /layers/${i}/ /`).join("\n")}
`,
  };
}

/** The base's image ID for each platform. A host that loaded the sandbox image from a
 * tar instead of pulling it knows no registry digest, only this ID. Other hosts do not
 * need it, so failing to read it is no reason not to publish. */
export function baseIds({ base, platform }, run = execFileSync, warn = console.warn) {
  let reason = `no ${platform} variant`;
  try {
    const read = (ref) => JSON.parse(run("docker", ["buildx", "imagetools", "inspect", "--raw", ref], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] }));
    const top = read(base);
    const wanted = platform.split(",");
    const images = top.manifests
      ? top.manifests.filter((m) => wanted.includes([m.platform?.os, m.platform?.architecture].join("/"))).map((m) => read(`${base.split("@")[0]}@${m.digest}`))
      : [top];
    const ids = images.map((image) => image.config?.digest).filter((id) => /^sha256:[a-f0-9]{64}$/.test(id));
    if (ids.length) return ids;
  } catch (error) {
    reason = String(error?.stderr || error?.message).trim().split("\n").at(-1);
  }
  warn(`Could not read the sandbox image's ID (${reason}). Hosts that loaded the image from a file, not from the registry, will not find this release.`);
  return [];
}

export async function publishImage(release, run = execFileSync) {
  const directory = await mkdtemp(join(tmpdir(), "cac-library-"));
  try {
    for (const [file, content] of Object.entries(buildInputs(release))) await writeFile(join(directory, file), content);
    const metadata = join(directory, "image-metadata.json");
    run("docker", ["buildx", "build", "--platform", release.platform, "--push", "--metadata-file", metadata,
      "--tag", `${release.repository}:${release.id}`, directory], { stdio: "inherit", timeout: 30 * 60 * 1000 });
    return JSON.parse(await readFile(metadata, "utf8"))["containerimage.digest"];
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
publishImage.baseIds = baseIds;

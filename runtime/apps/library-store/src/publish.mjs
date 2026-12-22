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

export function buildInputs({ base, packages }) {
  const python = packages.filter((p) => p.ecosystem === "python").map((p) => `${p.name}==${p.version}`).join("\n");
  const node = Object.fromEntries(packages.filter((p) => p.ecosystem === "npm").map((p) => [p.name, p.version]));
  // Same base/ABI as the deployment. Only the resulting library tree goes into
  // the published image. No builder credentials, workspace or root filesystem.
  return {
    // Global Python uses the shared release ahead of its built-ins, but an
    // explicitly installed user package or isolated venv keeps precedence.
    "python-library.pth": 'import sys, sysconfig; p="/opt/cac-library/python"; d=sysconfig.get_path("purelib"); sys.path.insert(sys.path.index(d), p) if sys.prefix == sys.base_prefix and d in sys.path and p not in sys.path else None\n',
    // Debian's /etc/profile resets PATH in the login shells sandboxes run, so
    // the container environment alone would lose the packages' commands.
    "library-profile.sh": 'export PATH="$PATH:/opt/cac-library/python/bin:/opt/cac-library/node/node_modules/.bin"\n',
    "requirements.txt": python + "\n",
    "package.json": JSON.stringify({ private: true, dependencies: node }),
    Dockerfile: `FROM ${base} AS builder
USER root
COPY requirements.txt /tmp/cac-requirements.txt
COPY package.json /out/node/package.json
COPY python-library.pth library-profile.sh /out/
RUN mkdir -p /out/python /out/node/node_modules \\
    && if [ -s /tmp/cac-requirements.txt ] && grep -q '[^[:space:]]' /tmp/cac-requirements.txt; then \\
       python3 -m pip install --no-cache-dir --ignore-installed --no-compile --target /out/python -r /tmp/cac-requirements.txt \\
       && { python3 -m compileall -q --invalidation-mode unchecked-hash -s /out -p /opt/cac-library /out/python || true; }; fi
RUN if node -e 'process.exit(Object.keys(require("/out/node/package.json").dependencies).length ? 0 : 1)' 2>/dev/null; then \\
       npm install --prefix /out/node --omit=dev --ignore-scripts --no-audit --no-fund; \\
    else test "$(cat /out/node/package.json)" = '{"private":true,"dependencies":{}}'; fi
RUN ${SPLIT}; \\
    i=0; while [ $i -le ${LAYERS} ]; do mkdir -p /layers/$i; i=$((i+1)); done; \\
    split /out/python python; split /out/node/node_modules node/node_modules; \\
    cp -a /out/. /layers/${LAYERS}/ && chmod -R a+rX /layers && find /layers -exec touch -h -d @0 {} +
FROM scratch
LABEL unieai.library.base="${base}" unieai.library.python="${python ? "1" : "0"}" unieai.library.profile="1"
${Array.from({ length: LAYERS + 1 }, (_, i) => `COPY --link --from=builder /layers/${i}/ /`).join("\n")}
`,
  };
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

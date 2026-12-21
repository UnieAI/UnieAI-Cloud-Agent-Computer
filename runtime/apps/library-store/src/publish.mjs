import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function buildInputs({ base, packages }) {
  const python = packages.filter((p) => p.ecosystem === "python").map((p) => `${p.name}==${p.version}`).join("\n");
  const node = Object.fromEntries(packages.filter((p) => p.ecosystem === "npm").map((p) => [p.name, p.version]));
  // Same base/ABI as the deployment. Only the resulting library tree goes into
  // the published image. No builder credentials, workspace or root filesystem.
  return {
    "requirements.txt": python + "\n",
    "package.json": JSON.stringify({ private: true, dependencies: node }),
    Dockerfile: `FROM ${base} AS builder
USER root
COPY requirements.txt /tmp/cac-requirements.txt
COPY package.json /out/node/package.json
RUN mkdir -p /out/python /out/node/node_modules \\
    && if [ -s /tmp/cac-requirements.txt ] && grep -q '[^[:space:]]' /tmp/cac-requirements.txt; then \\
       python3 -m pip install --no-cache-dir --ignore-installed --target /out/python -r /tmp/cac-requirements.txt; fi
RUN if node -e 'process.exit(Object.keys(require("/out/node/package.json").dependencies).length ? 0 : 1)' 2>/dev/null; then \\
       npm install --prefix /out/node --omit=dev --ignore-scripts --no-audit --no-fund; \\
    else test "$(cat /out/node/package.json)" = '{"private":true,"dependencies":{}}'; fi
RUN chmod -R a+rX /out
FROM scratch
COPY --from=builder /out/ /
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

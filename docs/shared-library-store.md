# Shared library service

CAC can give new Docker sandboxes a common, versioned Python and Node.js library image. The library is an OCI artifact containing only the installed package tree. It is independent of the workspace and base sandbox image.

## Architecture

- The operator CLI resolves and installs exact requested package versions in a builder using the same digest-pinned base and CPU architecture as the sandbox. It pushes a new library image to an operator-owned OCI registry.
- The catalog microservice reads a versioned catalog directory and serves the current release at `GET /v1/current?base=<sandbox image digest>`: each sandbox base has its own active release. It has a read-only catalog mount and no Docker socket, registry credentials, or mutation API.
- CAC resolves the active digest at the time it creates a **new container**. The compute host pulls the image only if it is missing locally, then mounts it read-only at `/opt/cac-library`. Python uses a read-only site initialization file inside its global interpreter; Node CommonJS uses `NODE_PATH`. The runtime checks the published base digest and platform against its actual standard sandbox image before mounting.
- Existing containers keep their original digest, including after runtime adoption. Idle reclamation or explicit release allows the next allocation to use the new release. Rollback changes the catalog pointer; it does not rewrite images or running environments.
- Per-user workspaces and environments remain separate. Caller-selected sandbox images do not receive this library because their runtime ABI may differ.

## Operator workflow

Use a private registry and a separate catalog directory per product (for example, one for Rabi and one for another application).

```sh
export CAC_LIBRARY_STATE=/var/lib/cac/library-catalog
export CAC_LIBRARY_REPOSITORY=registry.example.com/cac/rabi-library
export CAC_LIBRARY_BASE_IMAGE=registry.example.com/rabi/sandbox@sha256:<actual-base-digest>
export CAC_LIBRARY_PLATFORM=linux/amd64

# The three settings above are needed for the first package only; the catalog remembers them.
node scripts/library.mjs add python idna==3.10 httpie==3.2.4
node scripts/library.mjs add npm lodash@4.17.21
node scripts/library.mjs list
node scripts/library.mjs rollback <release-id>
```

### Changing the sandbox image

Publish the current package set for the new image **before** deploying it:

```sh
node scripts/library.mjs rebase registry.example.com/rabi/sandbox@sha256:<new-digest>
```

Hosts still on the old image keep their own release, and `rollback` only affects the base its release was built on. If this step is skipped, sandboxes on the new image start without the shared packages (the runtime logs `shared_library.no_release_for_base`); they are not refused. A digest pinned with `SANDBOX_LIBRARY_IMAGE` must match the image, and a mismatch is refused.

### Notes

The builder must be pullable by BuildKit and contain the relevant language/package manager. Use the actual deployment ABI, including libc, architecture and interpreter version. Authenticate Docker to the registry before publication. For on-demand pulls, the Docker CLI in the **runtime service container** also needs a separate registry credential restricted to read access. The host operator login is not inherited just by mounting the Docker socket. Keep that credential out of the sandbox; alternatively preload the digest on every compute host. Package additions/updates resolve their dependencies together in the chosen profile. Installation and registry push must succeed before the active catalog changes. Keep release images available for rollback. If an operator process is killed during publication, the catalog still points to the previous version. Verify no publish process is active before removing an abandoned empty `.publish-lock` directory and retrying.

Start CAC with the additional Compose profile once an initial release exists:

```dotenv
CAC_LIBRARY_STATE=/var/lib/cac/library-catalog
SANDBOX_LIBRARY_CATALOG_URL=http://library-store:4040/v1/current
SANDBOX_LIBRARY_REPOSITORY=registry.example.com/cac/rabi-library
```

```sh
docker compose --profile shared-library up -d
```

The catalog is on the private service network; its health check reports readiness only after a release has been published. It only exposes release metadata to the runtime; sandboxes cannot reach it through this network. For an external caller such as Rabi, connect its sandbox-runtime to the trusted catalog endpoint or use the CAC runtime overlay. For a private registry, configure the CAC service (or Rabi sandbox-runtime) via a local Compose override using a directory containing only a scoped Docker registry `config.json`, for example:

```yaml
services:
  cac:
    environment:
      DOCKER_CONFIG: /run/library-registry-auth
    volumes:
      - /etc/cac/library-registry-auth:/run/library-registry-auth:ro
```

Use the service name `sandbox-runtime` in the Rabi Compose stack. The config must work inside the container without a host-only credential helper. For fully offline deployments, preload the image on every compute host and set `SANDBOX_LIBRARY_IMAGE=repo@sha256:<digest>` instead of the catalog URL.

## Scope and verification

- Requires the Docker containerd image store and API supporting image mounts (Docker 29 tested). It works with every workspace mount mode: Docker gives each container its own writable layer above an image mount, so an in-guest sandbox (SYS_ADMIN) that remounts the library read-write changes only its own view. The setting is opt-in.
- The catalog repository must match exactly and every image must be digest-pinned. If the catalog cannot be read, the runtime reuses the last release it validated since it started (and logs a warning); with none known, or when the image cannot be obtained, the new allocation fails with a specific error. Offline mode never pulls from the registry.
- Global Python selects user-installed packages first, then the shared library, then the base image packages. The read-only `.pth` file is mounted only into the verified global interpreter; isolated virtual environments remain independent. Commands installed by shared packages are on PATH after the image's and the user's own. Environment capture omits shared packages so subsequent allocations do not reinstall an older catalog release, except an exact version the user asked for on the pip command line (`pip install pandas==2.2.3`): that version is kept when the library later moves on. Versions pinned only inside a `-r` file are not tracked. Node CommonJS resolution supports NODE_PATH. Node ESM and packages needing npm lifecycle scripts still use their own project installation. npm build scripts are disabled in the shared builder.
- Packages are spread over fixed layers by name with normalised timestamps, so publishing one package leaves the other layers identical and hosts pull only the layers that changed.
- The CLI pins direct package versions; each release digest freezes its entire resolved tree. A later publish can select different transitive versions. Pin additional dependencies where needed and validate compatibility before adopting the release on a production catalog.
- Use a Docker 29+ compute host with support for image subpath file mounts; the runtime checks the actual Python site directory for the supported Debian/Ubuntu-style standard images. The Docker implementation is shared with Rabi's in-tree runtime. The Kubernetes backend can use OCI image volumes in a future release.

Run the library tests with `node --test runtime/apps/library-store/src/store.test.mjs runtime/apps/sandbox-runtime/src/cube/shared-library.test.mjs`. The full CAC test suite also includes these tests. For a real local registry and multi-container smoke test, run `node scripts/library-smoke.mjs` on a development Docker 29+ host with a local BuildKit builder and external package access. It creates and removes its own temporary registry and sandboxes, publishes Python and Node packages, verifies offline import, real read-only mounts, upgrade/rollback, private installs, virtualenv isolation, and base mismatch rejection. It builds a disposable image; on the shared deployment host follow the owner’s build approval rule.

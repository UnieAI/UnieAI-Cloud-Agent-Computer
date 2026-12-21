# Shared library service

CAC can give new Docker sandboxes a common, versioned Python and Node.js library image. The library is an OCI artifact containing only the installed package tree. It is independent of the workspace and base sandbox image.

## Architecture

- The operator CLI resolves and installs exact requested package versions in a builder using the same digest-pinned base and CPU architecture as the sandbox. It pushes a new library image to an operator-owned OCI registry.
- The catalog microservice reads a versioned catalog directory and serves the current release at `GET /v1/current`. It has a read-only catalog mount and no Docker socket, registry credentials, or mutation API.
- CAC resolves the active digest at the time it creates a **new container**. The compute host pulls the image only if it is missing locally, then mounts it read-only at `/opt/cac-library`. Python uses `PYTHONPATH`; Node CommonJS uses `NODE_PATH`.
- Existing containers keep their original digest, including after runtime adoption. Idle reclamation or explicit release allows the next allocation to use the new release. Rollback changes the catalog pointer; it does not rewrite images or running environments.
- Per-user workspaces and environments remain separate. Caller-selected sandbox images do not receive this library because their runtime ABI may differ.

## Operator workflow

Use a private registry and a separate catalog directory per sandbox base/ABI (for example, one for Rabi's Python 3.11 image and one for another application).

```sh
export CAC_LIBRARY_STATE=/var/lib/cac/library-catalog
export CAC_LIBRARY_REPOSITORY=registry.example.com/cac/rabi-library
export CAC_LIBRARY_BASE_IMAGE=registry.example.com/rabi/sandbox@sha256:<actual-base-digest>
export CAC_LIBRARY_PLATFORM=linux/amd64

node scripts/library.mjs add python idna==3.10
node scripts/library.mjs add npm lodash@4.17.21
node scripts/library.mjs list
node scripts/library.mjs rollback <release-id>
```

The builder must be pullable by BuildKit and contain the relevant language/package manager. Use the actual deployment ABI, including libc, architecture and interpreter version. Authenticate Docker to the registry before publication. Package additions/updates resolve their dependencies together in the chosen profile. Installation and registry push must succeed before the active catalog changes. Keep release images available for rollback.

Start CAC with the additional Compose profile once an initial release exists:

```dotenv
CAC_LIBRARY_STATE=/var/lib/cac/library-catalog
SANDBOX_LIBRARY_CATALOG_URL=http://library-store:4040/v1/current
SANDBOX_LIBRARY_REPOSITORY=registry.example.com/cac/rabi-library
```

```sh
docker compose --profile shared-library up -d
```

The catalog is on the private service network. It only exposes release metadata to the runtime; sandboxes cannot reach it through this network. For an external caller such as Rabi, connect its sandbox-runtime to the trusted catalog endpoint or use the CAC runtime overlay. For fully offline deployments, preload the image on every compute host and set `SANDBOX_LIBRARY_IMAGE=repo@sha256:<digest>` instead of the catalog URL.

## Scope and verification

- Requires the Docker containerd image store and API supporting image mounts (Docker 29 tested). Host-mounted workspaces, dropped capabilities, and no-new-privileges are required. The setting is opt-in.
- The catalog repository must match exactly and every image must be digest-pinned. Failure to read the catalog or to obtain the image fails the new allocation with a specific error. Offline mode never pulls from the registry.
- Python uses a shared import path with the library's installed dependencies; a user can explicitly choose their own environment by clearing PYTHONPATH. Node CommonJS resolution supports NODE_PATH. Node ESM and packages needing npm lifecycle scripts still use their own project installation. npm build scripts are disabled in the shared builder.
- The CLI pins direct package versions; each release digest freezes its entire resolved tree. A later publish can select different transitive versions. Pin additional dependencies where needed and validate compatibility before adopting the release on a production catalog.
- The Docker implementation is shared with Rabi's in-tree runtime. The Kubernetes backend can use OCI image volumes in a future release.

Run the library tests with `node --test runtime/apps/library-store/src/store.test.mjs runtime/apps/sandbox-runtime/src/cube/shared-library.test.mjs`. The full CAC test suite also includes these tests.

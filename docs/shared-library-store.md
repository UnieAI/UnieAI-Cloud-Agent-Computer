# Shared library service

CAC can give new Docker sandboxes a common, versioned Python and Node.js library image. The library is an OCI artifact containing only the installed package tree. It is independent of the workspace and base sandbox image.

## Architecture

- The operator CLI resolves and installs exact requested package versions in a builder using the same digest-pinned base and CPU architecture as the sandbox. It pushes a new library image to an operator-owned OCI registry.
- The catalog microservice reads a versioned catalog directory and serves the current release at `GET /v1/current?base=<sandbox image digest>`: each sandbox base has its own active release. It has a read-only catalog mount and no Docker socket, registry credentials, or mutation API.
- CAC resolves the active digest at the time it creates a **new container**. The compute host pulls the image only if it is missing locally, then mounts it read-only at `/opt/cac-library`. The sandbox image carries a small hook that makes Python, Node CommonJS and the shell look there. The runtime checks the published base digest and platform against its actual standard sandbox image before mounting.
- The library only saves downloads, so it never stops a sandbox. When the catalog, the registry or the Docker host fails, the library image on the host is damaged, or nothing matches the image, the sandbox starts with the last release that worked on that host, or without a library, and the runtime logs `shared_library.unavailable` with the reason.
- Existing containers keep their original digest, including after runtime adoption. Idle reclamation or explicit release allows the next allocation to use the new release. Rollback changes the catalog pointer; it does not rewrite images or running environments.
- Per-user workspaces and environments remain separate. Caller-selected sandbox images do not receive this library because their runtime ABI may differ.

## Preparing the sandbox image

The image must contain the hook before a library can be published for it (`docker/sandbox-template` already does). In your own template, as root:

```dockerfile
ENV NODE_PATH=/opt/cac-library/node/node_modules \
    PATH=$PATH:/opt/cac-library/python/bin:/opt/cac-library/node/node_modules/.bin
COPY library-hook.sh /tmp/library-hook.sh
RUN sh /tmp/library-hook.sh && rm /tmp/library-hook.sh
```

Without a mounted library the hook does nothing. Push the image to the registry and use that digest below; the hosts must run the same image (pull it from there, or push the image a host already has). A host that loaded it from a file (`docker load`) has no registry digest for it and is matched by image ID, which is recorded at publication.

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

### Trying a release before production

`add` makes the new release active at once in the catalog it is run on. Keep two catalog directories on the same repository: a test environment serves one, production the other.

```sh
# 1. publish to the test catalog only
CAC_LIBRARY_STATE=/var/lib/cac/library-catalog-test node scripts/library.mjs add python duckdb==2.0.1
# 2. try it in the test environment, with several people at the same time
# 3. activate exactly the image that was tried (no rebuild)
CAC_LIBRARY_STATE=/var/lib/cac/library-catalog node scripts/library.mjs promote /var/lib/cac/library-catalog-test
```

`promote` takes the active release of the test catalog, or the release ID given after the directory. Releases are built for one sandbox image: if production runs another image than the test environment, `rebase` the test catalog to that image, try it there and promote that release. Do not let one Docker host serve both catalogs: with the registry down, a sandbox may start with any suitable release of the repository that is on its host.

To try a package just for yourself, `pip install` it in your own sandbox; nothing needs to be published.

### Changing the sandbox image

Publish the current package set for the new image **before** deploying it:

```sh
node scripts/library.mjs rebase registry.example.com/rabi/sandbox@sha256:<new-digest>
```

Hosts still on the old image keep their own release, and `rollback` only affects the base its release was built on. If this step is skipped, sandboxes on the new image start without the shared packages (the runtime logs `shared_library.no_release_for_base`); the same happens when a digest pinned with `SANDBOX_LIBRARY_IMAGE` was built for another image.

### Notes

The builder must be pullable by BuildKit and contain the relevant language/package manager. Use the actual deployment ABI, including libc, architecture and interpreter version. Authenticate Docker to the registry before publication. For on-demand pulls, the Docker CLI in the **runtime service container** also needs a separate registry credential restricted to read access. The host operator login is not inherited just by mounting the Docker socket. Keep that credential out of the sandbox; alternatively preload the digest on every compute host. Package additions/updates resolve their dependencies together. A dependency is kept at the version the sandbox image already has; to replace one of the image's own packages, name it (`add python pandas==... numpy==...`). A set that would break a package of the image is not published. Installation and registry push must succeed before the active catalog changes. Keep release images available for rollback. If an operator process is killed during publication, the catalog still points to the previous version. Ctrl-C is safe. After a crash or `kill -9`, check that nothing is publishing and remove the `.publish-lock` directory named in the error.

Add only packages you trust: every sandbox that uses the library imports them, and building from a source distribution runs that package's code in the builder.

Start CAC with the additional Compose profile:

```dotenv
CAC_LIBRARY_STATE=/var/lib/cac/library-catalog
SANDBOX_LIBRARY_CATALOG_URL=http://library-store:4040/v1/current
SANDBOX_LIBRARY_REPOSITORY=registry.example.com/cac/rabi-library
```

```sh
docker compose --profile shared-library up -d
```

The catalog is on the private service network. It only exposes release metadata to the runtime; sandboxes cannot reach it through this network. For an external caller such as Rabi, connect its sandbox-runtime to the trusted catalog endpoint or use the CAC runtime overlay. For a private registry, configure the CAC service (or Rabi sandbox-runtime) via a local Compose override using a directory containing only a scoped Docker registry `config.json`, for example:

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

- Requires Docker Engine 28 or newer on the compute host (tested on 28.3.2 with overlay2 and on 29 with the containerd image store; Docker 28 still calls image mounts experimental). On an older engine sandboxes run without the library. It works with every workspace mount mode: Docker gives each container its own writable layer above an image mount, so an in-guest sandbox (SYS_ADMIN) that remounts the library read-write changes only its own view. The setting is opt-in.
- The catalog repository must match exactly and every image must be digest-pinned; anything else is never mounted. On a host without any release, the first allocation waits at most 20 seconds for the pull; with an older release at hand, at most 3 seconds, and it uses that one. This includes a release that was already on the host before the runtime restarted. The pull continues in the background, nobody else waits for it, and later sandboxes get the new release. After a failure the runtime asks again after 30 seconds. Offline mode never pulls from the registry.
- Global Python selects user-installed packages first, then the shared library, then the base image packages; isolated virtual environments remain independent. Commands installed by shared packages are on PATH after the image's and the user's own. Environment capture omits shared packages, so later sandboxes do not reinstall an older catalog release. A project that must stay on one version should use a virtual environment: `pip install name==version` installs nothing when the library already has that version, and the library can move on. Node CommonJS resolution supports NODE_PATH. Node ESM and packages needing npm lifecycle scripts still use their own project installation. npm build scripts are disabled in the shared builder.
- Packages are spread over fixed layers by name with normalised timestamps, so publishing one package leaves the other layers identical and hosts pull only the layers that changed.
- The CLI pins direct package versions; each release digest freezes its entire resolved tree. A later publish can select different transitive versions. Pin additional dependencies where needed and validate compatibility before adopting the release on a production catalog.
- Old releases stay in the registry (needed for rollback) and on each host. Hosts can drop them with `docker image prune -a --filter label=unieai.library.base`, also while sandboxes are running: Docker keeps what a container uses, and a release that is needed again is pulled again.
- The Docker implementation is shared with Rabi's in-tree runtime. The Kubernetes backend can use OCI image volumes in a future release.

Run the library tests with `node --test runtime/apps/library-store/src/store.test.mjs runtime/apps/sandbox-runtime/src/cube/shared-library.test.mjs`. The full CAC test suite also includes these tests. For a real local registry and multi-container smoke test, run `node scripts/library-smoke.mjs` on a development Docker 28+ host with a local BuildKit builder and external package access. It creates and removes its own temporary registry and sandboxes, publishes Python and Node packages, verifies offline import, real read-only mounts, upgrade/rollback, private installs, virtualenv isolation, base mismatch, image cleanup, container restart and a catalog outage. It builds a disposable image; on the shared deployment host follow the owner’s build approval rule.

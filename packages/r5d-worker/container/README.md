# The worker container image

The image runs an Octomerge worker (or a remote) in a container: `otti-worker` and `otti` of one release with
Node.js, npm, Bun and Git. How to run it: [Run a worker in a
container](https://docs.octomerge.dev/get-started/worker-container).

| File | |
| --- | --- |
| `Dockerfile` | the image: `node:24-trixie`, Bun 1.4.5, tini, and exactly the front doors `@octomerge/otti-worker` and `@octomerge/otti` at `R5D_VERSION` from `NPM_REGISTRY`, which start `@ricsam/r5d-worker` and `@ricsam/r5dctl` of that version; for a release from before the front doors, those two themselves |
| `entrypoint.sh` | `auth --enroll`, then `exec otti-worker start` (`r5d-worker` in an image without it) |
| `docker-run.sh`, `compose.yaml`, `kubernetes.yaml` | examples for `docker run`, Docker Compose and Kubernetes |
| `chart/` | the Helm chart `otti-worker`, `oci://ghcr.io/octomergehq/charts/otti-worker` |

## The contract

Settings → Workers shows the same examples, filled in with your label, your server's address, its version and a new
enrollment token. The image, the entrypoint, the examples and the chart depend on each other: change them together.

- **Image:** `<repository>:<CLI version>`, for linux/amd64 and linux/arm64. The repository is
  `ghcr.io/octomergehq/otti-worker` unless the server names another one (or none, and then no image). The chart is beside it, with `charts/`
  before the last path segment (`oci://ghcr.io/octomergehq/charts/otti-worker`), versioned like the CLI. Settings
  names the server's version; the examples here and the manual name `<repository>:latest`, the image of the version
  npm's `latest` names. The StatefulSet's `app.kubernetes.io/name` is `otti-worker` in the chart and the manifest. A
  selector never changes, so a StatefulSet that selects another name is deleted before its upgrade (its claim stays).
- **User:** uid and gid 1000 (`otti`, the base image's `node` renamed), HOME `/home/otti`, which is the volume: the
  credential (`~/.config/otti/config.json`), the worker root (`~/.local/share/otti`) and caches. The CLIs
  (`/usr/local/lib/otti`), Bun and tini are root's and outside HOME, so a volume never hides a newer image.
- **Commands:** `otti-worker` and `otti` in `/usr/local/bin`, each answering `--version` with its own name, and no
  others (an image of a release from before the front doors has `r5d-worker` and `r5dctl` instead). The build checks
  that the working packages' own entries answer `--version` with their names, as every update does.
- **Environment:** `OTTI_BASE_URL` and `OTTI_WORKER_LABEL` (required), `OTTI_ENROLL_TOKEN` (the first start),
  `OTTI_WORKER_REMOTE=1` (a token made for a Remote), `OTTI_WORKER_DESCRIPTION`, `OTTI_ARCHIVE_WORKSPACE_LOCK=1`
  (`--archive-workspace-lock`: a workspace lock an older release left after a hard kill, which can't tell whether
  its worker still runs). Images of older releases read these as `R5D_*`; a current image reads only the `OTTI_*`
  names, so a file written for an older image needs them renamed before it runs a newer one. The chart's values keep
  their names.
- **Entry:** tini is PID 1. `auth --enroll "$OTTI_ENROLL_TOKEN"` (nothing to do once enrolled), the token unset, then
  `exec otti-worker start --label … [--remote] [--archive-workspace-lock] [--description …]`, whose life vest resumes
  the worker when a signal stops it, even a `kill -STOP -1` that stops every process in the container but tini, and
  starts it again when it exits or hangs. Neither the worker nor what agents run inherits the token. tini keeps the
  environment the container started with, and the container's settings keep the token too, until it's removed there
  once the worker is enrolled. Without a sign-in and without a token it says how to get one and exits 78, as a
  refused sign-in does (`CLIENT_CREDENTIAL_EXIT_CODE`). A volume mounted at `/home/r5d`, the home of earlier images,
  with none at `/home/otti`, isn't used: the container says so and exits 78; give it a new volume at `/home/otti`
  and a new enrollment token. Arguments run a command in the image instead.
- **Stop timeout:** 90 s: `docker run --stop-timeout 90`, Compose's `stop_grace_period: 90s`, Kubernetes'
  `terminationGracePeriodSeconds: 90`.
- **One container per volume**, never two at once: a second container on the volume can't tell that the first one
  runs.
- **Compose:** the project is named after the worker (`name:`), so its container and volume are too, wherever the
  file is: two workers' files in directories of the same name would otherwise be one project.
- **Kubernetes:** a StatefulSet of one replica (`podManagementPolicy: Parallel`, `serviceName` without a Service), so
  a replacement pod starts only once the old one has ended, also after `kubectl delete pod` or a node drain; a
  Deployment's ReplicaSet would start it while the old pod still holds the volume. A separate ReadWriteOnce claim
  `<name>-home` at `/home/otti` (not a `volumeClaimTemplate`, so `helm uninstall` keeps it), `runAsUser`,
  `runAsGroup` and `fsGroup` 1000 with `fsGroupChangePolicy: OnRootMismatch` (a recursive change would add group
  access to the worker's private directories, which it refuses), and the token in a Secret under the key `token`.
- **Helm values:** `label`, `baseUrl`, `enrollToken` or `existingSecret`, `remote`, `description`,
  `image.repository`, `image.tag` (the chart's appVersion when empty), `persistence.size` (20Gi),
  `persistence.storageClass`, `resources`, `terminationGracePeriodSeconds` (90).

## How it is built

No step runs on the target platform, so both architectures build on an amd64 host without an emulator: the CLIs
install on the build platform (their files are the same for both; node-pty ships its linux-x64 and linux-arm64
binaries in the package), and Bun and tini are copied per `TARGETARCH` from Bun's multi-platform image and tini's
static release binaries (pinned by checksum). The user, HOME and permissions come from `COPY --chown` and `ENV`, with
the account files edited on the build platform. Bun installs with `--backend=copyfile`, so every package file has one
link (the worker refuses hard-linked files), and runs no install script. The build checks both, and that node-pty has
both prebuilds. Builds on one host share Bun's cache of package files (a BuildKit cache mount), one install at a time.
Bun keeps package manifests there too and takes one it fetched in the last 5 minutes as current, so the install
ignores them (`--no-cache`): a build right after another still finds the version published in between.

```sh
docker buildx build --platform linux/amd64,linux/arm64 \
  --build-arg R5D_VERSION=<version> [--build-arg NPM_REGISTRY=https://npm.octomerge.dev] \
  --tag ghcr.io/octomergehq/otti-worker:<version> packages/r5d-worker/container
```

The image holds only what the npm registry serves. Its labels name the source repository
(`org.opencontainers.image.source`, https://github.com/octomergehq/otti) and the license
(`org.opencontainers.image.licenses`, MIT).

## License

MIT License; see the repository's LICENSE file. The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.

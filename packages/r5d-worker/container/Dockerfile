# The Octomerge worker container image: otti-worker and otti of one CLI
# release on node:24-trixie, with Bun and tini. How to run it:
# https://docs.octomerge.dev/get-started/worker-container; how it is built:
# README.md in this folder.
#
#   docker buildx build --platform linux/amd64,linux/arm64 \
#     --build-arg R5D_VERSION=<version> [--build-arg NPM_REGISTRY=https://npm.octomerge.dev] \
#     --tag ghcr.io/octomergehq/otti-worker:<version> packages/r5d-worker/container
#
# Both architectures build on any host, without an emulator: no step runs on
# the target platform. The CLIs install on the build platform, since their
# files are the same on both (node-pty ships its linux-x64 and linux-arm64
# binaries in one package), and Bun and tini come for each architecture from
# their own images and releases.

# node, npm, Git 2.47 and the compilers agents build with. Its account `node`
# (uid and gid 1000) becomes the worker's, `otti`.
ARG NODE_IMAGE=docker.io/library/node:24-trixie@sha256:016f604a11c4c725f0a4c62e29ff11adab153d297bf97046c9bf2ddb9f1011d3
# Bun 1.4.5: the multi-platform index, so each architecture gets its own
# image.
ARG BUN_IMAGE=docker.io/oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18

FROM ${NODE_IMAGE} AS base
FROM ${BUN_IMAGE} AS bun
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS build-bun

# tini 0.19.0, statically linked, for each architecture.
FROM scratch AS tini-amd64
ADD --checksum=sha256:c5b0666b4cb676901f90dfcb37106783c5fe2077b04590973b885950611b30ee --chmod=0755 \
    https://github.com/krallin/tini/releases/download/v0.19.0/tini-static-amd64 /tini
FROM scratch AS tini-arm64
ADD --checksum=sha256:eae1d3aa50c48fb23b8cbdf4e369d0910dfc538566bfd09df89a774aa84a48b9 --chmod=0755 \
    https://github.com/krallin/tini/releases/download/v0.19.0/tini-static-arm64 /tini
FROM tini-${TARGETARCH} AS tini

# The CLIs: exactly the front doors @octomerge/otti-worker and @octomerge/otti
# at R5D_VERSION from NPM_REGISTRY, which start @ricsam/r5d-worker and
# @ricsam/r5dctl of that version; for a release from before them, which has
# none, those two themselves. Bun's global install into
# /usr/local/lib/otti, outside the worker's home, so a volume there never hides
# a newer image. The copyfile backend leaves every package file one link: the
# worker refuses hard-linked ones. Bun runs no dependency's install
# script; node-pty's prebuilt binaries need none. `--cpu='*'` installs every
# architecture's optional packages, should a dependency ever have any.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS cli
COPY --from=build-bun /usr/local/bin/bun /usr/local/bin/bun
ARG R5D_VERSION
ARG NPM_REGISTRY=https://npm.octomerge.dev
ENV BUN_INSTALL=/usr/local/lib/otti
# One cache of package files for every build on the host, used by one
# install at a time (the npm registry serves many installs poorly at once).
# `--no-cache` keeps Bun from using the package manifests (each package's
# list of versions) it also caches there: it takes one it fetched in the last
# 5 minutes as current, so a build within 5 minutes of another would miss the
# version published in between. Each build reads the manifests from the
# registry; the package files still come from the cache.
RUN --mount=type=cache,id=otti-worker-image-bun-cache,target=/cache,sharing=locked <<'EOF'
set -eu
if [ -z "${R5D_VERSION:-}" ]; then
  echo "Build with --build-arg R5D_VERSION=<the CLI version>, such as Settings → Workers shows" >&2
  exit 1
fi
# A release with front doors has them on the registry before its working
# packages (the release publishes them first): 200 for the version, 404 for a
# release from before them. Any other answer stops the build rather than
# making an image without the new commands.
status=$(curl -sS -o /dev/null -w '%{http_code}' "${NPM_REGISTRY%/}/@octomerge%2fotti-worker/$R5D_VERSION") || status=unreachable
case "$status" in
  200)
    frontdoors=1
    set -- "@octomerge/otti-worker@$R5D_VERSION" "@octomerge/otti@$R5D_VERSION"
    ;;
  404)
    frontdoors=
    echo "$NPM_REGISTRY has no @octomerge/otti-worker@$R5D_VERSION, a release from before the front doors: installing @ricsam/r5d-worker and @ricsam/r5dctl" >&2
    set -- "@ricsam/r5d-worker@$R5D_VERSION" "@ricsam/r5dctl@$R5D_VERSION"
    ;;
  *)
    echo "$NPM_REGISTRY answered $status for @octomerge/otti-worker@$R5D_VERSION; build again once it answers" >&2
    exit 1
    ;;
esac
BUN_INSTALL_CACHE_DIR=/cache bun install --global --no-cache --backend=copyfile --ignore-scripts --no-progress \
  --cpu='*' --os=linux --registry "$NPM_REGISTRY" "$@"
modules="$BUN_INSTALL/install/global/node_modules"
linked=$(find "$BUN_INSTALL" -type f -links +1 | head -n 5)
if [ -n "$linked" ]; then
  echo "Hard-linked package files, which the worker refuses: $linked" >&2
  exit 1
fi
# node-pty's binaries for both architectures, and no build of its own, which
# node-pty would load before them. The worker's package carries node-pty; a
# release from before it did has it beside its packages.
pty="$modules/@ricsam/r5d-worker/node_modules/node-pty"
[ -d "$pty" ] || pty="$modules/node-pty"
for platform in linux-x64 linux-arm64; do
  if ! ls "$pty/prebuilds/$platform/"*.node >/dev/null 2>&1; then
    echo "node-pty has no prebuilt binary for $platform" >&2
    exit 1
  fi
done
if [ -e "$pty/build" ]; then
  echo "node-pty was built on the build platform; its binary would replace the prebuilt ones" >&2
  exit 1
fi
# Owned by root and writable by root alone: the worker accepts no package
# file another user can change.
chmod -R u=rwX,go=rX "$BUN_INSTALL"
mkdir -p /out/usr/local/bin
# The working packages' own entries answer --version with their own names,
# which every update checks by running them directly.
test "$("$modules/@ricsam/r5d-worker/dist/mjs/bin.mjs" --version)" = "r5d-worker $R5D_VERSION"
test "$("$modules/@ricsam/r5dctl/dist/cjs/main.cjs" --version)" = "r5dctl $R5D_VERSION"
if [ -n "$frontdoors" ]; then
  # Only Octomerge's commands: the working packages' own r5d-worker and
  # r5dctl are not linked.
  ln -s /usr/local/lib/otti/bin/otti-worker /out/usr/local/bin/otti-worker
  ln -s /usr/local/lib/otti/bin/otti /out/usr/local/bin/otti
  test "$(/out/usr/local/bin/otti-worker --version)" = "otti-worker $R5D_VERSION"
  test "$(/out/usr/local/bin/otti --version)" = "otti $R5D_VERSION"
else
  # A release from before the front doors: its own commands are its only ones.
  ln -s "$modules/@ricsam/r5d-worker/dist/mjs/bin.mjs" /out/usr/local/bin/r5d-worker
  ln -s "$modules/@ricsam/r5dctl/dist/cjs/main.cjs" /out/usr/local/bin/r5dctl
fi
ln -s bun /out/usr/local/bin/bunx
EOF

# The worker's account: the image's `node` (uid and gid 1000) renamed `otti`,
# with its home at /home/otti, which the volume mounts over. Bun's
# installation, the CLIs and these files stay root's.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS account
COPY --from=base /etc/passwd /etc/group /etc/shadow /etc/gshadow /account/
COPY --from=base /etc/skel/ /out/home/otti/
RUN <<'EOF'
set -eu
mkdir -p /out/etc /out/shadow
sed 's#^node:x:1000:1000:[^:]*:/home/node:/bin/bash$#otti:x:1000:1000:otti worker:/home/otti:/bin/bash#' /account/passwd > /out/etc/passwd
grep -qx 'otti:x:1000:1000:otti worker:/home/otti:/bin/bash' /out/etc/passwd
sed 's#^node:x:1000:$#otti:x:1000:#' /account/group > /out/etc/group
grep -qx 'otti:x:1000:' /out/etc/group
for file in shadow gshadow; do
  sed 's#^node:#otti:#' "/account/$file" > "/out/shadow/$file"
  grep -q '^otti:' "/out/shadow/$file"
done
if grep -q '^node:' /out/etc/passwd /out/etc/group /out/shadow/shadow /out/shadow/gshadow; then
  echo "The account node is still named somewhere" >&2
  exit 1
fi
chmod 0644 /out/etc/passwd /out/etc/group
chmod 0640 /out/shadow/shadow /out/shadow/gshadow
chmod 0700 /out/home/otti
EOF

FROM base
ARG R5D_VERSION
# The image holds only what the npm registry serves; its source is the
# repository of the open-source clients.
LABEL org.opencontainers.image.title="otti-worker" \
      org.opencontainers.image.description="An Octomerge worker: otti-worker and otti with Node.js, npm, Bun and Git. Mount a volume at /home/otti and enroll it with a token from Settings → Workers." \
      org.opencontainers.image.version="${R5D_VERSION}" \
      org.opencontainers.image.url="https://octomerge.dev" \
      org.opencontainers.image.documentation="https://docs.octomerge.dev/get-started/worker-container" \
      org.opencontainers.image.source="https://github.com/octomergehq/otti" \
      org.opencontainers.image.licenses="MIT"
COPY --from=account /out/etc/passwd /out/etc/group /etc/
# Debian's shadow group (gid 42) reads these.
COPY --from=account --chown=0:42 /out/shadow/shadow /out/shadow/gshadow /etc/
COPY --from=tini /tini /usr/bin/tini
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=cli /usr/local/lib/otti /usr/local/lib/otti
COPY --from=cli /out/usr/local/bin/ /usr/local/bin/
COPY --from=account --chown=1000:1000 /out/home/ /home/
COPY --chmod=0755 entrypoint.sh /usr/local/bin/otti-worker-entrypoint
# The shell terminals and agents' commands run in, and npm without its update
# notices in agents' output.
ENV HOME=/home/otti \
    SHELL=/bin/bash \
    LANG=C.UTF-8 \
    NPM_CONFIG_UPDATE_NOTIFIER=false
USER 1000:1000
WORKDIR /home/otti
# tini is PID 1: it passes stop signals to the worker and reaps orphaned
# processes, which the worker's own launcher doesn't. Give a stop 90 s
# (docker run --stop-timeout 90, Compose's stop_grace_period: 90s,
# Kubernetes' terminationGracePeriodSeconds: 90).
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/otti-worker-entrypoint"]
CMD []

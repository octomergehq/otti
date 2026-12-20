# The Octomerge browser container image: otti-browser of one CLI release
# with Google Chrome stable on a virtual display (Xvfb), run by an
# unprivileged user with Chrome's own sandbox on. How it is built and run:
# README.md in this folder.
#
#   docker buildx build --platform linux/amd64[,linux/arm64] \
#     --build-arg R5D_VERSION=<version> [--build-arg NPM_REGISTRY=https://npm.octomerge.dev] \
#     --tag otti-browser:<version> packages/r5d-browser/container
#
# Run it with chrome-seccomp.json from this folder (docker run --security-opt
# seccomp=chrome-seccomp.json): Docker's default seccomp profile refuses the
# user namespaces Chrome's sandbox needs, and Chrome then refuses to start.
#
# The client installs on the build platform, since its files are the same on
# both architectures. Chrome comes from Google's apt repository for each
# architecture, which runs apt on the target platform: an arm64 build on an
# amd64 host needs an emulator (binfmt with QEMU). arm64 builds, untested.

# node, npm and Debian 13 (trixie). Its account `node` (uid and gid 1000)
# becomes the browser's, `otti`, as in the worker image.
ARG NODE_IMAGE=docker.io/library/node:24-trixie-slim@sha256:af02d57b57719b9657a45199a79264a9437940cd55b3c7b3fc99615654f124a0
# The Bun of the worker image (1.4.5).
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

# The browser's account: the image's `node` (uid and gid 1000) renamed `otti`,
# with its home at /home/otti, which the volume mounts over.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS account
COPY --from=base /etc/passwd /etc/group /etc/shadow /etc/gshadow /account/
COPY --from=base /etc/skel/ /out/home/otti/
RUN <<'EOF'
set -eu
mkdir -p /out/etc /out/shadow
sed 's#^node:x:1000:1000:[^:]*:/home/node:/bin/bash$#otti:x:1000:1000:otti browser:/home/otti:/bin/bash#' /account/passwd > /out/etc/passwd
grep -qx 'otti:x:1000:1000:otti browser:/home/otti:/bin/bash' /out/etc/passwd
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

# Everything but the client: Google Chrome stable, Xvfb, fonts for most of the
# world's pages, tini and Bun, and the account. `--target runtime` builds this
# alone, to run a client from a checkout mounted into it (README.md).
FROM base AS runtime
# The Chrome to install, such as 158.0.8127.36: release builds pass Google's
# newest stable, so each Chrome version is a layer of its own; empty installs
# the newest.
ARG CHROME_VERSION=
RUN <<'EOF'
set -eu
# The image is built for every new CLI version and Chrome: a mirror's
# hiccup is retried rather than failing the build.
echo 'Acquire::Retries "3";' > /etc/apt/apt.conf.d/80-otti-retries
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl gpg
# Google's Linux package signing key, checked against its fingerprint.
install -d -m 0755 /etc/apt/keyrings
curl -fsSL --retry 3 https://dl.google.com/linux/linux_signing_key.pub -o /tmp/google.pub
gpg --show-keys --with-colons /tmp/google.pub | grep -q '^fpr:::::::::EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796:$'
gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg /tmp/google.pub
rm /tmp/google.pub
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list
apt-get update
apt-get install -y --no-install-recommends \
  "google-chrome-stable${CHROME_VERSION:+=${CHROME_VERSION}-1}" xvfb \
  fonts-liberation fonts-dejavu-core fonts-noto-color-emoji fonts-noto-cjk
installed=$(dpkg-query -W -f='${Version}' google-chrome-stable)
if [ -n "$CHROME_VERSION" ] && [ "$installed" != "${CHROME_VERSION}-1" ]; then
  echo "google-chrome-stable $installed is installed, not $CHROME_VERSION" >&2
  exit 1
fi
apt-get purge -y gpg
apt-get autoremove -y
rm -rf /var/lib/apt/lists/*
# Chrome's setuid sandbox helper is never used: Chrome runs its user
# namespace sandbox (chrome-seccomp.json allows it), and no file in the image
# raises privileges: the setuid and setgid bits Debian's tools have go too.
# Without that sandbox Chrome refuses to start.
find / -xdev -perm /6000 -type f -exec chmod ug-s {} +
if find / -xdev -perm /6000 -type f | grep -q .; then
  echo "Files that raise privileges remain" >&2
  exit 1
fi
# Xvfb's socket directory, as X expects it: root's and sticky.
install -d -m 1777 /tmp/.X11-unix
# The image's own files, which the browser's user reads. Created here, since
# COPY --chmod gives the directories it creates the file's mode (0644, which
# nobody but root can enter).
install -d -m 0755 /usr/local/share/otti-browser
google-chrome-stable --version
EOF
COPY --from=account /out/etc/passwd /out/etc/group /etc/
# Debian's shadow group (gid 42) reads these.
COPY --from=account --chown=0:42 /out/shadow/shadow /out/shadow/gshadow /etc/
COPY --from=tini /tini /usr/bin/tini
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=account --chown=1000:1000 /out/home/ /home/
COPY --chmod=0755 entrypoint.sh /usr/local/bin/otti-browser-entrypoint
# The seccomp profile the container must run with, also inside the image:
# docker run --rm --entrypoint cat IMAGE /usr/local/share/otti-browser/chrome-seccomp.json
COPY --chmod=0644 chrome-seccomp.json /usr/local/share/otti-browser/chrome-seccomp.json
LABEL dev.octomerge.browser.chrome-version="${CHROME_VERSION}"
# OTTI_BROWSER_CONTAINER: the client says how to update this image's Chrome.
ENV HOME=/home/otti \
    LANG=C.UTF-8 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    OTTI_BROWSER_CONTAINER=1
USER 1000:1000
WORKDIR /home/otti
# tini is PID 1: it passes stop signals to otti-browser, which closes Chrome,
# and reaps Chrome's processes. Give a stop 60 s (docker run --stop-timeout 60).
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/otti-browser-entrypoint"]
CMD []

# The client: exactly the front door @octomerge/otti-browser at R5D_VERSION
# from NPM_REGISTRY, which starts @ricsam/r5d-browser of that version, in
# Bun's global install under /usr/local/lib/otti, outside the browser's home,
# so a volume there never hides a newer image. Bun runs no install script.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS cli
COPY --from=build-bun /usr/local/bin/bun /usr/local/bin/bun
ARG R5D_VERSION
ARG NPM_REGISTRY=https://npm.octomerge.dev
ENV BUN_INSTALL=/usr/local/lib/otti
# One cache of package files for every build on the host, used by one install
# at a time; `--no-cache` reads the package manifests from the registry, so a
# version published minutes ago is found (as the worker image does).
RUN --mount=type=cache,id=otti-browser-image-bun-cache,target=/cache,sharing=locked <<'EOF'
set -eu
if [ -z "${R5D_VERSION:-}" ]; then
  echo "Build with --build-arg R5D_VERSION=<the CLI version>, such as Settings → Browser shows" >&2
  exit 1
fi
BUN_INSTALL_CACHE_DIR=/cache bun install --global --no-cache --backend=copyfile --ignore-scripts --no-progress \
  --cpu='*' --os=linux --registry "$NPM_REGISTRY" "@octomerge/otti-browser@$R5D_VERSION"
modules="$BUN_INSTALL/install/global/node_modules"
# A release from before Linux support refuses to start on Linux: its package doesn't name it.
node -e '
  const manifest = require(process.argv[1]);
  if (!(manifest.os ?? []).includes("linux")) {
    console.error(`@ricsam/r5d-browser ${manifest.version} does not run on Linux (its package names ${JSON.stringify(manifest.os ?? null)}): choose a release with Linux support`);
    process.exit(1);
  }' "$modules/@ricsam/r5d-browser/package.json"
# Owned by root and writable by root alone.
chmod -R u=rwX,go=rX "$BUN_INSTALL"
mkdir -p /out/usr/local/bin
ln -s /usr/local/lib/otti/bin/otti-browser /out/usr/local/bin/otti-browser
test "$(/out/usr/local/bin/otti-browser --version)" = "otti-browser $R5D_VERSION"
EOF

FROM runtime
ARG R5D_VERSION
# The image holds what the npm registry and Google's and Debian's apt
# repositories serve; its source label names the repository of the client's
# source and this Dockerfile.
LABEL org.opencontainers.image.title="otti-browser" \
      org.opencontainers.image.description="An Octomerge browser: otti-browser with Google Chrome on a virtual display. Run it with its seccomp profile, mount a volume at /home/otti and sign it in with otti-browser auth." \
      org.opencontainers.image.version="${R5D_VERSION}" \
      org.opencontainers.image.url="https://octomerge.dev" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/octomergehq/otti"
COPY --from=cli /usr/local/lib/otti /usr/local/lib/otti
COPY --from=cli /out/usr/local/bin/ /usr/local/bin/
# The browser's user (this stage's) reads the seccomp profile in the image,
# as the README's `docker run --rm --entrypoint cat …` does.
RUN test -r /usr/local/share/otti-browser/chrome-seccomp.json

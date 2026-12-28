# The browser container image

`otti-browser` with Google Chrome stable on a virtual display, for a Linux server: an agent's browser that you watch
and take over remotely from any device, since nobody sits at its screen. How to set it up and use it in Octomerge is in
the manual: [Run the browser on a Linux server](https://docs.octomerge.dev/get-started/browser-container). The client
itself is described in [the package's README](../README.md).

| File | |
| --- | --- |
| `Dockerfile` | The image: `node:24-trixie-slim`, Google Chrome stable from Google's apt repository (`CHROME_VERSION` pins it), Xvfb, fonts, Bun 1.4.5, tini, and exactly the front door `@octomerge/otti-browser` at `R5D_VERSION` from `NPM_REGISTRY`. |
| `entrypoint.sh` | Starts Xvfb, then `exec otti-browser start --close-browser-on-exit`. |
| `chrome-seccomp.json` | The seccomp profile the container must run with ([below](#the-contract)). |
| `docker-run.sh`, `compose.yaml` | Examples. |

## The contract

- **User:** uid and gid 1000 (`otti`, the base image's `node` renamed), with HOME `/home/otti`, which is the one volume:
  the sign-in (`~/.config/otti/config.json`), the browser's state with Chrome's profiles and staged client updates
  (`~/.local/share/otti-browser`), and caches. The client (`/usr/local/lib/otti`), Bun and tini belong to root and live
  outside HOME, so a volume never hides a newer image. No file in the image is setuid or setgid, Chrome's setuid
  sandbox helper included.
- **Security options, required:** `--security-opt seccomp=chrome-seccomp.json`, `--security-opt no-new-privileges` and
  `--cap-drop ALL`. Chrome's sandbox starts renderers in new user, PID and network namespaces, which Docker's default
  seccomp profile refuses; Chrome then refuses to start, since `otti-browser` never passes `--no-sandbox`.
  `chrome-seccomp.json` is Docker's own default profile (moby/profiles `seccomp/v0.3.0`) with three rules added, each
  with a `comment`: `clone` and `unshare` may create user, PID and network namespaces (mount, cgroup, UTS and IPC
  namespaces stay refused), and `chroot` is allowed, which Chrome's sandbox does inside its own namespace. The cost:
  processes in the container may create unprivileged user namespaces, which Docker's default refuses. The image also
  holds the profile at `/usr/local/share/otti-browser/chrome-seccomp.json`.
- **Also:** `--hostname <name>`, the same for every container of that volume: Chrome's profile lock names the host, and
  a lock from another host name stops the start. `--shm-size 2g`: Docker gives a container 64 MiB, and Chrome then keeps
  its shared memory in /tmp. `--stop-timeout 60`, so that a stop closes Chrome cleanly. Memory and CPU limits as wanted;
  Chrome with a few tabs takes about 2 GiB and 2 CPUs.
- **Environment:**
  - `OTTI_BASE_URL`, required: the server, such as `https://octomerge.dev`.
  - `OTTI_BROWSER_AUTO_UPDATE`: `0` (or `false`) turns automatic updates off, `1` (or `true`) turns them on; unset, the
    choice saved on the volume applies, else updates are on.
  - `OTTI_BROWSER_SCREEN`: Xvfb's screen, `1600x1000x24` by default.
  - `OTTI_TOKEN` or `OTTI_API_KEY`: a credential instead of the sign-in on the volume.
  - The image sets `OTTI_BROWSER_CONTAINER=1`, so that what the client, `otti` and the app say about a Chrome update
    speaks of the image.
- **Entry:** tini is PID 1. Without arguments, the entrypoint starts Xvfb on `:99` unless `DISPLAY` names a display,
  then runs `exec otti-browser start --close-browser-on-exit`, so that a stop closes Chrome cleanly. Without
  `OTTI_BASE_URL`, or without a sign-in or credential, it says what is missing and exits with code 78, as the client
  does when the server refuses its credential. A volume mounted at `/home/r5d`, the home of earlier images, with none
  at `/home/otti`, isn't used: the container says so and exits 78; give it a new volume at `/home/otti` and sign it in
  again. Arguments run that command instead (`otti-browser auth …`,
  `otti-browser --version`); `otti-browser start …` gets the display too.
- **Sign-in:** once per volume, with `otti-browser auth` in a throwaway container on the same volume ([Run](#run)), as
  on any machine.
- **One container per volume,** never two at once.
- **Updates:** `otti-browser` updates itself into the volume and restarts its own process; Chrome stays open. A
  container of an image with another CLI version starts that version instead of an update staged on the volume. Chrome
  never updates in a running container: the client says so when Google ships a newer stable. Pull the image's tag again
  and recreate the container on the same volume, or rebuild a locally built image with `docker build --pull`.

## Published images

Octomerge publishes this image for linux/amd64:

- `ghcr.io/octomergehq/otti-browser:<version>`: the newest Chrome build of that CLI version, moved when Chrome stable
  changes;
- `ghcr.io/octomergehq/otti-browser:<version>-chrome<chrome version>`: one build, never overwritten;
- `ghcr.io/octomergehq/otti-browser:latest`: the newest Chrome build of Octomerge's current release.

## Run

```sh
image=ghcr.io/octomergehq/otti-browser:latest   # or a version's tag, as Settings shows it
docker run --rm --entrypoint cat "$image" /usr/local/share/otti-browser/chrome-seccomp.json > chrome-seccomp.json

docker volume create my-browser-home
# Sign in once: Settings → Browser shows the command with its --pair token.
docker run --rm -it -v my-browser-home:/home/otti "$image" \
  otti-browser auth --base-url https://octomerge.dev
# Start it.
docker run -d --name my-browser --hostname my-browser \
  --restart unless-stopped --stop-timeout 60 \
  --security-opt seccomp="$PWD/chrome-seccomp.json" \
  --security-opt no-new-privileges --cap-drop ALL \
  --shm-size 2g --memory 4g --cpus 2 \
  -e OTTI_BASE_URL=https://octomerge.dev \
  -v my-browser-home:/home/otti "$image"
docker logs -f my-browser
```

`docker-run.sh` and `compose.yaml` in this folder do the same with `docker run` and Docker Compose.

Teardown: `docker stop my-browser && docker rm my-browser`. `docker volume rm my-browser-home` also deletes the
volume's sign-in, Chrome's profiles and the sign-ins in them. The browser's entry in Settings → Browser stays,
disconnected.

## Build

Build it from this folder (`chrome-seccomp.json` is beside it):

```sh
cd packages/r5d-browser/container
docker build --pull --build-arg R5D_VERSION=<version> -t otti-browser:<version> .
```

- `R5D_VERSION` (required): the CLI version to install, such as Settings → Browser shows. A release from before the
  client supported Linux is refused.
- `NPM_REGISTRY`: the registry to install it from, `https://npm.octomerge.dev` by default.
- `CHROME_VERSION`: the Chrome version to install, such as `158.0.8127.36`; empty installs the newest stable.
- `NODE_IMAGE`, `BUN_IMAGE`: the base images, pinned by digest.

The client installs on the build platform, since its files are the same on both architectures. Chrome comes from
Google's apt repository for the target architecture, so `docker buildx build --platform linux/arm64` on an amd64 host
needs an emulator (binfmt with QEMU). arm64 images are untested.

To run a client from a checkout instead of a release, build `--target runtime`, which has everything but the client,
mount the checkout with its dependencies installed (at `/repo` here), and start
`bun /repo/packages/r5d-browser/src/main.ts start` with the same security options. The entrypoint starts the virtual
display only for `otti-browser start`, so start Xvfb and set `DISPLAY` yourself.

## License

MIT License: [LICENSE](../LICENSE). The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.

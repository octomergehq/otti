#!/bin/sh
# An Octomerge browser with docker run (README.md in this folder). Replace
# my-browser and the address, and run it beside chrome-seccomp.json
# (in this folder, and in the image:
#   docker run --rm --entrypoint cat ghcr.io/octomergehq/otti-browser:latest \
#     /usr/local/share/otti-browser/chrome-seccomp.json > chrome-seccomp.json).
# latest is the image of Octomerge's current release with the newest Chrome.
#
# 1. Sign the volume in once (Settings → Browser shows the command with its
#    --pair token, which approves it on that page):
#      docker run --rm -it -v my-browser-home:/home/otti ghcr.io/octomergehq/otti-browser:latest \
#        otti-browser auth --base-url https://octomerge.dev
# 2. Start it (this file). Later starts need no new sign-in:
#      docker restart my-browser                # or docker stop / docker start
#      docker logs -f my-browser                # its log
#    A new container for the same browser (the tag pulled again for a newer
#    release or Chrome) takes the same volume and --hostname.
docker run -d --name my-browser --hostname my-browser \
  --restart unless-stopped --stop-timeout 60 \
  --security-opt seccomp="$(dirname "$0")/chrome-seccomp.json" \
  --security-opt no-new-privileges --cap-drop ALL \
  --shm-size 2g --memory 4g --cpus 2 \
  -e OTTI_BASE_URL=https://octomerge.dev \
  -v my-browser-home:/home/otti \
  ghcr.io/octomergehq/otti-browser:latest

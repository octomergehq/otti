#!/bin/sh
# An Octomerge worker with docker run. Settings → Workers makes the one-time
# enrollment token and shows this command with your label, address and
# version. Replace my-worker, the token and the address. latest is the image
# of Octomerge's current release, which the worker updates from by itself; a
# version's own tag, such as the one Settings shows, never changes.
#
# The token works once, within an hour. The first start saves the worker's
# sign-in in the volume my-worker-home, so later starts need no new token:
#   docker restart my-worker                  # or docker stop / docker start
#   docker logs -f my-worker                  # its log
# A new container for the same worker (a newer image: docker pull
# ghcr.io/octomergehq/otti-worker:latest) takes the same volume.
docker run -d --name my-worker --hostname my-worker \
  --restart unless-stopped --stop-timeout 90 \
  -e OTTI_BASE_URL=https://octomerge.dev \
  -e OTTI_WORKER_LABEL=my-worker \
  -e OTTI_ENROLL_TOKEN=otti_enroll_REPLACE_WITH_YOUR_TOKEN \
  -v my-worker-home:/home/otti \
  ghcr.io/octomergehq/otti-worker:latest

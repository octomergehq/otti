#!/bin/sh
# The Octomerge worker container's entrypoint. tini runs it as PID 1's
# only child, and it becomes the worker, `otti-worker` (`r5d-worker` in an
# image of a release from before that name):
#
#   1. otti-worker auth --enroll "$OTTI_ENROLL_TOKEN": the first start exchanges
#      the one-time token for the container's sign-in, saved on the volume
#      (~/.config/otti/config.json). On a container enrolled for that label
#      already it changes nothing and leaves the token unused, so every start
#      runs it.
#   2. The token leaves this script's environment before anything else runs,
#      so the worker, its keeper and the agents' shells and terminals don't
#      inherit it. tini (PID 1) keeps the environment the container started
#      with, and so do the container's settings (docker inspect, the Compose
#      file, the pod's Secret), until the token is removed there once the
#      worker is enrolled (https://docs.octomerge.dev/get-started/worker-container).
#   3. exec otti-worker start --label "$OTTI_WORKER_LABEL" [--remote]
#      [--description ...], so tini's stop signal reaches the worker's life
#      vest, which stops the worker: it ends its commands and releases
#      its workspace (allow it 90 s). The life vest also resumes the worker
#      when a signal stops it (a `kill -STOP -1` in the container too) and
#      starts it again when it exits or hangs.
#
# Environment: OTTI_BASE_URL and OTTI_WORKER_LABEL (required), OTTI_ENROLL_TOKEN
# (the first start only), OTTI_WORKER_REMOTE=1 for a Remote token,
# OTTI_WORKER_DESCRIPTION, and OTTI_ARCHIVE_WORKSPACE_LOCK=1 to start once with
# --archive-workspace-lock (a workspace lock an older release left). A
# start with neither a sign-in nor a token, or with
# a setting it can't use, says why and exits with 78 (EX_CONFIG), the code
# the worker itself exits with when the server refuses its sign-in.
#
# Arguments run that command in the image instead of the worker, for example
# `docker run --rm IMAGE otti-worker --version`.
set -eu

worker=otti-worker
command -v otti-worker >/dev/null 2>&1 || worker=r5d-worker

unset_token() {
  unset OTTI_ENROLL_TOKEN
}

if [ "$#" -gt 0 ]; then
  unset_token
  exec "$@"
fi

CONFIG_ERROR=78

fail() {
  printf 'Octomerge worker container: %s\n' "$*" >&2
  exit "$CONFIG_ERROR"
}

# Whether a file system is mounted at $1 in this container.
mounted() {
  while read -r _ _ _ _ point _; do [ "$point" = "$1" ] && return 0; done </proc/self/mountinfo
  return 1
}

# Images from before Octomerge's names kept the worker's home, with its sign-in
# and state, in /home/r5d. A volume still mounted there isn't read: say so,
# instead of the missing sign-in that follows from it.
if mounted /home/r5d && ! mounted /home/otti; then
  fail "a volume is mounted at /home/r5d, the worker's home in earlier images. This image keeps the worker's sign-in and state in /home/otti and doesn't use a volume made for /home/r5d: start the container with a new volume at /home/otti and a new enrollment token (Settings → Workers → Enrollment tokens). The worker that used the old volume stays in Settings, offline, until you remove it there."
fi

[ -n "${OTTI_BASE_URL:-}" ] || fail "set OTTI_BASE_URL to your server's address, such as https://octomerge.dev (Settings → Workers shows it)."
[ -n "${OTTI_WORKER_LABEL:-}" ] || fail "set OTTI_WORKER_LABEL to the worker label the enrollment token was made for."

case "${OTTI_WORKER_REMOTE:-}" in
  "" | 0 | false) remote= ;;
  1 | true) remote=--remote ;;
  *) fail "OTTI_WORKER_REMOTE is 1 for a Remote token, or unset; not '${OTTI_WORKER_REMOTE}'." ;;
esac

# A workspace lock that can't tell whether the worker that took it still runs
# (one an older release left after a hard kill) is archived with this.
case "${OTTI_ARCHIVE_WORKSPACE_LOCK:-}" in
  "" | 0 | false) archive_lock= ;;
  1 | true) archive_lock=--archive-workspace-lock ;;
  *) fail "OTTI_ARCHIVE_WORKSPACE_LOCK is 1 to archive a workspace lock an older release left, or unset; not '${OTTI_ARCHIVE_WORKSPACE_LOCK}'." ;;
esac
[ -z "$remote" ] || [ -z "$archive_lock" ] || fail "OTTI_ARCHIVE_WORKSPACE_LOCK applies to a worker with a workspace; a remote has no workspace lock."

# The container's saved sign-in for OTTI_BASE_URL, in the configuration the
# worker reads, ~/.config/otti/config.json: what `auth` and `auth --enroll`
# save there (the configuration's default server's at its top level, other
# servers' under `servers`, keyed by origin), or a credential in OTTI_TOKEN.
signed_in() {
  [ -n "${OTTI_TOKEN:-}" ] && return 0
  config="$HOME/.config/otti/config.json"
  [ -s "$config" ] || return 1
  node -e '
const origin = (value) => { try { return new URL(value).origin; } catch { return null; } };
const c = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const server = origin(process.argv[2]);
const own = origin(c?.baseUrl || "https://octomerge.dev") === server ? c : Object.entries(c?.servers ?? {}).find(([key]) => origin(key) === server)?.[1];
process.exit(typeof own?.token === "string" && own.token ? 0 : 1);' "$config" "$OTTI_BASE_URL" 2>/dev/null
}

how_to_enroll="Create an enrollment token for the label ${OTTI_WORKER_LABEL} in Settings → Workers → Enrollment tokens on ${OTTI_BASE_URL}, pass it to the container as OTTI_ENROLL_TOKEN, and start it again. Keep the container's volume at ${HOME}: it holds the sign-in, so later starts need no token."

if [ -n "${OTTI_ENROLL_TOKEN:-}" ]; then
  # Only this command gets the token, on its command line.
  token=$OTTI_ENROLL_TOKEN
  unset_token
  if ! "$worker" auth --enroll "$token" --base-url "$OTTI_BASE_URL" --device-name "$OTTI_WORKER_LABEL"; then
    unset token
    signed_in || fail "the enrollment above failed, and this container has no sign-in yet. If the token was refused, ${how_to_enroll} If ${OTTI_BASE_URL} couldn't be reached, check the address and the network, then start the container again."
    printf 'Octomerge worker container: the enrollment above failed; starting with the sign-in this container saved before.\n' >&2
  fi
  unset token
elif ! signed_in; then
  fail "this container has no sign-in, and no OTTI_ENROLL_TOKEN. ${how_to_enroll}"
fi

if [ -n "${OTTI_WORKER_DESCRIPTION:-}" ]; then
  exec "$worker" start --label "$OTTI_WORKER_LABEL" --base-url "$OTTI_BASE_URL" $remote $archive_lock --description "$OTTI_WORKER_DESCRIPTION"
fi
exec "$worker" start --label "$OTTI_WORKER_LABEL" --base-url "$OTTI_BASE_URL" $remote $archive_lock

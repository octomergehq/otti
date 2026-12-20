#!/bin/sh
# The Octomerge browser container's entrypoint. tini runs it as PID 1's only
# child, and it becomes the browser, otti-browser:
#
#   1. A virtual display, Xvfb :99, for Chrome's windows, unless DISPLAY
#      names one. A docker restart keeps /tmp, so the lock and socket an
#      earlier run of the container left are removed first: nothing else runs
#      in it yet.
#   2. exec otti-browser start --close-browser-on-exit [--no-auto-update|--auto-update],
#      so tini's stop signal reaches it: it finishes the current browser
#      action, closes Chrome (its profile and cookies on the volume stay
#      consistent) and exits. Allow it 60 s (docker run --stop-timeout 60).
#      An automatic update restarts only the client; Chrome stays.
#
# Environment: OTTI_BASE_URL (required), the server, such as
# https://octomerge.dev; OTTI_BROWSER_AUTO_UPDATE, 0 to turn automatic updates
# off or 1 to turn them on (unset: the choice saved on the volume, else on);
# OTTI_BROWSER_SCREEN, the display's size, 1600x1000x24 by default (Chrome's
# windows open 1050 pixels wide, as on a Mac's screen).
#
# A start without a sign-in says how to sign in and exits 78 (EX_CONFIG), the
# code the client exits with when the server refuses its sign-in.
#
# Arguments run that command in the image instead, for example the sign-in,
# `otti-browser auth --base-url https://octomerge.dev --pair <token>`, or
# `otti-browser --version`; `otti-browser start …` gets the display too.
set -eu

CONFIG_ERROR=78

fail() {
  printf 'Octomerge browser container: %s\n' "$*" >&2
  exit "$CONFIG_ERROR"
}

# Whether a file system is mounted at $1 in this container.
mounted() {
  while read -r _ _ _ _ point _; do [ "$point" = "$1" ] && return 0; done </proc/self/mountinfo
  return 1
}

start_display() {
  [ -z "${DISPLAY:-}" ] || return 0
  number=99
  screen="${OTTI_BROWSER_SCREEN:-1600x1000x24}"
  rm -f "/tmp/.X${number}-lock" "/tmp/.X11-unix/X${number}"
  Xvfb ":${number}" -screen 0 "$screen" -nolisten tcp >/tmp/xvfb.log 2>&1 &
  xvfb=$!
  waited=0
  until [ -S "/tmp/.X11-unix/X${number}" ]; do
    if ! kill -0 "$xvfb" 2>/dev/null; then
      cat /tmp/xvfb.log >&2
      fail "the virtual display (Xvfb :${number}, screen ${screen}) did not start; check OTTI_BROWSER_SCREEN."
    fi
    [ "$waited" -lt 100 ] || fail "the virtual display (Xvfb :${number}) did not open its socket within 10 seconds; see /tmp/xvfb.log."
    sleep 0.1
    waited=$((waited + 1))
  done
  export DISPLAY=":${number}"
}

if [ "$#" -gt 0 ]; then
  if [ "$1" = otti-browser ] && [ "${2:-}" = start ]; then start_display; fi
  exec "$@"
fi

# Images from before Octomerge's names kept the browser's home, with its sign-in,
# Chrome's profiles and its state, in /home/r5d. A volume still mounted there
# isn't read: say so, instead of the missing sign-in that follows from it.
if mounted /home/r5d && ! mounted /home/otti; then
  fail "a volume is mounted at /home/r5d, the browser's home in earlier images. This image keeps the browser's sign-in, Chrome's profiles and its state in /home/otti and doesn't use a volume made for /home/r5d: start the container with a new volume at /home/otti and sign it in again with the command Settings → Browser shows. The browser that used the old volume stays in Settings, offline, until you forget it there."
fi

[ -n "${OTTI_BASE_URL:-}" ] || fail "set OTTI_BASE_URL to your Octomerge's address, such as https://octomerge.dev (Settings → Browser shows it)."

case "${OTTI_BROWSER_AUTO_UPDATE:-}" in
  "") updates= ;;
  0 | false) updates=--no-auto-update ;;
  1 | true) updates=--auto-update ;;
  *) fail "OTTI_BROWSER_AUTO_UPDATE is 0, 1 or unset; not '${OTTI_BROWSER_AUTO_UPDATE}'." ;;
esac

# The sign-in lives on the volume, in the configuration the client reads,
# ~/.config/otti/config.json. A token in OTTI_TOKEN or OTTI_API_KEY works too.
config="$HOME/.config/otti/config.json"
if [ ! -e "$config" ] && [ -z "${OTTI_TOKEN:-}" ] && [ -z "${OTTI_API_KEY:-}" ]; then
  fail "this container's volume has no sign-in yet. Sign it in once, with the same volume and the command Settings → Browser shows: docker run --rm -it -v <volume>:/home/otti <image> otti-browser auth --base-url ${OTTI_BASE_URL}"
fi

start_display
# shellcheck disable=SC2086 # $updates is one flag or none.
exec otti-browser start --close-browser-on-exit $updates

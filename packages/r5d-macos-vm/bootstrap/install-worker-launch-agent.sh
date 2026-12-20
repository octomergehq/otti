#!/bin/zsh
set -euo pipefail

usage() {
  print -u2 "Usage: install-worker-launch-agent.sh [label] [vm-name] [--after-terminal-quits | --no-start] [--base-url <origin>]"
  exit 2
}

WORKER_LABEL="${1:-macos-vm}"
VM_NAME="${2:-otti-macos}"
START_AFTER_TERMINAL_QUITS=false
# --no-start writes the worker's Terminal script and LaunchAgent without
# loading it: the worker window then opens at the next login (Update Earlier
# Setup.command loads it once the worker has moved its state).
NO_START=false
# The server the worker signs in to and connects to, when the VM was created
# for another one than Octomerge, https://octomerge.dev (both commands'
# default).
BASE_URL=""
if (( $# > 2 )); then
  shift 2
  while (( $# > 0 )); do
    case "$1" in
      --after-terminal-quits)
        [[ "$START_AFTER_TERMINAL_QUITS" == false && "$NO_START" == false ]] || usage
        START_AFTER_TERMINAL_QUITS=true
        shift
        ;;
      --no-start)
        [[ "$START_AFTER_TERMINAL_QUITS" == false && "$NO_START" == false ]] || usage
        NO_START=true
        shift
        ;;
      --base-url)
        (( $# > 1 )) && [[ -z "$BASE_URL" && -n "$2" ]] || usage
        BASE_URL="$2"
        shift 2
        ;;
      *)
        usage
        ;;
    esac
  done
fi
if [[ ! "$WORKER_LABEL" =~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$' ]]; then
  print -u2 "Invalid worker label: $WORKER_LABEL"
  exit 2
fi
if [[ ! "$VM_NAME" =~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$' ]]; then
  print -u2 "Invalid VM name: $VM_NAME"
  exit 2
fi
# Only an https origin (a DNS name and an optional port) is filled into
# start-worker.command below, so nothing in it can end the sed replacement
# (| & \ or a newline) or the double quotes it lands in.
if [[ -n "$BASE_URL" && ! "$BASE_URL" =~ '^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?(:[1-9][0-9]{0,4})?$' ]]; then
  print -r -u2 -- "Invalid base URL: $BASE_URL"
  exit 2
fi

STATE_DIR="$HOME/Library/Application Support/Octomerge"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
START_SCRIPT="$STATE_DIR/start-worker.command"
PLIST="$LAUNCH_AGENTS_DIR/dev.octomerge.worker-terminal.plist"

mkdir -p "$STATE_DIR" "$LAUNCH_AGENTS_DIR"
chmod 700 "$STATE_DIR"

escaped_start_script="${START_SCRIPT//&/&amp;}"
escaped_start_script="${escaped_start_script//</&lt;}"
escaped_start_script="${escaped_start_script//>/&gt;}"

temporary_start="$(mktemp "$STATE_DIR/.start-worker.XXXXXX")"
temporary_plist="$(mktemp "$LAUNCH_AGENTS_DIR/.dev.octomerge.worker-terminal.XXXXXX")"
trap 'rm -f "$temporary_start" "$temporary_plist"' EXIT

# Both commands in start-worker.command name the environment: ` --base-url
# "<origin>"` after the sign-in's device name and the worker's label, nothing
# for Octomerge.
base_url_option=""
if [[ -n "$BASE_URL" ]]; then
  base_url_option=" --base-url \"$BASE_URL\""
fi
sed \
  -e "s|__WORKER_LABEL__|$WORKER_LABEL|g" \
  -e "s|__VM_NAME__|$VM_NAME|g" \
  -e "s|__BASE_URL_OPTION__|$base_url_option|g" \
  "${0:A:h}/start-worker.command.template" > "$temporary_start"
chmod 700 "$temporary_start"

sed \
  -e "s|__START_SCRIPT__|$escaped_start_script|g" \
  "${0:A:h}/dev.octomerge.worker-terminal.plist.template" > "$temporary_plist"
chmod 600 "$temporary_plist"

mv -f "$temporary_start" "$START_SCRIPT"
mv -f "$temporary_plist" "$PLIST"
trap - EXIT

if [[ "$NO_START" == true ]]; then
  exit 0
fi
launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
if [[ "$START_AFTER_TERMINAL_QUITS" == true ]]; then
  # Permissions granted to Terminal apply to a newly started Terminal, so the
  # worker window loads once this one has quit, or after ten minutes anyway.
  nohup /bin/zsh -c 'for _ in {1..600}; do pgrep -xq Terminal || break; sleep 1; done; launchctl bootstrap "gui/$(id -u)" "$1"' otti-worker-start "$PLIST" </dev/null >/dev/null 2>&1 &!
else
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
fi

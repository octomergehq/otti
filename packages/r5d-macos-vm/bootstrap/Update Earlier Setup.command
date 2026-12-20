#!/bin/zsh
# Updates a VM that an earlier installer set up: renames what that installer
# set up to the names Install Octomerge.command uses, installs the
# command-line tools again and, once the worker has stopped, has the worker
# move its own state, then opens the worker's window again. Run it once inside
# such a VM. It is safe to run again, and a VM it stopped part way still works.
set -euo pipefail

SCRIPT_DIR="${0:A:h}"
EARLIER_STATE_DIR="$HOME/Library/Application Support/r5d"
STATE_DIR="$HOME/Library/Application Support/Octomerge"
EARLIER_LOG_DIR="$HOME/Library/Logs/r5d"
LOG_DIR="$HOME/Library/Logs/Octomerge"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
EARLIER_AGENT="dev.r5d.worker-terminal"
EARLIER_PLIST="$LAUNCH_AGENTS_DIR/$EARLIER_AGENT.plist"
AGENT="dev.octomerge.worker-terminal"
PLIST="$LAUNCH_AGENTS_DIR/$AGENT.plist"
SUDOERS_DIR="/etc/sudoers.d"
EARLIER_SUDOERS_RULE="$SUDOERS_DIR/r5d-agent"
SUDOERS_RULE="$SUDOERS_DIR/otti-agent"
EARLIER_WORKER_ROOT="$HOME/.local/share/r5d"
WORKER_ROOT="$HOME/.local/share/otti"
REGISTRY="https://npm.octomerge.dev"
ORIGIN_PATTERN='^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?(:[1-9][0-9]{0,4})?$'
NAME_PATTERN='^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$'

tilde() { print -r -- "${1/#$HOME/~}"; }

earlier_setup() {
  [[ -d "$EARLIER_STATE_DIR" || -d "$EARLIER_LOG_DIR" || -e "$EARLIER_PLIST" || -e "$EARLIER_SUDOERS_RULE" ]]
}

worker_state_to_move() {
  [[ -d "$EARLIER_WORKER_ROOT" && ! -L "$EARLIER_WORKER_ROOT" ]]
}

worker_running() {
  pgrep -f -- '-worker start --label' >/dev/null 2>&1
}

if ! earlier_setup && ! worker_state_to_move; then
  print "Nothing to update: no earlier setup in this VM."
  exit 0
fi

# The worker's label, the VM's name and the server as the worker's window
# starts the worker now, else as this setup folder names them.
label=""
vm_name=""
base_url=""
for start_script in "$EARLIER_STATE_DIR/start-worker.command" "$STATE_DIR/start-worker.command"; do
  [[ -f "$start_script" ]] || continue
  script_text="$(<"$start_script")"
  if [[ "$script_text" =~ 'start --label "([A-Za-z0-9][A-Za-z0-9_.-]{0,62})"' ]]; then
    label="${match[1]}"
  fi
  if [[ "$script_text" =~ 'macOS VM \(([A-Za-z0-9][A-Za-z0-9_.-]{0,62})\)' ]]; then
    vm_name="${match[1]}"
  fi
  if [[ "$script_text" =~ '--base-url "(https://[^"]+)"' ]]; then
    base_url="${match[1]}"
  fi
  break
done
setting() {
  local file="$SCRIPT_DIR/$1" value=""
  if [[ -f "$file" ]]; then
    value="$(tr -d '[:space:]' < "$file")"
  fi
  if [[ "$value" =~ "$NAME_PATTERN" ]]; then
    print -r -- "$value"
  fi
}
[[ -n "$label" ]] || label="$(setting .otti-worker-label)"
[[ -n "$vm_name" ]] || vm_name="$(setting .otti-vm-name)"
setup_base_url=""
setup_registry=""
if [[ -f "$SCRIPT_DIR/.otti-environment" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    value="${line#*=}"
    if [[ "${line%%=*}" == base-url && "$value" =~ "$ORIGIN_PATTERN" ]]; then
      setup_base_url="$value"
    elif [[ "${line%%=*}" == registry && "$value" =~ "$ORIGIN_PATTERN" ]]; then
      setup_registry="$value"
    fi
  done < "$SCRIPT_DIR/.otti-environment"
fi
[[ -n "$base_url" ]] || base_url="$setup_base_url"
if [[ -n "$base_url" && ! "$base_url" =~ "$ORIGIN_PATTERN" ]]; then
  print -u2 "The worker's window names a server this script can't use: $base_url"
  exit 1
fi
# The command-line tools come from the registry of the server the worker
# serves: Octomerge's, or the one create named with that server.
registry_known=true
if [[ -n "$setup_registry" && "$base_url" == "$setup_base_url" ]]; then
  REGISTRY="$setup_registry"
elif [[ -n "$base_url" ]]; then
  registry_known=false
fi
if [[ -z "$label" || -z "$vm_name" ]]; then
  print -u2 "Could not tell this VM's worker label and name from its worker window or this folder."
  exit 1
fi

print
print "Update the earlier setup of the macOS VM $vm_name"
print "Server: ${base_url:-https://octomerge.dev}"
print "Worker label: $label"
print
print "This renames what the earlier installer set up to the names this folder's installer uses:"
[[ ! -d "$EARLIER_STATE_DIR" ]] || print "  $(tilde "$EARLIER_STATE_DIR") → $(tilde "$STATE_DIR")"
[[ ! -d "$EARLIER_LOG_DIR" ]] || print "  $(tilde "$EARLIER_LOG_DIR") → $(tilde "$LOG_DIR")"
[[ ! -e "$EARLIER_PLIST" ]] || print "  the worker window's login item $EARLIER_AGENT → $AGENT"
[[ ! -e "$EARLIER_SUDOERS_RULE" ]] || print "  the sudo rule $EARLIER_SUDOERS_RULE → $SUDOERS_RULE"
if worker_state_to_move; then
  print "Then, once you stop the worker, it installs the command-line tools again, the worker moves its"
  print "state from $(tilde "$EARLIER_WORKER_ROOT") to $(tilde "$WORKER_ROOT"), and the worker's window opens again."
else
  print "Then, once you stop the worker, it installs the command-line tools again and opens the worker's window again."
fi
print
read -r "?Continue? [Y/n] " answer || answer=n
if [[ "${answer:l}" == n* ]]; then
  exit 0
fi

# Renames an earlier folder, or moves what it holds into the new one when both
# exist.
rename_folder() {
  local from="$1" to="$2" entry
  [[ -d "$from" && ! -L "$from" ]] || return 0
  if [[ ! -e "$to" ]]; then
    mv "$from" "$to"
    print "Renamed $(tilde "$from") to $(tilde "$to")."
    return 0
  fi
  for entry in "$from"/*(DN); do
    if [[ -e "$to/${entry:t}" ]]; then
      print -u2 "Kept $(tilde "$entry"): $(tilde "$to") has one of that name."
    else
      mv "$entry" "$to/"
    fi
  done
  if rmdir "$from" 2>/dev/null; then
    print "Moved what $(tilde "$from") held into $(tilde "$to")."
  fi
}

rename_folder "$EARLIER_STATE_DIR" "$STATE_DIR"
rename_folder "$EARLIER_LOG_DIR" "$LOG_DIR"
mkdir -p "$STATE_DIR" "$LOG_DIR"
chmod 700 "$STATE_DIR" "$LOG_DIR"
exec > >(tee -a "$LOG_DIR/update-earlier-setup.log") 2>&1

# The worker's window, from this folder's templates, loaded once the worker
# has moved: until then it would start a second worker.
launch_agent_options=(--no-start)
if [[ -n "$base_url" ]]; then
  launch_agent_options+=(--base-url "$base_url")
fi
"$SCRIPT_DIR/install-worker-launch-agent.sh" "$label" "$vm_name" "${launch_agent_options[@]}"
if [[ -e "$EARLIER_PLIST" ]]; then
  launchctl bootout "gui/$(id -u)/$EARLIER_AGENT" >/dev/null 2>&1 || true
  rm -f "$EARLIER_PLIST"
fi
print "The worker's window opens with the login item $AGENT from now on."

if [[ -e "$EARLIER_SUDOERS_RULE" ]]; then
  renamed=false
  if sudo -n true 2>/dev/null || { print "macOS asks for this account's password to rename the sudo rule."; sudo -v; }; then
    if [[ -e "$SUDOERS_RULE" ]]; then
      sudo rm -f "$EARLIER_SUDOERS_RULE" && renamed=true
    else
      sudo mv "$EARLIER_SUDOERS_RULE" "$SUDOERS_RULE" && renamed=true
    fi
  fi
  if [[ "$renamed" == true ]]; then
    print "The sudo rule is now $SUDOERS_RULE."
  else
    print -u2 "The sudo rule keeps its earlier name, $EARLIER_SUDOERS_RULE. Run this again to rename it."
  fi
fi

if worker_running; then
  print
  print "Now stop the worker: press Ctrl+C in its window, then close that window."
  while worker_running; do
    read -r "?Press Return once the worker has stopped, or close this window and run this again later: " || exit 0
  done
fi

if [[ -x /opt/homebrew/bin/brew ]]; then
  eval "$(/opt/homebrew/bin/brew shellenv)"
fi
if [[ "$registry_known" == true ]]; then
  if ! "$SCRIPT_DIR/install-command-line-tools.sh" "$REGISTRY"; then
    print -u2 "Installing the command-line tools from $REGISTRY failed. Run this again once it is reachable."
    exit 1
  fi
else
  print -u2 "This folder doesn't name the npm registry of $base_url: install the command-line tools from it yourself (its Settings show the command), then run this again."
  exit 1
fi

if worker_state_to_move; then
  if whence -p otti-worker >/dev/null; then
    worker_command=otti-worker
  else
    worker_command=r5d-worker
  fi
  print
  print "The worker moves its state to $(tilde "$WORKER_ROOT")."
  until "$worker_command" move --to "$WORKER_ROOT"; do
    read -r "?The move did not finish. Press Return to try again, or close this window and run this again later: " || exit 1
  done
fi

launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
if launchctl bootstrap "gui/$(id -u)" "$PLIST"; then
  print
  print "Done. The worker's window opens now; you may close this one."
else
  print -u2 "The worker's window opens at your next login."
fi

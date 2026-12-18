#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="${0:A:h}"
STATE_DIR="$HOME/Library/Application Support/Octomerge"
LOG_DIR="$HOME/Library/Logs/Octomerge"
LOG_FILE="$LOG_DIR/bootstrap.log"
WORKER_LABEL="macos-vm"
VM_NAME="otti-macos"
# The server this VM's worker serves: Octomerge, with its registry's latest
# CLIs, unless `otti-macos-vm create --base-url <origin> --registry <origin>
# [--cli-version <version>]` named another in .otti-environment.
ENVIRONMENT_FILE="$SCRIPT_DIR/.otti-environment"
BASE_URL="https://octomerge.dev"
REGISTRY="https://npm.octomerge.dev"
CLI_VERSION=""
OTHER_ENVIRONMENT=false
# The values create writes, checked again here: an https origin (a DNS name
# whose last label starts with a letter, and an optional port), and a CLI
# release as the server's registry publishes it (an environment's build or
# production's).
ORIGIN_PATTERN='^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?(:[1-9][0-9]{0,4})?$'
CLI_VERSION_PATTERN='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-(rev\.g[0-9a-f]{40}|prod\.[1-9][0-9]*\.g[0-9a-f]{40})$'

mkdir -p "$STATE_DIR" "$LOG_DIR"
chmod 700 "$STATE_DIR" "$LOG_DIR"
exec > >(tee -a "$LOG_FILE") 2>&1

if [[ -f "$SCRIPT_DIR/.otti-worker-label" ]]; then
  configured_label="$(tr -d '[:space:]' < "$SCRIPT_DIR/.otti-worker-label")"
  if [[ "$configured_label" =~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$' ]]; then
    WORKER_LABEL="$configured_label"
  fi
fi
if [[ -f "$SCRIPT_DIR/.otti-vm-name" ]]; then
  configured_name="$(tr -d '[:space:]' < "$SCRIPT_DIR/.otti-vm-name")"
  if [[ "$configured_name" =~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$' ]]; then
    VM_NAME="$configured_name"
  fi
fi

invalid_environment() {
  print -u2 "$ENVIRONMENT_FILE is invalid: $1"
  print -u2 "Create the VM again with otti-macos-vm create --base-url <origin> --registry <origin> [--cli-version <version>]."
  exit 1
}
# The file is data, not a script: every key=value line is checked against the
# patterns above, and nothing in it is sourced or evaluated. A VM created for
# another environment never falls back to Octomerge.
if [[ -e "$ENVIRONMENT_FILE" ]]; then
  [[ -f "$ENVIRONMENT_FILE" ]] || invalid_environment "it is not a file."
  configured_base_url=""
  configured_registry=""
  configured_cli_version=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" == *=* ]] || invalid_environment "each line must be key=value."
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in
      base-url)
        [[ -z "$configured_base_url" && "$value" =~ "$ORIGIN_PATTERN" ]] || invalid_environment "base-url must be one https origin."
        configured_base_url="$value"
        ;;
      registry)
        [[ -z "$configured_registry" && "$value" =~ "$ORIGIN_PATTERN" ]] || invalid_environment "registry must be one https origin."
        configured_registry="$value"
        ;;
      cli-version)
        [[ -z "$configured_cli_version" && "$value" =~ "$CLI_VERSION_PATTERN" ]] || invalid_environment "cli-version must be one CLI release."
        configured_cli_version="$value"
        ;;
      *)
        invalid_environment "it may set only base-url, registry and cli-version."
        ;;
    esac
  done < "$ENVIRONMENT_FILE"
  [[ -n "$configured_base_url" && -n "$configured_registry" ]] || invalid_environment "it must set both base-url and registry."
  BASE_URL="$configured_base_url"
  REGISTRY="$configured_registry"
  CLI_VERSION="$configured_cli_version"
  OTHER_ENVIRONMENT=true
fi

print
print "macOS VM setup"
print "Server: $BASE_URL"
print "CLIs: ${CLI_VERSION:-latest} from $REGISTRY"
print "Worker label: $WORKER_LABEL"
print

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  print -u2 "This installer requires macOS on Apple silicon (arm64)."
  exit 1
fi

print "Checking outbound network access…"
if ! /usr/bin/curl --fail --silent --show-error --location --head --max-time 20 "$BASE_URL/" >/dev/null; then
  print -u2 "Could not reach $BASE_URL. Check this VM's network connection, then run the installer again."
  exit 1
fi

if ! xcode-select -p >/dev/null 2>&1; then
  print "Apple Command Line Tools are required. macOS will open its installer."
  print "Complete that installer, then run this command again."
  xcode-select --install >/dev/null 2>&1 || true
  read -r "?Press Return after the Command Line Tools installation finishes, or close this window and retry later: "
  if ! xcode-select -p >/dev/null 2>&1; then
    print "Command Line Tools are not installed yet. Run this setup again after installation completes."
    exit 1
  fi
fi

if [[ ! -x /opt/homebrew/bin/brew ]]; then
  print "Installing Homebrew. macOS may ask for the local account password."
  /bin/bash -c "$(/usr/bin/curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
fi

eval "$(/opt/homebrew/bin/brew shellenv)"
# Homebrew's installer only suggests this; without it new Terminal windows cannot find the command-line tools.
if ! grep -qsF 'eval "$(/opt/homebrew/bin/brew shellenv' "$HOME/.zprofile"; then
  print >> "$HOME/.zprofile"
  print 'eval "$(/opt/homebrew/bin/brew shellenv zsh)"' >> "$HOME/.zprofile"
fi
brew update
brew install gh node bun

# The environment's own npm registry (npm.octomerge.dev for Octomerge) serves the CLIs
# and passes their dependencies through; --cli-version pins all three.
# Octomerge's commands (otti, otti-worker, otti-browser) come in front doors
# under @octomerge, each starting its working package (@ricsam/r5dctl,
# r5d-worker, r5d-browser) at exactly its own version. A release from before
# them, or a registry without them, has only the working packages, with their
# own commands (r5dctl, r5d-worker, r5d-browser); so does a registry whose
# front doors have no release under latest yet (their placeholder 0.0.0).
# start-worker.command runs whichever it finds.
frontdoor_version="$(npm view "@octomerge/otti-worker@${CLI_VERSION:-latest}" version --registry "$REGISTRY" 2>/dev/null || true)"
if [[ "$frontdoor_version" =~ "$CLI_VERSION_PATTERN" ]]; then
  cli_commands=(otti otti-worker otti-browser)
  cli_packages=("@octomerge/otti@$frontdoor_version" "@octomerge/otti-worker@$frontdoor_version" "@octomerge/otti-browser@$frontdoor_version")
  print "Installing otti, otti-worker and otti-browser $frontdoor_version from $REGISTRY."
else
  cli_release=""
  [[ -z "$CLI_VERSION" ]] || cli_release="@$CLI_VERSION"
  cli_commands=(r5dctl r5d-worker r5d-browser)
  cli_packages=("@ricsam/r5dctl$cli_release" "@ricsam/r5d-worker$cli_release" "@ricsam/r5d-browser$cli_release")
  print "Installing r5dctl, r5d-worker and r5d-browser ${CLI_VERSION:-latest} from $REGISTRY."
fi
npm install --global --omit=dev --registry "$REGISTRY" "${cli_packages[@]}"

gh --version >/dev/null
node --version >/dev/null
bun --version >/dev/null
for cli_command in "${cli_commands[@]}"; do
  "$cli_command" --version >/dev/null
done

print
print "Give agents full access to this VM?"
print "They get passwordless sudo and every macOS permission, so they can read and change"
print "everything here. Answer yes only for a VM dedicated to agents."
read -r "?Give agents full access? [Y/n] " answer || answer=n
full_access=false
if [[ "${answer:l}" != n* ]]; then
  if "$SCRIPT_DIR/grant-agent-access.sh"; then
    full_access=true
  else
    print -u2 "Full access is incomplete. Finish it later with grant-agent-access.sh in the Octomerge Setup folder."
  fi
fi

print
launch_agent_options=()
if [[ "$full_access" == true ]]; then
  launch_agent_options+=(--after-terminal-quits)
fi
# The worker's Terminal script signs in to this environment and connects there.
if [[ "$OTHER_ENVIRONMENT" == true ]]; then
  launch_agent_options+=(--base-url "$BASE_URL")
fi
"$SCRIPT_DIR/install-worker-launch-agent.sh" "$WORKER_LABEL" "$VM_NAME" "${launch_agent_options[@]}"

touch "$STATE_DIR/bootstrap-complete"
chmod 600 "$STATE_DIR/bootstrap-complete"
print
if [[ "$full_access" == true ]]; then
  print "Tools installed. Quit Terminal now (Terminal > Quit Terminal, and choose Terminate if asked)."
  print "A new Terminal window then opens with the new permissions to authorize this VM in $BASE_URL and start its worker."
else
  print "Tools installed. A Terminal window is opening to authorize this VM in $BASE_URL and start its worker…"
  print "You may close this setup window."
fi

#!/bin/zsh
# Installs the command-line tools from a server's npm registry, at one of its
# CLI releases or its latest. Install Octomerge.command and Update Earlier
# Setup.command run it with Homebrew's npm on PATH.
set -euo pipefail

usage() {
  print -u2 "Usage: install-command-line-tools.sh <registry> [<cli-version>]"
  exit 2
}

(( $# >= 1 && $# <= 2 )) || usage
REGISTRY="$1"
CLI_VERSION="${2:-}"
# The patterns Install Octomerge.command checks its settings with.
ORIGIN_PATTERN='^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?(:[1-9][0-9]{0,4})?$'
CLI_VERSION_PATTERN='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-(rev\.g[0-9a-f]{40}|prod\.[1-9][0-9]*\.g[0-9a-f]{40})$'
[[ "$REGISTRY" =~ "$ORIGIN_PATTERN" ]] || usage
[[ -z "$CLI_VERSION" || "$CLI_VERSION" =~ "$CLI_VERSION_PATTERN" ]] || usage

# The server's own npm registry (npm.octomerge.dev for Octomerge) serves the
# CLIs and passes their dependencies through; a CLI release pins all three.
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

for cli_command in "${cli_commands[@]}"; do
  "$cli_command" --version >/dev/null
done

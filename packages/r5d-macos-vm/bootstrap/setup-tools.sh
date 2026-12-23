#!/bin/zsh
# Run by otti-macos-vm setup, over SSH, as the VM's account once it may use sudo without a password: installs
# Homebrew (and with it Apple's Command Line Tools), gh, node and bun, then the command-line tools (otti, otti-worker,
# otti-browser) from the server's registry. Prints `::otti-step <name>` before each part. Safe to run again.
# Usage: setup-tools.sh <registry> [<cli-version>]
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"

registry="${1:-}"
cli_version="${2:-}"
[[ -n "$registry" ]] || { print -u2 "Usage: setup-tools.sh <registry> [<cli-version>]"; exit 2; }
sudo -n true 2>/dev/null || { print -u2 "setup-tools.sh needs sudo without a password."; exit 1; }

print "::otti-step homebrew"
if [[ ! -x /opt/homebrew/bin/brew ]]; then
  # Without a person: Homebrew's installer then installs the Command Line Tools with softwareupdate.
  NONINTERACTIVE=1 /bin/bash -c "$(/usr/bin/curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
fi
eval "$(/opt/homebrew/bin/brew shellenv)"
# Homebrew's installer only suggests this; without it new Terminal windows can't find the tools.
if ! grep -qsF 'eval "$(/opt/homebrew/bin/brew shellenv' "$HOME/.zprofile"; then
  print >> "$HOME/.zprofile"
  print 'eval "$(/opt/homebrew/bin/brew shellenv zsh)"' >> "$HOME/.zprofile"
fi

print "::otti-step packages"
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_ENV_HINTS=1
brew install gh node bun
gh --version >/dev/null
node --version >/dev/null
bun --version >/dev/null

print "::otti-step clis"
if [[ -n "$cli_version" ]]; then
  "${0:A:h}/install-command-line-tools.sh" "$registry" "$cli_version"
else
  "${0:A:h}/install-command-line-tools.sh" "$registry"
fi
print "Tools installed."

#!/bin/zsh
# Run as root by otti-macos-vm setup, over SSH, right after the VM's first start with the account setup wrote into
# its disk: gives that account's files their owners, lets the account use sudo without a password, keeps macOS awake
# and sets the time zone. Safe to run again.
# Usage: setup-system.sh <account> [<time zone>]
set -euo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"

account="${1:-}"
time_zone="${2:-}"
[[ "$account" =~ '^[a-z_][a-z0-9_.-]{0,30}$' ]] || { print -u2 "Usage: setup-system.sh <account> [<time zone>]"; exit 2; }
[[ "$(id -u)" == 0 ]] || { print -u2 "setup-system.sh runs as root."; exit 2; }
id "$account" >/dev/null

# Setup wrote these from the host, where they got no owner in the VM. (System Integrity Protection keeps the local
# directory's own files, which opendirectoryd reads whatever their owner.)
for marker in /var/db/.AppleSetupDone /var/db/.AppleDiagnosticsSetupDone; do
  touch "$marker"
  chown root:wheel "$marker"
  chmod 644 "$marker"
done
chown root:wheel /etc/kcpassword
chmod 600 /etc/kcpassword
chown root:wheel /var/db/com.apple.xpc.launchd/disabled.migrated 2>/dev/null || true
# The home folder's files from the host need no change: their owner is macOS's "unknown" user, which reads as whoever
# uses them. (Changing owners under a logged-in home folder can crash the session's apps and log the account out.)

# Agents run commands that can't answer a password prompt.
rule="$(mktemp)"
trap 'rm -f "$rule"' EXIT
print -r -- "$account ALL=(ALL) NOPASSWD: ALL" > "$rule"
visudo -cqf "$rule"
install -m 0440 -o root -g wheel "$rule" /etc/sudoers.d/otti-agent

# A dialog behind a sleeping display or a lock screen can't be answered.
pmset -a sleep 0 displaysleep 0 disksleep 0 >/dev/null
sudo -u "$account" defaults -currentHost write com.apple.screensaver idleTime -int 0
sudo -u "$account" defaults -currentHost write com.apple.loginwindow MiniBuddyLaunch -bool false

if [[ -n "$time_zone" ]]; then
  systemsetup -settimezone "$time_zone" >/dev/null 2>&1 || print -u2 "Could not set the time zone $time_zone."
fi

# Tells the preboot volume (the login window before macOS starts, and Recovery) about the account.
diskutil apfs updatePreboot / >/dev/null 2>&1 || print -u2 "Could not update the preboot volume."

# The first login's assistant (MiniBuddy) may still run: quitting it would log the account out, so otti-macos-vm
# setup restarts the VM instead, after which it doesn't start again.
print "System ready for $account."

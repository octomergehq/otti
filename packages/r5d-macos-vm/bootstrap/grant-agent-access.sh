#!/bin/zsh
# Gives r5d agents full access to this VM, which should be dedicated to them.
# Agents run inside the worker's Terminal window, so Terminal receives each
# macOS permission. Safe to run again: every step sets its end state.
set -euo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"

if [[ ! "$USER" =~ '^[A-Za-z0-9_][A-Za-z0-9_.-]*$' ]]; then
  print -u2 "Unsupported account name: $USER"
  exit 2
fi

print "Agents get root access and every macOS permission in this VM, so they can"
print "read and change everything on it. macOS asks for this account's password."
sudo -v

# Agents run commands that cannot answer a password prompt.
rule="$(mktemp)"
trap 'rm -f "$rule"' EXIT
print -r -- "$USER ALL=(ALL) NOPASSWD: ALL" > "$rule"
sudo visudo -cqf "$rule"
sudo install -m 0440 -o root -g wheel "$rule" /etc/sudoers.d/r5d-agent
sudo -k
if ! sudo -n true 2>/dev/null; then
  print -u2 "Passwordless sudo did not take effect: /etc/sudoers must include /etc/sudoers.d."
  exit 1
fi
print "Passwordless sudo: on"

# The worker window opens at login, so automatic login brings it back after a
# restart. macOS needs the account password for it and for the screen lock.
password=""
for attempt in 1 2 3; do
  read -rs "?Password for $USER (for automatic login and the screen lock): " password || password=""
  print
  if [[ -n "$password" ]] && dscl /Local/Default -authonly "$USER" "$password" >/dev/null 2>&1; then break; fi
  password=""
  print -u2 "That password did not match."
done
if [[ -z "$password" ]]; then
  print -u2 "Automatic login and the screen lock were not changed."
else
  if fdesetup isactive >/dev/null 2>&1; then
    print "Automatic login: unavailable while FileVault is on"
  else
    sudo sysadminctl -autologin set -userName "$USER" -password "$password"
    print "Automatic login: on"
  fi
  sysadminctl -screenLock off -password "$password"
  print "Screen lock: off"
fi
unset password

# A dialog behind a lock screen or a sleeping display cannot be answered.
sudo pmset -a sleep 0 displaysleep 0 disksleep 0
defaults -currentHost write com.apple.screensaver idleTime -int 0
print "Sleep and screen saver: off"

# A locked login keychain asks for the password in a dialog no agent sees.
security set-keychain-settings "$HOME/Library/Keychains/login.keychain-db"
print "Login keychain: never locks"

# Lists Terminal under Developer Tools so it can be switched on below.
sudo spctl developer-mode enable-terminal || print -u2 "Terminal is not listed under Developer Tools yet; add it with + below."

print
print "Now switch on Terminal in each Privacy & Security pane that opens:"
print "  - If Terminal is missing from a list, click + and choose Applications > Utilities > Terminal."
print "  - If macOS offers to quit Terminal, choose Later. Terminal restarts once at the end of setup."
for pane in \
  "Privacy_AllFiles|Full Disk Access: every file, including other apps' data" \
  "Privacy_AppBundles|App Management: updating and deleting apps" \
  "Privacy_DevTools|Developer Tools: running downloaded tools without Gatekeeper" \
  "Privacy_Accessibility|Accessibility: controlling other apps" \
  "Privacy_ScreenCapture|Screen & System Audio Recording: screenshots" \
  "Privacy_ListenEvent|Input Monitoring: reading keyboard input"; do
  open "x-apple.systempreferences:com.apple.preference.security?${pane%%|*}"
  read -r "?${pane#*|}. Switch on Terminal, then press Return: " || true
done

# AppleScript control is approved per app; ask for the common ones now.
print "Click OK when macOS asks whether Terminal may control System Events and Finder."
osascript -e 'tell application "System Events" to count processes' >/dev/null 2>&1 || true
osascript -e 'tell application "Finder" to count windows' >/dev/null 2>&1 || true

print
print "Full access is set up. Every permission applies once Terminal has restarted."

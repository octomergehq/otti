#!/bin/zsh
# Reports the privacy permissions Terminal has (Terminal is where the worker runs) in /tmp/otti-privacy.json.
# otti-macos-vm setup opens it in Terminal to check the permissions it gave; open it yourself to see them.
out=/tmp/otti-privacy.json
work="$(mktemp -d)"
full_disk_access=false
ls "/Library/Application Support/com.apple.TCC" >/dev/null 2>&1 && full_disk_access=true
others=null
if /usr/bin/swiftc -O -o "$work/check-privacy" "${0:A:h}/check-privacy.swift" >/dev/null 2>&1; then
  others="$("$work/check-privacy")"
fi
print -r -- "{\"fullDiskAccess\":$full_disk_access,\"others\":${others:-null}}" > "$out.tmp" && mv "$out.tmp" "$out"
rm -rf "$work"
print "Privacy permissions of Terminal: $(cat "$out")"
# Closes this window once its shell has exited (Terminal may script itself without asking).
( sleep 1; /usr/bin/osascript -e 'tell application "Terminal" to close (every window whose name contains "check-privacy")' ) </dev/null >/dev/null 2>&1 &!
exit 0

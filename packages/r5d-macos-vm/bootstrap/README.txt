macOS VM guest setup

After completing macOS Setup Assistant, open “Install r5d.command”. It installs
the development tools and the command-line tools (otti, otti-worker and
otti-browser), then opens a Terminal
window that authorizes this VM in your account and starts its worker, which
keeps itself up to date. The worker has a workspace, so approve the sign-in
with Full access. The same window opens at each login; keep it open while
the VM is available to agents.

A VM created for another environment than Octomerge (otti-macos-vm create
--base-url <origin> --registry <origin>) names it in the hidden file
.r5d-environment in this folder. The installer then installs the
command-line tools from that environment's registry, at the --cli-version
create was given, and the worker window signs in to that environment and
connects there.

It also asks whether to give agents full access to this VM: passwordless
sudo, automatic login, no sleep or screen lock, an unlocked login keychain, and
the Privacy & Security permissions you switch on for Terminal. Answer yes only
for a VM dedicated to agents. Run grant-agent-access.sh from this folder in
a Terminal to set that up later.

The installer is safe to run again after an interrupted step.

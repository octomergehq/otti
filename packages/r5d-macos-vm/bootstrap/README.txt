macOS VM guest setup

After completing macOS Setup Assistant, open “Install Octomerge.command”. It
installs the development tools and the command-line tools (otti, otti-worker
and otti-browser), then opens a Terminal window that authorizes this VM in
your account and starts its worker, which keeps itself up to date. The worker
has a workspace, so approve the sign-in with Full access. The same window
opens at each login; keep it open while the VM is available to agents.

A VM created for another server than Octomerge (otti-macos-vm create
--base-url <origin> --registry <origin>) names it in the hidden file
.otti-environment in this folder. The installer then installs the
command-line tools from that server's registry, at the --cli-version create
was given, and the worker window signs in to that server and connects there.

It also asks whether to give agents full access to this VM: passwordless
sudo, automatic login, no sleep or screen lock, an unlocked login keychain, and
the Privacy & Security permissions you switch on for Terminal. Answer yes only
for a VM dedicated to agents. Run grant-agent-access.sh from this folder in
a Terminal to set that up later.

The installer is safe to run again after an interrupted step.

setup-system.sh and setup-tools.sh are for a VM that otti-macos-vm setup
sets up without anyone at its screen: setup runs them over SSH. In a VM you
set up yourself, use “Install Octomerge.command” instead.
check-privacy.command shows the privacy permissions Terminal has, where the
worker runs; setup opens it to check them.

In a VM that an earlier installer set up, open “Update Earlier Setup.command”
once instead. It renames what that installer set up to the names this one
uses (its folders, the worker window's login item and the sudo rule) and,
once you stop the worker, installs the command-line tools again, has the
worker move its state and opens the worker's window again. It is safe to run
again.

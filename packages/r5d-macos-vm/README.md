# @ricsam/r5d-macos-vm

`otti-macos-vm` creates and runs macOS virtual machines on an Apple silicon Mac and sets each one up as a worker for Octomerge (https://octomerge.dev) or another server. The npm package holds the CLI and the guest setup scripts, but no Apple software and no prebuilt VM image. The CLI downloads a signed and notarized native runner, the Otti macOS VM app (`OttiMacOSVM.app`), from `downloads.octomerge.dev`, and the runner downloads the current compatible macOS restore image directly from Apple and installs it locally. Versions released before Octomerge moved from r5d.dev to octomerge.dev download the runner from `downloads.r5d.dev`, which serves the same files.

This is the working package behind `otti-macos-vm`. People install its front door, `@octomerge/otti-macos-vm`, whose `otti-macos-vm` command runs this package at exactly the same version. This package's own command, `r5d-macos-vm`, does the same; installs from before the front door use it, and both manage the same VMs.

## Requirements

- An Apple silicon Mac running macOS 14 or newer.
- Node.js 18 or newer.
- Free disk space for the restore image and the VM disk: `create` needs at least 25 GiB available, and `doctor` warns below 40 GiB. The default VM disk (128 GiB) is sparse, but installing macOS still uses tens of gigabytes.
- Internet access to Apple, `downloads.octomerge.dev`, and the server and npm registry the VM's worker uses (octomerge.dev and npm.octomerge.dev by default). The guest installer also downloads Homebrew and its packages.

No Xcode, Apple Developer account or prebuilt macOS image is needed on the host Mac.

## Install

The package comes from Octomerge's npm registry, npm.octomerge.dev:

```bash
npm install -g @octomerge/otti-macos-vm --registry https://npm.octomerge.dev
otti-macos-vm doctor
```

To run a command without a global install:

```bash
npx --registry https://npm.octomerge.dev @octomerge/otti-macos-vm doctor
```

## Create a VM and connect its worker

```bash
otti-macos-vm create
```

This creates the VM `otti-macos` with the worker label `macos-vm` and opens it in its own window. To choose the name, the label and the resources:

```bash
otti-macos-vm create build-mac \
  --worker-label build-mac \
  --cpus 4 \
  --memory-bytes 8589934592 \
  --disk-bytes 85899345920
```

Then, in the VM:

1. Complete macOS Setup Assistant.
2. Double-click `/Volumes/My Shared Files/Octomerge Setup/Install Octomerge.command`. It installs Apple's Command Line Tools, Homebrew, `gh`, Node.js, Bun and the CLIs (`otti`, `otti-worker` and `otti-browser`), asks whether to give agents full access to the VM (below), and opens the worker's Terminal window.
3. Sign in. The window runs `otti auth login --access full` and shows a code to approve in a browser. The VM's worker has a workspace, which takes Full access, so approve that. One sign-in serves otti, the worker and the browser: a saved sign-in that already has Full access is used as it is, and one with less gets Full access added in place, after approval.
4. The window then runs `otti-worker start --label <label> --auto-update`, so the worker installs each release by itself. Keep the window open while the VM is available to agents. It opens again at each login to the VM, and when the worker stops, pressing Return in it starts the worker again (after a new sign-in, if the server refused the saved one).

### Full access for agents

The installer offers to give agents full access to a VM dedicated to them, with `grant-agent-access.sh` from the same folder:

- passwordless `sudo`;
- automatic login, so the worker window comes back after a restart (macOS doesn't allow it while FileVault is on);
- no sleep, screen saver or screen lock, and a login keychain that never locks, so no dialog waits where no agent sees it;
- the Privacy & Security permissions a person switches on for Terminal: Full Disk Access, App Management, Developer Tools, Accessibility, Screen & System Audio Recording and Input Monitoring. macOS also asks whether Terminal may control System Events and Finder.

Agents can then read and change everything in the VM, so answer yes only for a VM dedicated to them. If you do, quit Terminal when the installer says so: the worker window then opens in a new Terminal that has the new permissions. To set this up later, run `grant-agent-access.sh` from a Terminal in the VM.

### Another server

By default the VM serves Octomerge: the guest installs the latest CLIs from npm.octomerge.dev and signs in to https://octomerge.dev. To set its worker up for another server, such as a self-hosted installation, name the server when you create the VM:

- `--base-url <origin>`: the server's address, an https origin without a path, query, fragment or credentials, such as `https://octomerge.example.com`.
- `--registry <origin>`: its npm registry, also an https origin. Give `--base-url` and `--registry` together: a server's registry serves only its own CLIs.
- `--cli-version <version>`: the release of `@octomerge/otti`, `@octomerge/otti-worker` and `@octomerge/otti-browser` to install, as the server's registry publishes it: `<x.y.z>-rev.g<commit>` or `<x.y.z>-prod.<serial>.g<commit>`, with the full 40-character commit hash. Without it the guest installs the registry's `latest`. It needs `--base-url` and `--registry`.

For example:

```bash
otti-macos-vm create example-laptop --worker-label example-laptop \
  --base-url https://octomerge.example.com \
  --registry https://npm.octomerge.example.com \
  --cli-version 0.0.195-rev.g0123456789abcdef0123456789abcdef01234567
```

`create` checks the values, copies the guest setup (`bootstrap/`, or the `--bootstrap-dir` given) into a private temporary directory, adds the hidden file `.otti-environment` with the checked values to the copy, and hands that copy to the native runner, which copies it into the VM's `Octomerge Setup` folder. It removes the temporary copy once the native runner has exited; after a create that starts the VM, that is when the VM's window closes. In the VM, `Install Octomerge.command` reads `.otti-environment`, checks every value again and stops if one is invalid, then:

- checks that the server answers;
- installs the three CLIs from the server's registry, pinned to `--cli-version` when given;
- writes the worker's Terminal script with `--base-url <origin>` on both commands, `otti auth login --access full … --base-url <origin>` and `otti-worker start --label <label> --base-url <origin> --auto-update`, so the VM's sign-in is saved for that server, and its worker connects there and updates from there.

A VM keeps the server it was created for; for another server, create another VM. To rerun an interrupted create, give it the same options.

## Commands

```text
otti-macos-vm doctor [--json]                 Check the host and its virtualization support
otti-macos-vm create [name] [options]         Download macOS from Apple and create a VM
otti-macos-vm list [--json]                   List the VMs on this Mac
otti-macos-vm status [name] [--json]          Show a VM's state
otti-macos-vm start [name] [--json]           Start a VM in its window (run is an alias)
otti-macos-vm stop [name] [--force]           Ask the guest to shut down (--force stops the VM at once)
otti-macos-vm delete <name> --yes [--purge]   Move a VM to Trash, or delete it permanently
otti-macos-vm cache prune                     Remove restore images and old native runners
otti-macos-vm --version                       Show the version
```

A command without a name uses the VM `otti-macos`; `delete` needs the name. `otti-macos-vm --help` lists the commands.

VMs created by earlier versions keep their names: the default VM was `r5d-macos`, so name it in commands (`otti-macos-vm start r5d-macos`). They move to this version's storage by themselves ([VMs from earlier versions](#vms-from-earlier-versions)).

`create` takes:

- `--name <name>`, or the name as its first argument: the VM's name (default `otti-macos`), up to 63 letters, digits, dots, underscores and hyphens, starting with a letter or a digit.
- `--worker-label <label>`: the worker's label (default `macos-vm`), with the same rules.
- `--cpus <count>`: virtual CPUs (default 4, within what the restore image and the host allow).
- `--memory-bytes <bytes>`: memory (default half the host's memory, at most 8 GiB, and at least what the restore image requires).
- `--disk-bytes <bytes>`: the sparse disk's size (default 128 GiB, at least 32 GiB).
- `--ipsw <path>`: install from a local restore image instead of the latest one from Apple.
- `--keep-ipsw`: keep the downloaded restore image in the cache after the installation.
- `--no-start`: don't start the VM after the installation.
- `--base-url`, `--registry` and `--cli-version`: the server the VM's worker serves (above).

Every command takes `--json`, which prints newline-delimited progress, result and error events for automation. `--state-root <path>` (every command) and `--bootstrap-dir <path>` (`create`) are development and test overrides of the VM storage folder and the guest setup.

Without `--json`, `list` prints a table of VM names, states, worker labels and bundle paths (or `No managed VMs found.`), `status` prints the VM's name, state, bundle path and available process or installation details, and other commands print labeled details. Progress updates one terminal line in place; when output goes to a file or a pipe, progress prints at most one line per five percent.

### Environment variables

- `OTTI_BASE_URL`: the server whose error-reporting settings the CLI reads (below); https://octomerge.dev by default.
- `SENTRY_DSN`: when set, the CLI sends its error reports there instead of reading the server's settings.
- `OTTI_MACOS_VM_BOOTSTRAP`: the guest setup folder of the native runner. The CLI sets it to its own `bootstrap/` for every command and passes `--bootstrap-dir` to `create`; set it only to run the native runner on its own.

## Storage and security

- VM bundles: `~/Library/Application Support/Octomerge/macos-vms/<name>.ottivm`
- Apple restore-image cache: `~/Library/Caches/dev.octomerge.macos-vm/restore/`
- Versioned native runners: `~/Library/Caches/dev.octomerge.macos-vm/runtimes/<package-version>/`

Every npm version pins the native archive's exact HTTPS URL, SHA-256, byte length, Apple Team ID, bundle ID, arm64 architecture and macOS deployment target. Before execution, the CLI uses built-in macOS security tools to verify the checksum, Mach-O metadata, Developer ID signature, exact virtualization-only entitlement set, hardened runtime, stapled notarization ticket and Gatekeeper's notarization assessment. It does not invoke Xcode or its command-line tools. Downloads and extraction are locked and promoted into the cache atomically.

The package never distributes an IPSW, installed macOS disk, auxiliary storage, hardware model or machine identifier. Restore images come from Apple and stay in the local cache only when requested or needed for installation.

## VMs from earlier versions

Earlier versions kept VMs in `~/Library/Application Support/r5d/macos-vms` as `<name>.r5dvm`, and their caches in `~/Library/Caches/dev.r5d.macos-vm`. The first command of this version moves every VM to `~/Library/Application Support/Octomerge/macos-vms` as `<name>.ottivm`, with the restore images of the earlier cache. A move renames each VM without copying its disk, so it takes no time or space; the VMs stay on the same volume.

- A VM that an earlier version of the app runs stays where it is: close its window, and the next command moves it. Until then, commands that name it say why it hasn't moved, and `list` shows it as `not moved`.
- A VM whose name is already taken in the new folder stays too, until one of the two is renamed or deleted.
- `otti-macos-vm cache prune` also removes the earlier cache, unless an earlier version of the app runs from it.

A moved VM's setup folder becomes this version's, `Octomerge Setup`, with the VM's worker label and the server it was created for. In a VM whose installer hasn't run yet, open `Install Octomerge.command` from it as in a new VM. In a VM whose installer ran, open `Update Earlier Setup.command` once instead: it renames what the earlier installer set up in the VM (its folders in `~/Library`, the worker window's login item and the sudo rule), and once you stop the worker, installs the CLIs again, has the worker move its state with `otti-worker move --to ~/.local/share/otti` and opens the worker's window again. It is safe to run again; `Install Octomerge.command` points to it in such a VM.

## Error reports

A command other than `--help` and `--version` first reads the error-reporting settings that the server publishes (https://octomerge.dev, or `OTTI_BASE_URL`). When they turn reporting on, a failed command sends a sanitized error report, without personal data, to the error tracking they name. Reading them waits at most 1.5 seconds and never stops a command; a server that publishes none, or doesn't answer, leaves reporting off.

## Updating and removing

Run the install command again to update the CLI. Each version uses its own native runner, which it downloads on first use. An update keeps every VM as it is, apart from the move of VMs from earlier versions (above). In the VM, the worker updates itself (`--auto-update`).

`npm uninstall -g @octomerge/otti-macos-vm` removes only the CLI. For complete removal, revoke the VM's worker credential on its server (Settings → CLI & API → Authorized devices), delete or purge each VM, run `otti-macos-vm cache prune`, and then uninstall the npm package. The cache folder, `~/Library/Caches/dev.octomerge.macos-vm/`, can be removed by hand once the CLI is uninstalled; npm lifecycle scripts never remove VM bundles.

## Troubleshooting

- Run `otti-macos-vm doctor --json` for machine-readable host and Virtualization.framework diagnostics.
- A checksum, signature, Team ID, entitlement or notarization error is treated as unsafe. Reinstall the npm package and retry; do not bypass the check.
- If an install was interrupted, rerun `create` with the same name. After acquiring the per-VM lock, the CLI moves incomplete staging data to Trash, rebuilds it from scratch and reuses the resumable restore-image cache.
- Clipboard sharing is not required to authorize the VM; approve the code shown in the guest Terminal.
- If the worker stops with `pty_native_helper_*`, the rest of that line names the file or directory to fix.

Use of macOS virtual machines is subject to Apple's software license terms. This tool is intended for eligible local use on Apple-branded hardware; it does not grant rights to host or relay macOS environments as a service.

## License

MIT License; see [LICENSE](LICENSE). The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.

The Otti macOS VM app runs Apple's macOS under Apple's license terms. It includes no Apple software: macOS is
installed from Apple's own restore images. Apple and macOS are trademarks of Apple Inc., which isn't affiliated
with Octomerge.

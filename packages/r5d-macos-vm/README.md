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

## Set up a VM without anyone at its screen

```bash
otti-macos-vm setup
```

`setup` takes an Apple silicon Mac from nothing to a running VM whose worker is signed in, without anyone at the VM's screen. Run it again after an interruption: it goes on where it stopped. It works through these steps, printing each one (with `--json`, as events for automation; [below](#setup-events)):

1. **Check this Mac** (as `doctor`).
2. **Download and install macOS** in a new VM, as `create --no-start` does, with the same options (`--cpus`, `--memory-bytes`, `--disk-bytes`, `--ipsw`, `--keep-ipsw`, `--worker-label`, `--base-url`, `--registry`, `--cli-version`).
3. **Start macOS once**, so that it writes its first-boot state, and stop it once it has a network address.
4. **Create the account.** With the VM stopped, the runner writes into the VM's disk an administrator account (`otti`, full name `Otti`; `--account` and `--full-name` choose others), plus:
   - automatic login;
   - Setup Assistant marked done, for the account's first login too, with no Apple Account and no FileVault (it would stop the automatic login), and analytics off;
   - no sleep or screen saver, and macOS updates downloaded but not installed by themselves;
   - logins that open the worker's window and none of the apps and windows that were open before;
   - Remote Login (SSH) switched on;
   - the privacy permissions of Terminal, where the worker runs: Full Disk Access, Accessibility, Screen & System Audio Recording, Input Monitoring, App Management and Developer Tools.

   The account's password is generated, 24 letters and digits, and kept in this Mac's login keychain (service `dev.octomerge.macos-vm`). `otti-macos-vm password [name]` prints it.
5. **Start the VM** in its window, where it logs in by itself.
6. **Prepare macOS.** Setup connects to the VM over SSH with the password, then:
   - gives the account `sudo` without a password;
   - sets this Mac's time zone;
   - installs this Mac's own SSH key for the VM (kept in the VM's folder);
   - switches off password logins over SSH, so only this Mac's key gets in.

   Remote Login stays on afterwards, reachable only from this Mac (the VM is on its own NAT network), so the VM can be shut down, updated and repaired without its screen. Should macOS ask its first-login questions all the same, setup answers them with the [KVM](#the-kvm-a-vms-screen-keyboard-and-pointer) and its text recognition.
7. **Install the tools** over SSH: Apple's Command Line Tools and Homebrew, then `gh`, Node.js, Bun and the CLIs (`otti`, `otti-worker`, `otti-browser`), from the server's registry.
8. **Check the privacy permissions.** Setup opens `check-privacy.command` in Terminal in the VM, which reports what Terminal may do. If macOS didn't keep a permission that setup wrote into the disk, setup switches it on in System Settings → Privacy & Security with the [KVM](#the-kvm-a-vms-screen-keyboard-and-pointer), as a person would: it adds Terminal to the permission's list, answers the questions macOS asks, types the account's password, then quits Terminal and checks again. A permission still missing after that is a warning, so you can switch it on yourself.
9. **Sign the worker in.** The VM's sign-in shows a code: approve it with Full access in a browser, as for `auth login`. Otti Desktop approves the sign-in of a VM it set up by itself.
10. **Start the worker** in a Terminal window in the VM, which opens again at each login, as after `Install Octomerge.command`.

`setup` sets up only a VM it creates, or one it started on earlier: it refuses a VM of that name made with `create`, which may have its own account. Give setup another name, or pass `--adopt` to set up that VM anyway; setup then adds the account to it, turns on its automatic login and discards its saved state.

A VM made by `setup` is for agents alone: they get `sudo`, automatic login and no screen lock, as with [full access](#full-access-for-agents). `delete --purge` removes its password from the keychain too. A VM moved to the Trash keeps it, since it can be put back.

### Setup events

With `--json`, `setup` prints one JSON object per line, each with the VM's name in `vm`:

- `{"event":"step","step":"download","state":"running","title":"Download macOS","message":"…","fraction":0.42}`: a step starts, makes progress (`fraction` from 0 to 1, when known), is `done`, is `skipped` (already done) or `failed`. The steps, in order: `check`, `download`, `install`, `first-boot`, `account`, `start`, `system`, `tools`, `permissions`, `sign-in`, `worker`.
- `{"event":"sign-in","userCode":"…","verificationUri":"…","verificationUriComplete":"…","expiresAt":"…"}`: the worker's sign-in waits for this code's approval.
- `{"event":"output","step":"tools","line":"…"}`: a line printed by a command in the VM.
- `{"event":"warning","message":"…"}`, then at the end `{"event":"result","ok":true,"account":"otti","workerLabel":"macos-vm","address":"192.168.64.2"}` or `{"event":"error","ok":false,"step":"…","message":"…"}`. An error that a program may act on has a `code`: `vm_not_made_by_setup` when the VM exists but setup didn't make it (see `--adopt` above).

## Create a VM and set it up yourself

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
otti-macos-vm setup [name] [options]          Set up a VM without anyone at its screen (above)
otti-macos-vm password [name]                 Print the password setup gave the VM's account
otti-macos-vm create [name] [options]         Download macOS from Apple and create a VM
otti-macos-vm list [--json]                   List the VMs on this Mac
otti-macos-vm status [name] [--json]          Show a VM's state
otti-macos-vm start [name] [--detach]         Start a VM in its window (run is an alias)
otti-macos-vm stop [name] [--timeout <seconds>] [--force]
                                              Shut down macOS in a VM and wait for that
otti-macos-vm delete <name> --yes [--purge]   Move a VM to Trash, or delete it permanently
otti-macos-vm kvm <action> [...]              Use a running VM's screen, keyboard and pointer (below)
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

### Starting and stopping a VM

`start` opens the VM's window and runs as long as the window does. With `--detach` the window runs in a process of its own, which outlives the command and the program that started it: `start` then ends once macOS runs in the VM, or once the window waits for this Mac to be unlocked ([below](#closing-a-vms-window)), and prints the window's process ID. A VM that runs already is fine. What the window says goes to `window.log` in the VM's folder.

A VM that can't start makes `start` fail with exit code 1, with macOS's reason: a third VM, for example, because macOS runs at most two at a time.

`stop` shuts macOS in the VM down without anyone at its screen, and ends once it has:

- **A VM that `setup` made** is shut down over SSH with this Mac's key. That ends every app in it at once, so what an app hasn't saved is lost, as with `shutdown` in a terminal.
- **Any other VM**, and one that doesn't answer on SSH, is asked with its power button, as on a Mac. `stop` then answers what macOS asks on the VM's screen, in whatever language macOS is set to, with the [KVM](#the-kvm-a-vms-screen-keyboard-and-pointer): that it should shut down, and that Terminal may end the worker's own window. At the login window it chooses Shut Down from the power menu. It answers nothing else: an app that asks to save a document, or another Terminal window in which something runs, keeps macOS running until someone has answered it in the VM.

When macOS hasn't shut down after 120 seconds (`--timeout` sets another limit), `stop` fails with exit code 1 and says why as far as macOS tells, and the VM runs on. `--force` cuts the VM's power instead: what isn't saved in it is lost.

With `--json`, `stop` prints `state` events that say what it does, then the `result` with `"state":"stopped"` and, in `via`, how the VM was shut down: `ssh`, `screen` or `force`. `"accepted":false` means that the VM wasn't running. When time ran out, its `error` event has the `code` `stop_timed_out` and says in `reason` what kept macOS from shutting down, in macOS's words where it has any. While it works, `list` and `status` say `stopping`.

### Listing VMs

`list` shows each VM's state, macOS version, CPUs, memory, disk (what the VM's folder takes of the disk's size), worker label and folder. `list` and `status` work without a network connection.

With `--json`, each entry of `vms` has:

- `name`, `workerLabel` and `path`;
- `state`: `running`, `starting`, `stopping`, `paused`, `waiting for unlock`, `saved` or `stopped`; `busy` while a command such as `create` or `delete` holds the VM; `not moved` for one that is still in an earlier version's storage;
- `kvm`: whether the running VM's window has a KVM;
- `macOS`: the version of the restore image the VM was installed from, `cpuCount`, `memoryBytes`, `diskBytes`, `diskUsedBytes` and `createdAt`;
- `setup`: `null` for a VM that `setup` didn't make, else its `account`, whether setup has `finished` and the `server` its worker serves.

### JSON output

Every command takes `--json`, which prints newline-delimited progress, result and error events for automation. `--state-root <path>` (every command) and `--bootstrap-dir <path>` (`create`) are development and test overrides of the VM storage folder and the guest setup.

Without `--json`, `list` prints a table (or `No managed VMs found.`), `status` prints the VM's name, state, bundle path and available process or installation details, and other commands print labeled details or say what they did. Progress updates one terminal line in place; when output goes to a file or a pipe, progress prints at most one line per five percent.

### The KVM: a VM's screen, keyboard and pointer

`otti-macos-vm kvm` sees and uses a running VM the way a person at its window does, through a KVM (keyboard, video, mouse) built into the native runner. It works from the first boot screen on, through macOS Setup Assistant, the login window and every dialog, with nothing installed in the guest and no permission on the Mac. It is how scripts and agents use a VM's screen (computer use):

```bash
otti-macos-vm kvm screenshot --max-width 1280          # prints the PNG's path and size
otti-macos-vm kvm click 640 410 --max-width 1280        # coordinates as the screenshot shows them
otti-macos-vm kvm type "hello world"
otti-macos-vm kvm key cmd+space
otti-macos-vm kvm key return
```

Actions:

- `screenshot [--out <file.png>|-]`: saves the screen as a PNG, by default to a new file in the temporary folder, and prints its path and size (`--out -` writes the PNG to standard output).
- `click <x> <y> [--button left|right|middle] [--count 2|3]`, `move <x> <y>`, `drag <x1> <y1> <x2> <y2> [--button …]`: the pointer.
- `scroll <x> <y> up|down|left|right [<steps>]`: scrolls what is under the point, a line of a mouse wheel (10 points) per step (default 5); `down` shows what is below. In a guest with natural scrolling turned off, up and down are swapped until a program in the VM has used its [own screen](#agents-and-the-vms-own-screen) once.
- `type <text>`, or `type --stdin` for text on standard input (for passwords and long text): types the text with the keys of a U.S. keyboard (letters, digits, punctuation, space, tab and newline), so the guest should use the U.S. or ABC layout.
- `key <combination>...`: presses keys one combination at a time, such as `return`, `escape`, `tab`, `delete` (backwards), `forwarddelete`, `up`, `pageup`, `f5`, `cmd+space`, `cmd+shift+4`, `ctrl+c` or `option+e`. Modifiers are `cmd`, `option` (or `alt`), `control` (or `ctrl`) and `shift`.
- `text [--region <x>,<y>,<width>,<height>]`: reads the text on the screen, or in a part of it, with on-device text recognition on the Mac (in English). It prints one line for each line of text, after its box (`x y width height`), from the top; with `--json`, `lines` holds each line's text, box and confidence (0 to 1). Click a line's middle to press a button by its label. The first time on each macOS version, macOS prepares its text recognition for this Mac, which takes up to a minute or two; after that a read takes well under a second.

Every action takes `--name <name>` (default `otti-macos`), `--json` and `--state-root`. Coordinates are the screen's pixels from the top left. `--max-width <pixels>` and `--max-height <pixels>` scale screenshots down to fit, and make the pointer actions read coordinates in that scaled space: give every command the same values. The screen's size follows the VM's window: resizing the window changes it.

The runner reads the guest display from the framebuffer its window shows and sends input to the VM's own virtual keyboard and USB pointing device, as the window sends a person's typing and clicks. The commands reach it on its control socket, which only the VM's user can open, so nothing listens on the network. Virtualization has no public API for either, so the runner uses the framework's own input events and framebuffer view; on a macOS without them, VMs run as before, without a KVM. A VM started by an earlier version has no KVM until it is started again with this one.

### Agents and the VM's own screen

A VM's window also offers the VM its own screen, keyboard and pointer, over a socket that exists only between the two. The VM's worker uses it to let agents see the screen, click and type, with nothing else running on the Mac: the window may be behind others, and the Mac may be locked.

- The window puts the program for it into the VM's shared folder, `/Volumes/My Shared Files/Octomerge Screen`, where the worker finds it.
- Any program in the VM can use it, and has with it what a person at the window has. It reaches only this VM's screen: no file of the Mac, no other VM, and nothing that stops or changes the VM.
- In a VM that `setup` made, a program can have the window type the password of the VM's account from the Mac's login keychain. The window types it where the keyboard's focus is and doesn't hand it over.
- A VM that was running or saved when this version was installed has no such socket until macOS in it has shut down and started again.

### Environment variables

- `OTTI_BASE_URL`: the server whose error-reporting settings the CLI reads (below); https://octomerge.dev by default.
- `SENTRY_DSN`: when set, the CLI sends its error reports there instead of reading the server's settings.
- `OTTI_MACOS_VM_BOOTSTRAP`: the guest setup folder of the native runner. The CLI sets it to its own `bootstrap/` for every command and passes `--bootstrap-dir` to `create`; set it only to run the native runner on its own.

## Closing a VM's window

Closing a VM's window, or quitting the app, pauses the VM and saves its state in the VM's folder, and the next `start` resumes macOS in the VM where it was. `list` and `status` show such a VM as `saved`. Shutting down macOS in the VM, or `otti-macos-vm stop`, leaves no saved state, and the next `start` starts macOS up.

- macOS can read a VM's saved state only while the Mac is unlocked. A VM started while the Mac is locked waits, says so in its window and in the output of `start`, and resumes once the Mac is unlocked. Meanwhile `status` shows it as `waiting for unlock`, `kvm` commands say that it waits, and closing its window or `otti-macos-vm stop` keeps the saved state.
- A saved state that can't be restored, for example after macOS or the app was updated, is deleted, and macOS in the VM starts up again, as after a power cut. The window and the output of `start` say why.
- When the state can't be saved, for example because the disk is full, the window says why and offers to shut down macOS in the VM instead, or to keep it running.
- Shut Down in that message asks macOS in the VM to shut down: in a session macOS asks to confirm it, and at its login window it ignores the request, so shut it down there. Until it has shut down, or for 90 seconds, the line above the display says so. [`otti-macos-vm stop`](#starting-and-stopping-a-vm) needs no one in the VM.

Versions before 0.0.200 gave a VM a new network address at every start, so a state they saved never restored. A VM whose state such a version saved starts up again once, and resumes from then on. To avoid that, shut down macOS in the VM before you update.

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

A command other than `list`, `status`, `--help` and `--version` first reads the error-reporting settings that the server publishes (https://octomerge.dev, or `OTTI_BASE_URL`). When they turn reporting on, a failed command sends a sanitized error report, without personal data, to the error tracking they name. Reading them waits at most 1.5 seconds and never stops a command; a server that publishes none, or doesn't answer, leaves reporting off.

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

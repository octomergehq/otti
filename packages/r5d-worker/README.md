# r5d-worker

The Octomerge worker: a Bun CLI that connects a machine to an Octomerge server as a worker, which runs agents'
commands, file tools and terminals and holds the account's workspace, or as a remote (`start --remote`), which runs
them without a workspace. A separate keeper process owns the shells and terminals, so they keep running across the
worker's update restarts ([runtime](src/runtime/README.md)).

This is the worker's working package, `@ricsam/r5d-worker`. People install its front door,
`@octomerge/otti-worker`, whose `otti-worker` command starts this package at the same version; an install from
before the front doors runs this package's own command, `r5d-worker`.

The published worker contains its own exact-version CLI, `@ricsam/r5dctl` (`otti`). A worker resolves that CLI
before the host `PATH`, verifies its package boundary, and gives it to agents' shells as `otti` through a private
wrapper. Each worker stays bound to one server origin and installation, so workers for different servers on one
machine never pick up another server's CLI or credentials.

## Requirements

- **Bun 1.4 or newer.** On an older Bun the worker's start fails and names its Bun
  ([`bun-version.ts`](src/personal/bun-version.ts)).
- **Node.js 18 or newer, with npm.** Node runs the command's launcher, otti and the terminals; npm installs automatic
  updates.
- **Git 2.42 or newer as `/usr/bin/git`**, on Windows [Git for Windows](https://gitforwindows.org), wherever it is
  installed. An older Git still runs the worker, which then warns that it does not handle tracked files over 128 MiB or
  Git LFS pointers ([`git-version.ts`](src/runtime/workspace/git-version.ts)).
- Optionally Docker: run the worker as a user who can use it (on Linux, a member of the `docker` group), so agents
  can build and run containers. That access amounts to root on the machine.

## Install, sign in and start

Install the worker and otti with Bun from Octomerge's npm registry, npm.octomerge.dev, then sign in and start it:

```sh
bun install --global --backend=copyfile --exact @octomerge/otti-worker @octomerge/otti --registry https://npm.octomerge.dev
otti-worker auth
otti-worker start --label my-worker
```

- The install gets the release npm's `latest` names, and the worker updates itself to its server's release from
  there. `--exact` makes Bun keep exactly the release it installed, so a later `bun update --global` cannot resolve a
  range to a prerelease build; update with the install command instead. Settings → Workers shows these commands, with
  the exact version when the server runs another release than npm's `latest`.
- `--backend=copyfile` copies the package files: by default Bun's global install hard-links them from its cache, and
  the worker refuses to run from hard-linked files.
- Bun puts the commands in `~/.bun/bin` (`bun pm bin -g`), which Bun's installer puts on `PATH` and a Bun from
  Homebrew or npm doesn't: add it to `PATH` if `otti-worker` isn't found.
- The package's bin is a Node launcher: npm starts it with Node, and it runs `dist/mjs/main.mjs`, the worker's entry,
  with Bun (from `PATH`, else `~/.bun/bin`), or says how to install Bun and exits with 127.
- The packages hold all the third-party code they run, at the versions the release was built and tested with:
  `THIRD-PARTY-LICENSES.txt` in each names it.

The guides at [docs.octomerge.dev](https://docs.octomerge.dev/get-started/add-worker) walk through connecting a worker,
[running it as a service](https://docs.octomerge.dev/get-started/worker-service), [connecting a
remote](https://docs.octomerge.dev/get-started/add-remote) and [Windows](https://docs.octomerge.dev/get-started/windows-worker).

## Signing in

`otti-worker auth` (`auth login`) approves a device code in the browser and saves one account credential: the same
sign-in as `otti auth login` and `otti-browser auth login`, shared by all three on the machine.

- It asks for Full access, which a worker with a workspace needs. `--remote` asks for Remote, enough for
  `start --remote`; `--remote --secrets` for Remote with secrets; `--access <list>` for something else (`browser`,
  `remote`, `remote:secrets`, `r5dctl`, `r5dctl:read`, `full`). The person approving may change it.
- When the saved sign-in already allows what is asked, `auth login` says so and stops; when it allows less, approving
  adds the access to it in place, so the browser and `otti` there keep working.
- `--pair <token>`, which the sign-in command in Settings → Workers and the onboarding carries, approves the sign-in
  on that page, where you pick the code the command prints; it opens no browser.
- `auth --enroll <token>` signs the machine in with a one-time enrollment token from Settings → Workers or the
  onboarding instead: for the one worker label it was made for, with no approval.
- `auth start` and `auth finish [requestId]` split the approval into two non-blocking steps, for SSH and scripts.
- `auth status` shows whose sign-in the machine holds and what it allows; `auth logout` revokes it, for the browser
  and `otti` there too.

When the server refuses the worker's credential (revoked, or without the access the start needs), the worker names
the sign-in, says what is missing and how to add it, and stops; start it again afterwards.

For another server, sign in and start with its `--base-url ORIGIN`: the configuration keeps that sign-in beside the
machine's sign-ins to other servers, so workers and browsers for several servers run side by side. `--config FILE`
on both keeps it in a file of its own instead.

## `start`

```sh
otti-worker start --label <label> [--root <dir>] [--base-url <url>] [--config <file>] [--token <credential>]
  [--initial-sync merge|reset] [--shell bash|zsh|sh|pwsh|powershell|cmd|<path>] [--description <text>]
  [--auto-update|--no-auto-update] [--keep-awake|--no-keep-awake] [--archive-workspace-lock]
otti-worker start --remote --label <label> [--cwd <dir>] [the same options except --initial-sync and --archive-workspace-lock]
```

- `--label` names the worker in the account.
- `--initial-sync` says what the start does with changes made in the checkouts while the worker was stopped: `merge`
  (the default) merges them with the server's copy; `reset` deletes every project checkout and copies it afresh from
  the server, so unpublished changes and ignored files such as `node_modules/` and `.env` are deleted, with no backup.
- Terminals and agents' commands run in your login shell when it is bash or zsh (otherwise bash, then sh); `--shell`
  chooses another. On Windows they run in Git Bash; `--shell pwsh`, `powershell` or `cmd` runs them in PowerShell 7,
  Windows PowerShell or cmd instead ([Windows](#windows)).
- `--description` says what the machine is for, in one line of at most 200 characters; agents read it when they
  choose a worker. The server keeps it.
- `--no-keep-awake` lets the computer go to sleep by itself while agents work on it, and `--keep-awake` turns that back
  ([Staying awake](#staying-awake)).
- `--archive-workspace-lock` moves aside a workspace lock that cannot tell whether the process that took it still
  runs (one an older release left), where nobody can answer the question a terminal would get (systemd, a
  container).

| Variable | Meaning |
| --- | --- |
| `OTTI_BASE_URL` | the server, when neither `--base-url` nor the `--config` file names one |
| `OTTI_TOKEN` | the credential, when neither `--token` nor the `--config` file's sign-in for that server is set |
| `OTTI_WORKER_ROOT` | where the worker's state lives without `--root`; the default is `~/.local/share/otti` |
| `OTTI_LOG_TIMESTAMPS` | `on` stamps every log line with its time, `off` none (see below) |
| `OTTI_COMPUTER_PROGRAM` | the program the worker reaches a screen through, for development (see [The screen of a macOS VM](#the-screen-of-a-macos-vm)) |

A named `--config` ignores the `OTTI_*` variables, and a saved or inherited credential is only sent to the server it
was issued for. The default configuration is `~/.config/otti/config.json`. A root inside another worker's
root or an agent's workspace is refused, and so is a start that sets only `R5D_WORKER_ROOT`, the variable's earlier
name: rename it.

**Exit codes:** 78 for a missing or refused credential, a setting only the person starting it can change, a Bun older
than 1.4 (once it said which Bun it found and how to upgrade it), and a shutdown or removal from the account; 79 when the person
starting it kept a workspace lock its start asked about; 127 from the launcher when there is no Bun; 1 for every
other failure. A service manager can leave the worker stopped on 78 until someone signs in again
(`RestartPreventExitStatus=78`).

## Where the worker keeps its state

A worker keeps its state in its root (`--root`, else `OTTI_WORKER_ROOT`, else `~/.local/share/otti`), in
`personal/<key>`, where the key is a hash of the server and the label: its identity, its update store, the keeper's
files, the ledger of its command output's upload (`command-output.sqlite`, below) and, for each installation of the
server, its workspace (`workspace/<installation>`, which agents' shells get as `OTTI_ROOT`) and the authority's
repositories (`workspace-authority/<installation>`). A root is used at its real path, so a root that is a symbolic
link works.

On Windows the keeper's socket is in the root too (`personal\<key>.sock`), unless its path would be longer than the
107 bytes Windows takes for one, as in a profile folder with a long name: then it is in a folder of your account's own
in `%ProgramData%` (`otti-<16 hex digits>`), which only your account, SYSTEM and Administrators can open. Only the
socket goes there, while the keeper runs; the state stays in the root.

`otti-worker move --to <dir>` moves a stopped worker's root, with everything in it, to another directory on the same
file system and mount, and the worker keeps its identity and workspace there:

- it leaves a link at each old name, so absolute paths that name the old place still resolve;
- it repairs and checks the worker's records of its own paths (each checkout's `.git` file, for example);
- `<dir>` may be another worker root of yours: the root's entries and the state of each of its workers move into it,
  with a link at each old name, and a name already there is refused; a worker started with `--root <the old root>`
  follows the link at its state and runs on `<dir>`. So a merge waits until every worker launcher installed on the
  machine, and the release each merged state's automatic updates selected, follow those links: an earlier one, started
  with `--root <the old root>`, would stop at them. The refusal says what to install, or to let the worker update;
- it prints the lines of this machine's systemd units and LaunchAgents that name an old path, with what each becomes.

A machine set up by an earlier release keeps its state under earlier names: the worker root `~/.local/share/r5d`, the
sign-in `~/.config/r5d/r5dctl/config.json` and the browser's state in `~/.r5d/personal-browser`. The same command moves
them all to the current ones (`~/.local/share/otti`, `~/.config/otti/config.json`, `~/.local/share/otti-browser`):
install the CLIs again, stop every client of the machine (its workers, remotes and browsers, the Chrome each browser
opened, which Ctrl+C on a browser leaves open, otti and the desktop app), run `otti-worker move --to ~/.local/share/otti`,
and start them again. It refuses, changing nothing, and names everything in the way at once: a client that runs (each
Chrome with its PID), a launcher installed on the machine from a release that doesn't know the current paths (with
what to install), a worker's state whose release would refuse the moved state, and a browser's whose release would
find no sign-in. A leftover state, of a server that is gone or a client you no longer use, comes with the `mv` that
sets it aside.

Keep the services from starting until the move is done and they name the new paths (`systemctl disable --now <unit>`,
enabled again afterwards). `--dry-run` shows what the move would do, a move that stopped part way is finished by
running it again, and `--to <the old path>` moves everything back where the move left its links (a path with an
earlier name where no move left links is refused, so a merge's move back run again is refused when the root it went
back to has an earlier name; to a root with the current names it would be a new merge, so read the dry run).
`otti-worker move --help` gives its exit codes. A
start repairs those records too, for a root moved by hand.

## Remotes

`otti-worker start --remote --label <label> [--cwd <dir>]` connects a machine as a remote: the same keeper,
registration, updates and terminal stream, but no workspace. Agents run commands and file tools there with their
`worker` parameter while the conversation stays on its worker; the Shell page opens terminals there. Commands,
terminals and relative paths start in `--cwd`, else the home directory. `otti ps` lists, inspects, stops and releases
its commands and terminals as a worker's.

What its shells and terminals receive follows its sign-in: with Full access, what a worker's get; with Remote with
secrets (`auth --remote --secrets`), your account and project environment, secret files, GitHub token, git keys and
identity, but not the agent credential; with Remote alone, none of them (restricted). Its start says which it is. On
a machine you do not trust, sign in with `--remote` and approve Remote only.

## Windows

Workers and remotes run natively on Windows 10 (1809 or newer) and 11, on x64. Install
[Git for Windows](https://gitforwindows.org) first: commands and terminals run in its Git Bash unless `--shell` names
`pwsh`, `powershell` or `cmd`, and a worker with a workspace keeps its checkouts with its Git
([`git-program.ts`](src/runtime/workspace/git-program.ts)).

Where Windows can't hold a file as the other workers have it, the worker does what Git for Windows does, so
`git status` in its checkouts stays clean
([`disk-rules.ts`](src/runtime/workspace/sync/disk-rules.ts)):

- **Executable files.** Windows has no such mark. A file keeps the one the other workers know;
  `git add --chmod=+x <file>` sets it. A new script that is committed from Git Bash is an ordinary file until then.
- **Symbolic links** are small text files that hold their target.
- **Line endings** stay as they are: each project's own Git configuration turns `core.autocrlf` off.
- **Names Windows can't hold** (`a:b`, `nul`, a dot at the end) stay with your other workers: this one never writes,
  deletes or publishes them. A branch or project of such a name has no checkout on it.
- **A file that another program keeps open** is synchronized once that program closes it, and the folder of a renamed
  project moves once no terminal or editor works in it. `otti workspace status` names what waits.

Git for Windows takes at most 220 characters for the path of a checkout's Git folder, so a `--root` with a long path is
refused at the start. The default root fits; on another disk choose a short one, such as `D:\otti`.

## Staying awake

While agents work on it, the worker keeps the computer from going to sleep by itself, on battery too: while one of
their commands or terminals runs, a dev server included, and while a chat on the worker is in the middle of a step (for
a remote, a chat that used it in the last 10 minutes). A chat that only waits, for you, another agent or a time, doesn't
count. Half a minute after the work ended the computer may sleep again, and at once when the worker stops or crashes.
The screen may turn off. Closing a laptop's lid, or choosing Sleep, still puts the computer to sleep.

It is on by default. Its switch, **Keep awake while agents work**, is in the worker's settings (Settings → Workers), and
`--no-keep-awake` and `otti account workers set <label> --keep-awake off` turn it off too. It is one setting of the
computer, saved in `~/.local/share/otti-computer/settings.json`, which its browser and Octomerge Connect share.

The worker asks the system for it: `caffeinate` on macOS; a power request on Windows, also for a worker in WSL; the
desktop session on Linux with GNOME, KDE Plasma, Xfce, Cinnamon, MATE or Budgie. `pmset -g assertions` on macOS and
`powercfg /requests` on Windows show it. A server or a container doesn't go to sleep by itself: there the worker does
nothing, and its settings show no switch ([`keep-awake.ts`](../r5d-api/src/keep-awake.ts)).

## Agents' command output

While the server keeps agents' command output (it says so in every poll answer), a worker or remote uploads the
output of each agent's command once the command ended, with its exit and what the command lists show of it; from then
on the server answers every read of it, also while the worker is offline. A day after the server stored it, and once
it confirmed that it still holds it, the worker deletes its own copy and its record of the command. A person's own
terminals are not uploaded: their output is deleted from the worker 7 days after they ended. Output the server refused
stays. The upload's progress is in `command-output.sqlite` in the worker's state directory, so a stop or an update
loses none of it ([runtime](src/runtime/README.md#agents-command-output-kept-by-the-server)).

## Files of deleted conversations

A conversation's uploads, screenshots, downloads and reports are in its own folder on the worker or remote,
`$OTTI_ROOT/artifacts/<session id>`. Deleting the conversation deletes that folder too: at once on a connected machine,
on the others when they next connect, and so for conversations that were deleted before the worker did this. Archiving
a conversation keeps its folder.

- The worker names the conversations it has a folder of, and the server answers which of them are deleted. It asks when
  it starts, after a conversation was deleted, and every 6 hours, and keeps no record: a deletion that was cut off is
  found again ([`src/personal/deleted-sessions.ts`](src/personal/deleted-sessions.ts)).
- It deletes only a folder it listed there itself and that the server's answer names, and nothing outside it: a link is
  deleted, never followed, and a folder in which something is mounted stays whole.
- A folder of a conversation the server doesn't know stays, and the log names it. So does what the worker may not
  delete, such as a file a container wrote as root: the log says why, and it is tried again.

## The life vest

`otti-worker start` runs the worker under its life vest: the process you start runs `start` again as its child, the
worker, and revives it where nobody watches it.

- It resumes a worker that a signal stopped (even `kill -STOP -1`, which stops every process of the user: on Linux a
  kernel timer resumes the life vest itself), with the other processes of the user the same stop froze.
- It starts the worker again when it exits or hangs (its heartbeat stops; a hung worker is stopped, and killed after
  2 minutes).
- It updates with the worker.
- Ctrl+C, SIGTERM or a hangup stop both and end the commands and terminals the worker runs, also when the worker is
  down just then and waits to be started again. A sign-in the server refuses ends both with exit code 78.

Its code is in [`src/life-vest/`](src/life-vest/).

## When memory runs out

A machine that runs out of memory can stand still for as long as whatever uses it goes on. So the worker watches it, and
before that happens ends the agent's command that uses the most, with everything it started. The other commands go on.

- The command's output ends with why: how much memory was left and how much the command used. Its agent is told too, also
  when its turn had ended.
- The worker acts when under 5% of the memory is left (at most 1 GB) and it won't recover by itself: swap is running out
  too, or programs already wait for memory. On Linux it also acts when under 10% is left and the machine stands still,
  because all its programs wait for memory. On macOS it goes by the system's own memory pressure. In a container with a
  memory limit it goes by that limit, which the kernel would answer by ending the worker too.
- Terminals are never ended, and nothing outside the worker is, such as containers or your own programs. When the
  agents' commands use too little for it to help, none is ended.
- While less than 10% is free, the results of agents' commands say so.

Its code is in [`src/runtime/memory-guard.ts`](src/runtime/memory-guard.ts).

## Logs

Each line the processes of `start` write (the launchers, the life vest, the worker and its keeper) starts with its
time, UTC in ISO 8601 (`2026-11-07T17:00:00.123Z [otti-worker] …`), wherever the output goes: a terminal, or a file
such as launchd's `StandardOutPath`. A stream whose log records the time itself gets none, so no line carries two:
the one systemd's `JOURNAL_STREAM` names (its device and inode, not just the variable, which agents' commands
inherit), and a pipe in a container (Kubernetes' environment, `/.dockerenv`, `/run/.containerenv`), the container's
log. `OTTI_LOG_TIMESTAMPS=on` stamps every line, `off` none ([`src/log-timestamps.ts`](src/log-timestamps.ts)).

## Updates

Workers update themselves by default. Authenticated polls check the server's exact release once a minute; npm installs
verified packages into private version directories, from the npm registry the server names (npm.octomerge.dev for
Octomerge; a server that names none leaves the worker on registry.npmjs.org, which gets no new releases). The packages
hold everything they need, and npm installs them offline, so an update takes nobody else's package.

An update needs about 200 MB free on the worker's disk; with less, or while the disk is full, it waits.

Once an update is ready the worker holds new shells, terminals and workspace operations back, finishes the workspace
operations already running, and restarts into the update; a switch that cannot happen within 9 minutes is given up
and tried again later. Running shells and terminals belong to the keeper process and move to the updated worker;
read-only traffic never delays the switch. The new worker brings its matching `otti`. Global packages stay intact.

`--no-auto-update` saves an opt-out for the selected origin, label and state root, and `--auto-update` saves an
opt-in that replaces it. A worker run from source keeps updates off unless started with `--auto-update`.

## Tools

The worker reports its tools: the version of the `git`, `node` and `bun` that agents' commands run, and whether
`docker version` answers for its user (with the engine's version, or why not: no permission on the socket, no daemon
running, no answer within 5 s, another error), so Settings → Workers, the onboarding and the account instructions it
drafts say which worker has what. The check runs in the background when the worker starts and again after a reconnect
(at most every 5 minutes), each probe in its own process group, killed after 5 s
([`src/personal/tools.ts`](src/personal/tools.ts)).

## Where agents find programs

Agents' commands and terminals look for programs where your own terminal does, after the worker's own folder with
`otti`: what Homebrew, Bun, nvm or your own startup files add to your `PATH`, agents find too. The worker asks your
login shell (`$SHELL`, or the one your account is set up with: zsh, bash, fish and others) once, when it starts: it
runs the shell as a new terminal window does, with its startup files, and reads the `PATH` it ends up with. A change
to these files counts from the worker's next start.

- The worker starts and connects without waiting for your shell. A command that starts within the worker's first 5
  seconds waits for the answer that long at most, and a shell that takes longer than a minute, ends early or prints
  more than 16 MB is given up on.
- Only the `PATH` is taken over. Your startup files' other variables stay with the shell, and what they print is
  neither kept nor logged.
- After your shell's folders come those of the worker's own `PATH` that it lacks, such as a container's or a service's.
  Relative entries, such as `./node_modules/.bin`, are left out.
- Until your shell answers, or when it doesn't, agents look where it said at an earlier start of the worker. The first
  time they look in the folders of the worker's own `PATH` and those the usual installers use (`/opt/homebrew/bin`,
  `~/.bun/bin`, `~/.local/bin`, `/usr/sbin` and others). The worker's log and Settings → Workers say when your shell gave
  no answer.
- `zsh` reads `/etc/zshenv` and `~/.zshenv` for each command, agents' included, so these can change the `PATH` again.
- On Windows agents' commands have the `Path` the remote started with.

The code is in [`src/personal/search-path.ts`](src/personal/search-path.ts).

## The screen of a macOS VM

A worker that runs in a macOS VM made with [`otti-macos-vm`](../r5d-macos-vm/README.md) offers the VM's
screen, keyboard and pointer to the agents of its account, which use it with their `computer` tool. It gets them from
the VM's own window: the window puts a small program into the folder it shares with the VM, and that program connects to
the window over a socket that exists only between the two. No permission in macOS is needed for it.

The worker looks for the program when it runs on macOS in a virtual machine, keeps it running, and reports the screen
while the window answers. Steps an agent asks for run once: a worker that was stopped in the middle says after its start
which of them ran. Its code is in [`src/computer/`](src/computer/).

After a pause of the VM, macOS there often doesn't find the program in the folder any more. The worker then unmounts the
folder, `/Volumes/My Shared Files`, and mounts it again with `diskutil`
([`shared-folder.ts`](src/computer/shared-folder.ts)). It leaves the folder of another app's VM alone, and never forces
an unmount.

What the VM's keyboard has no key for is pasted. When someone has taken the screen over in the web app and types, letters
with accents come by their dead keys instead, which the worker reads from macOS once for each keyboard layout
([`dead-keys.ts`](src/computer/dead-keys.ts)), and what no key types as characters without a key
([`characters.ts`](src/computer/characters.ts)). Those need the Accessibility permission, System & App Protection Override
on macOS 27, for the app the worker runs in, such as Terminal. The worker never asks for it, and pastes where it is missing.

The iOS Simulator's devices have clipboards of their own, which get the Mac's contents a moment later. So while the
Simulator is in front, a paste first waits until its `simctl` shows the text on them
([`simulator.ts`](src/computer/simulator.ts)).

An iPhone or iPad in the Simulator takes no wheel, which is how someone who has taken the screen over in the web app
scrolls. Over its screen the worker turns the wheel into a finger ([`finger.ts`](src/computer/finger.ts)). Where that
screen is, and which window takes what is typed, it works out from the places of the windows, which macOS tells any program
([`windows.ts`](src/computer/windows.ts)): that needs no permission either.

`OTTI_COMPUTER_PROGRAM` names another program that behaves the same, on any system, to develop without a VM:

- `<program> guest-screen` speaks the window's protocol on its standard input and output: one line of JSON per request
  and per answer, a picture's bytes right after its answer ([`connection.ts`](src/computer/connection.ts)).
- `<program> guest-screen --secure-input` prints whether a password field has the focus and which key types each
  character, and `<program> guest-screen --paste` puts a text on the clipboard and the old contents back
  ([`program.ts`](src/computer/program.ts)).

## Terminals

Terminals use node-pty 1.2.0-beta.18, whose prebuilt binaries cover macOS and Linux with glibc 2.28 or newer, on x64
and arm64, so no install needs build tools. Elsewhere, such as on musl (Alpine), the worker runs without terminals
and says why at start and when a terminal is opened: on musl the glibc binary would load and crash the first
terminal, so it is not used there. An update rebuilds node-pty only where its binary does not load, and never takes
terminals from a worker that has them.

## Running as a service

A service runs the installed `otti-worker start` by its full path (`~/.bun/bin/otti-worker`), with that directory and
Bun's and Node's on its `PATH`. Update CLIs in Settings → Workers installs the way the `otti-worker` on that `PATH`
was installed (Bun's or npm's global install). See [Run the worker as a
service](https://docs.octomerge.dev/get-started/worker-service).

## Shutdown and removal

A worker or remote shut down from your account while it is connected (Settings → Workers, Shut down or remove…)
publishes what it can, stops and exits with 78; it stays on your lists, disconnected, and its files stay. One removed
from your account does the same and also leaves your lists, deleting its data directory (`<root>/personal/<key>`) unless
you keep its files. A start that finds a removal unfinished finishes it instead of starting. Either way its sign-in
changes only as you choose, and nothing blocks it from connecting again: a service that restarts it whatever its exit
code (launchd's `KeepAlive`, a container's restart policy) starts it again, and it connects if its sign-in still allows
it.

## In a container

The worker image `ghcr.io/octomergehq/otti-worker:latest`, the image of npm's `latest` version, or
`ghcr.io/octomergehq/otti-worker:<version>` for a version of its own (linux/amd64 and linux/arm64), runs this package
and otti of one release with Node.js, npm, Bun and Git, as the user `otti` (uid 1000) whose home, `/home/otti`, is a
volume. It connects with a one-time enrollment token (`auth --enroll`, then `start`) under tini, so a stop reaches the
worker; give it 90 s. Settings → Workers names the image and its Helm chart
(`oci://ghcr.io/octomergehq/charts/otti-worker`) at the server's version. See [Run a worker in a
container](https://docs.octomerge.dev/get-started/worker-container); the Dockerfile, the entrypoint, the examples and
the chart are in [`container/`](container/README.md), which the npm package doesn't include.

## License

MIT License; see the LICENSE file. The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.

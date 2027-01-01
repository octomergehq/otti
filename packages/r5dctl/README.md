# @ricsam/r5dctl

`otti`, the command-line client of [Octomerge](https://octomerge.dev): sign in, manage your account, projects,
branches, workers and credentials, start, prompt and follow agent sessions, read conversations, and run shells and
commands on your workers, from a terminal or a script.

This is the CLI's working package. People install its front door, `@octomerge/otti`, whose `otti` command runs this
package at exactly the same version. An install from before the front doors runs this package's own command, `r5dctl`:
it takes the same commands and shares the same sign-in. Help, usage and messages name the command that started them;
`otti --version` prints `otti <version>` and `r5dctl --version` prints `r5dctl <version>`.

The manual's [Use otti](https://docs.octomerge.dev/cli/otti) is the long-form guide, with more examples. This README is
the reference: every command with its flags, and how the CLI connects, signs in and updates.

## Install

Octomerge's CLIs come from its own npm registry, npm.octomerge.dev:

```bash
bun install --global --backend=copyfile --exact @octomerge/otti --registry https://npm.octomerge.dev
```

It installs the current release, and running it again updates it. `--exact` keeps exactly the release it installed:
without it Bun records a range (`^<version>`), which a later `bun update --global` can resolve to a prerelease, so update
with the install command rather than `bun update`. Installing needs Bun 1.3 or newer; running needs Node.js 18 or newer.

Bun puts the command in `~/.bun/bin` (`bun pm bin -g` prints it), which a Bun installed from Homebrew or npm doesn't put
on `PATH`: add it if `otti` isn't found. npm works too:

```bash
npm install -g @octomerge/otti --registry https://npm.octomerge.dev
```

The package of that name on npmjs.com only prints the install command. Settings → CLI & API shows the install pinned to
the exact version your server runs (`@octomerge/otti@<version>`), and the sign-in command with its `--base-url`.

## Sign in

```bash
otti auth login
```

This starts a device authorization: it prints an approval link, the code it carries and a QR code, and opens the link.
Approve the matching device details in the browser; the credential is saved only then.

- `--no-open` opens no browser, for a machine without one.
- `--no-qr` prints only the link and the code.
- `--device-name <name>` labels the authorized device (the host name by default).
- `--read-only` asks for reading only, and `--access <list>` names what to ask for instead (see below).
- `--pair <token>` comes with the sign-in commands the app's pages show (adding a worker or remote, Settings → Browser,
  the onboarding): the sign-in is approved on the page that showed the command, where you pick the code the terminal
  prints, and no browser opens. It asks for what the page's command asks for, so it takes no `--access`.

Signing in authorizes the machine for every Octomerge client on it: the saved credential is one account credential,
shared by `otti`, the worker (`otti-worker start`) and the browser (`otti-browser start`). `otti-worker auth login` and
`otti-browser auth login` are the same sign-in and save the same credential. `otti-worker auth --enroll <token>` signs a
machine in for one worker label with a one-time enrollment token and no approval; `otti` takes no `--enroll`.

`otti auth status` shows whose the credential is, what it allows and where it came from. `otti auth logout` revokes it,
which signs out the worker and the browser that used it too. Every credential stays visible and revocable under
Settings → CLI & API.

### What a sign-in allows

A credential allows what the person approving the sign-in chose, and only that:

| Access | Allows | Asked for by |
| --- | --- | --- |
| Browser | `otti-browser start`, so agents can use this machine's Chrome | `otti-browser auth login` |
| Remote | `otti-worker start --remote`; a remote with Remote alone receives none of your secrets | `otti-worker auth login --remote` |
| Remote with secrets | the same, and the remote's commands get your secrets, never the agent credential: `otti` doesn't work there | `otti-worker auth login --remote --secrets` |
| Chats and projects (read only) | reading your chats, projects and settings, with `otti` or the API | `otti auth login --read-only` |
| Chats and projects | the same, and changing them, such as starting agents on any of your workers | `otti auth login` |
| Full access | everything: a worker with a workspace, managing sign-ins and API keys (new ones wait for your approval) | `otti-worker auth login` |

Each client asks for what it needs, and the approval page shows it preselected; the person approving may change it.
`--access <list>` asks for something else, comma-separated or repeated: `browser`, `remote`, `remote:secrets`, `otti`
(also `r5dctl`), `otti:read` (also `r5dctl:read`) or `full`, for example `otti auth login --access otti,browser`. It
replaces `--read-only`. Agent host access belongs to Octomerge Connect's own sign-in: `--access` refuses it.

A machine keeps one credential per server. When the saved credential for a server already allows what a sign-in there
asks for, `auth login` says so and stops. When it allows less, the sign-in sends it along, and approving adds the access
to it in place: the saved token stays, so the other clients on the machine keep working. A client refused for missing
access says which access and how to add it. Settings → CLI & API shows what each credential allows and what uses it,
and can narrow it; adding access is a sign-in on the machine that holds it.

### API keys

```bash
otti auth api-key create --name ci --output ci-key
otti auth api-key create --name dashboard --access otti:read
otti auth api-key create --name laptop --save
otti auth api-key list
otti auth api-key revoke <key-id>
```

An API key allows otti (reads and changes) unless `--access` names what it allows instead; nothing adds access to a key
later. Creating one takes a sign-in with Full access, which an agent shell's credential has, and
[the owner's approval](#the-owners-approval); Settings → CLI & API creates them too.

The key is shown once. `--output <file>` writes it, and nothing else, to a new file that only your user can read, and
prints none of it. An agent uses that to pass a key on: in a chat, a key that a command prints reads `[redacted]`.
`--save` saves the key in the configuration file, in place of the credential saved there for that server.

`auth api-key list` shows each key with what it allows and the browsers, workers and remotes that use it.

### The owner's approval

What gives lasting access to the account waits until its owner approves it in the app: a new API key, and with a script
or an agent also a computer's sign-in, a team's API key or webhook, an invitation, a team admin, and sharing a project, a
branch or another session than the agent's own. The command says where the owner decides, waits, and goes on by itself
once they approved it. An approval counts for that one request, once. Ctrl-C stops waiting, and the request stays for a
day: run the same command again after the approval, within an hour. With `--json`, these notes go to stderr.

An agent's command doesn't wait: it says where the owner decides and exits with 1. The agent's session hears of the
decision by itself, and the agent runs the same command again.

### Where the credential is saved

Credentials are saved, each as the sign-in for the server it was issued for, in `~/.config/otti/config.json`, or in the
file `--config <path>` names.

The file keeps one sign-in per server: its default server's (`baseUrl`, with `token` or `apiKey`) at the top level, and
other servers' under `servers`, keyed by origin. A sign-in to another server adds or replaces only that server's, and
`auth logout` removes only the one it revoked, so clients for several servers run side by side, each started with its
`--base-url`. The first server a machine signs in to is its default; a sign-in elsewhere keeps it, and one made while
the default server has no sign-in (after `auth logout` there) takes its place.

Only your user can read the file (mode 0600), in any directory you can write, `/tmp` included: a directory that saving
creates is made private (0700), and an existing one keeps its permissions. `auth login`, `otti-worker auth --enroll`
and `auth api-key create --save` check that the file can be saved, and read, before anything is issued. A credential
the server issued that still can't be saved is revoked again, or named with how to revoke it.

## Server and credential

Each command connects to `--base-url`, else the `--config` file's default server (its `baseUrl`), else `OTTI_BASE_URL`,
else the default configuration's default server, else https://octomerge.dev.

Its credential is `--token` or `--api-key`, else the `--config` file's sign-in for that server, else `OTTI_TOKEN` or
`OTTI_API_KEY`, else the default configuration's sign-in for that server. A file named with `--config` replaces the
`OTTI_*` variables entirely, so it resolves the same in every shell.

A saved or inherited credential is only sent to the server it was issued for. A configuration file's sign-ins are looked
up by server, and `OTTI_TOKEN` or `OTTI_API_KEY` is taken as issued for `OTTI_BASE_URL` (https://octomerge.dev when that
is unset): chosen for another server, it stops the command before anything is sent, naming both servers. `auth login`
sends no credential, so it always works.

An agent shell inherits `OTTI_BASE_URL` and `OTTI_TOKEN` for the server the agent runs on, and `OTTI_SESSION_ID`. With
that credential `otti` does for the agent what it does for you, on every worker and session: the agent's session and
worker only fill in what a command leaves out, and `auth status` reports the credential as `agent`, with Full access.

`otti-worker` and `otti-browser` resolve their server and credential the same way. All three read only the `OTTI_*`
names and ignore the `R5D_*` names of earlier releases (`R5D_BASE_URL`, `R5D_TOKEN`, `R5D_API_KEY`): a script that still
sets those gets the server and sign-in it would get without them, until it renames them. A configuration whose
`baseUrl` is https://r5d.dev, Octomerge's address before it moved to octomerge.dev, keeps working: r5d.dev is a legacy
host that still serves the API and the worker relay.

## Global options

Global options go before the command (`otti -p my-project get branches`).

| Option | Meaning |
| --- | --- |
| `--base-url <url>` | The server to connect to (see [Server and credential](#server-and-credential)). |
| `--config <path>` | The configuration file to read and save sign-ins in, in place of the default one and the `OTTI_*` variables. |
| `--token <token>` | A device or agent credential for this command. |
| `--api-key <key>` | An API key for this command. |
| `--json` | Machine-readable output: the API's answer as JSON, and one JSON event per line when following. |
| `-p, --project <slug\|id>` | The project, by its slug (its name in your account, as `get projects` lists it) or its ID. After `folder add` and `folder remove`, `--project` names a project that goes in a folder or out. |
| `-b, --branch <branch>` | The project branch. |
| `-s, --session <sessionId>` | The session (conversation) a command acts on. |
| `-v, --version` | Print the version. |
| `-h, --help` | Print help (see [Help](#help)). |

`session start`, `status`, `prompt`, `draft`, `drafts`, `resume`, `compact`, `stop`, `detach` and `set-worker` take their
session as an argument and refuse `-b` and `-s`; of them, only `session start` takes `-p`.

## Environment variables

| Variable | Read by |
| --- | --- |
| `OTTI_BASE_URL`, `OTTI_TOKEN`, `OTTI_API_KEY` | Server and credential resolution, unless `--config` names a file. |
| `OTTI_SESSION_ID` | The acting session of commands that take `-s` (`share`, `session work-items`, `session requests`, `session claim`, `queue add`, `get skills`, `get mcp-servers`, `checkout path`) when `-s` is left out; an agent shell's own session. |
| `OTTI_SESSION_NAME` | The default `--sender` title of `session prompt` in an agent shell. |
| `OTTI_ROOT` | With `OTTI_SESSION_ID`, an agent shell's own artifacts folder (`$OTTI_ROOT/artifacts/$OTTI_SESSION_ID`), where `conversation file` saves; a path under it is looked up as `$OTTI_ROOT/…`. |
| `HOME` | `conversation file` looks a path under it up as `~/…` too. |
| `OTTI_CLIENT_LAUNCH` | Set by what launches this package, such as the `otti` front door, to say which command started it; it is removed from the environment at start, as is its earlier name `R5D_CLIENT_LAUNCH`, which launchers from earlier releases set. Don't set either yourself. |

`R5D_BASE_URL`, `R5D_TOKEN` and `R5D_API_KEY` are not read.

## Windows

`otti` runs on Windows 10 and 11, in PowerShell, Windows PowerShell, Command Prompt and Git Bash. Install
[Bun](https://bun.sh) and [Node.js](https://nodejs.org) 18 or newer, then `otti` the same way:

```powershell
powershell -c "irm bun.sh/install.ps1 | iex"
bun install --global --backend=copyfile --exact @octomerge/otti --registry https://npm.octomerge.dev
otti auth login
```

- Bun's installer adds `%USERPROFILE%\.bun\bin`, where the install puts `otti.exe`, to `PATH`: open a new terminal after
  installing it.
- The sign-in is saved in `%USERPROFILE%\.config\otti\config.json`, which inherits your user profile's
  permissions.
- With npm, PowerShell refuses the `otti.ps1` npm creates while running scripts is disabled, as it is by default. Run
  `otti.cmd` there, or allow the scripts you install with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
- To pass a message on stdin, use a single-quoted here-string, which keeps it exactly as written:

  ```powershell
  @'
  Remove exactly those: `docker rm -f -v <name>`, plus the folder in $env:TEMP.
  '@ | otti session prompt --prompt-file - SESSION_ID
  ```

  Windows PowerShell 5.1 sends text to programs as ASCII unless told otherwise, so other characters arrive as `?`: run
  `$OutputEncoding = [System.Text.UTF8Encoding]::new()` first, use PowerShell 7, or pass `--prompt-file <path>`.
- Text typed at a terminal for stdin ends with Ctrl-Z and Enter.
- `conversation file` replaces the characters Windows doesn't allow in a file name with `-`.
- `shell --shell pwsh|powershell|cmd` asks for those shells on a worker or remote that runs in Windows itself.

## Updates

`otti` doesn't update itself: run the install command again for the current release. A server may stop accepting
changes from an `otti` older than its minimum. Such an `otti` still reads, but every command that changes something is
refused before anything happens, with HTTP 426 and the code `otti_update_required`: `otti <version> is older than
<minimum>, the oldest release this server accepts changes from`.

Agents' shells on a worker have an `otti` of their own: the worker's copy, which a worker with automatic updates keeps
current by itself. Settings → Workers → Update CLIs updates a worker without automatic updates; restart the worker
afterwards.

## Error reports

When the server `otti` connects to names an error-reporting service (`GET /api/observability/config`), `otti` reports
its own failures to that service: the kind of command, the error's class and its stack frames. Reports never carry the
command line, requests, console output or your content. Nothing is reported when the server's environment is `stage` or
`review`, or when it names no service.

## Help

```bash
otti --help                  # every command
otti workspace --help        # one group's commands; also otti help workspace, or otti workspace alone
otti auth api-key --help     # a group within a group
otti workspace status --help # one command
```

A help request reads no configuration and sends nothing. A command a group doesn't have, such as `otti workspace foo`,
is refused (exit 1) with the group's commands, and `otti project` or `otti branch`, which are none, with the commands on
projects or branches.

## Command reference

`<project>` is a project's slug or ID, `<branch>` a branch name, `<label>` a worker's label and `<session-id>` a
session's ID. Commands exit 0 on success and 1 on a failure, unless a command below says otherwise. A refusal from the
server prints its reason and its code in parentheses, for example `Branch feat already exists (branch_exists)`. Where a
reader stops early (`otti … | head`, `| grep -q`), what nobody reads is dropped: the command does its work and exits with
its own code, and following a conversation ends.

### Auth

```text
otti auth login [--access <list>] [--read-only] [--pair <token>] [--no-open] [--no-qr] [--device-name <name>]
otti auth status
otti auth logout
otti auth api-key create --name <name> [--access <list>] [--output <file>|--save]
otti auth api-key list
otti auth api-key revoke <key-id>
```

See [Sign in](#sign-in) and [API keys](#api-keys).

### Account

```text
otti account status
otti account workers list
otti account workers set <label> [--description <text>] [--command-slots <n|default>] [--keep-awake <on|off>]
otti account workers shutdown <label> [--sign-out|--sign-out-machine]
otti account workers remove <label> [--keep-files] [--sign-out-machine|--keep-sign-in] [--force]
otti account browsers list
otti account browsers default <label-or-id>
otti account browsers shutdown <label-or-id> [--sign-out|--sign-out-machine]
otti account browsers remove <label-or-id> [--default <label-or-id>] [--sign-out-machine|--keep-sign-in]
otti account instructions get
otti account instructions set (--file <path>|--stdin)
otti account instructions delete
otti account env list
otti account env set <name> [--description <text>] [--value <value>|--file <path>|--stdin] [--secret|--variable] [<lifetime>]
otti account env revoke <name>
otti account env delete <name>
otti account secrets list
otti account secrets set <name> [--description <text>] [--file <path>|--stdin] [--secret|--variable] [<lifetime>]
otti account secrets revoke <name>
otti account secrets delete <name>
otti account git-identity get
otti account git-identity set [--name <name>] [--email <email>] [--co-author on|off]
otti account git-identity reset
```

Account commands manage the signed-in account across all of its projects, workspaces and workers; `-p`, `-b` and `-s`
don't narrow them. They work the same for people and agents.

- **`account status`** checks the account's setup (models, workers, browsers, plan, access) and prints a direct link for
  anything missing; `--json` gives the readiness fields, without secret values.
- **`account workers list`** shows each worker's label, role (`workspace`, or for a remote what its commands get:
  `remote (full)`, `remote (secrets)` or `remote (restricted)`), connection state, platform, version, shell, agent
  commands running of its command slots, host load and description.
- **`account workers set`** describes what a worker is for, in one line of at most 200 characters that agents read when
  they choose a worker (an empty text clears it), sets its command slots: how many agent commands it runs at once,
  1 to 100, or `default` (16), or turns off that its computer is kept awake while agents work on it (`--keep-awake off`,
  and `on`, the default): one setting for every Octomerge program on that computer, which has to be connected.
- **`account workers shutdown`** shuts a connected worker or remote down, as its settings' Shut down does: it publishes
  what it can, stops and exits with code 78, and it stays on the account's lists, disconnected, until it starts again on
  its machine. Its files stay there. By default its sign-in stays as it is; `--sign-out` takes away only that machine's
  access and `--sign-out-machine` revokes the whole sign-in. A release that can't be asked to stop needs one of them:
  it stops once its sign-in changes.
- **`account workers remove`** removes a worker or remote from the account, as its settings' Remove does. A connected one
  first publishes what it can, then stops for good and deletes its data directory on its machine; `--keep-files` leaves
  its files there. When it can't publish everything, nothing changes and the command lists what; `--force` removes it
  anyway. An offline one's files stay on its machine, and the command says where. By default only that machine's
  access goes; `--sign-out-machine` revokes the whole sign-in, signing out everything on the machine, and
  `--keep-sign-in` leaves the sign-in as it is, so the machine stays signed in. Changing a sign-in takes Full access.
  Nothing blocks a worker that was shut down or removed: a service that restarts it whatever its exit code (launchd, a
  container's restart policy) starts it again, and it connects if its sign-in still allows it.
- **`account browsers list`** shows each browser's connection state, which one is the account's default (and, run by an
  agent, which one its conversation uses), its version, source revision, update policy, label, host and Chrome. Chrome on
  Linux doesn't update itself: while a newer one is out, the list says so, and what to do.
  **`account browsers default`** makes a browser the default of chats that haven't chosen one, from their next browser
  action.
- **`account browsers shutdown`** shuts a connected browser down, as its settings' Shut down does: `otti-browser` stops
  on its computer after its current browser action, as Ctrl+C stops it, and exits with code 78, and it stays on the
  account's lists, disconnected, until it starts again there. By default its sign-in stays as it is; once it stopped,
  `--sign-out` takes away only its Browser access and `--sign-out-machine` revokes the whole sign-in. **`account
  browsers remove`** removes a browser, connected or not, as its settings' Remove does: a connected one is shut down
  first, then it leaves the account's lists, chats that chose it use the default browser again, and its sign-in loses
  Browser access (the sign-in flags work as for `account workers remove`). Removing the default needs `--default`
  naming the next one, unless it is your only browser. Both wait until a connected browser stopped, for up to two
  minutes, and print what became of it and of its sign-in (`--json`: `signIn`). One that stops answering is offline
  45 seconds after its last check-in: they go on then, and say that it may still run there (`stopConfirmed` false).
  Ctrl+C stops waiting, and the browser still stops, but nothing else changes. A service that restarts it whatever its
  exit code starts it again, and it connects if its sign-in still allows it.
- **`account instructions get`** writes the account's AGENTS.md exactly as saved, with no added newline, and nothing when
  there is none; `--json` gives `content`, `updatedAt` and `exists`. **`set`** takes exactly one of `--file` or
  `--stdin`: input must be UTF-8 and is saved exactly (whitespace, line endings and a BOM included), and empty input
  saves an empty file. **`delete`** removes the file, so agents get no account instructions from their next model
  request. Both check the version they read: a version saved in between is kept, and the command fails with nothing
  changed. No worker needs to be online, and Settings → Instructions does the same. A project's private AGENTS.md is
  `-p <project> instructions` ([Projects](#projects)).
- **`account env`** entries reach agents' commands as environment variable values, and **`account secrets`** entries as
  files whose path is the variable's value. Each entry is a secret (the default; its value is never printed) or a plain
  variable or file (`--variable`; lists show plain values). Names share one namespace, must be valid environment
  variable names of at most 128 characters and must not start with `OTTI_`; an entry's kind can't change through the
  other command group. A new entry needs `--description` and a value source; an existing entry keeps its description,
  value and lifetime unless the command changes them. `--value` is only for `env`: use `--file` or `--stdin` for
  secrets, so contents stay out of shell arguments and history. Empty input sets an empty value; **`revoke`** removes
  the value and keeps the entry, and **`delete`** removes the entry. There is no command that reads a stored secret.
  A value can be at most 128 KB (128,000 bytes), and all that a command gets, the account's and its project's, at most
  512 KB together: a save that goes over either is refused, and the message gives the sizes.
  Changes reach commands started afterwards; running shells keep their environment until restarted, and revoking
  doesn't invalidate a credential at its provider. An entry an administrator set for your account is listed as
  `set by an administrator` (`setByAdministrator: true` in `--json`), and `set`, `revoke` and `delete` refuse it.
- **`account git-identity`** shows or sets the name and email your commits are authored and committed with in projects
  that don't choose their own, and your co-author credit; `reset` goes back to your sign-in name and verified email.
  Shells, agent commands and commits started afterwards use it.

A lifetime (`account env set`, `account secrets set`, `set envs`) is one of:

- `--expires-at <time>`: list the entry as expired from then; nothing is removed, and commands still get it;
- `--delete-after <time>`: delete it then;
- `--ttl <duration>`: delete it that long after each new value is saved;
- `--no-lifetime`: remove its lifetime.

A time is a duration from now (`7d`, `2h`, `30m`), a date (`2027-01-31`, its start in local time), a local date and time
(`2027-01-31T09:00`) or one with its offset (`2027-01-31T09:00:00Z`); a duration is a number and `s`, `m`, `h` or `d`,
from 1m to 366d. An entry deleted by its lifetime goes with its name and description.

```bash
otti account instructions get > AGENTS.md
otti account instructions set --file AGENTS.md
otti account env set REGION --description "Default region" --variable --value eu-north-1
otti account env set API_TOKEN --description "Service API access" --file ./api-token.txt --ttl 30d
otti account secrets set KUBECONFIG --description "Kubernetes access" --file ~/.kube/config
otti account workers set my-laptop --description "MacBook with Xcode and Docker"
```

### Workspace

```text
otti workspace status
otti workspace sync [--worker <label>]
otti workspace reset [--worker <label>] --confirm
otti workspace recover-hydration --worker <label> --transaction <id> --confirm
```

- **`workspace status`** shows the account workspace's current snapshot on the server, what it holds against its limits,
  branches the server could not give their checkout, what archived branches and conversations hold, and one block per
  worker: whether it is connected, its checkouts (ready, not set up yet, blocked, each blocked one with what settles
  it), what it keeps failing to publish, its workspace synchronization and its latest `workspace sync`, and whether
  anything on it needs action. `--json` gives all of it.
- **`workspace sync`** runs one synchronization cycle on a connected worker now: it publishes the worker's changes, takes
  in the other workers' and publishes each checkout's history. Workers synchronize by themselves within seconds of a
  change.
- **`workspace reset`** deletes every project checkout on the worker and copies it afresh from the server, like `rm -rf`
  followed by a fresh copy. What the server has comes back as it is, whatever its name. Changes not published yet and
  what the worker never synchronizes (what the project's ignore files exclude, such as an ignored `node_modules/` or
  `.env`, and submodules) are deleted, and no backup is kept. Stop the commands running in those checkouts first. The
  result lists what was deleted.
- **`workspace recover-hydration`** keeps a checkout's current files and the interrupted hydration's records, then sets
  the checkout up again from the previous recorded state. `workspace status` prints the command, with its transaction,
  for a checkout that needs it. Stop the worker's commands in that checkout first.

The three operations run on the server: `otti` prints their progress on stderr and their result when they finish. Ctrl-C
stops following, not the operation. Starting the same operation again while it runs on that worker joins it. See the
manual's [workspace status and synchronization](https://docs.octomerge.dev/cli/otti#workspace-status-and-synchronization)
for every field.

### Projects

```text
otti get projects [--archived|--all]
otti create project <slug> (--no-remote | --github <owner/repo|id> | --provider <provider> --repo <owner/repo|id> | --create-github [--repo-name <name>] [--private|--public] [--description <text>] | --ssh <url> [--key <deploy|account>] | --https <url> [--username <user>] [--https-token <token> | --https-token-stdin | --https-token-file <path>])
otti describe project <project>
otti rename project <project> <new-slug> [--wait|--no-wait]
otti update project <project> --slug <new-slug> [--wait|--no-wait]
otti delete project <project> [--wait|--no-wait]
otti archive project <project> [--confirm] [--wait|--no-wait]
otti unarchive project <project> [--only-primary]
otti -p <project> remote [status]
otti -p <project> remote connect (<the remote options of create project, without --no-remote>)
otti -p <project> remote sync [--follow-rename | --switch-to-url]
otti -p <project> remote check-access
otti -p <project> remote import
otti -p <project> remote retry-import
otti -p <project> remote set-url <url>
otti -p <project> remote remove
otti -p <project> git-identity [get]
otti -p <project> git-identity set [--name <name>] [--email <email>] [--co-author on|off|account]
otti -p <project> git-identity reset
otti -p <project> instructions [get]
otti -p <project> instructions set (--file <path>|--stdin)
otti -p <project> instructions delete
otti -p <project> icon [get]
otti -p <project> icon set [--color <color>|--no-color] [--text <letters>|--emoji <emoji>|--no-text]
otti -p <project> icon reset
```

- **`get projects`** lists live projects, the archived ones alone (`--archived`), or both (`--all`).
- **`create project`** creates a project with no remote, an existing provider repository (`--github`, or `--provider`
  with `--repo`, by `owner/repo` or numeric repository ID), a new GitHub repository (`--create-github`), an SSH remote
  (`--ssh`, with a deploy key by default or your account's key) or an HTTPS remote (`--https`). Prefer
  `--https-token-stdin` or `--https-token-file <path>` (`-` reads stdin) to keep a token out of command arguments.
- **`rename project`** (or `update project --slug`) renames a project's slug across storage and connected workers,
  moving `projects/<old-slug>` to `projects/<new-slug>` and keeping its conversations, branches and settings. It is
  refused while commands run in the project or a workspace worker needs an update.
- **`delete project`** deletes a project with its branches, checkouts and conversations (as `delete session` deletes
  one), in the request.
- **`archive project`** archives a whole project, its primary branch included, as `archive branch` describes; it takes no
  new branch or conversation until it is unarchived. Without `--confirm` it only previews. **`unarchive project`** brings
  back its primary branch and the branches archived with it (`--only-primary`: the primary branch alone).
- **`remote`** shows the project's identifying remote, its status, keys and credentials and its last access check, and
  where an import stands; while an SSH or HTTPS remote is being set up, it names the command to run next.
  **`remote connect`** connects a remote to a project that has none, or retries a failed connection. **`remote sync`**
  follows a provider repository (such as GitHub) by its stable ID after a rename or transfer, updating the stored URL,
  name and every checkout's `origin`; where another repository has taken the project's URL, `--follow-rename` keeps the
  repository the project was connected to and `--switch-to-url` switches to the one now at the URL. **`remote remove`**
  removes the remote and keeps the project's branches, history and conversations.
- **`remote check-access`** checks read and write access to the remote and records what it found; it starts no import.
  A provider's repository is checked by its ID, and a rename its URL still leads to is synced; where another
  repository has the URL now, it shows that split and the two ways out of `remote sync`. **`remote import`** imports the
  repository of an SSH or HTTPS remote being set up: it checks access first and starts the import once the server can
  read the repository (a project that already has history only records the remote). Run it after `remote check-access`
  reads the repository; it also starts a failed import again. **`remote retry-import`** retries an interrupted or failed
  first import. **`remote set-url`** fixes a mistyped host, port, user or path of an SSH or HTTPS remote while its
  import hasn't started, keeping its transport, its deploy key and its own HTTPS token, which then goes to the new
  URL's host. An SSH remote then waits for `remote check-access` (a new host's key is confirmed in the project's
  settings first), an HTTPS remote is checked at once, and either is imported with `remote import`.
- **`git-identity`** shows the name and email a project's commits use: the project's own choice, else your account's,
  else your sign-in name and verified email. `set` gives the project its own (a flag left out keeps the current value;
  `--co-author account` follows your account's co-author choice), and `reset` uses your account's identity again.
- **`instructions`** manages the project's private AGENTS.md, which every conversation in the project receives, on every
  branch, beside the account's AGENTS.md (`account instructions`) and the repository's: what the project's agents need
  but its repository must not hold. It is a file of your workspace outside every checkout,
  `$OTTI_ROOT/project-instructions/<project ID>/AGENTS.md`, so it is never committed, stays put when the project is
  renamed and is deleted with the project. It is private from the repository, not secret: it is part of the system
  prompt, which teammates reading a shared conversation see, so keep secrets in environment variables and name them in
  it. **`get`** (the default) writes it exactly as saved, and nothing when there is none; `--json` gives its `path`,
  `content`, `updatedAt` and `exists`. **`set`** takes exactly one of `--file` or `--stdin`: at most 32 KiB of UTF-8,
  saved exactly as given, and empty input saves an empty file, which gives agents nothing. **`delete`** removes the
  file, and succeeds when there is none. As with `account instructions`, `set` and `delete` change only the version
  they read: a version saved in between is kept, and the command fails with nothing changed. No worker needs to be
  online, and edits reach the project's conversations at their next model request.
- **`icon`** shows the icon that stands for the project in your sidebar, and **`icon set`** chooses it: its color (`teal`,
  `violet`, `orange`, `blue`, `pink`, `gray`, `green`, `purple`, `light-blue` or `red`), and one or two letters (`--text`)
  or one emoji (`--emoji`). What no flag names stays; `--no-color` and `--no-text` make either automatic again, and
  **`icon reset`** both. An emoji has no color behind it until you choose one. Only you see the icon.

```bash
otti -p my-project instructions get > private-AGENTS.md
otti -p my-project instructions set --file private-AGENTS.md
otti -p my-project icon set --color teal --text MP
```

### Branches

```text
otti -p <project> get branches [--archived|--all] [--idle <days>d]
otti -p <project> get branches --remote [--all] [--refresh] [--name <text>]
otti -p <project> describe branch <branch>
otti -p <project> create branch <branch> --source worktree:<branch>|remote:<branch> [--working-tree <carry|clean>] [--wait|--no-wait]
otti -p <project> delete branch <branch> [<branch>...] [--confirm] [--wait|--no-wait]
otti -p <project> describe branch-deletion <branch-id>
otti -p <project> archive branch <branch> [<branch>...] [--confirm] [--wait|--no-wait]
otti -p <project> unarchive branch <branch> [<branch>...]
otti -p <project> -b <branch> files ls [<dir>]
otti -p <project> -b <branch> files cat <path>
otti [-s <session-id>] -p <project> -b <branch> checkout path
```

- **`get branches`** lists every branch the project knows, including managed branches without sessions, each with its
  state as the server last computed it: `primary`, `merged`, `commits=<n>` past the primary branch, `uncommitted`, the
  remote (`remote=in-step`, `ahead:<n>`, `behind:<n>`, `diverged:<ahead>/<behind>`, `new-commits`, `missing` or
  `unknown`) and the review (`review=#42 open`; `linked` when the server only knows its link). `new-commits` means the
  remote has commits the branch doesn't, which the server couldn't count. `--idle 30d` lists the live branches without
  a conversation for that long, the primary branch left out: candidates for archiving. A live branch the server could
  not give its checkout is listed by `workspace status`, not here.
- **`get branches --remote`** lists the remote's branches the project has no branch of, live or archived, with each one's
  last commit, author, review and first message line, newest first: by default those not merged, every one with
  `--all`. The server reads the remote unless it did in the last three minutes (`--refresh` reads it again); `--name`
  finds branches by part of their name. Continue one with `create branch <name> --source remote:<name>`.
- **`describe branch`** shows a branch's URLs and sessions, who created it and, for an archived branch, when and by whom
  it was archived and what it kept.
- **`create branch`** creates a branch in the request and prints it ready (`Status: ready`), or the reason it was refused
  (a taken name, a source that never synchronized, no room). A `worktree:<branch>` source is that branch as the server
  last synchronized it from its checkout, within seconds of a change; from an agent's shell, as the agent's worker has it
  now (the worker publishes first, unpushed commits included). `--working-tree carry`, the default, also brings its
  uncommitted changes, like `git switch -c`; `clean` takes its commit only. A `remote:<branch>` source is fetched from
  the remote when the branch is created, and is always clean. Every worker receives the branch's files and installs its
  checkout by itself. The command prints no commit hash: read the branch with git in its checkout.
- **`delete branch`** removes branches and every session on them (as `delete session` deletes one). It is the only
  supported way to remove a branch: the platform owns its checkouts, so never run `git worktree remove`, `git worktree
  prune` or `git branch -D` in a project checkout. Without `--confirm` it prints each branch and its sessions and
  exits 1 with nothing deleted. With `--confirm` it deletes them in one request and prints each branch's outcome:
  deleted, refused with its reason, or failed in a storage step with what remains, which running it again repeats. The
  exit status is 1 if any branch was not deleted. The primary branch, your own conversation's branch, a branch with an
  active process, a pending worker switch or a queued launch are refused, and so is a name that only has sessions
  (delete those with `delete session`).
- **`describe branch-deletion`** shows a deletion's state and who asked for it: `pending`, `failed` with what remains, or
  `completed` (also for a branch ID that no longer exists). A deletion stays bound to its branch ID: a same-name branch
  created later is never deleted by an old request.
- **`archive branch`** archives branches you no longer work on: each checkout leaves every worker (its ignored files are
  deleted and the processes still running in it are stopped), and what only it holds stops counting toward the
  workspace limits. The server keeps its commits, uncommitted files and conversations, read-only; its schedules pause
  and its name stays reserved. It keeps the files as last synchronized: run `workspace sync` first to include a change
  made a moment ago; what an offline worker never synchronized is lost when it reconnects. Without `--confirm` it
  previews what it frees, the processes it would stop and the offline workers. **`unarchive branch`** brings branches
  back with their files, as uncommitted changes where they were; both unarchive commands are refused when the files
  would pass the workspace limits.
- **`files ls`** and **`files cat`** read a branch's files as the server holds them (`cat` up to 8 MiB): a live branch's
  last synchronized files, an archived branch's archived ones. No worker is involved.
- **`checkout path`** prints the absolute path of a branch's checkout on the acting session's worker (`-s`, else
  `OTTI_SESSION_ID`), one bare line (`--json` adds the checkout and worker), setting the checkout up there first when
  the worker has none yet. A checkout that can't be set up is refused with the reason and what to do.

Branch names follow GitHub's rule: what `git check-ref-format --branch` takes, at most 244 bytes, not 40 or 64 hexadecimal
digits and not starting with `refs/`. Beyond that, a name must be in Unicode NFC with only assigned characters, must not
be `@` or hold C1 control characters or bidirectional controls, and must not differ from another branch of the project
only in case or Unicode form. `release/2.4.0`, `feat#12` and `Café` are fine. Write a name with shell characters as one
shell word, in single quotes.

### Operations that wait

`create branch`, `delete branch`, `archive branch`, `delete project`, `archive project`, `rename project`,
`update project --slug`, `session start --new-worktree` and `session set-worker` run in the request and end the same
way.

- When something that clears by itself stands in the way (a source that hasn't synchronized yet, storage restarting, a
  conversation still running, an offline target worker), `--no-wait` refuses at once with the reason and `--wait`
  waits until it clears. Without either, a person's credential is refused at once and an agent's waits.
- A wait that outlasts the request prints one line on stderr naming what it waits for, and keeps waiting
  (`GET /r5dctl/operations/<id>`) until the operation ran; Ctrl-C cancels it and says whether that worked. A person's
  operation waits only while its command waits: once nothing has read it for a minute, it is cancelled and none of it
  runs. An agent's wait isn't bound to its command: the operation runs once its condition clears, and the outcome also
  reaches the agent's session as a wake.
- A refusal is final: the command exits 1 with the reason and its code, and never repeats the request. That includes an
  answer that nothing was recorded or changed (`storage_unavailable`, `storage_busy`, `server_handover`,
  `storage_upgrade_required`: run it again later) and a 426 `otti_update_required`.
- An answer that leaves the outcome open (another 503, such as `operation_continues`, `creation_in_progress` or
  `operation_in_progress`; a 502 or 504 from the edge; a network error) makes the command ask again with the same
  request, which continues the same operation and never runs it twice; stderr says so.

### Project environment variables

```text
otti -p <project> get envs [--show-values]
otti -p <project> get env <name>
otti -p <project> set envs --from-env-file <path> [--include-empty] [--secret|--variable] [--only-missing] [<lifetime>]
otti -p <project> set envs -e KEY=value [-e KEY=value...] [--description <text>] [--secret|--variable] [--only-missing] [<lifetime>]
```

- **`get envs`** lists the project's declared secrets and variables with their type, lifetime and description, and the
  values of plain variables; `--show-values` reveals secret values too, with multiline and control characters escaped.
- **`get env`** writes one value exactly to stdout, with no added newline or label, for command substitution and pipes.
  An undeclared or unset variable fails; an explicitly empty value succeeds and writes nothing.
- **`set envs`** sets project variables. New entries are secrets unless `--variable` is passed; a lifetime or
  `--secret`/`--variable` applies to every entry the command sets. Prefer `--from-env-file` for imports, so values stay
  out of shell arguments and history: empty dotenv values are skipped unless `--include-empty` is passed, and
  `--only-missing` keeps values that are already set.

```bash
export API_KEY="$(otti -p my-project get env API_KEY)"
otti -p my-project get env PRIVATE_KEY | openssl pkey -check -noout
otti -p my-project set envs --from-env-file ~/.env --only-missing
```

### Sessions

```text
otti get sessions <project> [--branch <branch>] [--mine] [--tsv] [--no-headers]
otti get sessions [<project>] --archived [--tsv] [--no-headers]
otti projects sessions list <project> [--branch <branch>] [--mine] [--tsv] [--no-headers]
otti sessions children <session-id> [--tsv] [--no-headers]
otti [-p <project>] sessions recent [--worker <label>] [--since <time>] [--until <time>] [--no-subagents] [--no-folder] [--limit <n>]
otti -p <project> create session -b <branch> [--name <name>]
otti describe session <session-id>
otti -s <session-id> update session --name <name>
otti -s <session-id> delete session
otti archive session <session-id> [--confirm] [--team <team>]
otti unarchive session <session-id> [--team <team>]
```

- **`get sessions <project>`** (or `-p <project> get sessions`, or `projects sessions list`) lists only top-level
  sessions, including those without children, with direct-child counts; archived sessions are left out. `--branch`
  filters them without promoting children from other branches. Teammates' top-level sessions on the project's
  repository that are shared with your teams or with you are listed too, as `@<owner>/<their project>`; `--mine` leaves
  them out.
- **`get sessions --archived`** lists the sessions archived for you, newest archive first, with why.
- **`sessions children`** lists one generation of children across projects, branches and workers, ignoring `-p`, `-b`
  and `-s`; repeat with a child's ID to go deeper. A missing or inaccessible parent fails with
  `Chat not found` (404). For a session a teammate shares with you, or one published to the web, it lists the children you
  can read, and a line on stderr says whose it is.
- **`sessions recent`** lists your most recently active sessions, project and workspace chats, with their worker, run
  state, last activity and [folder](#folders), those of one project with `-p` and of one worker with `--worker`.
  `--since` and `--until` take an ISO time or a duration back from now (`12h`, `7d`, `2w`). `--no-subagents` lists each
  chat once, by its main session, as active as the latest of its subagents; `--no-folder` does too, and lists only the
  chats that are in no folder. `--limit` is 1 to 1000: 40 when left out, and 1000 with `--since`; a line on stderr says
  when there are more. `--json` also gives each one's `folder` (`id`, `name` and `path`, or null) and `parentSessionId`.
- **`describe session`** shows a session's details, including the folder its chat is in, and the model, its options and the
  provider it runs on now.
- **`delete session`** deletes a session for good: its messages, tool results, images and files, and its artifacts
  folder (`$OTTI_ROOT/artifacts/<session-id>`) on your workers and remotes (one that is offline deletes it when it next
  connects). Its subagents and its branch stay. To keep its files, archive it instead.
- **`archive session`** takes a conversation (a main session with all of its subagents) out of your lists and makes it
  read-only, keeping its transcript, files, branch and shares; its schedules pause. A conversation at work is only
  previewed until you pass `--confirm`, which stops its sessions and gives each process 10 s first. An agent can't
  archive its own session or one above it. A teammate's session is archived for you alone; `--team <team>` archives it
  for that team instead (its admins and the conversation's owner may). **`unarchive session`** brings it back; it is
  refused while the session's branch is archived.

The lists never wake or resume agents. They print the stable columns `ID PROJECT BRANCH STATUS UPDATED_AT CHILDREN NAME`,
ordered by the session's own `updatedAt` (ISO 8601 UTC), newest first, then by ID. `CHILDREN` counts direct, visible
children. `get sessions <project>` adds `FOLDER`, the path of the [folder](#folders) the chat is in, or `-`. Workspace
chats show `(workspace)` as their project and `-` as their branch; unnamed sessions show `(unnamed)`, an empty name `""`.
The default table escapes spaces inside fields as `\x20`, so fields split on whitespace; `--tsv` keeps spaces within
tab-separated fields. Both escape backslashes, tabs, CR, LF and other control characters, print one line per record and no
colors, borders or truncation. `--no-headers` drops the header, and an empty list prints a notice on stderr. `--json` gives
lossless values (`[]` for an empty list).

```bash
otti get sessions my-project --no-headers | awk '$6 > 0 { print $1 }'
otti sessions children PARENT_SESSION_ID --tsv --no-headers | awk -F '\t' '$6 > 0 { print $1, $7 }'
```

### Sidebar sections

```text
otti sidebar show [--inbox]
otti sidebar add <name> <rule> [--first|--before <section>|--after <section>]
otti sidebar change <section> [--name <name>] [--rule <rule>] [--first|--last|--before <section>|--after <section>]
otti sidebar remove <section>...
otti sidebar rest [projects|list|hidden] [--name <name>]
otti sidebar set (-|--file <path>|--inbox)
otti sidebar undo
```

The sidebar's layout **My own** shows your chats in sections. A section has a name and a rule, and a chat is in the
first section whose rule it fits, and only there, so the order of the sections matters. The chats no rule fits are the
rest, which stands after the sections or is hidden. A change of the sections shows on every device at once. The layout
is chosen on each device, under **View** in the sidebar, as is the order of the chats in it, and no command changes
either. Only you see your sections; agents with your sign-in can change them for you.

A rule is made of these words:

| Word | What it says of a chat |
| --- | --- |
| `needs-you` | It is yours to act on: it is flagged, an agent asks you something, or it stopped and needs you to go on. |
| `flagged` | It is flagged, by its agent or by you. |
| `snoozed` | It would need you, but you snoozed it. |
| `draft` | A draft waits in it or in one of its subagents: a message that isn't sent yet. |
| `asking`, `running`, `waiting`, `stopped` | One of its agents asks you something, works, waits (for a timer, its subagents or a worker), or stopped before it was finished. |
| `finished` | Its own agent finished and asks nothing. |
| `pr:open` | Its branch has an open pull request, or a draft one. Also `pr:draft`, `pr:merged`, `pr:closed`, and `pr:none`: it has none. |
| `project:storefront` | It is in that project. A name with spaces goes in quotes, `project:"web shop"`, and a team's project by its repository, `project:acme/api`. `project:none`: it is in no project. |
| `branch:login` | Its branch's name contains the text. |
| `active:7d`, `created:7d` | It was active, or created, in the last 7 days. Also `1h`, `1d`, `30d`, `90d` and `today`. |
| `invoice`, `"fix the bug"` | Its name contains the text: any other word, or what stands in quotes. A quote in quotes is written twice. |

Two words side by side, or with `and` between them, must both fit; with `or`, one of them; and `not` stands before what
must not fit. Parentheses go first, then `not`, `and`, `or`: `(running or draft) not project:infra`. No word names a
folder. A rule has at most 300 characters and 16 words, and a sidebar at most 12 sections.

- **`sidebar show`** prints a line for each section, `Open pull requests: pr:open`, with how many chats are in it now as
  a note after a `#`. The last line is the rest's: `rest:projects` (in their folders and projects), `rest:list` (as one
  list) or `rest:hidden`. While you have no sections of your own, it prints those the layout starts with. `--inbox`
  prints those of the layout Inbox instead, to start from. Every change prints the sections like this too, and on stderr
  what else there is to know, such as which words of a rule are looked for in the chats' names, so that a mistyped one
  stands out.
- **`sidebar add`** adds a section, last unless a flag says where, and **`sidebar change`** gives one another name, rule
  or place. `<section>` is a section's name, in upper or lower case, or its ID.
- **`sidebar remove`** removes sections. A chat in one goes to the next section whose rule it fits, else to the rest.
- **`sidebar rest`** says what becomes of the rest, and what it is called. In `projects`, a project whose chats are all in
  sections keeps its row: when each project has a section, `list` suits better.
- **`sidebar set`** replaces all of the sections by the lines on stdin or in a file, written as `sidebar show` prints
  them. Lines that start with `#` and notes are skipped. The rest stays as it is without a line of its own. A section
  keeps its ID while it keeps its name or its rule. `--inbox` copies the sections of the layout Inbox.
- **`sidebar undo`** takes back the last change, whether you made it here or in the app, or an agent did. Once more, and
  it is back. Only the last change can be taken back, so change several things with one `sidebar set`.

`--json` prints `sections` (each with `id`, `name`, `rule` and `chats`, and with `taken: true` where it has no chat
because those that fit are in sections above it), `rest` (`by`, `name` and `chats`), `saved` (false while you have none
of your own) and, after a change, `changed`.

```bash
otti sidebar add 'Open pull requests' 'pr:open' --before Running
otti sidebar add Storefront 'project:storefront active:7d' --first
otti sidebar set - <<'EOF'
Needs you: needs-you
Open pull requests: pr:open not finished
Not finished: not finished
Everything else: rest:hidden
EOF
```

### Folders

```text
otti folder list [<folder>] [--chats]
otti folder create <name> [<session-id>...] [--in <folder>|--in-project <project>] [--color <color>] [--emoji <emoji>]
otti folder rename <folder> <name>
otti folder icon <folder> [--color <color>|--no-color] [--emoji <emoji>|--no-emoji]
otti folder move <folder> (--in <folder>|--in-project <project>|--top) [--before <folder>]
otti folder delete <folder>
otti folder add <folder> [<session-id>...] [--project <project>]...
otti folder remove [<session-id>...] [--project <project>]...
```

Folders keep the chats of your sidebar, whatever their projects. A chat is in one folder or in none, and goes there with
its subagents. A folder can hold projects and other folders too, four levels deep at most. The folders in a project
(`--in-project`) take that project's chats alone. Only you see your folders; agents with your sign-in can sort your chats
into them for you.

`<folder>` is a folder's ID, its name, or its path: `'Launch week/Press'`, or `storefront/Webhooks` for a folder in the
project `storefront`. A name that several folders have is refused with their IDs, and a folder whose name holds a `/` can
always be named by its ID. A chat is named by its session's ID, by the first 8 characters or more of it where only one of
your latest 1,000 chats has them, or by its link.

- **`folder list`** shows the folders as a tree: each with its color or emoji, how many chats it holds, those in its
  folders and projects among them, and its ID; the projects in them; and how many of your chats are in no folder.
  `--chats` lists the chats in the folders too, with project, last activity and name. With `<folder>` it shows that one and
  what is in it. `--json` gives `folders` (each with `path`, `icon`, `parentId`, `projectId`, `chatCount`, the chats in it
  itself, and with `--chats` those `chats`), `projects` and `chatsInNoFolder`.
- **`folder create`** creates a folder and prints its ID: at the top level, in a folder (`--in`) or in a project
  (`--in-project`). The chats named after the name go into it at once. A name that a folder there has already is refused.
  `--color` takes the colors of a [project's icon](#projects); `--emoji` one emoji, which stands in the folder's place.
- **`folder icon`** changes a folder's color or emoji, and **`folder rename`** its name. A folder without a color has that
  of the folder it is in, else gray.
- **`folder move`** moves a folder with everything in it into another folder, into a project or to the top level (`--top`):
  last there, or before the folder `--before` names. `--before` alone moves it to where that folder is.
- **`folder delete`** deletes a folder and nothing in it: what it held moves to the folder around it. From a folder at the
  top level, the chats go back to their projects, and its folders and projects to the top level. It prints what the folder
  held.
- **`folder add`** puts chats and projects in a folder, and **`folder remove`** takes them out of theirs. A project is named
  by its slug or ID, a team's project by its repository (`github.com/acme/api`). Each says which folder a chat came from,
  so that you can put it back. IDs that are no chat of yours, or shared with you, are listed on stderr, and the
  command exits 1 after it moved the others.

To sort the chats active in the last 7 days:

```bash
otti folder list
otti sessions recent --no-folder --since 7d
otti folder create 'Launch week' SESSION_ID SESSION_ID --color orange
otti folder add Webhooks SESSION_ID SESSION_ID
otti folder list --chats
```

### Conversations

```text
otti conversation <session-id> [--last] [--raw] [--tools] [--system] [-f|--follow|--watch]
otti conversation overview <session-id> [--skeleton] [--tail <turns>]
otti conversation inspect-node <session-id> <node-id>
otti conversation inspect-work <session-id> <work-id> [--compact|--summary|--full] [--calls <n[-m]>] [--include-polls]
otti conversation files <session-id> [--all] [--json]
otti conversation file <session-id> <path-or-file-id> [--node <node-id>] [--output <path>|-] [--json]
otti conversation move-head <session-id> <node-id> [--subagents stop|continue] [--switch-branch|--stay-on-branch]
otti conversation fork <session-id> <node-id> [--name <name>]
otti [-p <project>] [-b <branch>] [-s <session-id>] search "<text>" [--kind message,tool,error] [--since <time>] [--until <time>] [--mine] [--limit <n>] [--cursor <token>] [--query <text>]
```

Reading never wakes or resumes an agent, and needs no worker online. `conversation` also takes the session with `-s`.

- **`conversation`** prints the transcript of the conversation's active branch as the agent's model sees it: its latest
  model request (mode, model, effort, thinking, system prompt, tools and messages), then what came after it under
  `## After the request`, so it ends with the agent's latest message. By default it is readable text without the system
  prompt or tool definitions, and messages without text are left out. `--raw` renders every message part as JSON,
  `--tools` adds the request's tool definitions and `--system` its system prompt; `--raw --tools --system` is the exact
  request, as the chat's text view shows it. `--last` prints only the agent's latest message with text, such as its final
  report, with a note on stderr when the conversation didn't end with it, was stopped or still runs. `--json` prints the
  API's whole answer.
- **`-f`** (`--follow`, `--watch`) prints the transcript, then follows new output: assistant text on stdout, lifecycle
  and tool progress on stderr (`--tools` includes tool calls and results), one JSON event per line with `--json`.
  Ctrl-C detaches and never stops the session; interrupted streams reconnect without repeating text.
- **`conversation overview`** is the active branch with each turn's tool work replaced by a work ID and numbered call
  ranges, for recovering earlier work. `--skeleton` keeps only dialogue, questions and answers, final responses and one
  work marker per turn; `--tail <n>` shows the last n turns, capped at 48 KB. An unfinished last turn ends with a
  `[Turn in progress: …]` footer.
- **`conversation inspect-work`** shows one turn's omitted tool calls: compact by default, `--summary` with bounded
  targets and outcomes, `--full` with the persisted inputs and results. `--calls <n[-m]>` selects calls by their
  original numbers, so an overview's `calls 83–90 omitted` marker can be inspected directly. A work ID is `work_` and the
  ID of the node that starts its turn: take it from the overview. An unknown one is refused (`work_not_found`,
  `invalid_work_id`) with the command that lists them.
- **`conversation inspect-node`** prints one persisted node as JSON, with its previous and next nodes, whether it is on
  the active branch and the work ID that contains it. A message's link names both its session and its node: give it
  alone (see **Links** below).
- **`conversation files`** lists the files a conversation recorded, newest first: those its messages linked or attached,
  its browser downloads and page exports, and the artifacts it uploaded with the browser, each with its ID, name, kind,
  size, SHA-256, state, whether teammates may open it, when it was recorded and its path. It prints the newest 100;
  `--all` lists every one.
- **`conversation file`** fetches one, exactly the bytes recorded: by its ID (`f` and 40 hex digits) or by its path, its
  newest record or, with `--node`, the record of that message. Give a path in single quotes, so the shell leaves
  `$OTTI_ROOT` as written. The bytes go to a temporary file and are moved into place only when their size and SHA-256
  match the record. It saves into an agent shell's own artifacts folder, else the current directory, under the file's
  name, and never replaces a different file there (a taken name becomes `<name>-1<ext>`, `-2`, …). `--output <path>`
  names the file or directory, replacing a file there, and `--output -` writes to stdout once verified. A file the
  server can't give exits 1 with its reason, such as `Not shared` or `Available when <owner>'s worker is online`.
- **`conversation move-head`** points the session at any recorded node, to rewind, replay or switch to a sibling branch;
  every node stays stored, so the move can be undone. **`conversation fork`** copies the branch ending at a node into a
  new session on the same project branch, leaving the original untouched. Both change the transcript, and `move-head`
  with `--switch-branch` the conversation's branch: no files are checked out, reset or published, and no commit
  changes. `move-head` is refused while a turn runs or messages wait in the queue. A move back can leave choices, which
  it takes as flags (see **Stop and continue choices** under [Agents](#agents-start-prompt-and-steer)):
  - `--subagents stop|continue` when subagents the session started after that node are still working or stopped:
    `stop` stops the working ones quietly, with their own subagents, and leaves the stopped ones stopped (their notices
    to the session are dropped, since its new branch never started them); `continue` lets the working ones keep
    working and continues the stopped ones, with their own stopped subagents, and they report to the session when they
    finish.
  - `--switch-branch` or `--stay-on-branch` when the conversation was on another branch at that node: switch back to
    that branch, or stay on the current one. The output names the branch the conversation is on.

  Nothing is chosen by default: a move that needs one of these flags and lacks it is refused, nothing moved
  (`continue_choice_required`), and the refusal names the subagents or the branches it concerns.
- **`search`** searches every conversation you read, your own and those teammates share with you (`--mine` leaves
  those out), newest first: messages, tool calls with their input, and tool errors and model failures (`--kind`). Every
  word must match, in any order, and the last word of each matches as a prefix (`fail` finds `failed`, a short commit
  hash its full one); punctuation separates words, so a path, ID or branch name matches as a phrase, and so do words
  in quotes. `--since` and `--until` take an ISO time or a duration back from now (`30m`, `12h`, `7d`, `2w`), `--limit`
  1 to 100 hits per page, `--cursor` the next page, and `--query` a text that starts with a dash. Each hit names its
  session and node, to open with `conversation inspect-node`. Tool outputs aren't searched, and secret-looking text is
  redacted from the index.

**Shell run outcomes.** A shell result saved in a conversation is a snapshot from when the call returned, so a long
command can still show `running`. For every run in the selected calls whose end the turn never saw, `inspect-work`
looks for its final outcome: the conversation's later results or exit notice for the same run, else its worker.
Summary rows then add `final_status=` (`exited`, `cancelled` or `failed`), `final_exitCode=`, `final_signal=`,
`completedAt=` and `final_source=` (`transcript`, `exit_notice` or `worker`), or the worker's `process_state=` for a run
that still runs, and every detail level ends with a `## Shell run outcomes` section. `--full` adds the end of each
finished run's output, within a fixed time and size budget. Finished `shell_poll` calls are folded into one annotation
unless `--include-polls` is given. When nothing knows the outcome, rows add `outcome_unavailable=<label>`:

| Label | Meaning |
| --- | --- |
| `worker_disconnected` | The run's worker or remote is enrolled but not connected, and its last report doesn't show the run finished. |
| `worker_logged_out` | No worker or remote with the run's label is enrolled any more. |
| `worker_replaced` | The label is now enrolled from another machine or state, which never held the run. |
| `previous_worker` | The run is on a worker the conversation left, which can't be asked about it (update that worker). |
| `run_not_found` | The worker has no record of the run for this conversation, for example in a fork. |
| `receipt_unknown` | The worker reports the run's outcome as unknown. |
| `lookup_failed` | Asking the worker failed or ran out of time. |
| `lookup_budget` | The request's budget of exact lookups was spent: narrow the range with `--calls`. |
| `no_worker` | The conversation has no worker. |
| `owner_worker` | Someone else's conversation: its owner's workers are never asked. |

An unavailable outcome doesn't mean that a command failed or still runs, and is never a reason to start it again.

**Someone else's conversation.** The reading commands (`conversation` with `--last`, `--raw` and `-f`, `overview`,
`inspect-node`, `inspect-work`, `files`, `file` and `sessions children`) also read a session a teammate shares with a
team of yours, or with you as one of its members, through the team, as its agent's model saw it, and a conversation
published to the web, as anyone with its link reads it, also without signing in. A published one's system prompt isn't
shown, since it holds its owner's instructions: `--system` says so. A line on stderr says whose it is and gives the team
page or the link (`shared` or `published` in `--json`). Nothing reaches its owner's workers, and only the files its owner
shares are listed. `move-head` and `fork` refuse a conversation that isn't yours.

**Links.** These commands take a conversation's link in place of its ID, as a URL or a path: `/p/<id>` (published to the
web), `/t/<team>/s/<id>` (a team's page), `/b/<project>/<branch>/chat/<id>` or `/workspace/chat/<id>` (its owner's chat),
or the `…/file` page of a team's page or a chat. A link on another server than the one `otti` reads is refused before
anything is sent; the legacy hosts `r5d.dev` and `stage.r5d.dev` count as `octomerge.dev` and `stage.octomerge.dev`.
A message's link, as a chat's Copy reference copies it, is its chat's link with `?item=<node-id>` (a search match's
link has `?match=<node-id>`): it names the node too, so `inspect-node`, `move-head` and `fork` take it alone, in place
of the session and the node. Given with a node ID that names another node, it is refused before anything is sent.

```bash
otti conversation SESSION_ID --last
otti conversation overview SESSION_ID --skeleton --tail 12
otti conversation inspect-work SESSION_ID WORK_ID --full --calls 12-20
otti conversation inspect-node 'https://octomerge.dev/b/my-project/main/chat/SESSION_ID?item=NODE_ID'
otti conversation move-head SESSION_ID NODE_ID --subagents stop --stay-on-branch
otti conversation https://octomerge.dev/p/SESSION_ID --last
otti conversation file SESSION_ID '$OTTI_ROOT/artifacts/SESSION_ID/clip.mp4' --output clip.mp4
otti -p my-project -b main search "create branch" --since 7d
```

### Agents: start, prompt and steer

```text
otti -p <project> session start --worker <label> (--worktree <branch> | --new-worktree <branch> --source worktree:<branch>|remote:<branch> [--working-tree carry|clean] [--wait|--no-wait]) [--model <id>] [--effort <effort>] [--speed standard|fast] [--daybreak on|off] [--provider <name>] [-f|--follow|--watch] [--tools] [--parent-session <session-id>] [--delay <duration> | --schedule <time> | --cron <expression> [--timezone <zone>]] [--draft] [--request-id <uuid>] ("<prompt>"|-|--prompt-file <path>)
otti session start --workspace [--worker <label>] [--model <id>] [--effort <effort>] [--speed standard|fast] [--daybreak on|off] [--provider <name>] [-f|--follow|--watch] [--tools] [--parent-session <session-id>] [--draft] [--request-id <uuid>] ("<prompt>"|-|--prompt-file <path>)
otti session status <session-id>
otti session prompt [--worker <label>|--move-to <label>] [--model <id>] [--effort <effort>] [--speed standard|fast] [--daybreak on|off] [--provider <name>] [--delivery queue|steer|force] [--kind <kind>] [--sender <name>] [--group all|this] [--request-id <uuid>] <session-id> ("<prompt>"|-|--prompt-file <path>)
otti session draft [--model <id>] [--effort <effort>] [--speed standard|fast] [--daybreak on|off] [--provider <name>] [--worker <label>] [--replace <draft-id>] [--request-id <uuid>] <session-id> ("<prompt>"|-|--prompt-file <path>)
otti session draft --discard <draft-id> <session-id>
otti session drafts <session-id>
otti session resume <session-id> --confirm [--group all|this] [--request-id <id>]
otti session compact <session-id> [--prompt "<instructions>"|--prompt-file <path|->] [--request-id <uuid>]
otti session stop <session-id> [--subagents stop|continue] [--parent tell|quiet] [--reason <text>]
otti session detach <session-id>
otti session set-worker <session-id> --worker <label> [--wait|--no-wait]
otti [-s <session-id>] session requests [--tool-call-id <id>]
otti -s <session-id> answer-questions [--worker <label>|--move-to <label>] [--model <id>] [--effort <effort>] [--speed standard|fast] [--daybreak on|off] [--provider <name>] [--group all|this] [--request-id <uuid>] -a1 "<answer>"|- ...
otti -s <session-id> answer-env-request [--worker <label>|--move-to <label>] [--model <id>] [--effort <effort>] [--speed standard|fast] [--daybreak on|off] [--provider <name>] [--group all|this] [--request-id <uuid>] [-e KEY=value] [--context <text>|-]
otti -s <session-id> dismiss-request [--tool-call-id <id>] [--quiet | --note "<text>"|-] [--worker <label>|--move-to <label>] [--model <id>] [--effort <effort>] [--speed standard|fast] [--daybreak on|off] [--provider <name>] [--group all|this] [--request-id <uuid>]
```

**`session start`** starts an ordinary agent session on an explicit worker and worktree; it never infers the project,
worker or prompt from the current shell. `--worktree` uses an existing branch. `--new-worktree` creates a branch in the
request first, as `create branch` does (same `--source`, `--working-tree` and `--wait`/`--no-wait`), then starts the
session; the start prints `Source` and `Working tree` lines, and the session's first message says which mode applies.
`--workspace` starts a chat without a project instead, across your account workspace; without `--worker` it runs on your
default worker or your only live workspace worker. Without `--model` a session runs on the project and branch's default
model (the account's for `--workspace`). `-f` attaches after the start and follows the session; `--tools` includes tool
calls. Task specialization belongs in the prompt: there are no predefined agent types.

- `--delay <duration>` (`30s`, `10m`, `2h`, `1d`; up to 365 days), `--schedule <time>` (an ISO timestamp with `Z` or an
  offset) or `--cron <expression>` (five numeric fields, with `--timezone <IANA zone>`, UTC by default) schedules the
  start on an existing `--worktree` instead; scheduling refuses `--new-worktree`, `-f` and `--tools`. See
  [Schedules](#schedules).
- `--parent-session <session-id>` makes the session a subagent of any conversation of your account, in any project,
  like the agent's `start_subagent` tool: the parent is woken with a completion notice. The parent must exist and not be
  an automatic remediation task, and a parent can have as many queued, running or waiting children as its worker has
  command slots, less one (15 with the default 16).
- `--request-id <uuid>` keeps the creation's identity: after an uncertain answer, retry the identical command with the
  same ID, which returns the same session.
- `--draft` creates the session with the prompt as its draft instead of sending it (see **Drafts** below): nothing runs
  until the user sends it from the chat, so it takes no `-f`, `--tools`, `--delay`, `--schedule` or `--cron`. The
  output's first line names the draft (`draft: { id, revision }` in `--json`).

The server records the author of the first message from the launching credential; a parent link only chooses who is
notified on completion.

**`session prompt`** sends a message to any session you can access, including one started in the web app. It reaches
the session on the worker it runs on now and never moves it, whichever worker the sender runs on; the receipt names
that worker.

- `--worker <label>` only checks: when the session runs on another worker, or none, the prompt is refused
  (`recipient_on_another_worker`) and nothing is delivered or moved. `--move-to <label>` moves an idle or stopped session
  to that worker first, as `session set-worker` does; the receipt and the message the recipient's agent reads both say
  it moved. A session without a worker takes a prompt only with `--move-to` (`recipient_without_worker`).
- `--delivery` decides how the prompt reaches a busy agent: `steer` (the default) lands after the agent's next tool
  result and ends a `wait`; `queue` waits until the agent ends its whole turn with its final answer; `force` aborts the
  current round of tool calls and continues from the prompt. A `wait` doesn't end a turn: an agent coordinating
  subagents can spend hours in waits, and a queued message reaches it only after all of that work. Steer what the
  recipient may act on before its turn ends (reports to a parent included), force only to interrupt the current tool
  round, and queue only a follow-up for after the turn.
- `--kind` says what the message asks of its recipient: `direction` (it changes or adds to the recipient's work: an
  instruction, a decision, someone's answer passed on, or a change to or the end of an earlier direction), `question`
  (it needs the recipient's answer or decision), `answer` (it answers a question the recipient asked in a message),
  `report` (progress, results or findings) or `notification` (an acknowledgement, or a notice that something is ready or
  has started; it asks nothing new). A message that mixes them takes the kind that asks the most. The recipient reads the
  kind in the message's header, and the chat labels the message with it. When the recipient's context is reset, its
  fresh context quotes word for word the latest direction, question or answer of the session that started it, and the
  messages the model writing its summary chose to keep; never a notification. A message without `--kind` from the
  session that started the recipient counts as a direction.
- `--sender <name>` adds a display title of at most 200 characters; a longer one is refused before anything is sent. It is
  a label, never an identity: the recipient sees the sending session's verified ID and name. In an agent shell it
  defaults to `OTTI_SESSION_NAME`, shortened to fit.
- The session keeps its current model and options. `--model` (with the options you name, else that model's defaults)
  changes them from that message on, and `--effort`, `--speed` or `--daybreak` without `--model` keeps the model with that
  option; omit them in reports and coordination messages to another agent.
- A command that prompts its own session (`"$OTTI_SESSION_ID"`) is how a long command wakes the agent that started it
  once its turn has ended, since a command's exit wakes its agent only while the agent waits.

**Prompt text.** A prompt is its words, `-` to read it from stdin, or `--prompt-file <path>` (whose `-` reads stdin too),
for `session start` and `session draft` as for `session prompt`. Words are what your shell leaves of them: inside double
quotes it expands `$VAR`, backticks and `$(…)`, and a substitution that fails is replaced by nothing while the command
still succeeds, so the session gets an altered message. Give a message with code, commands, paths, `$` or backticks on
stdin from a heredoc with a quoted delimiter, which the shell passes as written, or in a file:

```bash
otti session prompt --prompt-file - SESSION_ID <<'EOF'
Remove exactly those: `docker rm -f -v <name>`, plus the directory in $TMPDIR.
EOF
```

`answer-questions -aN -`, `answer-env-request --context -` and `dismiss-request --note -` read stdin the same way; a
command reads one text from stdin at most. Text from stdin or a file must be UTF-8 without NUL characters; it is sent
without its leading and trailing whitespace, and an empty one is refused before anything is sent (an agent's command has
a closed stdin unless it pipes or redirects one).

A message, a draft, an answer and the prompt of a schedule or a queued job have at most 200,000 characters. A longer one is
refused before anything is sent: put longer text in a file the agent can read, and name the file in the message.

**Receipts and retries.** The output of a prompt or answer is a short receipt. Its first line is the delivery:
`Delivery: steered`, `forced`, `starting`, `queued` or `blocked`, with what that means for this recipient (for a queued
message, that it is held until the recipient's turn ends). The next lines say whether `--move-to` moved the recipient,
name the message (and its queue item while queued), say why a blocked one waits, and give the recipient, its worker,
status and queued inputs; `session status` prints the rest. `--json` includes
`messageDelivery: { messageId, queueId, status, blocker, worker, move }`. A blocked delivery doesn't start a generation:
inspect its reason and the queue in the session UI instead of sending duplicates. Delivery is not acknowledgment: when a
change depends on another session pausing, wait for its explicit reply.

Each prompt and answer has a request ID; `--request-id <uuid>` chooses it. A call whose outcome is unknown (no answer,
or a server error that may have come after the input was recorded) prints the ID it used: check `session status` or the
conversation first, then retry only the identical command with that ID. The server accepts an ID at most once and
rejects the same ID with a different payload; a new ID is a new message. A refusal prints only its reason: nothing was
accepted. When the input was accepted but the status can't be read afterwards, the command still succeeds and says
`status unavailable`; the input was delivered, so don't send it again.

**The other commands:**

- **`session status`** reports the run lifecycle, last activity, waits and wake conditions, recovery blockers (such as
  `model_failure`, `pending_tool_replay`, `maintenance` or `workspace_remediation`), queued inputs with their senders,
  and child sessions (`Child sessions: <active> active of <total>`), with the launch-time `Source` and `Working tree`.
  It prints the model, effort and provider the session runs on (see **The model a session runs on** below), and which
  flags a Stop or a continuation of the session needs (see **Stop and continue choices** below).
  While a new worktree is still being set up, a `Provisioning` line says where its creation stands in the worker's
  queue. Status prints no commit hash, which would be stale by the time you act on it: find the branch's commits with
  git in its checkout, as the `Branch state` line says. `completed` means one execution ended, not that the task
  succeeded. For `pending_tool_replay`, check the named tools and the current files before deciding whether their
  actions can be repeated; to continue without replaying them, an authorized user can use Send now on a queued
  message in the session UI.
- **`session resume`** continues retained work on the session's worker without a new prompt or a model change.
  `--confirm` asserts that the user authorized the resume: agents must have that authorization first. Queued acceptance
  is not execution, and uncertain tool results still need reconciling. Reuse `--request-id` after an uncertain answer.
  A session stopped together with other sessions needs `--group all|this`.
- **`session compact`** compacts a session's context as a full context window does: its model writes a summary and the
  session continues in a fresh context that starts from it. `--prompt` or `--prompt-file` gives instructions for the
  summary, at most 2,000 characters. A working session compacts at its next tool boundary. An idle or waiting one
  compacts at once, and so does one a Stop holds, which stays stopped: `session resume` continues it from the fresh
  context. One a model failure stopped, or whose tool calls wait to be run again, or whose worker isn't connected,
  compacts when it continues. A compaction already running exits 3 with nothing recorded; a session with nothing to
  compact, a passive one or one paused for recovery is refused (exit 1).
- **`session stop`** stops the agent's current generation. Where a Stop can mean more than one thing (the session has
  subagents at work, or it is a subagent and someone other than the session that started it stops it), a flag says
  which: see **Stop and continue choices** below. The session's processes keep running: stop them with `ps stop`.
- **`session detach`** makes a subagent a top-level conversation: its turns and questions no longer wake or reach the
  session that started it, which is told once if it is working. Its conversation, checkout, worker and own subagents
  stay; teams, and teammates it is shared with, that read it through the session that started it keep reading it. It
  can't be undone.
- **`session set-worker`** moves a stopped session to another connected worker, as the composer's worker selector does:
  it publishes the current worker's workspace, synchronizes the target and switches, and the session resumes there on
  its next prompt. Commands and terminals started earlier stay on their worker. A running agent moves itself with its
  `switch_worker` tool.
- **`session requests`** lists the acting session's questions and environment requests on its current branch, oldest
  first, and what became of each: open, replied, answered, or dismissed, by whom and when. A quiet dismissal tells the
  asking agent nothing, so this is how an agent learns that a request it waits for was dismissed.
- **`answer-questions`** and **`answer-env-request`** reply to the session's newest open questions or environment request;
  `answer-env-request` gives values (each with the lifetime the request suggests), context, or both. An agent's answer
  counts like yours: the asking agent and the chat name that agent. A prompt never answers a request.
- **`dismiss-request`** closes a question or environment request without answering it: the one whose call
  `--tool-call-id` names (`conversation overview` shows each request's `toolCallId`), else the newest open one. The
  asking agent is told, with your `--note`; `--quiet` tells it nothing and takes no `--note`, `--move-to`,
  `--group` or choice of a model. An MCP server's request is answered only in the chat.

`answer-questions`, `answer-env-request` and `dismiss-request` take `--worker`, `--move-to`, `--model`, `--effort`,
`--speed`, `--daybreak`, `--provider`, `--group` and `--request-id` as `session prompt` does.

**Drafts.** `session draft` saves a message in a session as a draft for the user to send, instead of sending it. The
user sees each draft as a chip above the chat's composer, where they read it, edit it, send it or
discard it; so does a teammate they gave prompt access to the chat. Nothing runs until one of them sends the draft, from
the chat: once sent, it is that person's message. Use it for a prompt the user should review before anything runs, in
any session the user owns, an agent's own (`"$OTTI_SESSION_ID"`) included; `session start --draft` makes one the first
message of a new session.

- The draft's text is given as a prompt's is (words, `-`, or `--prompt-file`; see **Prompt text** above), and a draft
  saved with otti carries text only: file references in its text work as in a prompt. A session holds at most 50 drafts.
- `--model`, `--effort`, `--speed`, `--daybreak` and `--provider` choose the model the message is sent with, as for
  `session prompt` (an option alone: the model the session runs on now, with it); without them, a new draft names no
  model.
  `--worker <label>` is the worker it is sent to: sending it to another worker than the session's moves the session
  there, as the chat's worker menu does (unlike `session prompt --worker`, which only checks). Without it, a new
  draft goes to the session's worker.
- The output names the draft's ID. A call whose outcome is unknown prints it as a request ID: check `session drafts`,
  then retry the identical command with `--request-id <id>`, which saves the draft once. A refusal prints only its
  reason.
- `--replace <draft-id>` saves a new version of a draft in place of the revision it reads first, so a change made
  meanwhile is refused, never overwritten. The new version keeps the draft's model, worker and files unless
  `--model`, one of its options, `--provider` or `--worker` name others. `--discard <draft-id>` withdraws a draft; one that is
  gone already (sent or discarded) is reported, and nothing changes.
- An agent replaces or withdraws only the drafts it saved, and only until a person changes one: their change makes
  the draft theirs. Any other attempt is refused with the reason.
- **`session drafts`** lists a session's drafts, newest first: each one's ID, revision, when it was last saved, who
  wrote it (the user, a teammate with prompt access, or the agent session that saved it, by its name and the start of its
  ID, marked `edited by` the person who changed it, and with the teammate who took it out of the queue, where it waited as
  a message), the model and worker it names, and its first line. `--json` gives every field and the
  whole text. Output read with a person's own credential calls the user `you`. Only the session's owner lists its
  drafts, with their own credential or an agent's; a teammate reads them on the shared session's page.

**The model a session runs on.** `session status` prints the model, effort and provider the conversation's head runs
on (`Model:`, `Effort:` and `Provider:` lines, with `Speed:` and `Daybreak:` when they aren't the default; `model` in
`--json`): what its next model step uses, and what a resume, or a prompt that names no model or option, keeps. They are
those the latest input on the path to the selected head chose (a message's model and options, the flags on `session
start` or `session prompt`, or a model chosen with Resume in the chat), else the default model of the project and branch (the account's, for a workspace chat),
which the session then follows. A delivered message that changes the model, a Resume that chooses one, or
`conversation move-head` back to an earlier turn changes them. A queued message that will change them says so on its
line (`; switches the model to <id> at <effort> effort when delivered`). Nothing is guessed:

- `Model:` says `can't run`, with the reason, when what the head selects can't run (a deleted provider or model, an
  effort the model doesn't take, no provider set up): its next model step is refused.
- `Model:`, `Effort:` and `Provider:` say `unknown`, the model's line with the reason, when the conversation's history
  can't be read right now.
- A model that takes no effort prints `Effort: not applicable`.
- A teammate's or a published session's status names no provider.

In `--json`, `model.state` is `resolved`, `unavailable` or `unknown`, and `model.source` says whether an input chose
the model (`input`) or the default runs (`default`). `describe session` resolves the model, effort and provider the
same way.

**Stop and continue choices.** Where stopping a session, or continuing a stopped one, can mean more than one thing in
an orchestration of agents, the command says which with a flag. Nothing is chosen by default: a command that leaves a
choice open is refused before anything happens, nothing stopped or sent (`stop_choice_required` for a Stop,
`continue_choice_required` for a continuation), and the refusal names the flags it needs and the sessions they
concern. A flag whose choice doesn't apply is accepted and ignored. `session status` says which flags a Stop of the
session needs (`A Stop needs:`) and, while it is stopped, which a continuation needs (`Continuing needs:`, with the
sessions stopped together, what `--group all` does to each and why one can't continue now); `choices` in `--json`.

- `session stop --subagents stop|continue` is needed when the session has subagents at work (queued, running, waiting
  or blocked, at any depth): `stop` stops them too; `continue` stops only this session and leaves them working, and
  their reports wait for it until it is continued.
- `session stop --parent tell|quiet` is needed when the session is a subagent and the session that started it isn't
  the one stopping it (an agent stopping its own child isn't asked). `tell` tells that session, with `--reason <text>`
  if you give one: the user's words, at most 2,000 characters, from a person's credential only. `quiet` doesn't tell
  it, and takes no `--reason`; the stopped session's status then says so:
  `Paused quietly by the user: the session that started it wasn't told.` The user or any agent may continue it with a
  message or `session resume`.
- `--group all|this` is needed to continue a session that was stopped together with other sessions (by a Stop that
  reached them all, a database restore's Stop, or a model failure that spread from a subagent to the sessions above
  it): by `session resume`, and while such a Stop holds the session, by `session prompt`, `answer-questions`,
  `answer-env-request` and `dismiss-request` (not `--quiet`, which continues nothing). `all` continues every one of
  them, each resuming or going back to waiting or to idle, and removes the stop notices they left; `this` continues
  only this session, which reads that the others stay stopped. `session resume --group all` prints how many did what
  (`group` in `--json`), for example
  `Continued together (--group all): 4 sessions: 2 resumed, 1 back to waiting, 1 back to idle; 3 stop notices removed.`
  A prompt or an answer with `--group all` is refused where continuing them would run interrupted tool calls again:
  `session resume --confirm --group all` confirms that.
- `conversation move-head` takes `--subagents stop|continue` and `--switch-branch` or `--stay-on-branch` for a move
  back ([Conversations](#conversations)).

```bash
otti -p my-project session start --worker WORKER_LABEL --worktree main "Explore the failure"
otti -p my-project session start --worker WORKER_LABEL --new-worktree fix/tests --source worktree:main \
  --model claude-opus-5-6 --effort high -f "Fix the failing tests"
otti session start --workspace "Check which workers are connected and summarize disk usage"
otti session prompt --delivery steer SESSION_ID "Also check the migration"
otti session prompt --kind report PARENT_SESSION_ID "Previs 2 is rendered: renders/previs-2.mp4"
otti session prompt --move-to my-mac SESSION_ID "Run the macOS tests"
otti session draft --prompt-file - SESSION_ID <<'EOF'
Review the migration in `drizzle/` before we ship it.
EOF
otti session drafts SESSION_ID
otti session draft --discard DRAFT_ID SESSION_ID
otti -p my-project session start --worker WORKER_LABEL --worktree main --draft "Triage the new issues"
otti -s SESSION_ID answer-questions -a1 "Recipe Collection" -a2 - < answer.md
otti -s SESSION_ID dismiss-request --note "Answered in my message"
otti session stop SESSION_ID --subagents continue
otti session stop SUBAGENT_SESSION_ID --parent tell --reason "I'm taking this over"
otti session resume SESSION_ID --confirm --group all
otti session prompt --group this SESSION_ID "Continue alone: the others stay stopped"
```

### Models, skills and MCP servers

```text
otti [-p <project> [-b <branch>]] get models
otti [-s <session-id> | -p <project> [-b <branch>]] get skills
otti [-s <session-id> | -p <project>] get mcp-servers
```

- **`get models`** lists the models your enabled providers offer: each model's ID, provider, the efforts it accepts (its
  default marked `*`), the options beside them where a model offers any, and what it is for. The model marked `(default)` is the one the project and branch given with `-p`
  and `-b` run on without `--model`, else the account's. Settings → Models enables providers and chooses defaults.
- `--model <id>` takes an ID that list shows, and `--effort <effort>` one of its efforts: `none`, `minimal`, `low`,
  `medium`, `high`, `xhigh` or `max`. A model ID resolves on the provider `--provider <name>` names (a unique start of
  its name is enough), else on the default provider when it offers the ID, else on the one enabled provider that does;
  otherwise it is refused with the matches, so `--provider` is needed only when two providers offer the same ID. Agents
  look models up the same way, and their `start_subagent` tool takes the same `model`, options and `provider`.
- `--speed fast` and `--daybreak on` are for models that list `fast` and `daybreak` under OPTIONS: Codex models, through
  Octomerge Connect, as far as OpenAI offers them to the ChatGPT account signed in there. Fast is Codex's Fast mode: faster
  answers at twice the price. Daybreak refuses less in authorized security work, for accounts OpenAI approved. A session
  runs at `standard` speed without Daybreak unless you name them, or its prompts did; `--speed standard` and `--daybreak
  off` turn them off. Naming one for a model that doesn't offer it is refused.
- **`get skills`** lists the skills a conversation can use, which its agent looks up before a task: the account's
  (`$OTTI_ROOT/skills/<name>/SKILL.md`) and its project branch's (`.agents/skills/<name>/SKILL.md` and
  `.claude/skills/<name>/SKILL.md` in the checkout), project skills first, each with its scope, name, description and
  path. Skills with invalid front matter are listed apart, with why. The conversation is `-s`, else `OTTI_SESSION_ID`;
  `-p` (and `-b`, else the primary branch) names a branch instead; with neither, only the account's skills are listed.
- **`get mcp-servers`** lists the MCP servers a conversation's agent reaches: each server's name and slug, its status as
  last checked, its tools (and those left out) and its own instructions, fenced as third-party text. It reads the
  cached tool lists and contacts no server. `-s`, else `OTTI_SESSION_ID`, names the conversation; `-p` a project's
  conversations; with neither, the account workspace's.

### Schedules

```text
otti [-p <project>] schedule list [--worker <label>]
otti schedule remove <schedule-id>
```

`session start --delay|--schedule|--cron` creates a schedule, which the server keeps and runs: the command can exit at
once. Each occurrence starts a fresh session with the saved prompt, worker, worktree, model and effort. **`schedule
list`** lists schedules of every worker, or of the one `--worker` names, with their next and last runs and last result.
**`schedule remove`** removes a schedule's future runs that no run has claimed yet; it never stops a session already
started (use `session stop`). See the manual's
[scheduled sessions](https://docs.octomerge.dev/cli/otti#scheduled-sessions) for retries and missed runs.

### Work queues

```text
otti queue list [<queue>] [--finished <n>]
otti queue show <queue>#<n>
otti queue create <queue> [--note <text>] [--ttl <duration>]
otti queue set <queue> [--note <text>|--no-note] [--ttl <duration>]
otti queue delete <queue>
otti [-s <session-id>] queue add <queue> --note <text> [--ttl <duration>] [--to-front|--ahead-of <job>|--behind <job>] [--kind <kind>] [--request-id <uuid>] ["<message>"|-|--prompt-file <path>]
otti -p <project> session start --worker <label> --worktree <branch> --queue <queue> --note <text> [--ttl <duration>] [--to-front|--ahead-of <job>|--behind <job>] ["<prompt>"|-|--prompt-file <path>]
otti queue done <queue>#<n> [--note <text>]
otti queue renew <queue>#<n> [--ttl <duration>]
otti queue move <queue>#<n> --to-front|--to-back|--ahead-of <job>|--behind <job>
otti queue remove <queue>#<n> [--reason <text>]
```

A work queue is a named shared resource of the account, such as a deployment or a machine, that one job at a time
holds. Use one to orchestrate several big tasks, across sessions, that compete for that thing or must follow each other.
It is not for ordinary sequencing within one task: there, do the next step yourself, wait for your own command or
subagent, or message the other session with `session prompt`. Nothing uses a queue by itself. A job is a turn: **`queue add`** adds one that wakes the acting session (`-s`, else `OTTI_SESSION_ID`) with an
optional message, and **`session start --queue`** one that starts a new session from the prompt, with the target, model
and parent flags of a scheduled start. A job added to a free queue is in progress at once; otherwise it waits in line,
at the back or where `--to-front`, `--ahead-of` or `--behind` put it. Jobs are named `<queue>#<number>`, such as
`release#12`; quote the name in shells that give `#` a meaning.

The job in progress holds the queue until someone marks it done with **`queue done`**, the only way a job ends: that
hands the queue at once to the next waiting job whose session can take work. Its session is woken with a notice
(`queue_turn`) that names the job, its lease and the message, or its session is started from the prompt. A job whose
session is stopped or archived, or whose worker is offline, keeps its place, and the jobs behind it go first
meanwhile. A lease (`--ttl`, 60 minutes unless the queue or the job names another) only tells: when it runs out, the
session holding the queue and whoever added the job are told once (`queue_job`), and the queue stays held; **`queue
renew`** restarts it. **`queue move`** and **`queue remove`** change the waiting line (a removed job won't get its turn). Anyone in the account, a person
or an agent, may take any of these actions, and each job's history records who did what. **`queue list`** shows each
queue's job in progress, its waiting jobs in order (with why one can't start now) and its latest finished jobs.

### Coordination claims

```text
otti [-s <session-id>] [-p <project> --branch <branch>] session claim <topic> [--ttl <duration>] [--note <text>] [--notify] [--status|--renew|--release]
otti [-s <session-id>] [-p <project> --branch <branch>] session claims
```

A claim gives one session a named topic within its project branch, or with `-p` and `--branch` (both or neither) on
another checkout of the same user, until it releases the claim or the claim expires. One call wins; a losing call prints
the holder and expiry. `--notify` also registers the losing session to be woken (`claim_released`) when the claim frees
up; it then claims again, since the claim isn't reserved for it. `--status` reads a claim, `--renew` restarts your lease
from now and `--release` gives it up; both are fenced to the holder. `--ttl` takes whole seconds or a duration (`90s`,
`30m`, `2h`), from 1s to 24h (below 60s counts as 60s), 30 minutes by default. The reserved topic `checkout` declares
writes of tracked files in that checkout: a session holds its own branch's `checkout` implicitly while it runs, has
queued input or waits. Claims are advisory: nothing stops a command from writing. `session claims` lists the claims
with holder, origin branch, generation and expiry. See [coordination claims](https://docs.octomerge.dev/platform/claims).

### Sharing, teams and work items

```text
otti share session [<session-id>] --team <team> [--member <member>... [--no-email]]
otti share branch --team <team> [-p <project> -b <branch>]
otti share project --team <team> [-p <project>]
otti share list [<session-id>]
otti teams sidebar <team> [show|hide <project>...|--all]
otti teams sessions <team> [<project>] [--branch <branch>] [--status <status>[,<status>...]] [--archived] [--tsv] [--no-headers]
otti [-s <session-id>] session work-items list
otti [-s <session-id>] session work-items add --url <url> [--label <label>] [--short-label <text>] [--title <text>] [--icon issue|pull-request|link]
otti [-s <session-id>] session work-items remove --url <url>
```

- **`share`** shares, read-only, with a team you are a member of: a session with the subagents it starts, every session
  of its branch, or every session of its project, earlier and later ones, as the web's Share… dialog does. The team's
  members can read the whole transcript, including tool output, and follow it live; they can't fork it or reach your
  workers, and need prompt access, which you give in the app (the session's Share… dialog), to write in it, stop it
  or answer its questions. `share session` shares the acting session (`-s`, else `OTTI_SESSION_ID`)
  unless an ID is given; `share branch` and `share project` its branch or project unless `-p` (and `-b`) name one. An
  account workspace chat has no branch or project: share it by session. Sharing what is already shared adds nothing.
  Revoke a share in the app (the session's Share… dialog, or the team's Members and shares page), and publish or
  unpublish a conversation in its Share… dialog. Where the server sells plans, a team without the Team plan shares only
  a few sessions at a time and no whole branch or project: the refusal names the ones it shares and who can get the plan.
- **`share session --member`** shares the session with specific members of the team instead of the whole team, by handle
  or account ID, comma-separated or repeated (`--member priya,sam`). They read it as a member reads what the team reads;
  the rest of the team doesn't, nor do the team's API key, event feed and webhooks. Each is told by email, unless they
  turned these emails off; `--no-email` tells nobody.
- **`share list`** lists the shares that cover a session (its own, its branch's, its project's and those of the session
  that started it) with each team's page of its branch, which a pull request description can link, names the specific
  members it is shared with, and says who has prompt access and until when (`prompters` in `--json`), and whether the
  session is published to the web, with its link and whether its branch's code shows there.
- **`teams sidebar`** lists a team's projects with whether your sidebar shows each, or shows or hides some: by repository
  key (`github.com/acme/api`), owner and name (`acme/api`), name (`api`) where it is unique, a member's account
  workspace chats as `priya/workspace`, or `--all`. Only you see your choice.
- **`teams sessions`** lists the conversations a team reads, as its team page does: its members' shared top-level
  sessions in every project, with direct-child counts, newest first, as `@<owner>/<project>`. `<project>` narrows them
  to one project (named as above, or `@<owner>/<project>`); `--status` takes `provisioning`, `running`,
  `waiting_for_input`, `completed`, `failed`, `stopped` or `idle`; `--archived` lists those archived for the team. It
  works with a team API key too.
- **`session work-items`** manages the tracker items the acting session works on, which the app shows as badges on it
  and teams it is shared with read. `--url` is an item's link and identity (adding a URL the session has updates that
  item), `--label` its text where there is room (`acme/api#42`), `--short-label` its text in compact rows (`#42`; the
  label when omitted), `--title` its tooltip and `--icon` `issue`, `pull-request` or `link` (the default). Without a
  label, the server labels the URL by its host's conventions. An item with the `pull-request` icon is the branch's
  review where the project's git provider finds none. A session has at most 20.

See [teams](https://docs.octomerge.dev/platform/teams), [publish chats](https://docs.octomerge.dev/platform/publish-chats)
and [launch links](https://docs.octomerge.dev/platform/launch-links).

### Processes and transfers

```text
otti ps list [--worker <label>] [--subagents]
otti ps history [--worker <label>] [--limit <n>]
otti ps inspect <run-id>
otti ps stop <run-id>
otti ps release <run-id> --confirm
otti -s <session-id> ps stop --all [--subagents]
otti session process-log <run-id> [--tail <n>] [--grep <pattern>]
otti transfer list <session-id>
otti transfer cancel <session-id> <operation-id>
```

- **`ps list`** shows the active long-running commands Octomerge manages on your workers, open terminals included; it is
  not the host's process table. `-p`, `-b` and `-s` filter it and `--worker` selects a worker; with a session,
  `--subagents` adds its subagents' processes at any depth. **`ps history`** lists recent runs (the 50 newest by
  default, `--limit` 1 to 200), and **`ps inspect`** shows a run's metadata and the ends of its stdout and stderr.
- **A worker that isn't reporting** (it is disconnected, restarting or not responding) keeps its processes in these
  lists as it last reported them. They may have ended since, so their status reads `stale (running 39s ago)`, and a note
  under the list names the worker, why and when it last reported. `--json` prints the same array: those processes have
  `stale: true`, `observedAt` says when their worker last reported and `status` what it reported. stderr then says that
  the list is incomplete, and the command exits 1. `ps inspect` shows such a process the same way, without its output,
  and exits 1. Once the worker reports again, a process that ended meanwhile has the time it really ended as `Completed`
  (`completedAt`); `Updated` (`updatedAt`) is when its worker learned of it.
- **`ps stop`** sends `SIGTERM` to every process of a run (a terminal gets a hangup) and waits for it to exit; what still
  runs 10 seconds later is killed. When its worker can't confirm that the processes are gone, it says why and exits 1,
  and the run is listed as unresolved; stopping it again tries again. **`-s <session-id> ps stop --all`** does that for
  every running process of a conversation (and with `--subagents` its subagents'), and lists those on workers that aren't
  connected. **`ps release`** releases an unresolved run: its worker stops tracking and signalling it, which may leave
  it running, and frees its command slot.
- **`session process-log`** prints a run's stored stdout and stderr from the server, where Octomerge keeps every run's
  output (the `logPath` in tool results names that store, not a file on the worker): the last 32 KiB of each stream, of
  these the last lines (`--tail <n>`), or the lines matching a JavaScript regular expression (`--grep`; with `--tail`,
  the last n matches). Each stream is printed under a `==> stdout <==` or `==> stderr <==` header, and a summary goes to
  stderr; it says so when lines you asked for may be missing because the stream is longer.
- **`transfer list`** lists a conversation's artifact transfers, such as browser downloads and uploads, with their state,
  acknowledged bytes, rate and time remaining. **`transfer cancel`** cancels a running one; the bytes it acknowledged
  are kept for a resume.

A process belongs to the worker it runs on: when a conversation moves to another worker, its commands keep running
where they started, and `ps` and `process-log` still reach them there while that worker is connected. Inside an agent's
shell, the agent's credential lists and stops runs on every worker, as yours does.

A worker runs a limited number of agent commands at once, its command slots: 16 unless you choose another number from 1
to 100 (Settings → Workers, or `account workers set <label> --command-slots <n|default>`). Every conversation on the
worker shares them, and an `otti` command that an agent runs in its shell takes one like any other command. Terminals
have slots of their own. A command that finds every slot in use is refused before it starts (`capacity_busy`); nothing
queues or retries it.

### Shell

```text
otti -p <project> -b <branch> [-s <session-id>] shell [--worker <label>] [-c <command>] [--tty] [--shell bash|zsh|sh|pwsh|powershell|cmd]
```

`shell` connects to the same live worker terminal as the web app's Shell tab. `--worker` names the worker, or `-s` a
conversation whose worker and checkout to use; an agent shell that names neither uses its own worker. It opens the
worker's shell unless `--shell` names another (`pwsh`, `powershell` and `cmd` on one that runs in Windows itself): a
shell the worker lacks falls back within its family (zsh to bash to sh, pwsh to powershell), and one whose family it
lacks is refused.

- Without `-c` it attaches your terminal interactively.
- With `-c` (`--command`) it runs one command and exits with its status, or with 128 plus the signal number when a signal
  ended it (129 after `ps stop` or a hangup).
- The command gets a PTY when `otti`'s stdin and stdout are both terminals, or with `--tty` (`-t`): its output then
  combines stdout and stderr, with CRLF line endings and possibly terminal control sequences. Otherwise (a script, a
  pipe, a redirect, an agent's shell) it runs without a PTY, like `ssh host command`: its stdout and stderr arrive on
  `otti`'s exactly as written, `otti`'s stdin is its stdin, and Ctrl-C stops it, exiting 130. When `otti`'s input has
  already ended as it starts (`</dev/null`, an agent's closed stdin), the command starts with its stdin closed.
- When the worker ended the shell (a stop, a limit, a hangup) it prints why on stderr and never exits 0. SIGTERM or
  SIGHUP stops `otti shell` and the remote shell with it. It rides out a worker update or a server deployment by
  repeating its requests for up to three minutes, then it says why and exits 1. In a terminal it says after 10 seconds
  without an answer that it waits, and Ctrl-C then leaves it (exit 130). A shell whose `otti shell` is gone is hung up 10
  minutes later.

```bash
otti -p my-project -b main shell --worker WORKER_LABEL
otti -p my-project -b main -s SESSION_ID shell -c "bun test"
otti -p my-project -b main shell --worker WORKER_LABEL -c "git log -3" > log.txt
otti -p my-project -b main shell --worker WORKER_LABEL --tty -c htop
```

## License

MIT License; see the LICENSE file. The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.

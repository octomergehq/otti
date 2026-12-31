# @octomerge/otti-worker

`otti-worker` connects a machine to your [Octomerge](https://octomerge.dev) account as a worker, where agents run their commands, terminals and workspace, or, with `--remote`, as a remote, which runs agents' commands without holding a workspace.

## Install

```sh
bun install --global --backend=copyfile --exact @octomerge/otti-worker @octomerge/otti --registry https://npm.octomerge.dev
```

It runs on [Bun](https://bun.sh) 1.4 or newer, with Node.js, npm and Git 2.42 or newer. With npm: `npm install -g @octomerge/otti-worker @octomerge/otti --registry https://npm.octomerge.dev`. Settings → Workers shows the commands pinned to the version your server runs.

## Sign in and start

```sh
otti-worker auth
otti-worker start --label <label>
```

`auth` (or `auth login`) signs the machine in by approving a code in the browser. It asks for Full access, which a worker with a workspace needs; `--remote` asks for Remote, enough for a remote, and `--remote --secrets` for Remote with your secrets. `auth start` and `auth finish` split the approval into two non-blocking steps for SSH and scripts, and `--enroll <token>` signs the machine in for one worker label with a one-time enrollment token from Settings → Workers. The sign-in is the machine's one account credential, saved in `~/.config/otti/config.json` and shared with `otti` and `otti-browser`; `auth status` shows it and `auth logout` revokes it.

`start --label <label>` connects a worker with a workspace, and `start --remote --label <label> [--cwd <dir>]` a remote. Its main options are `--root <dir>` (the worker's state: else `OTTI_WORKER_ROOT`, else `~/.local/share/otti`), `--base-url <url>`, `--config <path>`, `--token <credential>`, `--initial-sync merge|reset`, `--shell <shell>`, `--description <text>` and `--auto-update` or `--no-auto-update`. The server and credential resolve as for `otti` (`OTTI_BASE_URL`, `OTTI_TOKEN`), and `OTTI_LOG_TIMESTAMPS=on` or `off` chooses whether every log line starts with its time. `otti-worker move --to <dir>` moves a stopped worker's state to another directory on the same file system, and the worker keeps its identity and workspace there; on a machine an earlier release set up, `otti-worker move --to ~/.local/share/otti` with every client stopped moves its workers' state, its sign-in and its browser's state to the current paths in one go. `otti-worker --help` explains every option.

## Platforms

Linux, macOS and Windows run workers with a workspace, and remotes. On Windows a worker needs [Git for Windows](https://gitforwindows.org): commands and terminals run in its Git Bash unless `--shell` names `pwsh`, `powershell` or `cmd`, and a worker with a workspace keeps its checkouts with its Git. The manual describes running the worker [as a service](https://docs.octomerge.dev/get-started/worker-service) and [in a container](https://docs.octomerge.dev/get-started/worker-container).

## Updates

A started worker updates itself, following the server it connects to: once an update is ready it finishes the workspace operations already running and restarts into it, and running shells and terminals keep running. `--no-auto-update` turns automatic updates off and `--auto-update` turns them back on; the choice is saved for later starts. Running the install again updates the commands too.

## How this package works

This package holds the `otti-worker` command. It starts `@ricsam/r5d-worker`, the worker's working package, at exactly the same version; the working package keeps its own name so that installed workers keep updating themselves. `otti-worker --version` prints `otti-worker <version>`. A worker installed before this package keeps its `r5d-worker` command; installing this package and starting `otti-worker` with the same `--root` and label keeps its identity, its sign-in and its workspace.

The manual: [Connect a worker](https://docs.octomerge.dev/get-started/add-worker).

## License

MIT License; see the LICENSE file. The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.

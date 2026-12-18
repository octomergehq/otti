# @octomerge/otti

`otti` is the command-line client of [Octomerge](https://octomerge.dev): start, prompt and follow agent sessions, manage projects, workers and credentials, and read conversations from a terminal or a script.

## Install

```sh
bun install --global --backend=copyfile --exact @octomerge/otti --registry https://npm.octomerge.dev
```

It needs [Bun](https://bun.sh) 1.3 or newer to install and Node.js 18 or newer to run. With npm: `npm install -g @octomerge/otti --registry https://npm.octomerge.dev`. Bun puts the command in `~/.bun/bin` (`bun pm bin -g` shows it); add that directory to your `PATH` if `otti` isn't found. Settings → CLI & API shows the install command pinned to the version your server runs.

## Sign in and run

```sh
otti auth login
otti --help
```

`auth login` prints an approval link and a code, opens the link, and saves the credential once you approve the code in the browser (`--read-only` asks for reading only, `--no-open` opens no browser). The sign-in is saved in `~/.config/r5d/r5dctl/config.json`, readable only by your account, and `otti-worker` and `otti-browser` on the same machine share it. `otti <command> --help` describes each command.

Global options: `--base-url <url>`, `--config <path>`, `--token <token>`, `--api-key <key>`, `--json`, `-p, --project <slug|id>`, `-b, --branch <branch>` and `-s, --session <sessionId>`. The server is `--base-url`, else the `--config` file's default server, else `OTTI_BASE_URL`, else the default configuration's, else https://octomerge.dev. The credential is `--token` or `--api-key`, else the configuration's sign-in for that server, else `OTTI_TOKEN` or `OTTI_API_KEY`. A saved or inherited credential is only sent to the server it was issued for.

## Windows

`otti` runs on Windows 10 and 11, in PowerShell, Windows PowerShell, Command Prompt and Git Bash. Its sign-in is saved in `%USERPROFILE%\.config\r5d\r5dctl\config.json`. An npm install creates an `otti.ps1` that PowerShell refuses while running scripts is disabled, as it is by default: run `otti.cmd` instead, or allow the scripts you install with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

## Updates

Running the install again updates `otti` to the newest release. `--exact` makes Bun keep exactly the release it installed, so update with the install command rather than `bun update`. A server may stop accepting changes from an `otti` that is too old for it: such an `otti` can still read, and every command that changes something is refused with `r5dctl_update_required` until you update. A worker with automatic updates keeps the `otti` its agents use up to date by itself.

## How this package works

This package holds the `otti` command. It runs `@ricsam/r5dctl`, the CLI's working package, at exactly the same version; the working package keeps its own name so that installed clients, which update it by that name, keep updating. `otti --version` prints `otti <version>`. An install from before this package runs the working package's own command, `r5dctl`, which uses the same sign-in and configuration.

The manual: [Use otti](https://docs.octomerge.dev/cli/otti).

## License

MIT License; see the LICENSE file. The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.

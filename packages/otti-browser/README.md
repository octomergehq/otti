# @octomerge/otti-browser

`otti-browser` connects a dedicated, persistent Google Chrome profile on your machine to your [Octomerge](https://octomerge.dev) account, so agents can work in your signed-in browser.

## Install

```sh
bun install --global --backend=copyfile --exact @octomerge/otti-browser --registry https://npm.octomerge.dev
```

It runs on [Bun](https://bun.sh) 1.4 or newer and needs Google Chrome. With npm: `npm install -g @octomerge/otti-browser --registry https://npm.octomerge.dev`. Settings → Browser shows the commands pinned to the version your server runs.

## Sign in and start

```sh
otti-browser auth
otti-browser start
```

`auth` (or `auth login`) signs the machine in by approving a code in the browser and asks for Browser access, all that `start` needs. The sign-in is the machine's one account credential, saved in `~/.config/otti/config.json` and shared with `otti` and `otti-worker`; `auth status` shows it and `auth logout` revokes it. No worker is needed to run the browser.

`start` takes `--base-url <url>`, `--token <credential>`, `--config <path>`, `--profile <path>`, `--root <path>` (the private state directory), `--chrome-path <path>`, `--open-when-needed`, `--close-browser-on-exit`, `--auto-update` or `--no-auto-update`, and `--no-passkey-detection`. The server and credential resolve as for `otti` (`OTTI_BASE_URL`, `OTTI_TOKEN`, `OTTI_API_KEY`). Ctrl+C disconnects the client and leaves Chrome's tabs and windows open. `otti-browser --help` explains every option.

## Platforms

On Linux, Google Chrome needs a display (`DISPLAY` or `WAYLAND_DISPLAY`). On a server, run the browser's container image, which brings one: see [Run the browser on a Linux server](https://docs.octomerge.dev/get-started/browser-container).

## Updates

The client updates itself, following the server it connects to, and restarts when the current browser action finishes; Chrome stays open. `--no-auto-update` turns automatic updates off and `--auto-update` turns them back on; the choice is saved for later starts. Running the install again updates the command too.

## How this package works

This package holds the `otti-browser` command. It starts `@ricsam/r5d-browser`, the browser client's working package, at exactly the same version; the working package keeps its own name so that installed browsers keep updating themselves. `otti-browser --version` prints `otti-browser <version>`. A browser installed before this package keeps its `r5d-browser` command; starting `otti-browser` instead keeps its identity and its Chrome profile.

The manual: [Browser service](https://docs.octomerge.dev/get-started/browser).

## License

MIT License; see the LICENSE file. The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.
